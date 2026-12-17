/**
 * 宿主侧的 Git 执行层。
 *
 * 这一层只负责「怎么安全地跑一条 git」：解析可执行文件、清除继承来的
 * 环境、中和仓库本地声明的 filter、把命令放进会话沙箱、收集输出、识别并
 * 清理自己留下的残留索引锁。它不关心快照/恢复的语义，那些留在上层。
 *
 * 依赖注入：`ctx`（取 subprocess / sandbox 服务）与 `policyFor`（按会话
 * 解析沙箱策略）。除这两者外不碰任何插件状态，因此可以脱离 `index.js`
 * 单独推理与测试。
 */
import { rm } from 'node:fs/promises';

import { isRecord, firstLine } from './util.js';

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
  // 环境固定为 C，路径与诊断的字节形状才可预测。
  LC_ALL: 'C',
};

// 注意：`GIT_ATTR_SOURCE` 不在这张表里。它要指向一棵空树，而空树的对象
// id 取决于仓库的对象格式（sha1 与 sha256 不同），所以它在运行时按仓库
// 算出来，再逐次注入（见 `attrSourceFor`）。写死一个 sha1 常量会让
// sha256 仓库的 `add`/`read-tree -u`/`checkout-index` 直接以
// `fatal: bad --attr-source or GIT_ATTR_SOURCE` 失败。继承来的那一份仍由
// 上面的名单清掉，随后注入的是我们自己算出的值。

/** 单次 Git 调用保留的最大 stdout/stderr。 */
const MAX_OUTPUT_BYTES = 8 << 20;
/** 单次 Git 调用的墙钟时间上限。 */
const GIT_TIMEOUT_MS = 120_000;

/**
 * 构造一个与某个插件实例绑定的 Git 执行器。
 * @param {{ctx: any, policyFor: (sessionId: string) => any}} deps - 插件上下文与会话策略解析器。
 * @returns {{runGit: Function, gitOk: Function, forgetFilterCache: (cwd: string|undefined) => void}} 执行器。
 */
export function createGit({ ctx, policyFor }) {
  /** 解析出的 `git` 路径，在本插件实例的整个生命周期内保留。 */
  let gitPath;

  /**
   * 某个工作目录所在仓库声明了哪些 filter 驱动，按工作目录缓存。
   *
   * 缓存键只能用**调用方传进来的 cwd**，不能用解析出的仓库坐标：解析
   * 仓库本身要走 `runGit`，而 `runGit` 又需要这份清单 —— 那样第一轮
   * 就会互相等待。用 cwd 就没有这个环，代价只是同一个仓库的两个子目录
   * 各存一份名字（几十个字节）。
   * @type {Map<string, Promise<string[]>>}
   */
  const filterCache = new Map();

  /**
   * 每个工作目录所在仓库的空树对象 id，按工作目录缓存。理由与
   * `filterCache` 相同：`runGit` 要用它，而算它本身也要走 `runGit`，
   * 用 cwd 做键就没有环。
   * @type {Map<string, Promise<string|undefined>>}
   */
  const attrSourceCache = new Map();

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
   * @param {string} sessionId - 所属会话。
   * @param {string|undefined} cwd - 这次调用的工作目录。
   * @returns {Promise<string[]>} filter 名。
   */
  const cachedFilterNames = (sessionId, cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return Promise.resolve([]);
    const cached = filterCache.get(cwd);
    if (cached !== undefined) return cached;
    const pending = filterNamesIn(sessionId, cwd).catch(() => []);
    filterCache.set(cwd, pending);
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
   * 指向空树的 `GIT_ATTR_SOURCE`（按本仓库对象格式算出，见
   * `attrSourceFor`）。两者合起来才能让仓库本地那份 `filter.*` 既不被
   * 执行、也不因为被中和而让 Git 报 `smudge filter failed`。
   * @param {string} sessionId - 所属会话，用于沙箱策略。
   * @param {string[]} args - 共享前缀之后的参数。
   * @param {{cwd?: string, env?: Record<string, string|undefined>, stdin?: string, raw?: boolean, unconfined?: boolean}} [options] -
   *   工作目录、环境、要写进子进程 stdin 的字节、是否跳过 filter 中和
   *   （只有"去问这份清单"本身才该跳过），以及是否跳过沙箱围栏。
   *   `unconfined` 只给清理插件自己的 `.git` 元数据（删除快照 ref）用：
   *   被删会话已经没有自己的沙箱策略，部署默认的 workspaceRoot 是宿主进程
   *   的 cwd（桌面端是 profile 目录），仓库的 `.git` 在它之外，围栏会拒绝
   *   `update-ref` 的锁文件写入。这类写入与工作区沙箱无关，不能因此静默失败。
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
      if (
        options.unconfined !== true &&
        sandbox !== undefined &&
        isRecord(policy) &&
        policy.mode !== undefined &&
        policy.mode !== 'danger-full-access'
      ) {
        const confined = await sandbox.confine(command, policy, controller.signal);
        if (Array.isArray(confined?.argv)) argv = confined.argv;
      }
      // 空树 id 取决于仓库的对象格式：每次真实命令都按当下的工作目录
      // 取一份（原始查询、以及调用方已显式给出 `GIT_ATTR_SOURCE` 时跳过）。
      const attrSource =
        options.raw === true || options.unconfined === true || options.env?.GIT_ATTR_SOURCE !== undefined
          ? undefined
          : await attrSourceFor(sessionId, options.cwd);
      const child = subprocess.spawn({
        argv,
        cwd: options.cwd,
        env: {
          ...GIT_ENV,
          ...(attrSource === undefined ? {} : { GIT_ATTR_SOURCE: attrSource }),
          ...(options.env ?? {}),
        },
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
   * 一个仓库的空树对象 id —— 也就是本插件用来"中和属性来源"的
   * `GIT_ATTR_SOURCE`。
   *
   * 空树 id 取决于仓库的对象格式（sha1 是 40 位十六进制，sha256 是 64 位），
   * 所以它在运行时按仓库算，而不是写死一个 sha1 常量：写死会让 sha256
   * 仓库的 `add`/`read-tree -u`/`checkout-index` 以
   * `fatal: bad --attr-source or GIT_ATTR_SOURCE` 失败，快照与恢复随之
   * 整体失效（而 `rev-parse`/`for-each-ref` 又不读属性，于是只有核心功能
   * 坏、且没有直接报错）。
   *
   * `git mktree` 读空 stdin 就产出当前仓库对象格式的空树；它不读属性，
   * 因此能在没有 `GIT_ATTR_SOURCE` 的原始调用里跑（`raw: true`），不会与
   * 调用方形成环。结果按工作目录缓存，同一仓库只问一次。
   * @param {string} sessionId - 所属会话（决定沙箱策略）。
   * @param {string|undefined} cwd - 这次调用的工作目录。
   * @returns {Promise<string|undefined>} 空树对象 id；无法解析（非仓库等）时 undefined。
   */
  const attrSourceFor = (sessionId, cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return Promise.resolve(undefined);
    const cached = attrSourceCache.get(cwd);
    if (cached !== undefined) return cached;
    const pending = runGit(sessionId, ['mktree'], { cwd, raw: true, stdin: '' })
      .then((result) => {
        const sha = result.code === 0 ? result.stdout.trim() : '';
        // 40（sha1）或 64（sha256）位小写十六进制。
        return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) ? sha : undefined;
      })
      .catch(() => undefined);
    attrSourceCache.set(cwd, pending);
    return pending;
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

  /**
   * 丢弃某个工作目录的 Git 派生缓存（filter 清单与空树 id）。工作目录
   * 改变时由上层调用：那份清单讲的是另一个仓库的配置，空树 id 讲的是
   * 另一个仓库的对象格式。
   * @param {string|undefined} cwd - 工作目录。
   * @returns {void}
   */
  const forgetFilterCache = (cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return;
    filterCache.delete(cwd);
    attrSourceCache.delete(cwd);
  };

  return { runGit, gitOk, forgetFilterCache };
}
