/**
 * revert-files 插件的宿主半边 —— 基于 Git 的快照。
 *
 * 追踪工作委托给工作副本自身的 Git 仓库。在
 * 每一个 Agent 轮次开始时，插件把整个工作区快照进
 * 一个 tree 对象，使用仓库 Git 目录下的私有索引，因此
 * 用户真实的索引、HEAD 和分支永远不会被碰。该快照由
 * `refs/dsh/revert-files/<session>/turn-<n>` 固定住，所以 `git gc` 无法
 * 剪掉它 —— 正因如此，ref 是**有限窗口**（每会话最近 200 轮），新的一轮
 * 落下时会丢掉窗口外最老的那条，`/revert --gc` 则扫全场并清掉孤儿私有
 * 索引。恢复就是对那棵树执行 `git read-tree --reset -u`：工作区
 * 精确回到该轮开始前持有的那些字节，包括那一轮
 * 删除的文件，而那一轮新建的文件会被删除。
 *
 * 由于快照取自工作区而不是取自此
 * 插件自身的写入意图，由 shell 命令造成的改动也被覆盖。
 * 被 Git 忽略的路径在两个方向上都在快照之外：它们
 * 在恢复时既不会被捕获，也不会被删除。
 *
 * 整轮回退还会把对话本身一起滚回。日志是
 * 仅追加的，所以对话不会被删除：一次空的 `user/message`
 * 替换会遮蔽从该轮第一条消息到
 * 表层末尾的每个表层节点，从而把那一轮及其之后的一切从
 * 模型历史中移除。`user/message` 是会话唯一
 * 允许的表层替换，前提是没有打开的轮次 —— `system/message` 和 `developer/message` 必须
 * 与已打开的轮次和步匹配 —— 而回退总是在会话
 * 空闲时运行。空内容不会为模型产生任何文本，而随附的聊天界面
 * 只渲染追加来源的节点，所以该检查点对两者都不可见。
 * 该替换在消息来源中携带被隐藏的轮次范围，
 * 浏览器半边正是据此知道要隐藏哪些记录行。
 *
 * 一次操作，三个调用方：用户消息行的回退控件和
 * 变更审查标签页的按文件控件都通过
 * 命令注册表到达 `executeRequest`，而 `revert_files` 工具调用同一套规划器和
 * 恢复器，只是直接调用。
 */

import crypto from 'node:crypto';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/** 本插件缺失就无法工作的服务。 */
export const inject = ['fs', 'tools', 'commands'];

const TOOL_NAME = 'revert_files';
const COMMAND_NAME = 'revert';
const DELETE_COMMAND_NAME = 'delete-session';
/** 存放每个会话轮次一个固定快照的 ref 命名空间。 */
const REF_ROOT = 'refs/dsh/revert-files';

/**
 * 每个子命令之前的参数：不做索引刷新写入、不挂钩子，也不启用
 * 文件系统监视器，因此快照不会被仓库本地的
 * 配置扰动。
 */
const GIT_PREFIX = ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/**
 * 清除继承来的仓库、配置、pathspec 与对象选择器，并禁用提示和缺失
 * 对象的惰性抓取。可选的索引写入已通过共享前缀里的
 * `--no-optional-locks` 关闭。调用方自己的 `GIT_INDEX_FILE` 覆盖在此
 * 展开之后应用。
 *
 * 这份名单不是"把见过的都列上"，而是按**能改变哪件事**分组，因为
 * DSH 的子进程基座只过滤敏感名与 `DSH_*`，其余环境变量原样继承：
 *
 * - 仓库身份（`GIT_DIR`/`GIT_WORK_TREE`/…）：会让我们 snapshot 与
 *   restore 的不是用户以为的那个仓库。
 * - 配置来源（`GIT_CONFIG*`）：`GIT_CONFIG_GLOBAL` 指向的文件里只要有
 *   一个 `filter.*.smudge`，`checkout-index`/`read-tree -u` 就会执行
 *   任意命令 —— 这是实打实的命令注入面，不只是"结果可能不对"。
 * - pathspec 语义（`GIT_*PATHSPECS`）：`checkout-index` 自己不做 glob，
 *   真正的危险在 `ls-files`：继承的 `GIT_GLOB_PATHSPECS` 与插件显式
 *   设置的 `GIT_LITERAL_PATHSPECS` 同时存在时，Git 直接以
 *   `fatal: global 'literal' pathspec setting is incompatible with all
 *   other global pathspec settings` 失败，单文件回退从此不可用。
 * - 对象/属性来源（`GIT_OBJECT_DIRECTORY`/`GIT_ATTR_SOURCE`/…）：会让
 *   快照里的字节与用户工作区里的不是同一份。
 *
 * `GIT_EXEC_PATH` 也一并清掉：虽然内建子命令不走它，但任何经 fork/exec
 * 的辅助程序会，没有理由把这份控制权留在外部。
 *
 * 注意"清掉"与"中和"是两件事：清掉的是**继承来的**那一份，而仓库自己
 * 的 `.git/config`、`.git/info/attributes`、`core.attributesFile` 都不
 * 经过环境变量。filter 的执行面因此还有一半留在仓库本地，由
 * `filterNeutralizers()` 逐个把驱动入口置空来关掉，见下。
 */
const GIT_ENV = {
  ...Object.fromEntries(
    [
      // 仓库身份
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_NAMESPACE',
      'GIT_DISCOVERY_ACROSS_FILESYSTEM',
      'GIT_CEILING_DIRECTORIES',
      'GIT_PREFIX',
      // 配置来源
      'GIT_CONFIG',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
      'GIT_CONFIG_NOSYSTEM',
      // pathspec 语义
      'GIT_LITERAL_PATHSPECS',
      'GIT_GLOB_PATHSPECS',
      'GIT_NOGLOB_PATHSPECS',
      'GIT_ICASE_PATHSPECS',
      // 对象、属性与历史改写
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_ATTR_SOURCE',
      'GIT_SHALLOW_FILE',
      'GIT_GRAFT_FILE',
      'GIT_REPLACE_REF_BASE',
      'GIT_NO_REPLACE_OBJECTS',
      'GIT_REFERENCE_BACKEND',
      // 外部程序
      'GIT_EXEC_PATH',
      'GIT_EXTERNAL_DIFF',
      // 输出格式
      'GIT_DIFF_OPTS',
      'GIT_PRINT_SHA',
    ].map((key) => [key, undefined]),
  ),
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
  // 属性来自一棵空树 —— 谁也没有属性 —— 于是 `.gitattributes`、
  // `.git/info/attributes` 与 `core.attributesFile` 里挂的 `filter.*`
  // 一个都不会被认领，`read-tree -u` / `checkout-index` 也就不再执行
  // 它们。Git 容忍这个对象不存在（sha1 对象格式下它是那个固定值；
  // sha256 仓库里同样被容忍），所以不需要先生成它。它同时关掉真实用户
  // 所依赖的 `filter=lfs`：那种仓库本来就不在本插件的保证范围内
  // （见 README），而"任意命令执行"不是可接受的代价。
  GIT_ATTR_SOURCE: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  // 环境固定为 C，路径与诊断的字节形状才可预测。
  LC_ALL: 'C',
};

/**
 * 一次 Git 调用里还要额外带上的配置覆盖：让仓库自己的
 * `.git/config` 里那些 `filter.*` 驱动不起作用。
 *
 * `GIT_ATTR_SOURCE` 挡住的是"属性从哪来"，但 `.git/config` 里的驱动
 * 定义本身仍然在，而 `filter.<name>.required` 为真时 Git 会因为驱动
 * 被中和而直接失败（不是静默跳过）。所以真正动手之前要先问一遍这个
 * 仓库声明了哪些 filter，再把每一个的 `smudge`/`clean`/`process` 置空、
 * `required` 置假 —— 两条一起做才既不执行、也不把一次回退变成
 * `smudge filter failed`。
 *
 * 清单按仓库缓存：它只在仓库的配置变化时才变，而一次回退要跑十几次
 * git；不过缓存必须随 `working-directory/change` 一起丢掉，因为那是
 * 另一个仓库的清单。
 * @type {Map<string, Promise<string[]>>}
 */
const FILTER_CACHE = new Map();

/** 单次 Git 调用保留的最大 stdout/stderr。 */
const MAX_OUTPUT_BYTES = 8 << 20;
/** 单次 Git 调用的墙钟时间上限。 */
const GIT_TIMEOUT_MS = 120_000;
/** 一次 `/revert --list` 所描述的轮次数。 */
const MAX_LISTED_TURNS = 30;
/** 一份报告或预览在汇总其余内容之前列出的改动路径数。 */
const MAX_LISTED_FILES = 20;
/** 一次回滚最多可隐藏的轮次数，作为与浏览器半边共享的失控保护。 */
const MAX_HIDDEN_TURNS = 1000;
/**
 * 每个会话保留的最近轮次快照数。
 *
 * 快照 ref 只增不删的话，一个长期使用的会话会随每一轮长出一条 ref，
 * 而 ref 会把它的 tree/blob 固定在对象库里 —— `git gc` 剪不到，磁盘
 * 只涨不落。所以快照是有限窗口：新的一轮落下时顺手丢掉窗口之外最老的
 * 那一条。窗口比"会用到"的深度宽得多，代价只是更早的轮次不再可回退。
 */
const MAX_SNAPSHOT_TURNS = 200;
/** 每个会话保留的反悔点数。反悔只在刚回退完之后有用，留几个就够了。 */
const MAX_UNDO_POINTS = 5;
/** 私有索引在 Git 目录里的文件名前缀：`<gitDir>/dsh-revert-files.index.<会话>`。 */
const INDEX_PREFIX = 'dsh-revert-files.index.';
/**
 * 一份私有索引在多久没被动过之后才算孤儿。
 *
 * 没有 ref 不一定意味着它是垃圾：一次正在进行的快照会先建索引、后落 ref，
 * 而别的会话可能正在同一个仓库里跑。所以刚创建的文件一律放过。
 */
const ORPHAN_INDEX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * 两次顺手清扫之间至少隔多久。
 *
 * 清扫本身按 `ORPHAN_INDEX_AGE_MS` 判"算不算垃圾"，两个门槛是同一个：
 * 只有一天没被动过、又没有 ref 撑腰的索引才会被删。这个间隔只是限流 ——
 * 每次动过工作区的请求都扫一遍 Git 目录没有必要。
 */
const INDEX_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 一个正的、安全整数的轮次。
 *
 * 轮次判定在好几处出现：会话事件、命令解析、快照解析。它们问的是
 * 同一个问题，所以答案也该只有一份。
 * @param {unknown} value - 候选轮次。
 * @returns {boolean} 它是大于 0 的安全整数时为 true。
 */
const isPositiveTurn = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * 一份清单里某一类条目的数量：预览要分别说"多少轮快照"和"多少个反悔点"。
 * @param {Array<{kind: string}>} items - 条目。
 * @param {'turn'|'undo'} kind - 要数的种类。
 * @returns {number} 数量。
 */
const countKind = (items, kind) => items.filter((item) => item.kind === kind).length;

/** @param {unknown} error @returns {string} */
const errorCode = (error) => {
  if (isRecord(error)) {
    const code = error.code;
    if (typeof code === 'string' && code !== '') return code;
    const message = error.message;
    if (typeof message === 'string' && message !== '') return message;
  }
  if (typeof error === 'string' && error !== '') return error;
  return 'failed';
};

/** @param {string} text @returns {string} */
const firstLine = (text) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? 'no diagnostic';

/**
 * 会话 id 的一个 ref/文件组件：可读的截断前缀加上
 * 整个 id 的摘要。这个摘要很重要 —— 把非 ref 字符清理掉会
 * 把不同的 id（`a/b` 和 `a_b`）映射到同一个命名空间，这会让两个
 * 会话共享同一个快照命名空间和同一个私有索引文件。
 *
 * 可读部分必须始终是一个合法的 ref 组件：Git 拒绝含 `..` 的名字，
 * 所以 `..` 连写会被折成一个下划线。少了这一步，一个含有 `..` 的
 * 会话 id 会让 `update-ref` 每次都失败 —— 那个会话的所有轮次都拿不到
 * 快照，只留下一行警告。
 */
const refPart = (value) => {
  const id = String(value);
  const readable = id
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.-]+/, '')
    .slice(0, 24)
    .replace(/\.+$/, '');
  const digest = crypto.createHash('sha1').update(id).digest('hex').slice(0, 16);
  return `${readable === '' ? 'session' : readable}-${digest}`;
};

/**
 * 把一个会话 id 编码成 JSONL 持久化后端据以推导其会话目录的
 * 单个路径段：`.` 和 `..` 单独处理，
 * 其余所有不在 `[A-Za-z0-9._-]` 内的代码单元 —— 包括 `~` —— 都会变成
 * `~XXXX`。对于本身还不是安全路径段的 id，插件需要同一种拼写
 * 才能认出存储自己的产物目录，而不是
 * 把那个会话当成完全没有产物。
 * @param {unknown} value - 会话 id。
 * @returns {string} 编码后的路径段。
 */
const encodeSegment = (value) => {
  const raw = String(value);
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    const character = String.fromCharCode(code);
    out += character !== '~' && /^[A-Za-z0-9._-]$/.test(character) ? character : `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
};

export function apply(ctx) {
  /**
   * @typedef {object} SessionState
   * @property {number} turn 在会话事件中见过的最新轮次。
   * @property {Promise<unknown>} lock 串行化该会话的每一次 Git 接触。
   * @property {Promise<object>|undefined} repoPromise 解析出的仓库坐标。
   * @property {string|undefined} repoCwd `repoPromise` 所针对的工作目录。
   * @property {number} repoGeneration 每当那些坐标被丢弃时递增。
   * @property {Map<number, string>} snapshots 内存中的轮次到快照树映射。
   * @property {Map<number, Promise<string>>} pending 每个轮次进行中的快照。
   * @property {Map<number, number>} turnStarts 轮次到其 `turn/start` 事件 seq 的映射。
   * @property {boolean} running 当前是否有轮次正在进行。
   * @property {number} runningTurn 正在进行的那一轮；0 表示没有。
   * @property {Set<number>} warnedTurns 已经上报过快照失败的轮次。
   * @property {number} lastUndo 最近一次分配的 `undo-<n>` 令牌，单调递增。
   * @property {number} lastSweep 上一次顺手清扫残留私有索引的时刻（毫秒）；0 表示还没扫过。
   */

  /** @type {Map<string, SessionState>} */
  const states = new Map();

  /** @param {string} sessionId @returns {SessionState} */
  const stateFor = (sessionId) => {
    let state = states.get(sessionId);
    if (state === undefined) {
      state = {
        turn: 0,
        lock: Promise.resolve(),
        repoPromise: undefined,
        repoCwd: undefined,
        repoGeneration: 0,
        snapshots: new Map(),
        pending: new Map(),
        turnStarts: new Map(),
        running: false,
        runningTurn: 0,
        warnedTurns: new Set(),
        lastUndo: 0,
        lastSweep: 0,
      };
      states.set(sessionId, state);
    }
    return state;
  };

  /**
   * 在已经排入该会话队列的每一次 Git 接触之后运行 `task`。
   * @param {SessionState} state - 每个会话的簿记状态。
   * @param {() => Promise<any>} task - 触碰 Git 的工作。
   * @returns {Promise<any>} 任务自身的结果。
   */
  const withLock = (state, task) => {
    const run = state.lock.then(task, task);
    state.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const sessionIdOf = (actor) => {
    const direct = isRecord(actor) ? actor.agent?.id ?? actor.sessionId : undefined;
    if (typeof direct === 'string' && direct !== '') return direct;
    const initiator = ctx.get('agents')?.currentInitiator?.();
    return typeof initiator?.id === 'string' && initiator.id !== '' ? initiator.id : undefined;
  };

  const cwdOf = (sessionId) => {
    const session = ctx.get('sessions')?.get(sessionId);
    if (session === undefined) return undefined;
    const workingDirectory = ctx.get('workingDirectory');
    try {
      const current = workingDirectory?.get(session);
      if (typeof current === 'string') return current;
    } catch {
      // 回落到 header 的创建目录。
    }
    return session.header?.cwd;
  };

  /**
   * 强制模式的另一个文件系统后端用来围栏一次写入的策略。
   * @param {string} sessionId - 该操作所属的会话。
   * @returns {any} 解析出的单次调用策略；没有该服务时为 undefined。
   */
  const policyFor = (sessionId) => {
    const sandboxPolicy = ctx.get('sandboxPolicy');
    if (sandboxPolicy === undefined) return undefined;
    try {
      const session = ctx.get('sessions')?.get(sessionId);
      return session === undefined ? sandboxPolicy.resolve() : sandboxPolicy.resolve({ session });
    } catch {
      return undefined;
    }
  };

  // ---------------------------------------------------------------------------
  // Git
  // ---------------------------------------------------------------------------

  /** 解析出的 `git` 路径，在本插件实例的整个生命周期内保留。 */
  let gitPath;
  /**
   * 只解析 `git` 一次：该接缝会扫描 PATH 并 stat 每个候选，对于
   * 一次回退要做的十几次调用来说纯属额外开销。
   * @param {any} subprocess - subprocess 服务。
   * @param {AbortSignal} signal - 只取消第一次解析。
   * @returns {Promise<string>} 可执行文件路径。
   */
  const gitExecutable = async (subprocess, signal) => {
    gitPath ??= await subprocess.resolveExecutable('git', undefined, signal);
    return gitPath;
  };

  /**
   * 这个仓库声明了哪些 filter 驱动。
   *
   * 清空 `GIT_CONFIG_GLOBAL` 只挡住继承来的配置来源，仓库自己的
   * `.git/config` 不受它管：一个 `filter.<名>.smudge` 在那里照样会在
   * `read-tree -u` / `checkout-index` 时被执行。所以先把名字问出来，
   * 再逐个中和。`GIT_ATTR_SOURCE` 挡住属性来源、这里挡住驱动定义，
   * 两条一起做才既不执行、也不因为驱动被中和而失败。
   *
   * 失败返回空数组：问不到名字时宁可让 `GIT_ATTR_SOURCE` 一个人挡着，
   * 也不能让一次回退因为"配置读取失败"而整个不可用。
   * @param {string} sessionId - 所属会话（决定用哪份沙箱策略）。
   * @param {string} cwd - 要在其中提问的工作目录。
   * @returns {Promise<string[]>} filter 名，升序、去重。
   */
  const filterNamesIn = async (sessionId, cwd) => {
    // `raw` 跳过中和层：这份清单本身就是为了算出中和层，递归下去只会
    // 死锁。查询是只读的，不带中和覆盖是安全的。
    const query = {
      cwd,
      raw: true,
      env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    };
    const result = await runGit(sessionId, ['config', '--get-regexp', '^filter\\..*\\.(smudge|clean|process)$'], query);
    // 一条都没有时 `git config` 以 1 退出，那既不奇怪也不是失败。
    if (result.code !== 0 && result.stdout.trim() === '') return [];
    const names = new Set();
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^filter\.(.+)\.(?:smudge|clean|process)(?:\s|$)/.exec(line.trim());
      if (match !== null && match[1] !== '') names.add(match[1]);
    }
    return [...names].sort();
  };

  /**
   * 某个工作目录所在仓库的 filter 清单，按工作目录缓存 —— 一次回退要跑
   * 十几次 git，而这份清单只在仓库配置变化时才变。
   *
   * 缓存键只能用**调用方传进来的 cwd**，不能用解析出的仓库坐标：解析
   * 仓库本身要走 `runGit`，而 `runGit` 又需要这份清单 —— 那样第一轮
   * 就会互相等待。用 cwd 就没有这个环，代价只是同一个仓库的两个子目录
   * 各存一份名字（几十个字节）。
   * @param {string} sessionId - 所属会话。
   * @param {string|undefined} cwd - 这次调用的工作目录。
   * @returns {Promise<string[]>} filter 名。
   */
  const cachedFilterNames = (sessionId, cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return Promise.resolve([]);
    const cached = FILTER_CACHE.get(cwd);
    if (cached !== undefined) return cached;
    const pending = filterNamesIn(sessionId, cwd).catch(() => []);
    FILTER_CACHE.set(cwd, pending);
    return pending;
  };

  /**
   * 中和仓库本地 filter 的 `-c` 覆盖。每个名字三条：把三个入口置空，
   * 并把 `required` 置假 —— 只置空入口的话，声明了 `required` 的仓库会
   * 在恢复时以 `fatal: … smudge filter failed` 失败，而不是安静跳过。
   * @param {string} sessionId - 所属会话。
   * @param {string|undefined} cwd - 这次调用的工作目录；没有它就不问。
   * @returns {Promise<string[]>} 追加到 argv 的全局选项。
   */
  const filterNeutralizers = async (sessionId, cwd) => {
    const names = await cachedFilterNames(sessionId, cwd);
    if (names.length === 0) return [];
    const options = [];
    for (const name of names) {
      for (const key of ['smudge', 'clean', 'process']) options.push('-c', `filter.${name}.${key}=`);
      options.push('-c', `filter.${name}.required=false`);
    }
    return options;
  };

  /**
   * 通过 subprocess 接缝运行一条 Git 命令，并像文件工具那样
   * 受会话沙箱策略的限制。
   *
   * 每条命令都比其他一切多带两样东西：中和 filter 的 `-c` 覆盖，和
   * 指向空树的 `GIT_ATTR_SOURCE`。两者合起来才能让仓库本地那份
   * `filter.*` 既不被执行、也不因为被中和而让 Git 报
   * `smudge filter failed`。
   * @param {string} sessionId - 所属会话，用于沙箱策略。
   * @param {string[]} args - 共享前缀之后的参数。
   * @param {{cwd?: string, env?: Record<string, string|undefined>, stdin?: string, raw?: boolean}} [options] -
   *   工作目录、环境、要写进子进程 stdin 的字节，以及是否跳过 filter 中和
   *   （只有"去问这份清单"本身才该跳过）。
   * @returns {Promise<{code: number|null, stdout: string, stderr: string, truncated: boolean}>} 退出情况与收集到的输出；
   *   `truncated` 为 true 时 stdout/stderr 只是保留的尾部，不是完整输出。
   */
  const runGit = async (sessionId, args, options = {}) => {
    const subprocess = ctx.get('subprocess');
    if (subprocess === undefined) throw new Error('SUBPROCESS_SERVICE_MISSING');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GIT_TIMEOUT_MS);
    try {
      const executable = await gitExecutable(subprocess, controller.signal);
      // 配置覆盖要在 `--no-optional-locks` 那一段**之后**、子命令之前：
      // `-c` 是 git 全局选项，夹在子命令后面会被当成路径。
      const command = [
        executable,
        ...GIT_PREFIX,
        ...(options.raw === true ? [] : await filterNeutralizers(sessionId, options.cwd)),
        ...args,
      ];
      let argv = command;
      const sandbox = ctx.get('sandbox');
      const policy = policyFor(sessionId);
      if (sandbox !== undefined && isRecord(policy) && policy.mode !== undefined && policy.mode !== 'danger-full-access') {
        const confined = await sandbox.confine(command, policy, controller.signal);
        if (Array.isArray(confined?.argv)) argv = confined.argv;
      }
      const child = subprocess.spawn({
        argv,
        cwd: options.cwd,
        env: { ...GIT_ENV, ...(options.env ?? {}) },
        signal: controller.signal,
        graceMs: 5_000,
        stdio: {
          // 批量删除 ref 走 `update-ref --stdin`：一次事务覆盖全部删除，
          // 批里只要有一条对不上旧值就整批不动，而不是删掉一半。
          stdin: typeof options.stdin === 'string' ? { data: options.stdin } : 'ignore',
          stdout: { maxBytes: MAX_OUTPUT_BYTES },
          stderr: { maxBytes: MAX_OUTPUT_BYTES },
        },
      });
      try {
        const outcome = await child.done;
        const out = child.collected?.stdout?.readFrom(0);
        const err = child.collected?.stderr?.readFrom(0);
        const code = typeof outcome?.exitCode === 'number' ? outcome.exitCode : null;
        return {
          code,
          stdout: out?.text ?? '',
          stderr: err?.text ?? '',
          // 输出超过 `MAX_OUTPUT_BYTES` 时 `readFrom` 只交回**保留的尾部**：
          // 头部已经滑出窗口，任何按行/NUL 解析这份文本的调用方都会从
          // 一个片段开始读。把它标出来，让"必须完整"的调用方拒绝作答，
          // 而不是把半份清单当成整份。
          truncated: out?.lossy === true || err?.lossy === true,
        };
      } finally {
        try {
          child.terminate();
        } catch {
          // 该范围已经是空的。
        }
        try {
          await child.waitForExit();
        } catch {
          // provider 无法证明的静止状态不能掩盖结果。
        }
      }
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * 一条 Git 失败是否是"索引锁被别人占着"。
   *
   * 本插件的私有索引与临时索引只有它自己用，所以这里出现的锁
   * 几乎总是自己上一次调用被超时杀掉后留下的残留物：`git` 在
   * 持有 `<index>.lock` 时被终止，锁文件就留在 Git 目录里，之后
   * 每一次 `add`/`read-tree` 都以 128 失败。不清掉它，那个会话的
   * 快照与单文件回退会一直坏到进程退出 —— 而用户只看到一条警告。
   * @param {{code: number|null, stderr: string}} result - 失败的结果。
   * @param {Record<string, string|undefined>} env - 该次调用使用的覆盖环境。
   * @returns {string|undefined} 要删除的锁文件路径；不是锁冲突时为 undefined。
   */
  const staleIndexLockOf = (result, env) => {
    if (result.code === 0) return undefined;
    // Git 的措辞：`Unable to create '<path>.lock': File exists.`
    const match = /Unable to create '(.+?)': File exists/.exec(result.stderr);
    if (match === null) return undefined;
    const locked = match[1];
    // 只清理本插件自己的私有/临时索引锁，绝不碰用户真实索引的锁。
    const ours = Object.values(env).filter((value) => typeof value === 'string' && value !== '');
    if (!ours.some((index) => locked === `${index}.lock`)) return undefined;
    return locked;
  };

  /**
   * 删除本插件自己留下的残留索引锁。
   *
   * 直接用 Node 的 `rm` 而不是 `ctx.fs.deleteFile`：这把锁在本插件自己的
   * Git 目录里，清理它不该经过工作区沙箱策略 —— 一个因为沙箱而清不掉
   * 的锁，会让这个会话的 Git 一直坏到进程退出。
   * @param {string} locked - 要删除的锁文件绝对路径。
   * @returns {Promise<boolean>} 删除成功时为 true。
   */
  const clearStaleIndexLock = async (locked) => {
    try {
      await rm(locked, { force: true });
      return true;
    } catch {
      return false;
    }
  };

  /**
   * 运行一条必须成功的 Git 命令。撞上自己留下的残留索引锁时清掉它
   * 再重试一次：那把锁不可能是别人持有的（私有索引只有本插件用）。
   * @param {string} sessionId - 所属会话。
   * @param {string[]} args - 共享前缀之后的参数。
   * @param {{cwd?: string, env?: Record<string, string|undefined>}} [options] - 工作目录与环境覆盖。
   * @returns {Promise<{code: number|null, stdout: string, stderr: string, truncated: boolean}>} 成功的结果。
   */
  const gitOk = async (sessionId, args, options = {}) => {
    let result = await runGit(sessionId, args, options);
    if (result.code !== 0) {
      const locked = staleIndexLockOf(result, options.env ?? {});
      if (locked !== undefined && (await clearStaleIndexLock(locked))) {
        result = await runGit(sessionId, args, options);
      }
    }
    if (result.code !== 0) {
      // 稀疏检出的拒绝理由散在 stderr 的第二、三行，而 `firstLine` 只取
      // 首行（"The following paths … matched paths that exist"），调用方
      // 无从判断。这里补一个稳定的代码，让上层能把它翻译成人话。
      const code = /outside of your sparse-checkout definition/i.test(result.stderr) ? 'SPARSE_PATHSPEC_REFUSED: ' : '';
      throw new Error(`GIT_${args[0] ?? 'command'}_FAILED: ${code}${firstLine(result.stderr)}`);
    }
    // 成功退出也可能被截断：`write-tree` 的 sha 或 `rev-parse` 的路径
    // 只要缺一个字节，下游就会拿一个错的值继续跑。宁可失败，也不要
    // 让一份不完整输出冒充完整输出。
    if (result.truncated === true) throw new Error(`GIT_${args[0] ?? 'command'}_OUTPUT_TRUNCATED`);
    return result;
  };

  /** 解析出该会话工作目录所在的检出。 */
  const discoverRepoAt = async (sessionId, cwd) => {
    if (typeof cwd !== 'string' || cwd === '') throw new Error('NO_WORKING_DIRECTORY');
    const top = await runGit(sessionId, ['rev-parse', '--show-toplevel'], { cwd });
    if (top.code !== 0) throw new Error(`NOT_A_GIT_REPOSITORY: ${firstLine(top.stderr)}`);
    const root = top.stdout.trim();
    if (root === '') throw new Error('NOT_A_GIT_REPOSITORY');
    const dir = await runGit(sessionId, ['rev-parse', '--absolute-git-dir'], { cwd: root });
    if (dir.code !== 0) throw new Error(`NOT_A_GIT_REPOSITORY: ${firstLine(dir.stderr)}`);
    const gitDir = dir.stdout.trim();
    if (gitDir === '') throw new Error('NOT_A_GIT_REPOSITORY');
    return {
      root,
      gitDir,
      // 稀疏检出时 `git add -A` 只看得到 cone 里的路径，于是快照就只是
      // 工作区的一个子集。回退到这样一棵树并不会丢失 cone 外的文件
      // （`read-tree --reset -u` 不动它们），但报告不能说"已恢复到该轮
      // 开始前"—— 那等于替一份不完整的快照作保。而且 cone 外的路径一旦
      // 有改动，`add -A` 会直接以 128 失败，快照、预览与回退全部不可用。
      sparse: (await runGit(sessionId, ['config', '--bool', 'core.sparseCheckout'], { cwd: root })).stdout.trim() === 'true',
      // Git 目录内的私有索引：用户自己的索引、HEAD
      // 和分支永远不会被读写。
      index: path.join(gitDir, `${INDEX_PREFIX}${refPart(sessionId)}`),
    };
  };

  /**
   * 解析会话自己的工作目录所在的仓库。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<object>} 已解析的仓库。
   */
  const discoverRepo = async (sessionId) => await discoverRepoAt(sessionId, cwdOf(sessionId));

  /**
   * 丢弃某个会话所有以仓库为作用域的缓存。会话的工作
   * 目录可能在会话中途改变 —— `working_directory` 是一个面向模型的
   * 工具 —— 而解析出的根、已固定的树以及进行中的
   * 快照都属于它刚刚离开的那个仓库。在新仓库里恢复来自
   * 旧仓库的树，要么会因陌生对象而失败，要么更糟，
   * 会重写错误的检出。
   * @param {SessionState} state - 每个会话的簿记状态。
   * @returns {void}
   */
  const forgetRepoState = (state) => {
    state.repoGeneration += 1;
    // filter 清单也是按工作目录缓存的：会话离开这个检出以后，那份清单
    // 讲的是另一个仓库的配置。
    if (state.repoCwd !== undefined) FILTER_CACHE.delete(state.repoCwd);
    state.repoPromise = undefined;
    state.repoCwd = undefined;
    state.snapshots.clear();
    state.pending.clear();
  };

  /**
   * 某个会话的仓库坐标，每个工作目录解析一次，
   * 一旦该目录移动就重新解析。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<{root: string, gitDir: string, index: string}>} 解析出的仓库。
   */
  const repoFor = (sessionId) => {
    const state = stateFor(sessionId);
    const cwd = cwdOf(sessionId);
    if (state.repoPromise !== undefined && state.repoCwd !== cwd) forgetRepoState(state);
    if (state.repoPromise === undefined) {
      state.repoCwd = cwd;
      state.repoPromise = discoverRepo(sessionId).catch((error) => {
        // 等工作区存在或成为仓库之后，之后的尝试可能会成功。
        state.repoPromise = undefined;
        throw error;
      });
    }
    return state.repoPromise;
  };

  /** @returns {string} 一个会话在 `REF_ROOT` 下的命名空间。 */
  const namespaceOf = (sessionId) => `${REF_ROOT}/${refPart(sessionId)}`;

  /** @returns {string} 某一轮已固定的快照 ref。 */
  const refFor = (sessionId, turn) => `${namespaceOf(sessionId)}/turn-${turn}`;

  /**
   * 回退前落下的反悔点。它与 `turn-…` 分开命名，因此绝不会被
   * `ensureSnapshot` 当成某一轮的前像，也不会挡住下一轮自己的快照。
   * @returns {string} 某个反悔令牌对应的 ref。
   */
  const undoRefFor = (sessionId, token) => `${namespaceOf(sessionId)}/undo-${token}`;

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
    void pruneAgedSnapshot(sessionId, turn, repo).catch(() => undefined);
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
   * 解析某一轮已固定的快照，优先使用内存缓存。
   * @returns {Promise<string|undefined>} tree-ish；该轮没有快照时为 undefined。
   */
  const snapshotFor = async (sessionId, turn) => {
    const cached = stateFor(sessionId).snapshots.get(turn);
    if (typeof cached === 'string') return cached;
    const repo = await repoFor(sessionId);
    const generation = stateFor(sessionId).repoGeneration;
    const result = await runGit(sessionId, ['rev-parse', '--verify', '--quiet', `${refFor(sessionId, turn)}^{tree}`], {
      cwd: repo.root,
    });
    if (result.code === 0) {
      const sha = result.stdout.trim();
      if (sha !== '') {
        const state = stateFor(sessionId);
        if (state.repoGeneration === generation) state.snapshots.set(turn, sha);
        return sha;
      }
    }
    return undefined;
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

  /**
   * `git for-each-ref --format=%(refname) %(objectname)` 的一行一条。
   * 形状不对的行整条丢掉：回收要的是"能精确核对旧值的 ref"，读错一行的
   * 后果是删错东西。
   * @param {string} stdout - 命令输出。
   * @returns {Array<{name: string, sha: string}>} 解析后的 ref。
   */
  const parseRefPairs = (stdout) => {
    const pairs = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const space = trimmed.indexOf(' ');
      if (space <= 0) continue;
      const name = trimmed.slice(0, space);
      const sha = trimmed.slice(space + 1).trim();
      if (sha === '') continue;
      pairs.push({ name, sha });
    }
    return pairs;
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
   * @returns {Promise<Map<string, {turns: Array<{name: string, turn: number, sha: string}>, undos: Array<{name: string, token: number, sha: string}>}>>} 分组后的 ref。
   */
  const snapshotNamespaces = async (sessionId) => {
    const repo = await repoFor(sessionId);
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
   * Git 目录里已经没有任何快照指向的私有索引。
   *
   * 一个会话的 ref 全都没了以后，它的私有索引只是垃圾 —— 下一次快照会
   * 重建一份。但"没有 ref"也可能是**正在进行的**快照（先建索引、后落
   * ref），所以只有超过 `ORPHAN_INDEX_AGE_MS` 没被动过的文件才算孤儿：
   * 删掉一份正在使用的索引会让那次 `git add` 失败。
   * @param {{gitDir: string}} repo - 已解析的仓库。
   * @param {Map<string, object>} namespaces - 仍然拥有 ref 的命名空间。
   * @param {string} sessionId - 发起回收的会话。
   * @returns {Promise<string[]>} 可删的绝对路径。
   */
  const orphanIndexFiles = async (repo, namespaces, sessionId) => {
    const live = new Set();
    for (const namespace of namespaces.keys()) live.add(namespace.slice(namespace.lastIndexOf('/') + 1));
    live.add(refPart(sessionId));
    let entries;
    try {
      entries = await readdir(repo.gitDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const orphans = [];
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(INDEX_PREFIX)) continue;
      const component = entry.name.slice(INDEX_PREFIX.length).replace(/\.(one|lock)$/, '');
      if (live.has(component)) {
        // 有 ref 的会话索引不是孤儿，但它的临时索引 `<私有索引>.one` 与
        // 残留锁 `<私有索引>.lock` 一定是：两者都只在一次调用期间存在，
        // 调用结束还没删就是垃圾。留着它们，"私有索引"从每会话一份变成
        // 每会话三份。
        if (component !== entry.name.slice(INDEX_PREFIX.length)) {
          const leftover = path.join(repo.gitDir, entry.name);
          try {
            if (now - (await stat(leftover)).mtimeMs >= ORPHAN_INDEX_AGE_MS) orphans.push(leftover);
          } catch {
            // 刚好被别人删掉了。
          }
        }
        continue;
      }
      const absolute = path.join(repo.gitDir, entry.name);
      try {
        if (now - (await stat(absolute)).mtimeMs < ORPHAN_INDEX_AGE_MS) continue;
      } catch {
        continue;
      }
      orphans.push(absolute);
    }
    return orphans;
  };

  /**
   * 顺手清扫：把本前缀下无人认领、且一天没动过的私有索引删掉。
   *
   * 正常路径本来就会删掉自己那份临时索引（`restorePaths` 的 `finally`），
   * 但进程被杀、调用被超时中止、或者会话再也不会被重新打开时，那些文件
   * 会留在 Git 目录里。`--gc` 能清，可没人会为了"目录里多了几十个
   * 空索引"去手跑一次回收 —— 于是它们就一直在那儿，用户看到的是
   * "`.git` 里堆了一堆 `dsh-revert-files.index.*`"。
   *
   * 所以每 `INDEX_SWEEP_INTERVAL_MS` 一次，在某次快照或恢复结束时顺手
   * 扫一遍：判据与 `--gc` 完全一致（没有 ref 且一天没动过），不做任何
   * 增量猜测。失败一律吞掉 —— 清垃圾失败不该让一次成功的回退变成失败。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @returns {Promise<number>} 删掉的文件数。
   */
  const sweepStaleIndexes = async (sessionId, repo) => {
    const state = stateFor(sessionId);
    const now = Date.now();
    if (now - state.lastSweep < INDEX_SWEEP_INTERVAL_MS) return 0;
    state.lastSweep = now;
    let namespaces;
    try {
      namespaces = await snapshotNamespaces(sessionId);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const absolute of await orphanIndexFiles(repo, namespaces, sessionId)) {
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
    const orphans = await orphanIndexFiles(repo, namespaces, sessionId);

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
        return { kind: 'error', text: `回收失败，没有删除任何 ref：${errorCode(error)}。` };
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
        lines.push(`  git gc 没能完成：${errorCode(error)}；ref 已经删掉了，稍后自己跑一次 git gc --prune=now 也一样。`);
      }
    } else if (removed > 0) {
      lines.push('  想立刻腾出空间：/revert --gc --prune（会代跑一次 git gc --prune=now）。');
    }
    return { kind: 'success', text: lines.join('\n') };
  };

  /** 让私有索引与工作区保持同步。 */
  const refreshIndex = async (sessionId, repo) => {
    await gitOk(sessionId, ['add', '-A', '--', '.'], { cwd: repo.root, env: { GIT_INDEX_FILE: repo.index } });
  };

  /**
   * 解析 `git diff --name-status -z` 的输出。重命名与复制记录带
   * **两个**路径（`R100\0old\0new\0`），其余状态只带一个 —— 记录长度
   * 必须跟着状态走，按固定二元组配对会把之后每一条记录都读错。
   * @param {string} stdout - NUL 分隔的输出。
   * @returns {Array<{status: string, path: string, from?: string}>} 解析后的记录。
   */
  const parseNameStatus = (stdout) => {
    const fields = stdout.split('\u0000');
    const entries = [];
    let index = 0;
    while (index < fields.length) {
      const status = fields[index];
      if (status === '') {
        index += 1;
        continue;
      }
      const letter = status.charAt(0);
      if (letter === 'R' || letter === 'C') {
        const from = fields[index + 1];
        const to = fields[index + 2];
        if (from === undefined || to === undefined || from === '' || to === '') break;
        entries.push({ status: letter, path: to, from });
        index += 3;
      } else {
        const file = fields[index + 1];
        if (file === undefined || file === '') break;
        entries.push({ status: letter, path: file });
        index += 2;
      }
    }
    return entries;
  };

  /**
   * 按 Git 自己的分类，哪些工作区路径与某个快照不同。
   * `A` 标记快照中没有的路径（恢复会删除它）；`M` 和
   * `D` 标记恢复会从快照写回的路径。
   *
   * 重命名检测在这里被明确关掉：一次重命名对回退来说是"旧路径写回、
   * 新路径删除"，用户必须在确认卡片上看到这两条，而不是一条被压扁的
   * `R`（它既不是"修改"，也没说明新路径会被删掉）。
   * @param {boolean} [refresh] - 是否先刷新私有索引。
   * @returns {Promise<Array<{status: string, path: string}>>} 改动路径。
   */
  const changedPaths = async (sessionId, repo, tree, refresh = true) => {
    const env = { GIT_INDEX_FILE: repo.index };
    // 私有索引已刷新到工作区，所以 `--cached` 也能看到
    // 未跟踪的新建文件，而工作区 diff 会漏掉它们。
    if (refresh) await refreshIndex(sessionId, repo);
    const result = await gitOk(sessionId, ['diff', '--cached', '--no-renames', '--name-status', '-z', tree], {
      cwd: repo.root,
      env,
    });
    return parseNameStatus(result.stdout);
  };

  /**
   * 当前工作区里，`relPath` 是不是由某个更早的路径重命名而来。
   * 只有 `relPath` 不在快照里时才需要问这个问题，此时它被当作
   * "新增，将删除"是错的：那一轮的语义是"把旧路径挪到这里"。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @param {string} tree - 该轮的快照树。
   * @param {string} relPath - 仓库相对路径。
   * @returns {Promise<string|undefined>} 重命名来源，没有时为 undefined。
   */
  const renameSourceOf = async (sessionId, repo, tree, relPath) => {
    const env = { GIT_INDEX_FILE: repo.index };
    // 私有索引可能还停在快照那一刻，那样 diff 里根本不会有这次重命名。
    await refreshIndex(sessionId, repo);
    const result = await runGit(sessionId, ['diff', '--cached', '-M', '--name-status', '-z', tree], {
      cwd: repo.root,
      env,
    });
    if (result.code !== 0) return undefined;
    for (const entry of parseNameStatus(result.stdout)) {
      if (entry.status === 'R' && entry.path === relPath) return entry.from;
    }
    return undefined;
  };

  /**
   * 回退会连带删掉哪些被 Git 忽略的文件。
   *
   * README 与工具说明承诺"Git 忽略的路径在恢复时不会被删除"，这条在
   * 通常情形下成立 —— 忽略文件根本不进私有索引，`read-tree --reset -u`
   * 看不见它们。但当某个被跟踪的**文件**在这一轮被换成了同名**目录**
   * （典型形态就是构建产物目录：`dist` 从文件变成 `dist/…`），恢复要把
   * 它写回成文件，就必须先清掉那个目录，于是目录里被忽略的内容一起没了
   * —— 那些字节既不在快照里，也无处可恢复。
   *
   * 这里只做**报告**，不改变恢复行为：那些文件确实挡在恢复目标的位置上。
   * 让用户在确认卡片上看见它们，比悄悄删掉要好。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @param {Array<{status: string, path: string}>} changed - 已算出的改动路径。
   * @returns {Promise<string[]>} 会被连带删除的忽略文件，已排序。
   */
  const ignoredCasualtiesOf = async (sessionId, repo, changed) => {
    // 只有"恢复要把某个路径写回成文件"的那些路径才可能连带删东西：
    // 它们在快照里，而工作区里同名的位置已经不是文件。
    const restoring = changed.filter((item) => item.status === 'M' || item.status === 'D');
    if (restoring.length === 0) return [];
    const casualties = [];
    for (const item of restoring) {
      // 该路径在工作区里是目录时，忽略文件才可能藏在它下面。
      let isDirectory = false;
      try {
        isDirectory = (await stat(path.resolve(repo.root, item.path))).isDirectory();
      } catch {
        continue;
      }
      if (!isDirectory) continue;
      const listed = await runGit(
        sessionId,
        ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', item.path],
        { cwd: repo.root, env: { GIT_LITERAL_PATHSPECS: '1' } },
      );
      if (listed.code !== 0) continue;
      // 被截断的输出只是保留的尾部：用它拼出来的清单会漏掉前面的文件，
      // 而这份清单唯一的用途就是"点名会被永久删除的东西"。宁可抛给
      // `casualtiesFor` 记一条警告，也不要把半份清单当成整份 ——
      // 少列一个文件，用户就会在确认卡片上少看见一笔无法恢复的代价。
      if (listed.truncated === true) throw new Error('GIT_ls-files_OUTPUT_TRUNCATED');
      for (const entry of listed.stdout.split('\u0000')) {
        if (entry !== '') casualties.push(entry);
      }
    }
    return [...new Set(casualties)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  };

  /**
   * 上面那份连带删除清单，查不到时必须留痕。
   *
   * 这个函数的唯一职责就是"点名会被一并删除、且无法恢复的文件"，而
   * 预览卡片正是用户唯一能看见这笔代价的地方。把它的失败吞成空数组，
   * 等于"查不到就说没有"—— 报告会安静地少掉那段警告，读起来与"确实
   * 没有文件会被连带删除"完全一样。函数内部已经逐项容忍单条
   * `ls-files` 失败（`continue`），所以能走到这里的是一次真异常，
   * 不该被当成"没有"。
   *
   * 所以返回值分两栏：`paths` 是查到的文件，`complete` 说明这份清单
   * 是否完整。查询失败或输出被截断时 `complete` 为 false —— 报告据此
   * 说"没能查全"，而不是声称"没有"。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @param {Array<{status: string, path: string}>} changed - 已算出的改动路径。
   * @returns {Promise<{paths: string[], complete: boolean}>} 连带删除清单与它是否完整。
   */
  const casualtiesFor = async (sessionId, repo, changed) => {
    try {
      return { paths: await ignoredCasualtiesOf(sessionId, repo, changed), complete: true };
    } catch (error) {
      ctx.logger?.warn?.(`revert-files: ignored-file casualties could not be listed: ${errorCode(error)}`);
      return { paths: [], complete: false };
    }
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
    const repo = await repoFor(sessionId);
    const result = await runGit(sessionId, ['rev-parse', '--verify', '--quiet', `${undoRefFor(sessionId, token)}^{tree}`], {
      cwd: repo.root,
    });
    if (result.code !== 0) return undefined;
    const sha = result.stdout.trim();
    return sha === '' ? undefined : sha;
  };

  /**
   * 把整个工作区恢复到一棵 tree，并在动工作区之前先把
   * "现在"固定成反悔点 —— 那才是这次回退真正覆盖掉的状态。
   * @param {string} sessionId - 所属会话。
   * @param {string} tree - 目标 tree。
   * @returns {Promise<{changed: object[], repo: object, undo: number|undefined, casualties: {paths: string[], complete: boolean}}>} 结果。
   */
  const restoreTree = async (sessionId, tree) => {
    const repo = await repoFor(sessionId);
    // 这次调用会刷新私有索引；随后 write-tree 就得到当前工作区的树。
    const changed = await changedPaths(sessionId, repo, tree);
    // 必须在 read-tree 之前问：之后工作区就已经被改写，目录也没了。
    const casualties = await casualtiesFor(sessionId, repo, changed);
    // 反悔点是尽力而为的：它失败绝不能挡下回退本身。
    const undo = await pinUndo(sessionId, repo).catch(() => undefined);
    const env = { GIT_INDEX_FILE: repo.index };
    // 把刷新后的索引与快照做双向合并：该轮触碰过的每个路径
    // 都会被写回，而该轮新建的路径会被删除。
    await gitOk(sessionId, ['read-tree', '--reset', '-u', tree], { cwd: repo.root, env });
    return { changed, repo, undo, casualties };
  };

  /**
   * 只从某一棵快照树恢复指定的工作区路径。
   *
   * 它与 `restoreTree` 是同一件事的两种粒度，所以代价也必须一样地
   * 披露出来：恢复一个被跟踪的**文件**到它原来的位置时，若那里现在是
   * 一个同名**目录**，`checkout-index` 会先把目录清掉 —— 目录里被 Git
   * 忽略的内容一并消失。这条整轮回退会在预览里点名，单文件回退不点名
   * 就等于"点一下就静默丢字节"，而它恰恰是用户最容易随手点的那个按钮。
   * 同理，它也在动手之前落一个反悔点：粒度越细，越需要一个回头的路。
   * @param {string} sessionId - 所属会话。
   * @param {string} tree - 持有改动前字节的快照树。
   * @param {Array<{relPath: string, displayPath: string, present?: boolean, remove: () => Promise<void>}>} items -
   *   解析出的目标。`present` 是调用方已经问过的"该路径在快照树里吗"的答案；
   *   给出时不再重复探测。
   * @returns {Promise<{reverted: object[], skipped: object[], repo: object, undo: number|undefined, casualties: {paths: string[], complete: boolean}}>} 每个路径的结果，以及这次操作留下的反悔点与被连带删除的忽略文件。
   */
  const restorePaths = async (sessionId, tree, items) => {
    const repo = await repoFor(sessionId);
    const scratch = { GIT_INDEX_FILE: `${repo.index}.one` };
    // 先把"某个路径在快照里吗"全部问完：连带删除清单只关心那些会从
    // 快照写回成文件的路径，而删掉的路径（快照里没有）不会碰目录。
    const targets = [];
    for (const item of items) {
      const present =
        typeof item.present === 'boolean'
          ? item.present
          : (await runGit(sessionId, ['cat-file', '-e', `${tree}:${item.relPath}`], { cwd: repo.root })).code === 0;
      targets.push({ ...item, present });
    }
    // 必须在 `checkout-index` 之前问：之后目录就没了，清单必然为空。
    const casualties = await casualtiesFor(
      sessionId,
      repo,
      targets.filter((item) => item.present).map((item) => ({ status: 'M', path: item.relPath })),
    );
    // 反悔点说的是"这次操作之前"。私有索引可能还停在上一轮快照那一刻，
    // 所以先与工作区同步一次 —— 用一份过期的索引 `write-tree`，固定下来
    // 的"现在"根本不是现在。
    await refreshIndex(sessionId, repo);
    // 反悔点是尽力而为的：它失败绝不能挡下回退本身。
    const undo = await pinUndo(sessionId, repo).catch(() => undefined);
    const reverted = [];
    const skipped = [];
    try {
      await gitOk(sessionId, ['read-tree', tree], { cwd: repo.root, env: scratch });
      for (const item of targets) {
        try {
          if (item.present) {
            // 二进制安全：blob 直接写入文件，绝不经过文本。
            await gitOk(sessionId, ['checkout-index', '-f', '--', item.relPath], { cwd: repo.root, env: scratch });
            reverted.push({ path: item.displayPath, action: 'restored' });
          } else {
            await item.remove();
            reverted.push({ path: item.displayPath, action: 'deleted' });
          }
        } catch (error) {
          skipped.push({ path: item.displayPath, reason: errorCode(error) });
        }
      }
    } finally {
      // 临时索引只服务这一次恢复。留着它就是 Git 目录里一份没人会再用、
      // 也没人会清的文件 —— 每个会话一份，逐次累积。
      for (const leftover of [scratch.GIT_INDEX_FILE, `${scratch.GIT_INDEX_FILE}.lock`]) {
        await rm(leftover, { force: true }).catch(() => undefined);
      }
    }
    return { reverted, skipped, repo, undo, casualties };
  };

  // ---------------------------------------------------------------------------
  // 对话回滚
  // ---------------------------------------------------------------------------

  /** 标记一个对话回滚检查点的消息来源 kind。 */
  const CONVERSATION_SOURCE_KIND = 'revert-files';

  /**
   * 某一轮的 `turn/start` seq：本进程看到过该轮时取自实时事件流，
   * 否则取自重新打开的会话自己的日志。
   * @param {string} sessionId - 所属会话。
   * @param {any} session - 实时会话。
   * @param {number} turn - 要定位的轮次。
   * @returns {number|undefined} 边界 seq；未知时为 undefined。
   */
  const turnStartSeq = (sessionId, session, turn) => {
    const tracked = stateFor(sessionId).turnStarts.get(turn);
    if (typeof tracked === 'number') return tracked;
    if (typeof session.snapshotEvents !== 'function') return undefined;
    try {
      for (const event of session.snapshotEvents()) {
        if (event?.type === 'turn/start' && event?.data?.turn === turn && typeof event?.seq === 'number') return event.seq;
      }
    } catch {
      // 日志不可读会使该轮无法解析；由调用方报告。
    }
    return undefined;
  };

  /**
   * 读取会话日志中的一个事件，不需要异步读取器。
   * @param {any} session - 实时会话。
   * @param {number} seq - 该事件在日志中的位置。
   * @returns {any} 该事件；日志无法读取时为 undefined。
   */
  const eventAtSeq = (session, seq) => {
    try {
      if (typeof session.eventAt === 'function') return session.eventAt(seq);
    } catch {
      // 回落到快照读取器。
    }
    try {
      // 按 seq 匹配：`snapshotEvents()` 目前恰好返回整个日志，
      // 但它的下标是位置，不是序列号。
      if (typeof session.snapshotEvents === 'function') {
        const events = session.snapshotEvents();
        return Array.isArray(events) ? events.find((candidate) => candidate?.seq === seq) : undefined;
      }
    } catch {
      // 日志不可读时，调用方会报告为没有变化。
    }
    return undefined;
  };

  /**
   * 落下一个对话回滚检查点的事件类型。在没有打开的轮次时，表层
   * 替换只能是 `user/message`：当前的
   * 会话格式要求每个 `system/message`、`developer/message` 和
   * `assistant/attempt` 都与已打开的轮次和步匹配，而回退是在
   * 会话空闲时运行的。消息体本身就是检查点，所以是它的
   * source —— 而不是 `data.message.source` —— 携带被隐藏的轮次范围。
   */
  const CONVERSATION_EVENT_TYPE = 'user/message';

  /**
   * 某个表层替换的回滚来源；对任何其他事件为 undefined。
   * 旧版 `developer/message` 检查点仍会被识别，因此更早版本
   * 写出的日志仍然会隐藏它的记录行。
   * @param {any} event - 一个已加载的会话事件。
   * @returns {Record<string, unknown>|undefined} 携带 `from`/`to` 的来源。
   */
  const checkpointSource = (event) => {
    if (!isRecord(event?.surfaceOp) || event.surfaceOp.op !== 'replace') return undefined;
    const source = event.type === CONVERSATION_EVENT_TYPE ? event.data?.source : event.data?.message?.source;
    if (!isRecord(source) || source.kind !== CONVERSATION_SOURCE_KIND) return undefined;
    return source;
  };

  /** 某个表层节点是否是覆盖 `turn` 的回滚检查点。 */
  const coversTurn = (event, turn) => {
    const source = checkpointSource(event);
    if (source === undefined) return false;
    return Number.isSafeInteger(source.from) && Number.isSafeInteger(source.to) && source.from <= turn && turn <= source.to;
  };

  /**
   * 日志里是否还有一轮没结束。
   *
   * `state.running` 只由本进程看到的实时 `turn/start` 置位，所以插件在
   * 轮次进行中被加载（HMR，或 agent resume 之后再 `apply()`）时，它以为
   * 会话是空闲的 —— 于是表层的 `busy` 守卫形同虚设，替换会写在一条
   * 活着的循环脚下。日志是唯一的权威：最后一条 `turn/start` 之后如果
   * 没有与之配对的 `turn/end`，那一轮就还在跑。
   * @param {any} session - 实时会话。
   * @returns {boolean} 仍有一轮未结束时为 true。
   */
  const logHasOpenTurn = (session) => {
    if (typeof session?.snapshotEvents !== 'function') return false;
    let events;
    try {
      events = session.snapshotEvents();
    } catch {
      // 读不到日志时不做断言：谎报"忙"会挡住合理的回退。
      return false;
    }
    if (!Array.isArray(events)) return false;
    let open = 0;
    for (const event of events) {
      if (event?.type === 'turn/start') open += 1;
      else if (event?.type === 'turn/end') open -= 1;
    }
    return open > 0;
  };

  /**
   * 隐藏范围的最后一个轮次。
   *
   * 遮蔽的是从 `turn` 到表层末尾的整段，所以上界必须是"对话实际推进到
   * 了哪里"，而不是"哪一轮成功地落下了快照"。用后者会让中间几轮快照
   * 失败（竞态、稀疏检出的拒绝、残留锁）之后的回退低估范围：模型历史
   * 已经不含那几轮，聊天里却还显示着 —— 与上限截断的方向正好相反。
   * @param {string} sessionId - 所属会话。
   * @param {any} session - 实时会话。
   * @param {number} turn - 起算轮次。
   * @returns {Promise<number>} 被隐藏的最后一个轮次。
   */
  const lastHiddenTurn = async (sessionId, session, turn) => {
    const state = stateFor(sessionId);
    let latest = Math.max(turn, state.turn);
    // 日志里出现过的最大轮次：它不是"快照存在"，而是"这一轮真的跑过"。
    try {
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
      for (const event of Array.isArray(events) ? events : []) {
        const value = event?.data?.turn;
        if (isPositiveTurn(value) && value > latest) latest = value;
      }
    } catch {
      // 日志不可读时退回已知的轮次。
    }
    // 已固定的快照是对话推进到哪里的持久记录；会话重新打开后
    // `state.turn` 是 0，这份记录是唯一还剩的线索。
    for (const pinned of await snapshotTurns(sessionId).catch(() => [])) {
      if (pinned > latest) latest = pinned;
    }
    return Math.min(latest, turn + MAX_HIDDEN_TURNS - 1);
  };

  /**
   * 把对话本身滚回，而不只是文件。日志是
   * 仅追加的，所以这里追加一次空的 `user/message` 替换，
   * 它会遮蔽从 `turn` 开始到表层末尾的每个表层节点：
   * 模型不再看到那一轮及其之后的任何内容，而
   * 记录仍保留其持久来源材料。在没有打开轮次时，只有 `user/message` 可以
   * 替换一段表层，而回退正是在这种状态下运行；
   * 它的空内容不携带任何文本，provider 适配器会丢掉
   * 空节点。该替换的
   * 消息来源为浏览器半边携带被隐藏的轮次范围。
   * @see CONVERSATION_EVENT_TYPE
   * @param {string} sessionId - 所属会话。
   * @param {number} turn - 要隐藏的第一个轮次。
   * @returns {Promise<object>} 发生了什么，供报告使用。
   */
  const revertConversation = async (sessionId, turn) => {
    const session = ctx.get('sessions')?.get(sessionId);
    if (session === undefined || typeof session.append !== 'function') return { kind: 'unavailable' };
    const state = stateFor(sessionId);
    // 实时事件与日志取或：前者在插件晚加载时是空的，后者才是权威。
    if (state.running || logHasOpenTurn(session)) return { kind: 'busy' };
    const nodes = Array.isArray(session.surface?.nodes) ? [...session.surface.nodes] : [];
    if (nodes.length === 0) return { kind: 'empty' };
    // 表层的尾部是本插件自己更早的检查点，它
    // 已经移除了这一轮：第二次替换只会再遮蔽它一次。
    if (coversTurn(eventAtSeq(session, nodes[nodes.length - 1]), turn)) return { kind: 'already' };
    const boundary = turnStartSeq(sessionId, session, turn);
    if (boundary === undefined) return { kind: 'unknown' };
    let startIndex = nodes.findIndex((seq) => seq >= boundary);
    // 边界处及其之后没有幸存的表层节点：更早的一次回退
    // 已经遮蔽了这一轮。
    if (startIndex === -1) return { kind: 'already' };
    // 只有当节点 0 确实承载系统提示词时才保护它：
    // 该格式只允许对那个节点做 `system/message` 替换，而一轮自己的
    // 内容从不需要它。任何其他节点 0 都属于这一轮（其 seq
    // 在边界处或之后），必须和其余节点一起被遮蔽。
    if (startIndex === 0 && eventAtSeq(session, nodes[0])?.type === 'system/message') {
      // 对节点 0 的替换本身必须是对那个节点的 `system/message`，
      // 那样什么也隐藏不了：没有别的节点时，
      // 表层上已经没有该轮的内容可供遮蔽。
      if (nodes.length === 1) return { kind: 'already' };
      startIndex = 1;
    }
    const shadowed = nodes.slice(startIndex);
    // 浏览器半边需要最后一个被隐藏的轮次来隐藏同样的记录行；
    // 它取自对话实际推进到的位置，而不是"哪一轮有快照"。
    const to = await lastHiddenTurn(sessionId, session, turn);
    try {
      session.append(
        CONVERSATION_EVENT_TYPE,
        {
          // 用户消息本身就是消息体：id、role、content 和 source 位于
          // 顶层，而不是 `message` 之下。
          id: `revert-files-${refPart(sessionId)}-${turn}-${Date.now()}`,
          role: 'user',
          content: [],
          source: { kind: CONVERSATION_SOURCE_KIND, from: turn, to },
        },
        {
          surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed[shadowed.length - 1] },
          // 每个被遮蔽的节点都必须被引用；边界节点说明了原因。
          sourceEventSeqs: [...new Set([...shadowed, boundary])].sort((left, right) => left - right),
        },
      );
    } catch (error) {
      return { kind: 'failed', reason: errorCode(error) };
    }
    return { kind: 'reverted', from: turn, to };
  };

  /** 回退中对话那部分的一行报告（如果有的话）。 */
  const reportConversation = (conversation) => {
    switch (conversation?.kind) {
      case 'reverted':
        return `已撤回对话内容：第 ${conversation.from}–${conversation.to} 轮的对话已从模型历史中移除，聊天里的这些消息也已隐藏（日志只追加，这一步无法撤销）。`;
      case 'already':
        return '对话内容此前已经撤回。';
      case 'unknown':
        return '无法在对话中定位这一轮，本次只恢复了文件。';
      case 'busy':
        return '会话正在运行，本次只恢复了文件。';
      case 'failed':
        return `对话内容未能撤回：${conversation.reason}`;
      default:
        return undefined;
    }
  };

  // ---------------------------------------------------------------------------
  // 会话事件
  // ---------------------------------------------------------------------------

  const handleSessionEvent = (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const state = stateFor(sessionId);
    const turn = event?.data?.turn;
    const validTurn = isPositiveTurn(turn);
    if (validTurn) {
      if (turn > state.turn) state.turn = turn;
      if (event.type === 'turn/start' && typeof event.seq === 'number') state.turnStarts.set(turn, event.seq);
    }
    if (event?.type === 'turn/start') {
      state.running = true;
      if (validTurn) state.runningTurn = turn;
    } else if (event?.type === 'turn/end') {
      // 一个迟到或乱序的 `turn/end` 属于更早的轮次，它不能把仍在
      // 进行中的这一轮判成空闲 —— 那会让对话回退撞上进行中的请求，
      // 而 `revertConversation` 的 `busy` 守卫正是为拦住它而存在的。
      if (!validTurn || state.runningTurn === 0 || turn >= state.runningTurn) {
        state.running = false;
        state.runningTurn = 0;
      }
    }
    // 会话自己的工作目录移动了：每个仓库坐标
    // 和每个缓存的树都属于它刚刚离开的检出。
    if (event?.type === 'working-directory/change') forgetRepoState(state);
    if (event?.type !== 'turn/start') return;
    if (!validTurn) return;
    // 轮次的前像必须在该轮写入任何内容之前存在；
    // 失败只上报一次，绝不干扰该轮。
    ensureSnapshot(sessionId, turn).catch((error) => {
      if (state.warnedTurns.has(turn)) return;
      state.warnedTurns.add(turn);
      ctx.logger?.warn?.(`revert-files: snapshot for turn ${turn} failed: ${errorCode(error)}`);
    });
  };

  ctx.on('session/event', handleSessionEvent);

  /**
   * 搭乘写入路径，让文件工具的第一次写入等待快照。
   *
   * `fs/write-intent`、`fs/edit-intent` 和 `fs/delete-intent` 是单槽位
   * 瀑布流：第一个*返回*的监听器说了算，它
   * 返回的值必须是 `FsWriteIntent`（`{kind}`）或 `undefined`。本插件
   * 只需要等待，所以它必须通过 `next()` 把槽位交还回去，
   * 而不是占用它 —— 在这里返回快照树哈希会被读作一个
   * 意图，并破坏工具的新鲜度守卫。
   * @param {unknown} _target - 解析出的写入目标，未使用。
   * @param {unknown} actor - 不透明的工具执行上下文。
   * @param {() => any} next - 决策链的其余部分。
   * @returns {Promise<any>} 该槽位真正的决策者返回的任何内容。
   */
  const handleFileIntent = async (_target, actor, next) => {
    const sessionId = sessionIdOf(actor);
    if (sessionId !== undefined) {
      const state = stateFor(sessionId);
      if (state.turn > 0) await ensureSnapshot(sessionId, state.turn).catch(() => undefined);
    }
    return typeof next === 'function' ? next() : undefined;
  };

  // 这三个槽位必须用 `prepend` 注册，也就是做最外层的那一个。
  //
  // Cordis 的 waterfall 是"不调用 `next()` 的监听器否决整条链"：
  // `dsh-fs-observation-policy` 刻意不调用 `next()`（它自己就是新鲜度
  // 守卫），所以一旦它先注册，本插件的监听器根本不会执行 —— 快照还没
  // 落盘，写入就已经发生了。做成最外层就不受注册顺序影响：本插件
  // 等完快照再把槽位交还，最终的决定权仍然在上游手里。
  ctx.on('fs/write-intent', handleFileIntent, { prepend: true });
  ctx.on('fs/edit-intent', handleFileIntent, { prepend: true });
  ctx.on('fs/delete-intent', handleFileIntent, { prepend: true });

  ctx.on('session/disposed', (session) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const state = states.get(sessionId);
    if (state === undefined) return;
    states.delete(sessionId);
    // 已固定的 ref 保留：它们是持久记录，它们所描述的轮次
    // 在会话重新打开后仍可能被回退。
    void state.repoPromise
      ?.then(async (repo) => {
        // 索引、它的临时索引，以及两者可能残留的 `.lock`：只清索引而
        // 留下锁文件，会让下一个使用同一会话 id 的进程立刻撞上它。
        for (const scratch of [repo.index, `${repo.index}.one`]) {
          for (const leftover of [scratch, `${scratch}.lock`]) {
            try {
              const target = await ctx.fs.resolve(leftover, { cwd: repo.root });
              await ctx.fs.deleteFile(target, undefined, undefined, policyFor(sessionId));
            } catch {
              // 遗留的索引与锁都是无害的，而且位于 Git 目录内。
            }
          }
        }
      })
      .catch(() => undefined);
  });

  // ---------------------------------------------------------------------------
  // 调用方
  // ---------------------------------------------------------------------------

  /**
   * 解析出来的仓库相对路径是否就是被请求的那一个。
   *
   * `ls-files --full-name` 输出的是相对仓库根的路径，而 `file.path`
   * 相对会话工作目录 —— 工作目录可能是仓库的子目录，所以仓库相对路径
   * 是 `file.path` 的后缀。反过来，记录器也可能给出工作目录之外的
   * **绝对**路径，这时仓库相对路径是那条绝对路径的后缀。
   * Git 的输出永远用 `/`，所以比较之前先统一分隔符。
   *
   * 这是字面量 pathspec 之外的一道保险：路径一旦被解释成 glob，
   * 匹配到的可能是另一个文件，而那会让回退作用在错误的路径上。
   * @param {string} relPath - 仓库相对路径。
   * @param {string} requested - 被请求的路径。
   * @returns {boolean} 两者指向同一个路径时为 true。
   */
  const isRequestedPath = (relPath, requested) => {
    const slash = (value) => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
    const target = slash(requested);
    const found = slash(relPath);
    if (target === '' || found === '') return false;
    if (found === target) return true;
    if (path.isAbsolute(String(requested))) return target.endsWith(`/${found}`);
    return found.endsWith(`/${target}`);
  };

  /** 把一个 `workspace/changes` 条目解析成其仓库相对路径和轮次。 */
  const targetFromCoordinates = async (sessionId, seq, index) => {
    const changes = ctx.get('workspaceChanges');
    const summary = changes?.summary(sessionId, seq);
    if (summary === undefined) return { error: 'no-recorded-summary' };
    const file = summary.files[index];
    if (file === undefined) return { error: 'no-such-file-index' };
    const repo = await repoFor(sessionId);
    const cwd = typeof summary.cwd === 'string' && summary.cwd !== '' ? summary.cwd : repo.root;
    // Git 针对自己的工作目录解析路径，因此通过符号链接抵达的
    // 工作区（`/var` 与 `/private/var`）仍然能得到
    // `read-tree` 和 `checkout-index` 所使用的仓库相对名称。
    //
    // `GIT_LITERAL_PATHSPECS=1` 是必需的：路径里出现 `[`、`]`、`*`、
    // `?` 时，默认的 pathspec 语义会把它当成 glob，于是
    // `dir/foo[1].txt` 会连同 `dir/foo1.txt` 一起匹配。取第一个匹配项
    // 就会操作错误的路径 —— 轻则恢复了一个无关文件，重则把用户要撤回的
    // 文件删掉。字面量语义下每个路径只匹配它自己。
    const listed = await runGit(
      sessionId,
      ['ls-files', '--full-name', '-z', '--cached', '--others', '--exclude-standard', '--', file.path],
      { cwd, env: { GIT_LITERAL_PATHSPECS: '1' } },
    );
    if (listed.code !== 0) {
      // 这里常见的失败是记录器捕获到了仓库之外的路径
      // （比如主目录下的某个临时文件）：
      // 工作区本身是仓库，只是该路径不在其中。
      return { error: /outside repository/i.test(listed.stderr) ? 'outside-repository' : 'not-a-repository' };
    }
    const relPath = listed.stdout.split('\u0000').find((entry) => entry !== '');
    if (relPath === undefined) return { error: 'not-tracked-by-git' };
    // 解析出来的仓库相对路径必须就是被请求的那一个。cwd 可能是仓库的
    // 子目录，所以仓库相对路径是 `file.path` 的后缀；不是的话，
    // 说明路径解析到了别的东西，宁可拒绝也不动错的文件。
    if (!isRequestedPath(relPath, file.path)) return { error: 'not-tracked-by-git' };
    const target = await ctx.fs.resolve(path.resolve(cwd, file.path));
    return {
      turn: summary.turn,
      relPath,
      // `display` 是宿主自己面向人类渲染的路径 —— 文件位于工作目录
      // 之外时会呈现为 `../…` 或 `~/…` 形式 ——
      // 而 `path` 始终是持久、可解析的那个。
      displayPath: typeof file.display === 'string' && file.display !== '' ? file.display : file.path,
      target,
    };
  };

  /** 每个调用方传入的都是已校验的正数轮次。 */
  const describeTurn = (turn) => `第 ${turn} 轮`;

  /** 工作区不是 Git 仓库时的统一文案。 */
  const NOT_A_REPOSITORY_MESSAGE = '当前工作区不是 Git 仓库，无法使用基于 Git 的文件追踪。';

  /**
   * 稀疏检出里 cone 外路径有改动时的说明。
   *
   * 这不是本插件的 bug，而是稀疏检出的语义：`git add -A` 拒绝把 cone 外的
   * 路径写进索引，于是快照根本建立不起来。用户能做的是把那个路径纳入
   * cone、或者先提交/还原它的改动，所以文案要说清这两条路。
   */
  const SPARSE_DIRTY_MESSAGE =
    '该仓库启用了稀疏检出，而 sparse-checkout 范围外的路径有未提交的改动，' +
    'Git 拒绝在这种情况下建立快照，因此无法回退。' +
    '可以先处理那些改动（提交或还原），或把它们纳入 sparse-checkout 范围后再试。';

  /** 某一轮没有快照时的报告；预览与执行说的是同一句话。 */
  const noSnapshotMessage = (turn) => `${describeTurn(turn)}没有可用的快照，无法回退。`;

  /** 这个会话一个快照都没有时的报告。 */
  const NO_SNAPSHOT_MESSAGE =
    '没有可用的快照。快照在每一轮开始时建立，只有文件工具之外、由 shell 命令造成的改动也包含在其中。';

  /**
   * 解析一次请求的目标轮次：请求里指定的轮次、当前轮，或者最后一个
   * 有快照的轮次。预览与执行用的是同一套判断，所以它们说的是同一件事。
   * @param {string} sessionId - 所属会话。
   * @param {unknown} requested - 请求里指定的轮次；没有则用当前轮。
   * @returns {Promise<number|undefined>} 目标轮次；这个会话一个快照都没有时为 undefined。
   */
  const resolveTurn = async (sessionId, requested) => {
    const state = stateFor(sessionId);
    const wanted = isPositiveTurn(requested) ? requested : state.turn > 0 ? state.turn : undefined;
    if (wanted !== undefined) return wanted;
    return (await snapshotTurns(sessionId)).at(-1);
  };

  /** 针对无法解析的坐标给出的一份可读报告。 */
  const describeLocateError = (code) => {
    switch (code) {
      case 'outside-repository':
        return '该文件不在当前 Git 仓库内，Git 快照覆盖不到它。';
      case 'no-recorded-summary':
        return '找不到该文件所属的变更记录。';
      case 'no-such-file-index':
        return '该变更记录里没有这个文件下标。';
      case 'not-tracked-by-git':
        return 'Git 不跟踪该路径（可能被 .gitignore 忽略）。';
      default:
        return `无法定位该文件：${code}。`;
    }
  };

  /**
   * 把一个变更审查坐标解析成要恢复的路径，以及
   * 持有其改动前字节的快照。预览和恢复共用
   * 这套逻辑，因此两者以相同方式判断同样的坐标。
   * @param {string} sessionId - 所属会话。
   * @param {number} seq - 其记录列出该文件的事件的 seq。
   * @param {number} index - 该文件在那条记录中的下标。
   * @returns {Promise<{turn: number, relPath: string, displayPath: string, target: string, tree: string, presentInTree: boolean, sourceRelPath: string|undefined}|{error: string}>}
   *   目标；或者 `error`，其中是一份可直接返回的报告。
   */
  const locateFile = async (sessionId, seq, index) => {
    const located = await targetFromCoordinates(sessionId, seq, index);
    if (located.error !== undefined) return { error: describeLocateError(located.error) };
    const turn = located.turn;
    if (!isPositiveTurn(turn)) {
      return { error: '该文件所属的轮次未知，无法回退。' };
    }
    const tree = await snapshotFor(sessionId, turn);
    if (tree === undefined) {
      return { error: noSnapshotMessage(turn) };
    }
    // 快照里没有这个路径时，它可能是一次重命名的目的地：这一轮的
    // 语义是"把旧路径挪到这里"，所以单文件回退既要写回原文件，
    // 也要删掉这个新路径。只按"新增，将删除"处理会把它删掉，
    // 而原文件永远回不来。
    let sourceRelPath;
    const repo = await repoFor(sessionId);
    const present = await runGit(sessionId, ['cat-file', '-e', `${tree}:${located.relPath}`], { cwd: repo.root });
    if (present.code !== 0) sourceRelPath = await renameSourceOf(sessionId, repo, tree, located.relPath);
    return {
      turn,
      relPath: located.relPath,
      displayPath: located.displayPath,
      target: located.target,
      tree,
      // 这个路径在快照里是否存在：预览与恢复都要用这个判断，
      // 所以在这里问一次就够，不必各自再跑一遍 git。
      presentInTree: present.code === 0,
      sourceRelPath,
    };
  };

  const describeCounts = (changed) => {
    let modified = 0;
    let added = 0;
    let removed = 0;
    for (const item of changed) {
      if (item.status === 'A') added += 1;
      else if (item.status === 'D') removed += 1;
      else modified += 1;
    }
    if (changed.length === 0) return '工作区与快照一致，没有需要恢复的改动。';
    return `涉及 ${changed.length} 个文件（${modified} 修改 / ${added} 新增将删除 / ${removed} 删除将还原）。`;
  };

  /**
   * 一个改动路径在报告里的动作词。
   *
   * 词表只有一份：预览说"将被如何"，执行说"已经如何"，两套措辞
   * 都要用同一批词，拼错一个字就会让报告与实际动作对不上。
   * @param {'A'|'D'|'M'} status - Git 的分类：新增、删除、修改。
   * @param {'plan'|'done'} mode - 该改动是否仍然待处理。
   * @returns {string} 动作词。
   */
  const actionLabel = (status, mode) => {
    if (mode === 'plan') {
      if (status === 'A') return '新增，将删除';
      if (status === 'D') return '已删除，将还原';
      return '已修改，将写回原文';
    }
    return status === 'A' ? '已删除' : '已写回原文';
  };

  /**
   * 每个改动路径一行 `  path（动作）`，并设上限以让大轮次保持可读。
   * @param {Array<{status: string, path: string}>} changed - Git 分类的路径。
   * @param {'plan'|'done'} mode - 该改动是否仍然待处理。
   * @returns {string[]} 这些行；被截断时带有溢出汇总。
   */
  const describeFileLines = (changed, mode) => {
    const shown = changed.slice(0, MAX_LISTED_FILES);
    const lines = shown.map((item) => `  ${item.path}（${actionLabel(item.status, mode)}）`);
    if (changed.length > shown.length) {
      const rest = changed.length - shown.length;
      lines.push(`  …另有 ${rest} 个文件未列出。`);
    }
    return lines;
  };

  /**
   * 报告回退会连带删掉的被忽略文件。
   *
   * 这些文件挡在恢复目标的位置上（一个被跟踪文件要从目录变回文件），
   * 所以它们会被删掉，而且不在快照里 —— 删了就是没了。预览与执行
   * 说同一句话，用户才能在点确认之前看见代价。
   *
   * 清单查不全时**必须说出来**：`complete: false` 的那一次不能渲染成
   * 与"确实没有文件会被连带删除"一模一样的空报告。没查出名字，不等于
   * 没有代价 —— 后者会被当成"可以放心确认"，而前者恰恰是需要有人去
   * 手动核对的那一种。
   * @param {{paths: string[], complete: boolean}} casualties - `casualtiesFor` 的结果。
   * @param {'plan'|'done'} mode - 尚未发生还是已经发生。
   * @returns {string[]} 这些行；既没有文件、清单又完整时为空。
   */
  const describeCasualties = (casualties, mode) => {
    const paths = Array.isArray(casualties?.paths) ? casualties.paths : [];
    const warning =
      '⚠ 没能查全会被一并删除的 Git 忽略文件（本次输出被截断或查询失败）。' +
      '那里可能还有无法恢复的字节，请先自行核对恢复目标位置上的目录，再确认这次回退。';
    if (casualties?.complete !== true) return [warning];
    if (paths.length === 0) return [];
    const verb = mode === 'plan' ? '会一并删除' : '已一并删除';
    const lines = [`⚠ 以下被 Git 忽略的文件${verb}（它们不在快照里，无法恢复）：`];
    for (const item of paths.slice(0, MAX_LISTED_FILES)) lines.push(`  ${item}`);
    if (paths.length > MAX_LISTED_FILES) {
      lines.push(`  …另有 ${paths.length - MAX_LISTED_FILES} 个未列出。`);
    }
    return lines;
  };

  /**
   * 报告稀疏检出给这次回退划定的范围。
   *
   * `git add -A` 在稀疏检出里只看得到 cone 内的路径，所以快照只是工作区
   * 的一个子集。恢复那棵树**不会**删掉 cone 外的文件（`read-tree` 不动
   * 它们），但也不能声称"已恢复到该轮开始前"—— cone 外的改动根本没被
   * 记录，也就无从回退。把范围说清楚，比给一个听起来完整的结论要诚实。
   * @param {object} repo - 已解析的仓库。
   * @param {'plan'|'done'} mode - 尚未发生还是已经发生。
   * @returns {string[]} 这些行；不是稀疏检出时为空。
   */
  const describeSparseScope = (repo, mode) => {
    if (repo?.sparse !== true) return [];
    const what = mode === 'plan' ? '这次回退只覆盖' : '这次回退只覆盖了';
    return [
      `注意：该仓库启用了稀疏检出，${what} sparse-checkout 范围内的文件；` +
        '范围外路径的改动不在快照里，也没有被回退。',
    ];
  };

  /**
   * 描述一次回退而不实际执行：它会恢复哪些文件，
   * 以及对话会随之一起被滚回。
   * @param {string} sessionId - 所属会话。
   * @param {{turn?: number, seq?: number, index?: number, undo?: number}} request - 解析出的请求。
   * @returns {Promise<{kind: string, text: string}>} 预览。
   */
  const previewRequest = async (sessionId, request) => {
    if (Number.isSafeInteger(request.undo)) {
      const repo = await repoFor(sessionId);
      const tree = await snapshotForUndo(sessionId, request.undo);
      if (tree === undefined) {
        return { kind: 'error', text: `反悔点 ${request.undo} 不存在或已被清理。` };
      }
      const changed = await changedPaths(sessionId, repo, tree);
      const casualties = await casualtiesFor(sessionId, repo, changed);
      const lines = [`反悔会把工作区恢复到反悔点 ${request.undo} 记录的状态：`];
      if (changed.length === 0) lines.push('  工作区与反悔点一致，没有需要恢复的改动。');
      else lines.push(...describeFileLines(changed, 'plan'));
      lines.push(...describeCasualties(casualties, 'plan'));
      // 反悔点同样是"整仓 add -A"的产物，锥外路径不在其中；执行报告
      // （`restoreReportBody`）已经披露了这一点，预览不能说完整恢复。
      lines.push(...describeSparseScope(repo, 'plan'));
      return { kind: 'success', text: lines.join('\n') };
    }
    if (Number.isSafeInteger(request.seq) && Number.isSafeInteger(request.index)) {
      const located = await locateFile(sessionId, request.seq, request.index);
      if (located.error !== undefined) return { kind: 'error', text: located.error };
      const repo = await repoFor(sessionId);
      const header = `撤回这个文件会把它退回${describeTurn(located.turn)}开始前的内容：`;
      if (typeof located.sourceRelPath === 'string' && located.sourceRelPath !== '') {
        // 一次重命名：把来源写回原文，并删掉当前路径。
        return {
          kind: 'success',
          text: [
            header,
            `  ${located.sourceRelPath}（${actionLabel('D', 'plan')}）`,
            `  ${located.displayPath}（${actionLabel('A', 'plan')}）`,
            '  这是一次重命名：回退会恢复原文件并删除当前路径。',
            ...describeCasualties(
              await casualtiesFor(sessionId, repo, [{ status: 'M', path: located.sourceRelPath }]),
              'plan',
            ),
            ...describeSparseScope(repo, 'plan'),
          ].join('\n'),
        };
      }
      // 快照中没有的路径会被删除，而不是写回 —— `locateFile` 已经
      // 问过这件事了，不必再跑一遍 git。
      const action = actionLabel(located.presentInTree ? 'M' : 'A', 'plan');
      // 写回一个文件到它原来的位置时，挡在那里的同名目录会被清掉。
      // 清单只在真的会写回时才需要问 —— 删除一个路径不碰任何目录。
      const casualties = located.presentInTree
        ? await casualtiesFor(sessionId, repo, [{ status: 'M', path: located.relPath }])
        : { paths: [], complete: true };
      return {
        kind: 'success',
        text: [
          header,
          `  ${located.displayPath}（${action}）`,
          ...describeCasualties(casualties, 'plan'),
          ...describeSparseScope(repo, 'plan'),
        ].join('\n'),
      };
    }

    const resolved = await resolveTurn(sessionId, request.turn);
    if (resolved === undefined) {
      return { kind: 'error', text: NO_SNAPSHOT_MESSAGE };
    }
    const repo = await repoFor(sessionId);
    const tree = await snapshotFor(sessionId, resolved);
    if (tree === undefined) {
      return { kind: 'error', text: noSnapshotMessage(resolved) };
    }
    const changed = await changedPaths(sessionId, repo, tree);
    const casualties = await casualtiesFor(sessionId, repo, changed);
    const lines = [];
    if (changed.length === 0) {
      lines.push(`${describeTurn(resolved)}没有需要恢复的文件改动。`);
    } else {
      lines.push(`撤回会把这些文件退回${describeTurn(resolved)}开始前的状态：`);
      lines.push(...describeFileLines(changed, 'plan'));
    }
    lines.push(...describeCasualties(casualties, 'plan'));
    lines.push(...describeSparseScope(repo, 'plan'));
    lines.push('同时会撤回这一轮开始的对话内容，且这一步不可撤销。');
    return { kind: 'success', text: lines.join('\n') };
  };

  const listSnapshots = async (sessionId) => {
    let repo;
    try {
      repo = await repoFor(sessionId);
    } catch (error) {
      const reason = errorCode(error);
      return reason.startsWith('NOT_A_GIT_REPOSITORY') ? NOT_A_REPOSITORY_MESSAGE : `无法使用 Git：${reason}。`;
    }
    const turns = await snapshotTurns(sessionId);
    if (turns.length === 0) {
      return '本次会话还没有任何快照。快照在每一轮开始时建立，所以至少需要完成一轮对话。';
    }
    const shown = turns.slice(-MAX_LISTED_TURNS);
    const lines = [`仓库 ${repo.root}`];
    // 一次索引刷新覆盖整份报告：下面每次比较都只是
    // 把它读回来，而过期的索引会让每个汇总出错。
    let refreshError;
    try {
      await refreshIndex(sessionId, repo);
    } catch (error) {
      refreshError = errorCode(error);
    }
    for (const turn of shown) {
      const tree = await snapshotFor(sessionId, turn);
      if (tree === undefined) continue;
      let summary;
      if (refreshError !== undefined) {
        summary = `无法比较：${refreshError}`;
      } else {
        try {
          summary = describeCounts(await changedPaths(sessionId, repo, tree, false));
        } catch (error) {
          summary = `无法比较：${errorCode(error)}`;
        }
      }
      lines.push(`${describeTurn(turn)} · ${tree.slice(0, 12)} — ${summary}`);
    }
    if (turns.length > shown.length) {
      const hidden = turns.length - shown.length;
      lines.push(`…另有 ${hidden} 个更早的快照未列出。`);
    }
    return lines.join('\n');
  };

  /**
   * 一次恢复的报告正文：改动统计与逐个文件的行。
   * 整轮回退与反悔点恢复说的是同一件事，所以正文只有一份。
   * @param {object} result - `restoreTree` 的结果。
   * @returns {string[]} 这些行。
   */
  const restoreReportBody = (result) => {
    const lines = [`  ${describeCounts(result.changed)}`];
    if (result.changed.length > 0) lines.push(...describeFileLines(result.changed, 'done'));
    lines.push(...describeCasualties(result.casualties, 'done'));
    lines.push(...describeSparseScope(result.repo, 'done'));
    return lines;
  };

  /**
   * 一次恢复留下的反悔提示。
   *
   * 反悔点保存的是这次回退刚刚覆盖掉的状态 —— 它不是任何一轮的
   * 前像，所以不能用 `--turn N+1` 去近似（那一轮之后的改动不在其中）。
   * @param {number} undo - 反悔令牌。
   * @param {boolean} rolledBack - 这一次是否连对话一起回滚了。
   * @returns {string} 这一行。
   */
  const undoHint = (undo, rolledBack) =>
    rolledBack
      ? `  文件反悔：/revert --undo ${undo} 可以把文件恢复到这次回退之前，但对话回退无法撤销。`
      : `  反悔：/revert --undo ${undo} 可以恢复到这次回退之前的状态。`;

  /**
   * 反悔点救不回来的东西。
   *
   * 反悔点是一棵 Git tree，被忽略的路径从来就不在里面 —— 所以"这次回退
   * 连同删掉的忽略文件"不在反悔范围内。报告里那句反悔提示如果不说清
   * 这一点，就等于暗示 `--undo` 能把它们拿回来。只在真有代价时才加。
   * @param {{paths: string[], complete: boolean}} casualties - 这次回退的连带清单。
   * @returns {string|undefined} 这一行；没有代价时为 undefined。
   */
  const undoExclusion = (casualties) =>
    casualties?.complete === false || (casualties?.paths?.length ?? 0) > 0
      ? '  反悔点只覆盖 Git 跟踪的字节：上面那些被忽略的文件不在其中，`--undo` 也拿不回来。'
      : undefined;

  const reportRestore = (turn, result, conversation) => {
    const lines = [`已把工作区恢复到${describeTurn(turn)}开始前的状态（仓库 ${result.repo.root}）。`];
    lines.push(...restoreReportBody(result));
    const conversationLine = reportConversation(conversation);
    if (conversationLine !== undefined) lines.push(`  ${conversationLine}`);
    if (result.undo !== undefined) {
      lines.push(undoHint(result.undo, conversation?.kind === 'reverted'));
      const exclusion = undoExclusion(result.casualties);
      if (exclusion !== undefined) lines.push(exclusion);
    }
    return lines.join('\n');
  };

  const reportPaths = (turn, result) => {
    const parts = [];
    if (result.reverted.length === 0) {
      // 一件都没恢复就不能用成功口径：那张卡片的确认按钮会带着
      // "已完成"的报告，而工作区其实没有任何变化。
      parts.push(`没有恢复任何文件：${describeTurn(turn)}的快照里取不到它们的内容。`);
    } else {
      parts.push(`已从${describeTurn(turn)}的快照恢复 ${result.reverted.length} 个文件。`);
      for (const item of result.reverted) {
        parts.push(`  ${item.path}（${actionLabel(item.action === 'deleted' ? 'A' : 'M', 'done')}）`);
      }
    }
    if (result.skipped.length > 0) {
      parts.push(`跳过 ${result.skipped.length} 个文件：`);
      for (const item of result.skipped) parts.push(`  ${item.path}（${item.reason}）`);
    }
    // 单文件回退与整轮回退付出的是同一种代价，报告也必须说同一件事。
    parts.push(...describeCasualties(result.casualties, 'done'));
    parts.push(...describeSparseScope(result.repo, 'done'));
    if (Number.isSafeInteger(result.undo)) {
      parts.push(undoHint(result.undo, false));
      const exclusion = undoExclusion(result.casualties);
      if (exclusion !== undefined) parts.push(exclusion);
    }
    return parts.join('\n');
  };

  /** 对某一轮、或对有快照的最新一轮做整个工作区的恢复。 */
  const runForTurn = async (sessionId, turn) => {
    const resolved = await resolveTurn(sessionId, turn);
    if (resolved === undefined) {
      return { kind: 'error', text: NO_SNAPSHOT_MESSAGE };
    }
    const tree = await snapshotFor(sessionId, resolved);
    if (tree === undefined) {
      return { kind: 'error', text: noSnapshotMessage(resolved) };
    }
    const result = await restoreTree(sessionId, tree);
    const conversation = await revertConversation(sessionId, resolved);
    return { kind: 'success', text: reportRestore(resolved, result, conversation) };
  };

  /** 从一个反悔点恢复整个工作区；它只碰文件，不碰对话。 */
  const runForUndo = async (sessionId, token) => {
    const tree = await snapshotForUndo(sessionId, token);
    if (tree === undefined) {
      return { kind: 'error', text: `反悔点 ${token} 不存在或已被清理，没有恢复任何文件。` };
    }
    const result = await restoreTree(sessionId, tree);
    const lines = [`已把工作区恢复到反悔点 ${token} 记录的状态（仓库 ${result.repo.root}）。`];
    lines.push(...restoreReportBody(result));
    if (result.undo !== undefined) lines.push(undoHint(result.undo, false));
    return { kind: 'success', text: lines.join('\n') };
  };

  /** 从某一轮的快照树做按路径恢复。 */
  const runForCoordinates = async (sessionId, seq, index) => {
    const located = await locateFile(sessionId, seq, index);
    if (located.error !== undefined) return { kind: 'error', text: located.error };
    const repo = await repoFor(sessionId);
    const items = [];
    if (typeof located.sourceRelPath === 'string' && located.sourceRelPath !== '') {
      // 重命名的来源：快照里有它，`restorePaths` 会把它写回原路径。
      items.push({
        relPath: located.sourceRelPath,
        displayPath: located.sourceRelPath,
        // 重命名来源只在 `cat-file -e` 失败时才被识别出来，所以它在快照里。
        present: true,
        remove: async () => {
          const target = await ctx.fs.resolve(path.resolve(repo.root, located.sourceRelPath));
          await ctx.fs.deleteFile(target, undefined, undefined, policyFor(sessionId));
        },
      });
    }
    items.push({
      relPath: located.relPath,
      displayPath: located.displayPath,
      // `locateFile` 已经问过这件事，预览也用的是同一个答案。
      present: located.presentInTree,
      remove: async () => {
        await ctx.fs.deleteFile(located.target, undefined, undefined, policyFor(sessionId));
      },
    });
    const result = await restorePaths(sessionId, located.tree, items);
    const text = reportPaths(located.turn, result);
    return { kind: result.reverted.length > 0 ? 'success' : 'error', text };
  };

  /**
   * 在该会话的 Git 锁下应答一个请求。计划、列表和
   * 恢复共用同一个私有索引和同一个临时索引，所以重叠的
   * 请求会让它们的 `add`/`read-tree`/`checkout-index` 调用交错：
   * 第二个请求的 `read-tree` 会因临时索引的锁文件而失败
   * （`GIT_read-tree_FAILED: … .lock: File exists`），并放任它的文件不管。
   *
   * 这个锁只是约定上的可重入：从这里可达的任何代码都不能
   * 调用 `ensureSnapshot`，那会在同一把锁上排队并造成死锁。
   * @param {string} sessionId - 所属会话。
   * @param {object} request - 解析出的请求。
   * @returns {Promise<{kind: string, text: string}>} 报告。
   */
  const executeRequest = async (sessionId, request) => {
    try {
      return await withLock(stateFor(sessionId), async () => {
        // 回收排在预览之前：`--gc --plan` 也是一种预览，只是它不是回退的
        // 预览，走不了 `previewRequest` 那条"不动任何东西"的分支。
        if (request.gc === true) {
          return await collectSnapshots(sessionId, {
            keepTurns: request.keep ?? MAX_SNAPSHOT_TURNS,
            keepUndos: MAX_UNDO_POINTS,
            plan: request.plan === true,
            prune: request.prune === true,
          });
        }
        // 预览从不改变任何东西，所以它在任何恢复之前应答。
        if (request.plan) return await previewRequest(sessionId, request);
        if (request.list) return { kind: 'success', text: await listSnapshots(sessionId) };
        if (Number.isSafeInteger(request.undo)) return await runForUndo(sessionId, request.undo);
        if (Number.isSafeInteger(request.seq) && Number.isSafeInteger(request.index)) {
          return await runForCoordinates(sessionId, request.seq, request.index);
        }
        return await runForTurn(sessionId, request.turn);
      }).then(async (outcome) => {
        // 每一次真正动过工作区的请求结束之后，顺手清扫一次残留私有索引
        // （内部有 `INDEX_SWEEP_INTERVAL_MS` 节流，所以这里可以每次都叫）。
        // 单文件回退是"临时索引"的唯一来源，而它恰恰是最容易被进程终止
        // 打断的那条路径。
        if (request.plan !== true && request.list !== true && request.gc !== true) {
          await repoFor(sessionId)
            .then((repo) => sweepStaleIndexes(sessionId, repo))
            .catch(() => undefined);
        }
        return outcome;
      });
    } catch (error) {
      const reason = errorCode(error);
      // 稀疏检出里 cone 外的路径一有改动，`add -A` 就以 128 失败。原文对
      // 用户毫无意义，换成一条能照着做的说明；其余失败照旧透传诊断。
      if (reason.includes('SPARSE_PATHSPEC_REFUSED')) {
        return { kind: 'error', text: SPARSE_DIRTY_MESSAGE };
      }
      return {
        kind: 'error',
        text: reason.startsWith('NOT_A_GIT_REPOSITORY') ? NOT_A_REPOSITORY_MESSAGE : `回退失败：${reason}`,
      };
    }
  };

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------

  /**
   * 整轮回退对之后的一切改动都是破坏性的，所以把它暴露给模型的
   * 这个工具被置于随附的审批流水线之后：
   * `ask` 决策由工具层经 `ctx.approval` 路由，
   * 当组合中没有应答者时它会失败关闭，并把拒绝变成
   * 一次普通的工具拒绝。`list` 和 `plan` 不改变任何东西，直接通过，
   * 其他所有工具也一样。
   * @param {unknown} exec - 准备好的工具执行。
   * @param {() => any} next - 执行前链的其余部分。
   * @returns {Promise<any>|any} 本插件贡献的决策。
   */
  const gateRevertTool = (exec, next) => {
    const toolName = isRecord(exec) ? exec.name : undefined;
    const request = isRecord(exec) && isRecord(exec.arguments) ? exec.arguments : {};
    if (toolName !== TOOL_NAME || request.action !== 'revert') return typeof next === 'function' ? next() : { kind: 'allow' };
    const turn = isPositiveTurn(request.turn) ? request.turn : undefined;
    // 一个拼错的轮次会被 `execute` 直接拒绝、什么也不改；先弹一次
    // 审批只会让用户习惯于不看内容就点同意。
    if (request.turn !== undefined && turn === undefined) return typeof next === 'function' ? next() : { kind: 'allow' };
    return {
      kind: 'ask',
      reason:
        turn === undefined
          ? '撤回整个工作区与对话（基于 Git 快照，会覆盖最新一轮之后的改动）'
          : `撤回整个工作区与对话（第 ${turn} 轮，基于 Git 快照，会覆盖该轮之后的改动）`,
    };
  };

  ctx.on('tools/pre-execute', gateRevertTool);

  ctx.tools.register({
    name: TOOL_NAME,
    description:
      'Restore the worktree and the conversation to the state they held before one Agent turn, from Git snapshots this plugin takes at the start of every turn. ' +
      'A whole-turn revert also rolls the conversation back: that turn and everything after it stop reaching the model and are hidden in the transcript. ' +
      'Call it with action "list" to see which turns have snapshots and what differs, or action "plan" to see exactly which files one revert would restore, then action "revert" with a turn number. ' +
      'The whole worktree is restored: files the turn modified or deleted come back, and files the turn created are removed. ' +
      'Gitignored paths are outside the snapshot, and a revert normally leaves them alone — except when a tracked file was replaced by a directory of the same name: restoring the file means clearing that directory, which deletes the ignored content inside it irrecoverably. The plan reports those paths so the user can see them first. ' +
      'Reverting is destructive to every later change, so revert only the turns the user asked to undo; ' +
      'action "revert" asks the user for approval first, and the denial is an ordinary tool error.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'plan', 'revert'],
          description: 'list reports the snapshot per turn; plan previews the files one revert would restore; revert restores them.',
        },
        turn: {
          type: 'integer',
          description: 'Agent turn whose pre-turn state to restore; omit to use the latest turn the Session reached.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: isRecord(value) && typeof value.text === 'string' ? value.text : '' }],
    },
    async execute(args, exec) {
      const sessionId = exec.agent?.id;
      if (sessionId === undefined) return { text: '这次调用不属于任何会话。' };
      const input = isRecord(args) ? args : {};
      if (input.action !== 'list' && input.action !== 'plan' && input.action !== 'revert') {
        return { text: 'action 只能是 "list"、"plan" 或 "revert"。' };
      }
      // 命令通道对 `--turn 0`/`--turn abc` 直接报错，工具通道必须
      // 同样严格：一个拼错的轮次会被当成"当前轮"，而回退不可撤销。
      if (input.turn !== undefined && !isPositiveTurn(input.turn)) {
        return { text: 'turn 必须是大于 0 的整数；省略它才会使用最新的一轮。' };
      }
      const turn = input.turn;
      const outcome = await executeRequest(sessionId, {
        list: input.action === 'list',
        plan: input.action === 'plan',
        turn,
      });
      return { text: outcome.text };
    },
  });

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

  /** 一个人类可读的字节数；不是有效值时为 undefined。 */
  const formatBytes = (bytes) => {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
    // 同样的道理：投影缓存的根读不出来，就无法确认它的检查点会被
    // 一起清掉 —— 那份文档里留着标题和首个提示词。
    if (!storageRootsOf().readable) {
      throw new Error('无法定位会话的投影缓存（宿主版本的存储布局变了），拒绝删除。');
    }
    return {
      sessionId,
      directory,
      sizeBytes: Number.isSafeInteger(snapshot.sizeBytes) ? snapshot.sizeBytes : undefined,
      // 本进程实体化过的会话仍在日志上持有写入者，所以
      // 存储会在下次 flush 时重新创建产物 —— 除非先把那个
      // 生命周期卸下来。
      resident: live?.get?.(sessionId) !== undefined,
      /** 能找到可卸载的生命周期边界，删除才可能强制进行。 */
      evictable: lifecycleDisposers(sessionId).length > 0,
      cachePaths: projectionCheckpointsOf(sessionId),
      cwd: typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined,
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
    const size = formatBytes(inspection.sizeBytes);
    if (size !== undefined) lines.push(`会话日志：${size}`);
    lines.push('同时清除该会话的投影缓存、它在工作目录所在仓库里的回退快照 ref（refs/dsh/revert-files/…），以及工作区注册表中的归档、置顶与成员记录。');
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
    if (inspection.directory === undefined && inspection.cachePaths.length === 0) {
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
    if (inspection.cwd === undefined) return;
    try {
      const workspace = await registry.resolveByPath(inspection.cwd);
      await workspace?.detachSession?.(inspection.sessionId);
    } catch {
      // 目录不再能解析的工作区没有成员行
      // 可供修剪，而它的成员列表本来就会丢弃未知候选。
    }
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
    if (inspection.cwd === undefined) return { removed: 0 };
    let repo;
    try {
      repo = await discoverRepoAt(policySession, inspection.cwd);
    } catch {
      // 目录已经不存在、或者它从来不是一个 Git 仓库：没有快照可删。
      return { removed: 0 };
    }
    const namespace = namespaceOf(inspection.sessionId);
    let refs;
    try {
      refs = (await refsUnder(policySession, repo, namespace)).filter(
        (pair) => pair.name.startsWith(`${namespace}/`),
      );
    } catch (error) {
      return { removed: 0, repo: repo.root, failed: errorCode(error) };
    }
    if (refs.length > 0) {
      const script = refs.map((pair) => `delete ${pair.name} ${pair.sha}`).join('\n');
      const result = await runGit(policySession, ['update-ref', '--stdin'], { cwd: repo.root, stdin: `${script}\n` });
      if (result.code !== 0) return { removed: 0, repo: repo.root, failed: firstLine(result.stderr) };
    }
    // 私有索引没人再会用：它只是个几百字节的临时索引。
    await rm(path.join(repo.gitDir, `${INDEX_PREFIX}${refPart(inspection.sessionId)}`), { force: true });
    return { removed: refs.length, repo: repo.root };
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
    if (inspection.resident) {
      if (options.force !== true) throw new Error('该会话仍在本次 DSH 运行中驻留，重启后再删除；或加上 --force 卸载它。');
      if (!inspection.evictable) {
        throw new Error('该会话仍在本次 DSH 运行中驻留，而且找不到它的生命周期边界，只能重启 DSH 后再删。');
      }
      evicted = await evictSession(sessionId);
      // 卸载之后重新检查：句柄若没关掉，文件会在下一次 flush 时
      // 被重建，所以这里必须相信重新读到的驻留状态，而不是猜测。
      inspection = await inspectDeletion(sessionId);
      if (inspection.resident) {
        const detail = evicted.failures.length > 0 ? `（${evicted.failures.join('；')}）` : '';
        throw new Error(`没能把这个会话从本次运行中卸载${detail}，重启 DSH 后再删除。`);
      }
    }
    if (inspection.directory !== undefined) await rm(inspection.directory, { recursive: true, force: true });
    for (const checkpoint of inspection.cachePaths) await rm(checkpoint, { force: true });
    await forgetSession(inspection);
    const snapshots = await forgetSnapshots(inspection, options.policySession ?? inspection.sessionId);
    // 宿主广播的出厂事件。本插件自己的浏览器半边并不监听它 —— 那条
    // 菜单路径已经自己调用了 `sessions.refresh()`，这里发事件只是让
    // 其他监听者（以及将来的实现）也能知道这一行没了。持久层不再
    // 列出该会话，所以下一次列表基线也无法把这行带回来。
    ctx.emit('api-session/removed', sessionId);
    return { inspection, evicted, snapshots };
  };

  /**
   * 把一行命令输入切成词元。
   *
   * 两个解析器（`/revert`、`/delete-session`）必须按同一种方式切分，
   * 否则同一个输入会在一处被接受、在另一处被拒绝。
   * @param {unknown} line - 原始命令输入。
   * @returns {string[]} 非空词元。
   */
  const tokenize = (line) =>
    String(line ?? '')
      .split(/\s+/)
      .filter((token) => token !== '');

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

  // ---------------------------------------------------------------------------
  // 命令
  // ---------------------------------------------------------------------------

  /** 一个完整的非负十进制参数；其他任何内容都为 undefined。 */
  const countArgument = (value) => {
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  };

  /**
   * 解析一行 `/revert`。不可用的参数是错误，绝不静默
   * 回落：回退对对话是破坏性且不可恢复的，
   * 所以 `--turn abc` 绝不能悄悄回退当前轮次。
   * @param {unknown} line - 原始命令输入。
   * @returns {{list: boolean, plan: boolean, gc: boolean, prune: boolean, keep?: number, turn?: number, seq?: number, index?: number, undo?: number, error?: string}} 请求。
   */
  const parseCommandLine = (line) => {
    const request = {
      list: false,
      plan: false,
      gc: false,
      prune: false,
      keep: undefined,
      turn: undefined,
      seq: undefined,
      index: undefined,
      undo: undefined,
      error: undefined,
    };
    const tokens = tokenize(line);
    for (let position = 0; position < tokens.length; position += 1) {
      const token = tokens[position];
      const value = tokens[position + 1];
      if (token === '--list') request.list = true;
      else if (token === '--plan' || token === '--dry-run') request.plan = true;
      else if (token === '--gc') request.gc = true;
      else if (token === '--prune') request.prune = true;
      else if (token === '--keep') {
        const parsed = countArgument(value);
        if (parsed === undefined || parsed === 0) {
          // 0 会把每一轮都删掉，包括正在进行的那一轮 —— 那不是回收，
          // 那是把回退功能关掉。
          request.error = '--keep 需要一个大于 0 的整数。';
          return request;
        }
        request.keep = parsed;
        position += 1;
      } else if (token === '--undo') {
        const parsed = countArgument(value);
        if (parsed === undefined) {
          request.error = '--undo 需要一个反悔点令牌。';
          return request;
        }
        request.undo = parsed;
        position += 1;
      } else if (token === '--turn' || token === '--seq' || token === '--index') {
        const parsed = countArgument(value);
        if (parsed === undefined) {
          request.error = `${token} 需要一个非负整数。`;
          return request;
        }
        if (token === '--turn' && parsed === 0) {
          request.error = '--turn 需要一个大于 0 的轮次。';
          return request;
        }
        request[token.slice(2)] = parsed;
        position += 1;
      } else {
        request.error = `未知参数 ${token}。`;
        return request;
      }
    }
    if ((request.seq === undefined) !== (request.index === undefined)) {
      request.error = '--seq 与 --index 必须同时给出。';
      return request;
    }
    if (request.undo !== undefined && (request.turn !== undefined || request.seq !== undefined)) {
      request.error = '--undo 不能与 --turn 或 --seq 一起使用。';
    }
    if ((request.gc || request.prune || request.keep !== undefined) && (request.turn !== undefined || request.seq !== undefined || request.undo !== undefined || request.list)) {
      request.error = '--gc 不能与 --turn、--seq、--undo、--list 一起使用。';
    }
    if (!request.gc && (request.prune || request.keep !== undefined)) {
      request.error = '--prune 与 --keep 只对 --gc 有意义。';
    }
    return request;
  };

  ctx.commands.register({
    name: COMMAND_NAME,
    description: '把工作区和对话恢复到某一轮对话开始前的状态（基于 Git 快照）',
    input: { hint: '[--list] [--plan] [--turn N] [--seq N --index N] [--undo N] [--gc [--keep N] [--prune] [--plan]]' },
    async handler(invocation) {
      const sessionId = invocation.agent?.id;
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { kind: 'error', text: '无法确定所属会话。' };
      }
      const request = parseCommandLine(invocation.rawInput);
      if (request.error !== undefined) {
        return {
          kind: 'error',
          text: `${request.error}\n用法：/revert [--list] [--plan] [--turn N] [--seq N --index N] [--undo N] [--gc [--keep N] [--prune] [--plan]]`,
        };
      }
      const outcome = await executeRequest(sessionId, request);
      return { kind: outcome.kind === 'error' ? 'error' : 'success', text: outcome.text };
    },
  });

  ctx.commands.register({
    name: DELETE_COMMAND_NAME,
    description: '永久删除一个会话：它的落盘日志、投影缓存，以及工作区注册表里的归档、置顶与成员记录（不可恢复）；--force 会先把仍驻留在本次运行中的会话卸载掉',
    input: { hint: '--id <sessionId> [--plan] [--force]' },
    async handler(invocation) {
      const carrierId = invocation.agent?.id;
      const request = parseDeleteLine(invocation.rawInput);
      if (request.error !== undefined) {
        return {
          kind: 'error',
          text: `${request.error}\n用法：/delete-session --id <sessionId> [--plan] [--force]`,
        };
      }
      if (request.sessionId === carrierId) {
        return { kind: 'error', text: '这条命令正运行在该会话里，无法删除它自己：请先切换到另一个会话。' };
      }
      try {
        const inspection = await inspectDeletion(request.sessionId);
        // 当删除不能运行时，预览会以 `error` 作答，这样
        // 浏览器半边可以在用户确认之前就拒绝。要求了 `--force`
        // 的预览说明卸载之后会做什么，因此它是可确认的。
        if (request.plan) {
          const blocked = inspection.resident && (request.force !== true || !inspection.evictable);
          return { kind: blocked ? 'error' : 'success', text: describeDeletion(inspection, { force: request.force === true }) };
        }
        const { inspection: removed, evicted, snapshots } = await removeSession(request.sessionId, {
          force: request.force === true,
          policySession: carrierId,
        });
        const lines = [`已永久删除会话 ${request.sessionId}。`];
        if (evicted !== undefined) lines.push('删除前已把这个会话从本次 DSH 运行中卸载。');
        if (removed.directory !== undefined) lines.push(`目录已移除：${removed.directory}`);
        if (snapshots.removed > 0) {
          lines.push(`顺带清掉了它在 ${snapshots.repo} 里的 ${snapshots.removed} 条快照 ref 与私有索引。`);
        } else if (snapshots.failed !== undefined) {
          lines.push(`它在 ${snapshots.repo} 里的快照没能清掉（${snapshots.failed}），之后可用 /revert --gc 补一次。`);
        }
        return { kind: 'success', text: lines.join('\n') };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { kind: 'error', text: `删除会话失败：${reason}` };
      }
    },
  });
}
