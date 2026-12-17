/**
 * 会话删除：检查可删性、卸载驻留会话、清理会话目录 / 投影缓存 / 注册表记录 / 快照 ref。
 *
 * 只依赖注入的 ctx / discoverRepoAt / refsUnder / runGit / sweepOrphanIndexes / sweepDeadNamespaces / namespaceOf，不 import index.js。
 */
import { chmod, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { formatBytes } from './format.js';
import { tokenize } from './parse.js';
import { INDEX_PREFIX } from './repo.js';
import { encodeSegment, errorReason, firstLine, isRecord, refPart } from './util.js';

/**
 * 一次删除检查是否应当被拒绝（即预览卡片不提供确认控件）。
 *
 * 命令通道的 `/delete-session --plan` 与 Remote 的 `revertFiles/inspect`
 * 必须给出同一个答案，所以判定只有这一份：驻留会话在非强制、或不可卸载时
 * 拒绝；其余可确认。
 * @param {object} inspection - `inspectDeletion` 的结果。
 * @param {boolean} force - 是否按“强制卸载再删”来问。
 * @returns {boolean} 应被拒绝时为 true。
 */
export const deletionRefused = (inspection, force) => inspection?.resident === true && (!force || !inspection.evictable);

/**
 * 一次删除结果的报告正文：命令通道与 Remote 通道共用同一份措辞。
 * @param {{inspection: object, evicted: object|undefined, terminals: {closed: string[], failures: string[]}, snapshots: object, pruned?: string}} result - `removeSession` 的结果；`pruned` 是被一并移除的空项目目录。
 * @returns {string[]} 报告行。
 */
export const describeRemoval = ({ inspection, evicted, terminals, snapshots, pruned }) => {
  const lines = [`已永久删除会话 ${inspection.sessionId}。`];
  if (evicted !== undefined) lines.push('删除前已把这个会话从本次 DSH 运行中卸载。');
  if (terminals.closed.length > 0) lines.push(`已关闭它的 ${terminals.closed.length} 个 Agent 终端。`);
  for (const failure of terminals.failures) lines.push(failure);
  if (inspection.directory !== undefined) lines.push(`目录已移除：${inspection.directory}`);
  if (typeof pruned === 'string' && pruned !== '') lines.push(`项目目录已清空并移除：${pruned}`);
  if (snapshots !== undefined) {
    if (snapshots.removed > 0) {
      lines.push(`顺带清掉了它在 ${snapshots.repo} 里的 ${snapshots.removed} 条快照 ref 与私有索引。`);
    }
    if (snapshots.deadRemoved > 0) {
      lines.push(`同时回收了这个仓库里其他已删除会话留下的 ${snapshots.deadRemoved} 条孤儿快照 ref。`);
    }
    if (snapshots.failed !== undefined) {
      lines.push(
        `它在 ${snapshots.repo} 里的快照没能清掉（${snapshots.failed}）；可在该仓库打开一个会话后运行 /revert --gc 补一次。`,
      );
    }
    if (Array.isArray(snapshots.ledgers) && snapshots.ledgers.length > 0) {
      lines.push(`已清理附属台账中属于它的条目：${snapshots.ledgers.join('、')}。`);
    }
  }
  return lines;
};

export function createDeletion({ ctx, discoverRepoAt, refsUnder, runGit, sweepOrphanIndexes, sweepDeadNamespaces, namespaceOf }) {
  // ---------------------------------------------------------------------------
  // 会话删除
  // ---------------------------------------------------------------------------

  /**
   * 一次删除会驱动的服务，在使用时解析而不是注入：没有这些服务的宿主
   * 仍然必须能加载本插件的 Git 半边，命令会
   * 以缺失的服务作答，而不是加载失败。
   * @returns {{persistence: any, registry: any, live: any}} 宿主服务，每个都可能为 undefined。
   */
  const deletionServices = () => ({
    persistence: ctx.get('sessionPersistence'),
    registry: ctx.get('workspaceRegistry'),
    live: ctx.get('sessions'),
  });

  /** Cordis 暴露 effect 诊断树的符号：`Symbol.for('cordis.effect')`。 */
  const EFFECT_META = Symbol.for('cordis.effect');

  /**
   * 一次卸载能拿到的生命周期边界。DSH 把每个 Agent 的会话写句柄
   * 交给 `agentLoop.lifecycle(<id>)` 这一个 effect 持有：它的清理
   * 依次停驱动、排空并关闭写句柄、把会话与 Agent 摘出各自的注册表。
   * 因此"把会话从本次运行中卸载"= 调用那个 effect 的清理器，而
   * 清理器只在 Cordis 的运行时注册表里可见。
   * @param {string} sessionId - 要卸载的会话。
   * @returns {Array<() => any>} 找到的清理器（正常至多一个）。
   */
  const lifecycleDisposers = (sessionId) => {
    const label = `agentLoop.lifecycle(${sessionId})`;
    const found = [];
    const seen = new Set();
    const collect = (fiber) => {
      // `ctx.fiber` 与插件 fiber 可能不是同一个对象，两者都要看。
      const owner = fiber?.ctx?.fiber ?? fiber;
      if (owner === undefined || owner === null || seen.has(owner)) return;
      seen.add(owner);
      const disposables = owner._disposables;
      if (disposables === undefined || typeof disposables[Symbol.iterator] !== 'function') return;
      for (const disposer of disposables) {
        if (typeof disposer !== 'function') continue;
        if (disposer[EFFECT_META]?.label !== label) continue;
        found.push(disposer);
      }
    };
    const registry = ctx.registry;
    if (registry === undefined || typeof registry.values !== 'function') return found;
    for (const runtime of registry.values()) {
      const fibers = runtime?.fibers;
      if (fibers === undefined || typeof fibers[Symbol.iterator] !== 'function') continue;
      for (const fiber of fibers) collect(fiber);
    }
    return found;
  };

  /** 卸载等待驱动停下与关闭写句柄的上限；超过就报告失败，而不是把命令挂住。 */
  const EVICT_TIMEOUT_MS = 10_000;

  /**
   * 在 `EVICT_TIMEOUT_MS` 内等待 `promise`，超时以错误结束。
   * @param {Promise<any>} promise - 被等待的操作。
   * @param {string} what - 超时文案里的动作名。
   * @returns {Promise<any>} 操作结果。
   * @throws 超时后。
   */
  const withinDeadline = (promise, what) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${what}超时`)), EVICT_TIMEOUT_MS);
      // 超时计时器不应让进程为了它多活一会儿。
      timer.unref?.();
      // 无论哪边先到，都要清掉计时器并吞掉败方的结果，
      // 否则一个超时后的拒绝会变成未处理的 rejection。
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });

  /**
   * 把仍驻留在本次 DSH 运行中的会话卸下来：先请各提供方停掉它的
   * 工作（进行中的回合、计划任务等），再关闭持有写句柄的生命周期
   * effect —— 那个清理器自己会取消驱动、等它 idle、排空并关闭写句柄，
   * 最后把会话与 Agent 摘出各自的注册表。句柄一关，内核锁随之释放，
   * 会话目录才可以被真正删除，而不是在下一次 flush 时被重建。
   * @param {string} sessionId - 要卸载的会话。
   * @returns {Promise<{failures: string[]}>} 卸载过程中出了什么问题。
   */
  const evictSession = async (sessionId) => {
    // 只有失败会被读出来 —— 卸载成功与否由卸载之后的重新检查决定。
    const report = { failures: [] };
    // 归档准入的 stop 家族是唯一公开的"停"通道：它会取消进行中的
    // 回合，并让计划任务等提供方结束针对该会话的工作。先停工作再
    // 拆生命周期，teardown 才能真的走到 idle。
    if (typeof ctx.parallel === 'function') {
      try {
        await withinDeadline(ctx.parallel('workspace/session-stop', { sessionId }), '停掉会话的工作');
      } catch (error) {
        report.failures.push(`停掉工作失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 该会话的终端：每个终端的 shell 都是一个活的 PTY 进程，归
    // terminalController 的 owner 记录所有，而 owner 的清理 effect
    // 挂在 `agent.ctx` 上 —— 下面的生命周期卸载会连带跑它，把该
    // 会话**所有**终端（含用户自己开的）一起结束。所以先走一遍
    // 控制器自己的 `close`：Agent 控制的终端按 `terminal_close`
    // 工具的同一条路径干净地关掉（结束 shell、移除标签页、推送
    // 列表变更），关闭结果也能逐个点名；其余终端留给随后的卸载。
    report.terminals = await closeAgentTerminals(sessionId, ctx.get('agents')?.get(sessionId));
    for (const dispose of lifecycleDisposers(sessionId)) {
      try {
        await withinDeadline(Promise.resolve(dispose()), '卸载生命周期');
      } catch (error) {
        report.failures.push(`卸载生命周期失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return report;
  };

  /**
   * 一个终端此刻是否仍由该会话的 Agent 控制 —— 也就是删除时会被
   * 关闭（而不是留给用户）的那一类：Agent 开的、未被接管的、也
   * 未被 Agent 放弃的终端。与 `terminal_close` 工具的 `closeOrRelease`
   * 规则同源。
   * @param {Record<string, unknown>} info - 控制器 `list` 给出的一条终端信息。
   * @returns {boolean} 删除会关闭它时为 true。
   */
  const agentControlled = (info) =>
    info.origin === 'agent' && info.control === 'agent' && info.agentReleased !== true;

  /**
   * 卸载会话之前，先关掉它仍由 Agent 控制的终端。
   *
   * 按 `terminal_close` 工具的语义关闭：结束 shell 并移除标签页。
   * 用户接管过、Agent 已放弃或用户自己打开的终端不在这里处理 ——
   * 它们会随紧接着的生命周期卸载（owner 清理）一并结束，这是
   * 宿主的既定规则（"Host 或 Session owner 卸载不保留终端"）。
   * 关闭失败的终端不阻塞删除，但会被点名。
   * @param {string} sessionId - 即将删除的会话。
   * @param {any} agent - 该会话此刻在 Agent 注册表里的对象；非驻留会话为 undefined。
   * @returns {Promise<{closed: string[], failures: string[]}>} 终端处置结果。
   */
  const closeAgentTerminals = async (sessionId, agent) => {
    const outcome = { closed: [], failures: [] };
    const controller = ctx.get('terminalController');
    // 控制器的 `close(agent, id)` 需要真实的 Agent 对象（owner 记录
    // 挂在 `agent.ctx` 上）；非驻留会话没有活着的 Agent，也就没有
    // 活着的 owner —— 它的终端早已随 Agent 的卸载一起结束，
    // 所以非驻留会话的删除根本没有终端可关。
    if (agent === undefined || controller === undefined) return outcome;
    if (typeof controller.list !== 'function' || typeof controller.close !== 'function') return outcome;
    let terminals;
    try {
      terminals = controller.list(sessionId);
    } catch {
      return outcome;
    }
    if (!Array.isArray(terminals)) return outcome;
    for (const info of terminals) {
      if (!isRecord(info) || typeof info.id !== 'string') continue;
      if (!agentControlled(info)) continue;
      try {
        await withinDeadline(Promise.resolve(controller.close(agent, info.id)), `关闭终端 ${info.id}`);
        outcome.closed.push(info.id);
      } catch (error) {
        outcome.failures.push(`关闭终端 ${info.id} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return outcome;
  };

  /**
   * 删除预览要披露的终端数量：按归属分开，预览文案据此说明
   * 强制删除时哪些会被先关掉、哪些随卸载结束。
   * @param {string} sessionId - 要检查的会话。
   * @returns {{agent: number, user: number}} 各类终端数量。
   */
  const terminalCounts = (sessionId) => {
    const counts = { agent: 0, user: 0 };
    const controller = ctx.get('terminalController');
    if (controller === undefined || typeof controller.list !== 'function') return counts;
    let listed;
    try {
      listed = controller.list(sessionId);
    } catch {
      return counts;
    }
    for (const info of Array.isArray(listed) ? listed : []) {
      if (!isRecord(info)) continue;
      if (agentControlled(info)) counts.agent += 1;
      else counts.user += 1;
    }
    return counts;
  };

  /**
   * 一个已存储会话所拥有的目录。Persistence 快照把
   * 日志文件命名为 `<root>/<cwd key>/<session segment>/session…`，其中
   * 当 id 本身已是安全路径段时该段就是它本身，
   * 否则就是存储自己的 `encodeSegment` 拼写。它的父目录持有整
   * 套产物：那份日志以及紧挨它的写租约。
   * @param {unknown} snapshot - Persistence 快照。
   * @param {string} sessionId - 该快照所属的会话。
   * @returns {{directory: string|undefined}|{unverifiable: true}} 绝对
   *   目录（会话从未实体化时为 `undefined`），或者是
   *   存储布局不再以本插件
   *   可以验证的方式命名该会话这一事实。
   */
  const sessionDirectoryOf = (snapshot, sessionId) => {
    const location = isRecord(snapshot) ? snapshot.location : undefined;
    const logPath = isRecord(location) ? location.path : undefined;
    // 后端从未实体化的会话根本不携带 location。
    if (typeof logPath !== 'string' || logPath === '') return { directory: undefined };
    const directory = path.dirname(logPath);
    const segment = path.basename(directory);
    // 其他任何情况都意味着布局变了，递归删除不能靠猜：
    // 调用方会拒绝，而不是把会话删掉一半。
    if (segment === sessionId || segment === encodeSegment(sessionId)) return { directory };
    return { unverifiable: true };
  };

  /**
   * 会话目录是 `<root>/<cwd key>/<session segment>` 三层。删掉最里层之后，
   * `<cwd key>` 这个项目目录往往只装着它自己，于是会留下一个（可能只剩
   * `.DS_Store` 的）空壳——用户看到的仍是「`~/.dsh/sessions` 里还有东西」。
   * 这里在会话目录移除之后，只有两种情况下才清掉那个项目目录：
   *   - 它是配置根的直接子目录（绝不碰根本身，也绝不越出根）；
   *   - 里面除了 `.DS_Store` 没有别的条目（别的会话或用户数据都不动）。
   * 全程 best-effort：清不掉只当没清，不影响已完成（且不可逆）的会话删除。
   * @param {object} inspection - `inspectDeletion` 的结果，用它的 `directory` 与 `sessionRoot`。
   * @returns {Promise<string|undefined>} 被移除的空项目目录；没有可移除的为 undefined。
   */
  const pruneEmptyProjectDirectory = async (inspection) => {
    const directory = inspection?.directory;
    const root = typeof inspection?.sessionRoot === 'string' ? path.resolve(inspection.sessionRoot) : undefined;
    if (typeof directory !== 'string' || directory === '' || root === undefined) return undefined;
    const parent = path.dirname(path.resolve(directory));
    // 只允许移除配置根的直接子目录：根本身与其上层的任何目录都不属于本插件。
    if (parent === root || path.dirname(parent) !== root) return undefined;
    let entries;
    try {
      entries = await readdir(parent);
    } catch {
      return undefined;
    }
    // 项目目录里还剩别的会话（或用户自己的文件）就保留它。
    if (entries.some((name) => name !== '.DS_Store')) return undefined;
    try {
      for (const name of entries) await rm(path.join(parent, name), { force: true });
      await rmdir(parent);
      return parent;
    } catch {
      return undefined;
    }
  };

  /**
   * 已挂载的 JSON 存储后端写入时所用的所有根，已去重。
   * 删除需要其中之一来定位会话的投影检查点：每条记录一份
   * 文档，保存投影值 —— 其中包括标题和
   * 首个提示词。
   *
   * `root` 不是 `StorageBackend` 接口上的字段，而是随附 json 后端的
   * 私有构造参数（运行时读得到，但它不在服务契约里）。所以这里分清
   * 两种情况：后端列表为空 —— 没有东西要清理；后端列表不为空却一个根
   * 都读不出来 —— 布局变了，删除必须拒绝而不是"以为没有缓存"。
   * @returns {{roots: string[], readable: boolean}} 解析出的根与它们是否可读。
   */
  const storageRootsOf = () => {
    const backend = ctx.get('storage')?.backend;
    if (typeof backend?.names !== 'function') return { roots: [], readable: true };
    const roots = [];
    let named = 0;
    for (const name of backend.names()) {
      named += 1;
      try {
        const root = backend.get(name)?.root;
        if (typeof root === 'string' && root !== '') {
          const resolved = path.resolve(root);
          if (!roots.includes(resolved)) roots.push(resolved);
        }
      } catch {
        // 在列出与读取之间注销掉的后端。
      }
    }
    return { roots, readable: named === 0 || roots.length > 0 };
  };

  /**
   * 投影缓存可能存放某个会话检查点的所有路径。
   * 随附的 json 后端把 `per-record` 域存储在
   * `<root>/session_projcache/sessions/<id>.json`，但哪个已注册的根
   * 服务该域由路由决定，不是本插件的事 —— 所以每个
   * 候选都被列出，缺失的那个就只是没有东西可删。
   *
   * 会话 id 是外部输入：含有 `../` 时拼出来的路径会逃出那个目录，
   * 而这里要删的是文件，所以逃出去的候选一律丢弃。
   * @param {string} sessionId - 其检查点被列出的会话。
   * @returns {string[]} 绝对的候选路径。
   */
  const projectionCheckpointsOf = (sessionId) => {
    const paths = [];
    for (const root of storageRootsOf().roots) {
      const base = path.resolve(root, 'session_projcache', 'sessions');
      const candidate = path.resolve(base, `${sessionId}.json`);
      if (candidate !== base && !candidate.startsWith(base + path.sep)) continue;
      paths.push(candidate);
    }
    return paths;
  };

  /**
   * 投影缓存（`session_projcache` 域）的清理句柄。
   *
   * 优先走宿主的存储域服务：`storageDomain.get('session_projcache')` 返回的
   * 就是 `sessionProjectionCache` 打开的那个域，`table('sessions')` 是它的
   * 逐会话记录表，`delete(id)` 会走**后端自己的**删除协议（随附 json 后端
   * 的 `per-record` 布局就是删掉 `<id>.json` 那个文档）。因此这条路不读任何
   * 私有 `root`，也不猜 `<root>/session_projcache/sessions/<id>.json` 的
   * 布局 —— 换后端、换布局都不用改这里。
   *
   * 拿不到（宿主没装投影缓存服务、没有 `storageDomain`，或域/表形态不符）
   * 时返回 undefined，让调用方退回旧的"猜根 + 拼路径"兜底。
   * @returns {{has: (sessionId: string) => boolean, remove: (sessionId: string) => Promise<boolean>}|undefined}
   *   清理句柄；不可用时 undefined。
   */
  const projectionCacheStore = () => {
    let domain;
    try {
      domain = ctx.get('storageDomain')?.get?.('session_projcache');
    } catch {
      return undefined;
    }
    if (domain === undefined || domain === null) return undefined;
    let table;
    try {
      table = typeof domain.table === 'function' ? domain.table('sessions') : undefined;
    } catch {
      return undefined;
    }
    if (table === undefined || table === null) return undefined;
    if (typeof table.get !== 'function' || typeof table.delete !== 'function') return undefined;
    return {
      has: (sessionId) => table.get(sessionId) !== undefined,
      remove: (sessionId) => table.delete(sessionId),
    };
  };

  /**
   * 一次删除会移除什么，以及它究竟能否运行。这里不
   * 触碰任何东西：浏览器半边把它作为确认卡片的主体显示，所以
   * 拒绝必须以报告形式出现，而不是抛出的错误。
   * @param {string} sessionId - 要检查的会话。
   * @returns {Promise<object>} 检查结果。
   * @throws 当宿主完全无法访问该会话时。
   */
  const inspectDeletion = async (sessionId) => {
    const { persistence, live } = deletionServices();
    if (persistence === undefined) throw new Error('宿主没有装配会话持久层。');
    const snapshot = await persistence.stat(sessionId);
    if (snapshot === undefined) throw new Error('本机没有这个会话的落盘记录，它可能已经被删除。');
    const header = isRecord(snapshot.header) ? snapshot.header : {};
    const located = sessionDirectoryOf(snapshot, sessionId);
    if (located.unverifiable === true) throw new Error('会话目录的命名与存储布局不符，拒绝删除。');
    const directory = located.directory;
    const root = typeof persistence.root === 'string' ? path.resolve(persistence.root) : undefined;
    if (directory !== undefined) {
      // `root` 不是 `SessionPersistence` 接口上的字段，而是随附 jsonl
      // 后端的私有构造参数。读不到它就意味着无法验证待删目录在不在
      // 会话根内 —— 删除是不可逆的，宁可拒绝，也不把一个没验证过的
      // 路径交给递归删除。
      if (root === undefined) {
        throw new Error('无法验证会话目录是否在会话根内（宿主版本的存储布局变了），拒绝删除。');
      }
      const resolved = path.resolve(directory);
      // 这条命令删除的唯一目录来自存储本身，
      // 但一个改变了布局的存储必须大声失败，而不是把
      // 自己根之外的路径交给递归删除。
      if (!resolved.startsWith(root + path.sep)) throw new Error('会话目录不在会话根内，拒绝删除。');
    }
    // 投影缓存优先按"域 + 表"清理（见 projectionCacheStore）：这条路不
    // 依赖后端的私有 `root`，也不猜 `<root>/session_projcache/…` 布局。
    // 拿不到域时才退回旧的"猜根 + 拼路径"，并在那种情况下坚持 fail-closed
    // —— 读不到根意味着我们无法确认那份含标题/首个提示词的文档会被清掉。
    const cache = projectionCacheStore();
    let cachePaths = [];
    if (cache === undefined) {
      if (!storageRootsOf().readable) {
        throw new Error('无法定位会话的投影缓存（宿主版本的存储布局变了），拒绝删除。');
      }
      cachePaths = projectionCheckpointsOf(sessionId);
    }
    const hasCache = cache !== undefined ? cache.has(sessionId) : cachePaths.length > 0;
    return {
      sessionId,
      directory,
      // 配置根：删除之后用来判定/清理变空的项目目录，也用于把递归删除
      // 限制在根内。`directory` 为 undefined 时它可能是 undefined。
      sessionRoot: root,
      sizeBytes: Number.isSafeInteger(snapshot.sizeBytes) ? snapshot.sizeBytes : undefined,
      // 本进程实体化过的会话仍在日志上持有写入者，所以
      // 存储会在下次 flush 时重新创建产物 —— 除非先把那个
      // 生命周期卸下来。
      resident: live?.get?.(sessionId) !== undefined,
      /** 能找到可卸载的生命周期边界，删除才可能强制进行。 */
      evictable: lifecycleDisposers(sessionId).length > 0,
      /** 这个会话是否真的有一条投影缓存记录要删。 */
      hasCache,
      cachePaths,
      cwd: typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined,
      terminals: terminalCounts(sessionId),
    };
  };

  /**
   * 一次检查对应的确认卡片主体。
   * @param {object} inspection - `inspectDeletion` 的结果。
   * @param {{force: boolean}} request - 用户是否要求强制删除。
   * @returns {string} 报告文本。
   */
  const describeDeletion = (inspection, request = { force: false }) => {
    const lines = [`会话：${inspection.sessionId}`];
    if (inspection.directory !== undefined) lines.push(`目录：${inspection.directory}`);
    if (inspection.directory !== undefined) lines.push('若它所在的项目目录在移除后变空（只剩 .DS_Store 也算空），那个空目录也会被一并删除。');
    const size = formatBytes(inspection.sizeBytes);
    if (size !== undefined) lines.push(`会话日志：${size}`);
    lines.push('同时清除该会话的投影缓存、它在工作目录所在仓库里的回退快照 ref（refs/dsh/revert-files/…），以及工作区注册表中的归档、置顶与成员记录。');
    lines.push('还会顺手回收该仓库里已删除会话留下的孤儿快照 ref，并清掉 read-receipts.json / mobile-stats.json 中属于它的条目。');
    const { terminals } = inspection;
    if (terminals !== undefined && terminals.agent + terminals.user > 0) {
      const total = terminals.agent + terminals.user;
      const parts = [];
      if (terminals.agent > 0) parts.push(`${terminals.agent} 个仍由 Agent 控制的终端会先被关闭（shell 结束、标签页移除）`);
      if (terminals.user > 0) parts.push(`${terminals.user} 个由你接管或自行打开的终端会随会话卸载一并结束`);
      // 非驻留会话没有活着的终端：控制器里查不到它，计数为零，
      // 所以走到这里的只会是即将被强制卸载的驻留会话。
      lines.push(`该会话在侧栏里还有 ${total} 个终端，它们都会随这次删除结束：${parts.join('；')}。`);
    }
    if (inspection.resident) {
      if (inspection.evictable) {
        lines.push(
          request.force
            ? '该会话仍在本次 DSH 运行中驻留，将先把它从本次运行中卸载（停掉进行中的回合、关闭日志写句柄），再删除它的数据。'
            : '该会话仍在本次 DSH 运行中驻留，现在无法删除；加上 --force 可以卸载它后再删，或者重启 DSH 后再试。',
        );
        if (!request.force) return lines.join('\n');
      } else {
        lines.push('该会话仍在本次 DSH 运行中驻留，且找不到它的生命周期边界（宿主版本不同？），只能重启 DSH 后再删。');
        return lines.join('\n');
      }
    }
    // `hasCache` 是权威判断：域管理的缓存用 `hasCache`，回退路径用
    // `cachePaths`。旧检查形状没有 `hasCache` 时按路径数组兜底。
    const hasCache =
      inspection.hasCache === true || (Array.isArray(inspection.cachePaths) && inspection.cachePaths.length > 0);
    if (inspection.directory === undefined && !hasCache) {
      lines.push('这个会话没有落盘数据可删。');
      return lines.join('\n');
    }
    lines.push('删除是永久的，无法恢复。');
    return lines.join('\n');
  };

  /**
   * 丢弃每一条仍然指向已移除会话的注册表记录。移除
   * 归档或置顶是幂等的，并且接受一个它从未持有过的 id，这
   * 正是本例：该会话已经从磁盘上消失。
   * @param {object} inspection - `inspectDeletion` 的结果。
   * @returns {Promise<void>} 注册表写入之后兑现。
   */
  const forgetSession = async (inspection) => {
    const { registry } = deletionServices();
    if (registry === undefined) return;
    await registry.unarchiveSession(inspection.sessionId);
    await registry.unpinSession(inspection.sessionId);
    // 先按 cwd 找到归属工作区摘除成员行。cwd 缺失、目录已不在、或者
    // resolveByPath 失败时，不能就此跳过 —— 否则工作区记录里的陈旧
    // sessionIds 会一直留着。再按 registry.list() 逐个工作区做一次幂等
    // 摘除：持有该 id 的工作区会被修剪，没有的则是无操作。
    if (inspection.cwd !== undefined) {
      try {
        const workspace = await registry.resolveByPath(inspection.cwd);
        await workspace?.detachSession?.(inspection.sessionId);
      } catch {
        // 继续走下面的全量兜底。
      }
    }
    try {
      const workspaces = typeof registry.list === 'function' ? registry.list() : [];
      for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
        try {
          await workspace?.detachSession?.(inspection.sessionId);
        } catch {
          // 单个工作区摘除失败不阻塞其他工作区。
        }
      }
    } catch {
      // 拿不到工作区清单时保持已做的清理。
    }
  };

  /**
   * DSH 数据目录：由持久层的会话根反推（`<DSH_HOME>/sessions` 的父目录），
   * 持久层没有给出根时退回 `DSH_HOME` 环境变量；两者都拿不到就返回
   * undefined，不去猜 `~/.dsh` —— 猜错目录意味着去改一份与本次删除无关
   * 的文件。只用于清理同目录下按会话 id 记账的宿主/插件台账。
   * @returns {string|undefined} DSH 数据目录。
   */
  const dshHomeOf = () => {
    const { persistence } = deletionServices();
    if (typeof persistence?.root === 'string' && persistence.root !== '') {
      return path.dirname(path.resolve(persistence.root));
    }
    if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') {
      return path.resolve(process.env.DSH_HOME);
    }
    return undefined;
  };

  /**
   * 原子改写一份 JSON 台账：先写临时文件再 rename，保留原文件权限。
   * @param {string} file - 目标文件。
   * @param {(value: any) => any} edit - 纯函数，返回新值或原值（无变化时跳过写入）。
   * @returns {Promise<boolean>} 是否真的改写了文件。
   */
  const rewriteJsonLedger = async (file, edit) => {
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      return false;
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      return false;
    }
    const next = edit(value);
    if (next === value) return false;
    // 临时文件先按原文件的权限位创建，再显式 chmod 一次：`writeFile` 的
    // `mode` 会被进程 umask 削掉，只有 chmod 才能让改名后的台账与原件同权。
    const mode = (await stat(file)).mode & 0o777;
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(next, null, 2), { mode });
    await chmod(temporary, mode);
    await rename(temporary, file);
    return true;
  };

  /**
   * 清理同目录下按会话 id 记账的附属台账：
   * - `read-receipts.json`（手机端插件的已读水位与上一轮事实）；
   * - `mobile-stats.json`（手机端统计账本的逐会话摘要）。
   * 它们不属于 DSH 核心，也不归本插件所有，但条目以 sessionId 为键，
   * 删除会话后留着就是陈旧数据。缺失、损坏或写失败都只记日志，不阻塞删除。
   * @param {string} sessionId - 已删除的会话。
   * @returns {Promise<string[]>} 被清理的台账文件名。
   */
  const forgetAuxiliaryLedgers = async (sessionId) => {
    const home = dshHomeOf();
    if (home === undefined) return [];
    const cleaned = [];
    const receipts = path.join(home, 'read-receipts.json');
    try {
      const changed = await rewriteJsonLedger(receipts, (value) => {
        if (!isRecord(value)) return value;
        let touched = false;
        const next = { ...value };
        for (const section of ['readAt', 'lastTurn']) {
          const map = value[section];
          if (isRecord(map) && Object.prototype.hasOwnProperty.call(map, sessionId)) {
            const copy = { ...map };
            delete copy[sessionId];
            next[section] = copy;
            touched = true;
          }
        }
        return touched ? next : value;
      });
      if (changed) cleaned.push('read-receipts.json');
    } catch (error) {
      ctx.logger?.warn?.(`revert-files: read-receipts cleanup failed for ${sessionId}: ${errorReason(error)}`);
    }
    const stats = path.join(home, 'mobile-stats.json');
    try {
      const changed = await rewriteJsonLedger(stats, (value) => {
        if (!isRecord(value) || !isRecord(value.sessions)) return value;
        if (!Object.prototype.hasOwnProperty.call(value.sessions, sessionId)) return value;
        const sessions = { ...value.sessions };
        delete sessions[sessionId];
        return { ...value, sessions };
      });
      if (changed) cleaned.push('mobile-stats.json');
    } catch (error) {
      ctx.logger?.warn?.(`revert-files: mobile-stats cleanup failed for ${sessionId}: ${errorReason(error)}`);
    }
    return cleaned;
  };

  /**
   * 丢掉这个会话留在仓库里的快照 ref 与私有索引。
   *
   * 会话日志一删，它的快照就再也没人能用了：`/revert --turn N` 要读那份
   * 日志才能把对话一起回滚，而日志已经不在。继续留着只是把 tree/blob 钉
   * 在对象库里，`git gc` 因此释放不了它们 —— 那正是"删了会话但仓库还
   * 在长"的来源。所以删除会话时顺手把快照也删掉，比等
   * `/revert --gc` 扫到它更及时（那条路要等一天才会认定它没人要）。
   *
   * 全程 best-effort：会话本身已经删掉了，快照清不掉不该把一次成功的
   * 删除变成失败，所以结果用返回值说明，而不是抛异常。
   * @param {object} inspection - 检查结果（用它的 `sessionId` 与 `cwd`）。
   * @param {string} policySession - 用哪个会话的沙箱策略去跑 Git。
   * @returns {Promise<{removed: number, repo?: string, failed?: string}>} 删了多少条 ref、在哪个仓库、以及失败原因。
   */
  const forgetSnapshots = async (inspection, policySession) => {
    if (inspection.cwd === undefined) return { removed: 0, deadRemoved: 0 };
    let repo;
    try {
      repo = await discoverRepoAt(policySession, inspection.cwd);
    } catch {
      // 目录已经不存在、或者它从来不是一个 Git 仓库：没有快照可删。
      return { removed: 0, deadRemoved: 0 };
    }
    const namespace = namespaceOf(inspection.sessionId);
    let removed = 0;
    let deadRemoved = 0;
    let refsCount = 0;
    let failed;
    try {
      const refs = (await refsUnder(policySession, repo, namespace)).filter(
        (pair) => pair.name.startsWith(`${namespace}/`),
      );
      refsCount = refs.length;
      if (refs.length > 0) {
        const script = refs.map((pair) => `delete ${pair.name} ${pair.sha}`).join('\n');
        // 被删会话已经没有自己的沙箱策略；部署默认策略的 workspaceRoot 是
        // 宿主进程的 cwd（桌面端是 profile 目录），仓库 `.git` 在它之外，
        // 围栏会拒绝 update-ref 的锁文件写入，让 ref 静默残留。清理的是
        // 插件自己的 ref 元数据，与工作区写入无关，所以不套会话沙箱。
        // 失败重试一次（瞬时锁冲突/竞态），仍失败才如实上报。
        let result = await runGit(policySession, ['update-ref', '--stdin'], {
          cwd: repo.root,
          stdin: `${script}\n`,
          unconfined: true,
        });
        if (result.code !== 0) {
          result = await runGit(policySession, ['update-ref', '--stdin'], {
            cwd: repo.root,
            stdin: `${script}\n`,
            unconfined: true,
          });
        }
        if (result.code !== 0) failed = firstLine(result.stderr);
        else removed = refs.length;
      }
    } catch (error) {
      failed = errorReason(error);
    }
    // 私有索引没人再会用：它只是个几百字节的临时索引。它与 ref 是两件
    // 事 —— ref 清单读不出来、`update-ref` 被拒，都不该让它留下。会话
    // 删除是它唯一的清理时机：删掉之后没有第二次卸载通知，文件只会
    // 在 `.git` 里一直躺着，于是文件数按"用过又删掉"的会话数单调增长。
    await rm(path.join(repo.gitDir, `${INDEX_PREFIX}${refPart(inspection.sessionId)}`), { force: true });
    // 顺手把同一个仓库里**别的**已删会话留下的索引收一遍：它们同样
    // 等不到主人了，留在那里只是让 `.git` 越来越长。
    await sweepOrphanIndexes(policySession, repo).catch(() => undefined);
    // 同一仓库里历史遗留的孤儿命名空间也一并整段回收：只按本次
    // sessionId 精确删除，清不掉旧版本/其他入口/别的 profile 留下的 ref。
    const dead = await sweepDeadNamespaces(policySession, repo, inspection.sessionId);
    deadRemoved = dead.removed;
    // 精确删除失败、但随后的孤儿回收把目标命名空间一并收掉了：以实际结果
    // 为准，不要一边报"已回收"一边报"没能清掉"。`dead.namespaces` 与
    // `namespaceOf` 同形（`refs/dsh/revert-files/<组件>`），`dead.refs` 与
    // 之一一对应，目标的贡献按它自己那份精确扣除，不把目标算进"其他"。
    const sweptAt = Array.isArray(dead.namespaces) ? dead.namespaces.indexOf(namespace) : -1;
    if (failed !== undefined && sweptAt >= 0) {
      const ownRefs = refsCount > 0 ? refsCount : (Array.isArray(dead.refs) ? dead.refs[sweptAt] ?? 0 : 0);
      removed = ownRefs;
      deadRemoved = Math.max(0, dead.removed - ownRefs);
      failed = undefined;
    }
    if (failed === undefined && dead.failed !== undefined) failed = dead.failed;
    return { removed, deadRemoved, repo: repo.root, ...(failed === undefined ? {} : { failed }) };
  };

  /**
   * 永久移除一个会话：它的产物、它的投影检查点，以及
   * 每一条指向它的注册表记录，然后告诉已连接的浏览器半边列表
   * 变了。本进程实体化过的会话默认会被拒绝，因为它的写入者
   * 仍持有日志；`force` 先把它从本次运行中卸载，再删文件。
   * @param {string} sessionId - 要移除的会话。
   * @param {{force?: boolean, policySession?: string}} options - 是否卸载仍驻留的会话，以及用哪个会话的沙箱策略跑 Git。
   * @returns {Promise<{inspection: object, evicted: object|undefined, snapshots: object}>} 本次移除所依据的检查结果、卸载做了什么，以及快照清理结果。
   */
  const removeSession = async (sessionId, options = {}) => {
    let inspection = await inspectDeletion(sessionId);
    let evicted;
    const terminals = { closed: [], failures: [] };
    if (inspection.resident) {
      if (options.force !== true) throw new Error('该会话仍在本次 DSH 运行中驻留，重启后再删除；或加上 --force 卸载它。');
      if (!inspection.evictable) {
        throw new Error('该会话仍在本次 DSH 运行中驻留，而且找不到它的生命周期边界，只能重启 DSH 后再删。');
      }
      evicted = await evictSession(sessionId);
      terminals.closed.push(...evicted.terminals.closed);
      terminals.failures.push(...evicted.terminals.failures);
      // 卸载之后重新检查：句柄若没关掉，文件会在下一次 flush 时
      // 被重建，所以这里必须相信重新读到的驻留状态，而不是猜测。
      inspection = await inspectDeletion(sessionId);
      if (inspection.resident) {
        const detail = evicted.failures.length > 0 ? `（${evicted.failures.join('；')}）` : '';
        throw new Error(`没能把这个会话从本次运行中卸载${detail}，重启 DSH 后再删除。`);
      }
    }
    if (inspection.directory !== undefined) await rm(inspection.directory, { recursive: true, force: true });
    // 会话目录删掉后，若它就是那个项目目录的唯一内容，把空项目目录也收掉，
    // 否则 `~/.dsh/sessions` 下会一直留着空壳（通常还带一个 `.DS_Store`）。
    const pruned = await pruneEmptyProjectDirectory(inspection);
    // 投影缓存：有存储域就通过域的表删除（后端自己决定落在哪个文件）；
    // 否则退回旧的按候选路径逐个删除。缓存是派生的可丢弃数据 —— 删不掉
    // 只会留一条陈旧记录、下一次冷读会重建，不该把一次已完成的删除判成失败。
    const cache = projectionCacheStore();
    if (cache !== undefined) {
      try {
        await cache.remove(sessionId);
      } catch (error) {
        ctx.logger?.warn?.(`revert-files: projection cache delete failed for ${sessionId}: ${errorReason(error)}`);
      }
    } else {
      for (const checkpoint of inspection.cachePaths) await rm(checkpoint, { force: true });
    }
    await forgetSession(inspection);
    const snapshots = await forgetSnapshots(inspection, options.policySession ?? inspection.sessionId);
    const ledgers = await forgetAuxiliaryLedgers(sessionId);
    if (ledgers.length > 0) snapshots.ledgers = ledgers;
    // 宿主广播的出厂事件。本插件自己的浏览器半边并不监听它 —— 那条
    // 菜单路径已经自己调用了 `sessions.refresh()`，这里发事件只是让
    // 其他监听者（以及将来的实现）也能知道这一行没了。持久层不再
    // 列出该会话，所以下一次列表基线也无法把这行带回来。
    //
    // DSH 0.3.0-rc.1 起 `ctx.emit()` 会跑完所有监听器再**聚合抛错**
    // （公告：Cordis 4.0.0-rc.12 适配）。删除已经完成，任何一个第三方
    // 监听器抛出的异常都会让这次删除以失败收场，而文件其实早就没了 ——
    // 用户会以为没删掉，再删一次又找不到会话。所以这里吞掉广播阶段的
    // 异常，只记一条日志：广播是通知，不是删除的一部分。
    try {
      ctx.emit('api-session/removed', sessionId);
    } catch (error) {
      ctx.logger?.warn?.(`revert-files: api-session/removed broadcast failed after deleting ${sessionId}: ${errorReason(error)}`);
    }
    return { inspection, evicted, terminals, snapshots, pruned };
  };

  /**
   * 解析一行 `/delete-session`：`--id <sessionId>` 以及可选的
   * `--plan`、`--force`。不可用的参数是错误，绝不静默回落 ——
   * 删除是永久的，所以没有值的 `--id` 绝不能挑一个会话。
   * @param {unknown} line - 原始命令输入。
   * @returns {{sessionId?: string, plan: boolean, force: boolean, error?: string}} 请求。
   */
  const parseDeleteLine = (line) => {
    const request = { sessionId: undefined, plan: false, force: false, error: undefined };
    const tokens = tokenize(line);
    for (let position = 0; position < tokens.length; position += 1) {
      const token = tokens[position];
      if (token === '--plan') {
        request.plan = true;
        continue;
      }
      if (token === '--force') {
        request.force = true;
        continue;
      }
      if (token !== '--id') {
        request.error = `未知参数 ${token}。`;
        return request;
      }
      const value = tokens[position + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        request.error = '--id 需要一个会话 ID。';
        return request;
      }
      request.sessionId = value;
      position += 1;
    }
    if (request.sessionId === undefined) request.error = '需要 --id <会话 ID>。';
    return request;
  };

  return { inspectDeletion, describeDeletion, removeSession, parseDeleteLine };
}
