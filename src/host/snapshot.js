/**
 * 快照存储与回收：每轮前像的抓取、读取、滑动窗口、反悔点，以及孤儿私有索引清扫。
 *
 * 只依赖注入进来的 ctx / states / stateFor / withLock / repoFor / namespaceOf /
 * refFor / undoRefFor / runGit / gitOk，不 import index.js，保持单向依赖。
 */
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { REF_ROOT, INDEX_PREFIX } from './repo.js';
import { parseRefPairs } from './parse.js';
import { countKind, errorReason, firstLine, isPositiveTurn, isRecord, refPart } from './util.js';
import {
  DEAD_INDEX_GRACE_MS,
  INDEX_SWEEP_INTERVAL_MS,
  MAX_LISTED_FILES,
  MAX_LISTED_TURNS,
  MAX_SNAPSHOT_TURNS,
  MAX_UNDO_POINTS,
  ORPHAN_INDEX_AGE_MS,
} from './limits.js';

export function createSnapshots({ ctx, states, stateFor, withLock, repoFor, namespaceOf, refFor, undoRefFor, runGit, gitOk }) {
  /** 把当前工作区捕获成一个已固定的 tree 对象。 */
  const takeSnapshot = async (sessionId, turn) => {
    const repo = await repoFor(sessionId);
    const generation = stateFor(sessionId).repoGeneration;
    // 一轮的前像一旦固定就是不可变的。重新解析仓库坐标
    // （工作目录在同一个仓库内移动、会话被重新打开、两个调用重叠）
    // 绝不能用一个更晚的状态替换它：那会把"这一轮之前"悄悄变成
    // "这一轮的一部分写入之后"，之后所有回退都会照着错误的前像执行。
    const pinned = await snapshotFor(sessionId, turn);
    if (pinned !== undefined) return pinned;
    const env = { GIT_INDEX_FILE: repo.index };
    await gitOk(sessionId, ['add', '-A', '--', '.'], { cwd: repo.root, env });
    const tree = await gitOk(sessionId, ['write-tree'], { cwd: repo.root, env });
    const sha = tree.stdout.trim();
    if (sha === '') throw new Error('GIT_WRITE_TREE_EMPTY');
    // 用全零旧值做一次 compare-and-swap：ref 已存在时 Git 会拒绝覆盖，
    // 于是并发的第二个快照只能接受先到者，而不是改掉它。
    // 固定这棵树同时也能避免 `git gc` 把它剪掉。
    const created = await runGit(sessionId, ['update-ref', refFor(sessionId, turn), sha, '0'.repeat(sha.length)], {
      cwd: repo.root,
    });
    if (created.code !== 0) {
      const winner = await snapshotFor(sessionId, turn);
      if (winner !== undefined) return winner;
      throw new Error(`GIT_update-ref_FAILED: ${firstLine(created.stderr)}`);
    }
    const state = stateFor(sessionId);
    // 如果在这期间工作目录移动了，这棵树就属于会话
    // 已经离开的那个仓库；把它缓存下来会让之后的回退
    // 拿到一个陌生对象，仿佛它是当前检出的快照。
    if (state.repoGeneration === generation) state.snapshots.set(turn, sha);
    // 滑动窗口：新的一轮落下之后，把窗口外最老的那条快照丢掉。
    // 不这样做的话，ref 会随每一轮无限增长，而 ref 固定的对象 `git gc`
    // 剪不到 —— 磁盘只涨不落。失败不影响这一轮：快照已经落盘，
    // 回收只是下一轮的事。
    //
    // 在锁内 `await` 它，而不是发完就走：这条 `update-ref -d` 和其它插件
    // Git 操作共用同一个仓库，放到锁外执行就会和下一次快照/回退的 ref
    // 查询交错。它只多一次已存在的 git 调用，失败也照旧被吞掉。
    await pruneAgedSnapshot(sessionId, turn, repo).catch(() => undefined);
    return sha;
  };

  /**
   * 为某一轮做一次工作区快照，只做一次。
   * @param {string} sessionId - 所属会话。
   * @param {number} turn - 即将运行的轮次。
   * @returns {Promise<string>} 快照树。
   */
  const ensureSnapshot = async (sessionId, turn) => {
    const state = stateFor(sessionId);
    const known = state.snapshots.get(turn);
    if (typeof known === 'string') return known;
    let pending = state.pending.get(turn);
    if (pending === undefined) {
      pending = withLock(state, () => takeSnapshot(sessionId, turn));
      state.pending.set(turn, pending);
      // 比较身份：工作目录变化会整体清空 `pending`，
      // 而过期的 promise 不能删掉其替代者所拥有的条目。
      const forget = () => {
        if (state.pending.get(turn) === pending) state.pending.delete(turn);
      };
      pending.then(forget, forget);
    }
    return await pending;
  };

  /**
   * 解析一个 ref 指向的 tree，并带回读取时的仓库代数，供缓存判断。
   * `snapshotFor` 与 `snapshotForUndo` 共用这一段解析。
   * @returns {Promise<{sha: string, generation: number}|undefined>} tree 与代数；ref 不存在时 undefined。
   */
  const resolveTreeRef = async (sessionId, ref) => {
    const repo = await repoFor(sessionId);
    const generation = stateFor(sessionId).repoGeneration;
    const result = await runGit(sessionId, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`], { cwd: repo.root });
    if (result.code !== 0) return undefined;
    const sha = result.stdout.trim();
    return sha === '' ? undefined : { sha, generation };
  };

  /**
   * 解析某一轮已固定的快照，优先使用内存缓存。
   * @returns {Promise<string|undefined>} tree-ish；该轮没有快照时为 undefined。
   */
  const snapshotFor = async (sessionId, turn) => {
    const cached = stateFor(sessionId).snapshots.get(turn);
    if (typeof cached === 'string') return cached;
    const resolved = await resolveTreeRef(sessionId, refFor(sessionId, turn));
    if (resolved === undefined) return undefined;
    const state = stateFor(sessionId);
    if (state.repoGeneration === resolved.generation) state.snapshots.set(turn, resolved.sha);
    return resolved.sha;
  };

  /**
   * 该会话拥有固定快照的每一轮。
   *
   * 截断的输出在这里必须被当成失败而不是"就这些轮"：`--list` 会少列
   * 快照、`resolveTurn` 的兜底会挑一个更早的轮，而 `lastHiddenTurn`
   * 会把隐藏范围报小 —— 模型历史已经不含那几轮，聊天里却还显示着。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<number[]>} 升序的轮次。
   */
  const snapshotTurns = async (sessionId) => {
    const repo = await repoFor(sessionId);
    // 单次有界查询：每个会话只保留最近若干轮，但**会话数**仍会随历史
    // 增长，所以列出整个 `REF_ROOT` 只能用于显式回收，不能挂在每轮的
    // 热路径上（滑动窗口只删一条，见 `pruneAgedSnapshot`）。
    const turns = new Set();
    const prefix = `${namespaceOf(sessionId)}/`;
    const result = await gitOk(sessionId, ['for-each-ref', '--format=%(refname)', prefix], { cwd: repo.root });
    for (const line of result.stdout.split(/\r?\n/)) {
      const name = line.trim();
      if (!name.startsWith(prefix)) continue;
      // 只有 `turn-<n>` 才是前像；`undo-<令牌>` 与本查询共用一个前缀，
      // 但它属于反悔点，不是任何一轮的快照。按"去掉 turn- 再 Number"
      // 解析会把 `undo-…` 读成 NaN 而漏掉正确形状之外的名字，所以这里
      // 先把形状钉死。
      const tail = name.slice(prefix.length);
      const match = /^turn-([1-9][0-9]*)$/.exec(tail);
      if (match === null) continue;
      const turn = Number(match[1]);
      if (isPositiveTurn(turn)) turns.add(turn);
    }
    return [...turns].sort((left, right) => left - right);
  };

  /** 一个 ref 前缀下的全部 ref。 */
  const refsUnder = async (sessionId, repo, pattern) => {
    const result = await gitOk(sessionId, ['for-each-ref', '--format=%(refname) %(objectname)', pattern], {
      cwd: repo.root,
    });
    return parseRefPairs(result.stdout);
  };

  /**
   * 整个 `REF_ROOT` 下的 ref，按会话命名空间分组。
   *
   * 这份清单必须完整：少读一条就等于漏回收一条，而多读一条已经不存在
   * 的 ref 会让整批 `update-ref` 删除失败。截断在 `gitOk` 里已经是异常，
   * 所以这里不会拿半份清单去删东西。
   * @param {string} sessionId - 发起查询的会话（决定在哪个仓库里跑）。
   * @param {{root: string, gitDir: string}} [repo] - 已经解析好的仓库；省略时现解析。
   * @returns {Promise<Map<string, {turns: Array<{name: string, turn: number, sha: string}>, undos: Array<{name: string, token: number, sha: string}>}>>} 分组后的 ref。
   */
  const snapshotNamespaces = async (sessionId, knownRepo) => {
    const repo = knownRepo ?? (await repoFor(sessionId));
    const head = `${REF_ROOT}/`;
    const namespaces = new Map();
    for (const { name, sha } of await refsUnder(sessionId, repo, REF_ROOT)) {
      if (!name.startsWith(head)) continue;
      const rest = name.slice(head.length);
      const slash = rest.lastIndexOf('/');
      if (slash <= 0) continue;
      const namespace = rest.slice(0, slash);
      const leaf = rest.slice(slash + 1);
      let entry = namespaces.get(namespace);
      if (entry === undefined) {
        entry = { turns: [], undos: [] };
        namespaces.set(namespace, entry);
      }
      const turn = /^turn-([1-9][0-9]*)$/.exec(leaf);
      const undo = /^undo-([1-9][0-9]*)$/.exec(leaf);
      if (turn !== null) entry.turns.push({ name, turn: Number(turn[1]), sha });
      else if (undo !== null) entry.undos.push({ name, token: Number(undo[1]), sha });
      // 形状之外的名字（更早的命名方案、手工造的 ref）不归本插件回收。
    }
    return namespaces;
  };

  /**
   * 保留窗口之外、应当被回收的 ref：最老的若干轮快照与最旧的反悔点。
   * @param {Map<string, {turns: Array<object>, undos: Array<object>}>} namespaces - 分组后的 ref。
   * @param {number} keepTurns - 每个会话保留的轮次数。
   * @param {number} keepUndos - 每个会话保留的反悔点数。
   * @returns {Array<{namespace: string, name: string, sha: string, kind: 'turn'|'undo', turn?: number, token?: number}>} 待删的 ref。
   */
  const agedSnapshotRefs = (namespaces, keepTurns, keepUndos) => {
    const aged = [];
    for (const [namespace, entry] of namespaces) {
      const turns = [...entry.turns].sort((left, right) => left.turn - right.turn);
      const undos = [...entry.undos].sort((left, right) => left.token - right.token);
      for (const item of turns.slice(0, Math.max(0, turns.length - keepTurns))) {
        aged.push({ namespace, kind: 'turn', ...item });
      }
      for (const item of undos.slice(0, Math.max(0, undos.length - keepUndos))) {
        aged.push({ namespace, kind: 'undo', ...item });
      }
    }
    return aged;
  };

  /** 一个命名空间在 ref 路径里的最后一段，也是它私有索引的文件名后缀。 */
  const componentOf = (namespace) => namespace.slice(namespace.lastIndexOf('/') + 1);

  /**
   * 把一条刚被删掉的快照 ref 从内存缓存里摘掉。
   *
   * 缓存是 `会话 id → 轮次 → tree`，而回收手里只有 ref 命名空间；命名空间
   * 是 `refPart(会话 id)` 的单向摘要，所以只能扫一遍 `states` 找到拥有它
   * 的那个会话。这个映射不能反过来缓存：`refPart` 是 16 位 sha1 前缀，
   * 两个 id 理论上可以撞到同一个命名空间 —— 那时两个会话共享快照与私有
   * 索引，把"命名空间 → 一个会话"记死反而会漏掉另一个。
   *
   * 不清理的后果不是"多占一点内存"：缓存里的 tree 一旦被删掉 ref 又跑了
   * `--prune`，`read-tree` 会以一个陌生对象的身份失败，而错误出现在离
   * 原因（另一次 `--gc`）很远的地方。
   * @param {string} namespace - `refs/dsh/revert-files/<组件>`。
   * @param {number} turn - 被删掉快照的轮次。
   * @returns {void}
   */
  const forgetPinnedSnapshot = (namespace, turn) => {
    const component = componentOf(namespace);
    for (const [sessionId, state] of states) {
      if (refPart(sessionId) === component) state.snapshots.delete(turn);
    }
  };

  /**
   * 本机上仍然存在的会话，按 ref 命名空间那一套哈希表示。
   *
   * 只有它才能回答"这条 ref 属于一个还活着的会话，还是属于一个已经被
   * 删掉的会话"。持久层缺席时返回 `undefined` —— 那种情况下回收只做窗口
   * 裁剪，绝不因为"看起来没人要"就删掉整个会话的历史。
   * @param {string} sessionId - 发起回收的会话（它自己一定算活着）。
   * @returns {Promise<Set<string>|undefined>} 活着的命名空间组件；无法枚举时为 undefined。
   */
  const liveNamespaces = async (sessionId) => {
    let persistence;
    try {
      persistence = ctx.get('sessionPersistence');
    } catch {
      return undefined;
    }
    if (persistence === undefined || typeof persistence.list !== 'function') return undefined;
    let snapshots;
    try {
      snapshots = await persistence.list();
    } catch {
      return undefined;
    }
    if (!Array.isArray(snapshots)) return undefined;
    const live = new Set([refPart(sessionId)]);
    for (const entry of snapshots) {
      const header = isRecord(entry?.header) ? entry.header : undefined;
      const id = typeof header?.id === 'string' ? header.id : undefined;
      if (id !== undefined && id !== '') live.add(refPart(id));
    }
    return live;
  };

  /**
   * 一个已经没人认领的命名空间是否**够老**，老到可以整个回收。
   *
   * 判据是它私有索引的修改时间：那份文件只在某个会话真正往这个仓库里
   * 落快照时被写过。文件不在也算老 —— 上一次回收已经把它当孤儿清掉了，
   * 而它当时就已经超过 `ORPHAN_INDEX_AGE_MS`。这条时间的意义是让"别的
   * profile 里还活着的会话""刚被删掉但用户可能想恢复备份的会话"有一天
   * 的缓冲：一整段历史被删掉之后，`git gc` 一跑就再也拿不回来了。
   * @param {{gitDir: string}} repo - 已解析的仓库。
   * @param {string} namespace - 完整的 ref 命名空间。
   * @returns {Promise<boolean>} 是否可以把它的 ref 全部回收。
   */
  const namespaceIsStale = async (repo, namespace) => {
    try {
      const info = await stat(path.join(repo.gitDir, `${INDEX_PREFIX}${componentOf(namespace)}`));
      return Date.now() - info.mtimeMs >= ORPHAN_INDEX_AGE_MS;
    } catch {
      return true;
    }
  };

  /**
   * 滑动窗口：新的一轮落下之后，丢掉窗口外最老的那一条快照。
   *
   * 只删"这一条"而不是扫全场：每轮都列一遍 `REF_ROOT` 会把快照变成一次
   * 额外的仓库扫描，而滑动窗口只需要知道最老的那条还该不该在。删不掉
   * 也不影响这一轮 —— 快照已经落盘，丢掉的只是空间。
   * @param {string} sessionId - 所属会话。
   * @param {number} turn - 刚刚落下的轮次。
   * @param {{root: string}} repo - 已解析的仓库。
   * @returns {Promise<void>} 删除完成（那条 ref 本来就不存在时同样算完成）。
   */
  const pruneAgedSnapshot = async (sessionId, turn, repo) => {
    const stale = turn - MAX_SNAPSHOT_TURNS;
    if (!isPositiveTurn(stale)) return;
    const result = await runGit(sessionId, ['update-ref', '-d', refFor(sessionId, stale)], { cwd: repo.root });
    if (result.code === 0) stateFor(sessionId).snapshots.delete(stale);
  };

  /**
   * 反悔点的滑动窗口：只留最近 `MAX_UNDO_POINTS` 个。
   *
   * 与轮次快照不同的地方在于 token 是单调时间戳而不是小整数，所以
   * "窗口外"必须从一个完整清单里挑，不能靠算一个减法。清单只查本会话
   * 自己的命名空间，粒度是一行 ref 名，代价按会话的反悔点个数走 ——
   * 那个数被这条规则本身限定在 `MAX_UNDO_POINTS` 附近。
   * @param {string} sessionId - 所属会话。
   * @param {{root: string}} repo - 已解析的仓库。
   * @returns {Promise<void>} 裁剪完成。
   */
  const pruneAgedUndos = async (sessionId, repo) => {
    const prefix = `${namespaceOf(sessionId)}/`;
    // `for-each-ref` 的 pattern 按**完整的 ref 路径分量**匹配：`…/undo-`
    // 匹配不到 `…/undo-5`（下一个字符是 `5` 而不是 `/`）。所以这里查整个
    // 命名空间，再按叶子形状自己筛。
    const refs = [];
    for (const { name, sha } of await refsUnder(sessionId, repo, namespaceOf(sessionId))) {
      const match = /^undo-([1-9][0-9]*)$/.exec(name.slice(prefix.length));
      if (match !== null) refs.push({ name, sha, token: Number(match[1]) });
    }
    if (refs.length <= MAX_UNDO_POINTS) return;
    refs.sort((left, right) => left.token - right.token);
    const cutoff = refs[refs.length - MAX_UNDO_POINTS].token;
    // 一条 `update-ref --stdin` 事务：批里只要有一条对不上旧值就整批
    // 不动，所以并发裁剪不会删掉别人正要用的那一个。
    const script = refs
      .filter(({ token }) => token < cutoff)
      .map(({ name, sha }) => `delete ${name} ${sha}`)
      .join('\n');
    if (script === '') return;
    await runGit(sessionId, ['update-ref', '--stdin'], { cwd: repo.root, stdin: `${script}\n` });
  };

  /**
   * Git 目录里已经没有人会接着用的私有索引。
   *
   * 三类文件在这里被区分开，判据不同是因为**归属的确定性**不同：
   *
   * - `.one` 与 `.lock`：只在一调用期间存在，调用结束还在就是垃圾；用
   *   `DEAD_INDEX_GRACE_MS` 的宽限，避开"另一个进程此刻正在写它"的几秒。
   * - 会话已经不在持久层里：文件永远等不到它的主人了。删掉不会丢任何
   *   东西 —— 私有索引是草稿纸，下一次快照会重新 `read-tree` 一份。
   *   所以只需要 `DEAD_INDEX_GRACE_MS` 的宽限，而不是一天。
   * - 归属不明（持久层读不出来，或者会话还活着但没有 ref）：退回旧判据
   *   —— 一天没动过、又没有任何 ref 撑着。
   *
   * 「一天」这个门槛原本对所有无主索引一视同仁，代价是**每删掉一个
   * 会话就永久留下一份索引**：删除之后没人再写它、ref 还可能挂着让它
   * 不算孤儿，于是 `.git` 里的文件数按"用过又删掉"的会话数单调增长 ——
   * 正是用户看到的那件事。
   * @param {{gitDir: string}} repo - 已解析的仓库。
   * @param {Map<string, object>} namespaces - 仍然拥有 ref 的命名空间。
   * @param {string} sessionId - 发起回收的会话。
   * @param {Set<string>|undefined} live - 本机上仍然存在的会话组件；无法枚举时为 undefined。
   * @returns {Promise<string[]>} 可删的绝对路径。
   */
  const orphanIndexFiles = async (repo, namespaces, sessionId, live) => {
    const owned = new Set();
    for (const namespace of namespaces.keys()) owned.add(componentOf(namespace));
    owned.add(refPart(sessionId));
    let entries;
    try {
      entries = await readdir(repo.gitDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const orphans = [];
    const now = Date.now();
    /** 该文件是否已经老到超过给定门槛；`stat` 失败时视为"不归我删"。 */
    const agedBy = async (absolute, limit) => {
      try {
        return now - (await stat(absolute)).mtimeMs >= limit;
      } catch {
        return false;
      }
    };
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(INDEX_PREFIX)) continue;
      const suffix = entry.name.slice(INDEX_PREFIX.length);
      const component = suffix.replace(/\.(one|lock)$/, '');
      const absolute = path.join(repo.gitDir, entry.name);
      // 临时索引与残留锁属于一次调用，不属于任何会话；超出宽限即孤儿。
      if (component !== suffix) {
        if (await agedBy(absolute, DEAD_INDEX_GRACE_MS)) orphans.push(absolute);
        continue;
      }
      if (live !== undefined && !live.has(component)) {
        if (await agedBy(absolute, DEAD_INDEX_GRACE_MS)) orphans.push(absolute);
        continue;
      }
      // 活着的会话：索引是它的草稿纸，留着。
      if (live !== undefined) continue;
      if (owned.has(component)) continue;
      if (await agedBy(absolute, ORPHAN_INDEX_AGE_MS)) orphans.push(absolute);
    }
    return orphans;
  };

  /**
   * 删掉 Git 目录里所有不再有人认领的私有索引。
   *
   * `--gc`、会话卸载与顺手清扫共用这一份判据，所以别处不必再各自
   * 拼一遍"什么算孤儿"。
   * @param {string} sessionId - 发起清扫的会话。
   * @param {{gitDir: string}} repo - 已解析的仓库。
   * @returns {Promise<number>} 删掉的文件数。
   */
  const sweepOrphanIndexes = async (sessionId, repo) => {
    let namespaces = new Map();
    try {
      namespaces = await snapshotNamespaces(sessionId, repo);
    } catch {
      // 一条 ref 都读不出来时按"没有任何 ref"处理：这是一次清扫，
      // 不是一次权威盘点。
    }
    const live = await liveNamespaces(sessionId);
    let removed = 0;
    for (const absolute of await orphanIndexFiles(repo, namespaces, sessionId, live)) {
      try {
        await rm(absolute, { force: true });
        removed += 1;
      } catch {
        // 删不掉就下次再说。
      }
    }
    return removed;
  };

  /**
   * 在一个指定的仓库里整段回收「已删除会话」留下的快照 ref。
   *
   * 判据与 `collectSnapshots` 的整段回收一致：持久层能列出会话清单、
   * 命名空间不属于任何活会话，而且它的私有索引已经过了宽限或不存在。
   * 只在调用方指定的那个仓库里动手：删除会话时它是 cwd 指向的仓库，
   * 不跨仓库清扫 —— 其他仓库的残留由它们自己的 `/revert --gc` 处理。
   *
   * 删除用一条带旧 sha 的 `update-ref --stdin` 事务，并显式跳过沙箱
   * 围栏：被删会话没有自己的沙箱策略，部署默认的 workspaceRoot 是宿主
   * 进程的 cwd，仓库 `.git` 在它之外，套上围栏会让 `update-ref` 被拒。
   * 失败时重试一次；仍然失败就把原因交给调用方，而不是静默当作清完。
   * @param {string} sessionId - 用于取沙箱/持久层的会话（删除时是载体或目标）。
   * @param {{root: string, gitDir: string}} repo - 已解析的仓库。
   * @param {string} [excludeSessionId] - 不应被当成活会话的 id（删除时就是目标自身）。
   * @returns {Promise<{removed: number, namespaces: string[], refs: number[], failed?: string}>} 删了多少条 ref、涉及哪些命名空间（`refs/dsh/revert-files/` 下的完整前缀）、各命名空间各贡献了多少条 ref、失败原因。
   */
  const sweepDeadNamespaces = async (sessionId, repo, excludeSessionId) => {
    let namespaces;
    try {
      namespaces = await snapshotNamespaces(sessionId, repo);
    } catch (error) {
      return { removed: 0, namespaces: [], refs: [], failed: errorReason(error) };
    }
    const live = await liveNamespaces(sessionId);
    if (live === undefined) return { removed: 0, namespaces: [], refs: [] };
    if (excludeSessionId !== undefined) live.delete(refPart(excludeSessionId));
    const dead = [];
    for (const [namespace, entry] of namespaces) {
      if (live.has(componentOf(namespace))) continue;
      if (!(await namespaceIsStale(repo, namespace))) continue;
      dead.push([namespace, entry]);
    }
    if (dead.length === 0) return { removed: 0, namespaces: [], refs: [] };
    const items = [];
    for (const [namespace, entry] of dead) {
      for (const item of entry.turns) items.push({ namespace, kind: 'turn', ...item });
      for (const item of entry.undos) items.push({ namespace, kind: 'undo', ...item });
    }
    if (items.length === 0) return { removed: 0, namespaces: [], refs: [] };
    const script = items.map((item) => `delete ${item.name} ${item.sha}`).join('\n');
    let result = await runGit(sessionId, ['update-ref', '--stdin'], {
      cwd: repo.root,
      stdin: `${script}\n`,
      unconfined: true,
    });
    if (result.code !== 0) {
      result = await runGit(sessionId, ['update-ref', '--stdin'], {
        cwd: repo.root,
        stdin: `${script}\n`,
        unconfined: true,
      });
    }
    if (result.code !== 0) {
      return { removed: 0, namespaces: [], refs: [], failed: firstLine(result.stderr) };
    }
    for (const item of items) {
      if (item.kind === 'turn') forgetPinnedSnapshot(item.namespace, item.turn);
    }
    // 同一趟把孤儿私有索引收掉：已经没人认领的命名空间不该再留索引。
    await sweepOrphanIndexes(sessionId, repo).catch(() => undefined);
    // 命名空间以 `REF_ROOT/` 下的完整前缀返回（与 `namespaceOf` 同形），
    // 调用方可以直接和目标命名空间比较；`refs` 按命名空间给出条数，目标
    // 自身的贡献可以精确扣除，不会混进"其他会话"的计数。
    return {
      removed: items.length,
      namespaces: dead.map(([namespace]) => `${REF_ROOT}/${namespace}`),
      refs: dead.map(([, entry]) => entry.turns.length + entry.undos.length),
    };
  };

  /**
   * 顺手清扫：把本前缀下已经没人认领的私有索引删掉。
   *
   * 正常路径本来就会删掉自己那份临时索引（`restorePaths` 的 `finally`），
   * 但进程被杀、调用被超时中止、或者会话被删掉之后再也不会被打开时，
   * 那些文件会留在 Git 目录里。`--gc` 能清，可没人会为了"目录里多了
   * 几十个空索引"去手跑一次回收 —— 于是它们就一直在那儿，用户看到的是
   * "`.git` 里堆了一堆 `dsh-revert-files.index.*`"。
   *
   * 所以每 `INDEX_SWEEP_INTERVAL_MS` 一次，在某次快照或恢复结束时顺手
   * 扫一遍；判据与 `--gc` 共用一份（见 `orphanIndexFiles`），其中**已经
   * 不存在的会话**不必等一天 —— 会话都没了，它的索引只剩占位作用。
   * 失败一律吞掉 —— 清垃圾失败不该让一次成功的回退变成失败。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @returns {Promise<number>} 删掉的文件数。
   */
  const sweepStaleIndexes = async (sessionId, repo) => {
    const state = stateFor(sessionId);
    const now = Date.now();
    if (now - state.lastSweep < INDEX_SWEEP_INTERVAL_MS) return 0;
    state.lastSweep = now;
    return await sweepOrphanIndexes(sessionId, repo);
  };

  /**
   * 预览里按会话列出的回收明细。
   * @param {Array<object>} aged - 待删的 ref。
   * @returns {string[]} 每个会话一行。
   */
  const describeAgedNamespaces = (aged) => {
    const counts = new Map();
    for (const item of aged) {
      const entry = counts.get(item.namespace) ?? { turns: 0, undos: 0 };
      if (item.kind === 'turn') entry.turns += 1;
      else entry.undos += 1;
      counts.set(item.namespace, entry);
    }
    const entries = [...counts.entries()];
    const lines = [];
    for (const [namespace, entry] of entries.slice(0, MAX_LISTED_TURNS)) {
      const parts = [];
      if (entry.turns > 0) parts.push(`${entry.turns} 轮快照`);
      if (entry.undos > 0) parts.push(`${entry.undos} 个反悔点`);
      lines.push(`  ${namespace.slice(`${REF_ROOT}/`.length)}：${parts.join('、')}`);
    }
    if (entries.length > MAX_LISTED_TURNS) {
      lines.push(`  …另有 ${entries.length - MAX_LISTED_TURNS} 个会话也有过期快照。`);
    }
    return lines;
  };

  /**
   * 回收过期快照 ref、孤儿私有索引，并可选地让 Git 真正释放对象。
   *
   * 删除与腾空间是两步：`update-ref -d` 只让对象变成不可达，字节仍然躺
   * 在对象库里；`git gc --prune=now` 才把它们从磁盘上拿掉。所以删完
   * 之后的报告不能说"已经腾出空间"。
   * @param {string} sessionId - 发起回收的会话。
   * @param {{keepTurns: number, keepUndos: number, plan: boolean, prune: boolean}} options - 保留窗口与模式。
   * @returns {Promise<{kind: string, text: string}>} 报告。
   */
  const collectSnapshots = async (sessionId, options) => {
    const repo = await repoFor(sessionId);
    const namespaces = await snapshotNamespaces(sessionId);
    // 按 ref 名去重：一个已被删除的会话，它的每一条 ref 都会先被窗口裁
    // 一遍、再被整段收一遍，两条路径碰到同一条时只应删一次。
    const pending = new Map();
    for (const item of agedSnapshotRefs(namespaces, options.keepTurns, options.keepUndos)) {
      pending.set(item.name, item);
    }
    // 会话被删掉之后，它留下的快照再也没有人能回退 —— 会话日志已经不在
    // 了，`/revert --turn N` 连对话都找不到。这类命名空间整段回收，否则
    // 仓库里的 ref 会随着"用过又删掉"的会话数量无限增长，而那正是用户
    // 看到的"文件越来越多"。
    const live = await liveNamespaces(sessionId);
    const sweptNamespaces = [];
    if (live !== undefined) {
      for (const [namespace, entry] of namespaces) {
        if (live.has(componentOf(namespace))) continue;
        if (!(await namespaceIsStale(repo, namespace))) continue;
        sweptNamespaces.push(namespace);
        for (const item of entry.turns) pending.set(item.name, { namespace, kind: 'turn', ...item, dead: true });
        for (const item of entry.undos) pending.set(item.name, { namespace, kind: 'undo', ...item, dead: true });
      }
    }
    const sortKey = (item) =>
      `${item.namespace}\u0000${item.kind === 'turn' ? '0' : '1'}\u0000${String(
        item.kind === 'turn' ? item.turn : item.token,
      ).padStart(16, '0')}`;
    const aged = [...pending.values()].sort((left, right) => sortKey(left).localeCompare(sortKey(right)));
    // 被整段回收的命名空间不再"持有 ref"，于是它的私有索引在同一趟里就
    // 变成孤儿并被清掉 —— 不用等到下一次回收。
    for (const namespace of sweptNamespaces) namespaces.delete(namespace);
    const orphans = await orphanIndexFiles(repo, namespaces, sessionId, live);

    if (options.plan) {
      const lines = [`回收预览（未改动任何 ref 或文件；仓库 ${repo.root}）：`];
      if (aged.length === 0 && orphans.length === 0) {
        lines.push('  没有可回收的东西：所有会话都在保留窗口之内，也没有已删除会话的残留。');
      } else {
        lines.push(`  ${aged.length} 条可回收的 ref（${countKind(aged, 'turn')} 轮快照 / ${countKind(aged, 'undo')} 个反悔点）`);
        lines.push(...describeAgedNamespaces(aged));
        if (sweptNamespaces.length > 0) {
          lines.push(`  其中 ${sweptNamespaces.length} 个会话已经不存在，它们的快照整段回收。`);
        }
        if (orphans.length > 0) {
          lines.push(`  ${orphans.length} 个孤儿私有索引：`);
          for (const absolute of orphans.slice(0, MAX_LISTED_FILES)) lines.push(`  ${absolute}`);
          if (orphans.length > MAX_LISTED_FILES) lines.push(`  …另有 ${orphans.length - MAX_LISTED_FILES} 个未列出。`);
        }
      }
      if (live === undefined) {
        lines.push('  宿主没有提供会话清单，这次只看保留窗口，不会整段回收任何会话的快照。');
      }
      lines.push(`保留策略：每个会话最近 ${options.keepTurns} 轮快照、${options.keepUndos} 个反悔点。`);
      return { kind: 'success', text: lines.join('\n') };
    }

    let deletedTurns = 0;
    let deletedUndos = 0;
    let removedIndexes = 0;
    if (aged.length > 0) {
      // 一条 `update-ref --stdin` 覆盖全部删除：每条 `delete` 都带上读到
      // 的旧 sha，于是"这条 ref 已经不是我读到的那一个"会让整批失败，
      // 而不是删掉别人的快照。事务的原子性正好是想要的语义。
      const script = aged.map((item) => `delete ${item.name} ${item.sha}`).join('\n');
      try {
        await gitOk(sessionId, ['update-ref', '--stdin'], { cwd: repo.root, stdin: `${script}\n` });
      } catch (error) {
        return { kind: 'error', text: `回收失败，没有删除任何 ref：${errorReason(error)}。` };
      }
      for (const item of aged) {
        if (item.kind === 'turn') {
          deletedTurns += 1;
          // 内存缓存必须跟着走：留着它，`--turn` 之外的地方还会把一条
          // 已经被删掉的树当成快照，而只要有人跑一次 `git gc`，那棵树
          // 就不在了 —— 报错会出现在离原因很远的地方。
          //
          // 被删掉的 ref 不只属于调用方：`--gc` 会裁掉**每一个**会话的
          // 过期快照，所以每个被裁到的会话都要清，而不只是发命令的这一个。
          // 只清自己那份的话，别的活会话在一个 `--prune` 之后仍然把
          // 一棵已不可达的 tree 当成可用快照。
          forgetPinnedSnapshot(item.namespace, item.turn);
        } else {
          deletedUndos += 1;
        }
      }
    }
    for (const absolute of orphans) {
      try {
        await rm(absolute, { force: true });
        removedIndexes += 1;
      } catch {
        // 孤儿索引只有几百字节，删不掉不值得让整次回收失败。
      }
    }

    const removed = deletedTurns + deletedUndos;
    const lines = [];
    if (removed === 0 && removedIndexes === 0) {
      lines.push(
        `没有可回收的快照：每个会话都在保留窗口之内（${options.keepTurns} 轮快照 / ${options.keepUndos} 个反悔点）。`,
      );
    } else {
      lines.push(
        `已回收 ${deletedTurns} 条过期快照 ref、${deletedUndos} 个过期反悔点、${removedIndexes} 个孤儿私有索引（仓库 ${repo.root}）。`,
      );
      if (sweptNamespaces.length > 0) {
        lines.push(
          `  其中 ${sweptNamespaces.length} 个会话已经不存在，它们的快照被整段回收：${sweptNamespaces
            .slice(0, MAX_LISTED_TURNS)
            .map((namespace) => componentOf(namespace))
            .join('、')}${sweptNamespaces.length > MAX_LISTED_TURNS ? ' 等' : ''}。`,
        );
      }
    }
    if (removed > 0) lines.push('  这些 ref 固定的对象要等 Git 回收之后才真正从磁盘消失。');
    if (options.prune && removed > 0) {
      try {
        await gitOk(sessionId, ['gc', '--prune=now', '--quiet'], { cwd: repo.root });
        lines.push('  已运行 git gc --prune=now，对象库随之收缩。');
      } catch (error) {
        lines.push(`  git gc 没能完成：${errorReason(error)}；ref 已经删掉了，稍后自己跑一次 git gc --prune=now 也一样。`);
      }
    } else if (removed > 0) {
      lines.push('  想立刻腾出空间：/revert --gc --prune（会代跑一次 git gc --prune=now）。');
    }
    return { kind: 'success', text: lines.join('\n') };
  };

  /**
   * 把当前工作区固定成一个反悔点，并顺手把超出窗口的旧反悔点丢掉。
   *
   * 反悔点与轮次快照是同一类东西：一条 `undo-<令牌>` ref 会把一整棵
   * 工作区 tree 钉在对象库里，`git gc` 剪不到它。只落不删的话，
   * "每会话最多 5 个反悔点"就只是一句文档 —— 每点一次撤回就多一棵树，
   * 长到一个长期会话把对象库撑成它本来不该有的样子。所以裁剪发生在
   * **落点**上，和滑动窗口同一个思路：O(1)，不把 `for-each-ref` 挂到
   * 热路径之外的地方（这里本来就要写一条 ref，多读一份自己的 ref 清单
   * 相对于整棵树的写入可以忽略）。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @returns {Promise<number|undefined>} 反悔令牌；空树时为 undefined。
   */
  const pinUndo = async (sessionId, repo) => {
    const tree = await gitOk(sessionId, ['write-tree'], { cwd: repo.root, env: { GIT_INDEX_FILE: repo.index } });
    const sha = tree.stdout.trim();
    if (sha === '') return undefined;
    const state = stateFor(sessionId);
    // 单调递增，避免同一毫秒内的两次回退共用一个令牌。
    const token = Math.max(Date.now(), state.lastUndo + 1);
    state.lastUndo = token;
    await gitOk(sessionId, ['update-ref', undoRefFor(sessionId, token), sha], { cwd: repo.root });
    // 裁剪失败不影响这次反悔点：它已经落盘，丢掉的只是空间。
    await pruneAgedUndos(sessionId, repo).catch(() => undefined);
    return token;
  };

  /** 解析某个反悔令牌对应的 tree。 */
  const snapshotForUndo = async (sessionId, token) => {
    const resolved = await resolveTreeRef(sessionId, undoRefFor(sessionId, token));
    return resolved?.sha;
  };

  return { ensureSnapshot, snapshotFor, snapshotTurns, refsUnder, sweepOrphanIndexes, sweepDeadNamespaces, sweepStaleIndexes, collectSnapshots, pinUndo, snapshotForUndo };
}
