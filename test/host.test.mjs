/**
 * Host 侧的检查，用 `node test/host.test.mjs` 运行。
 *
 * 这些检查防范的是日志形状错误，而不是推理错误：整轮回退过去会追加一个空的
 * `developer/message` 替换，当前的会话格式会在下一次写入日志时拒绝它
 * （`developer/message turn must be a non-negative safe integer`），并在下一次
 * 重新打开时再次拒绝（`developer/message does not match an open
 * turn and step`）——回退在会话空闲时运行，而在没有打开轮次时，
 * 只有 `user/message` 可以替换表层跨度。
 *
 * 这些检查通过已注册的命令，针对真实的临时 Git 仓库驱动真正的 `apply()`：
 * 一个裸的 `subprocess` 缝隙直接运行 `git`，一个假会话提供一个表层，断言读取
 * 插件追加的事件。除文档化的缝隙外，不涉及任何 DSH 服务。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../index.js';
import { errorCode, errorReason, refPart } from '../src/host/util.js';
import { check, report } from './harness.mjs';

// ---------------------------------------------------------------------------
// 错误原因的归一（DSH 0.3.0-rc.1 起宿主的工具错误码有一部分改了名）
// ---------------------------------------------------------------------------

{
  // 已知的宿主码翻成中文，用户不会在一句话正中间看到 SUBPROCESS_*。
  const known = errorReason({ code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' });
  check('a known host code becomes a readable reason', known === '找不到 git 可执行文件', known);

  // 码后面还跟着细节时，细节要留着。
  const withDetail = errorReason({ code: 'SUBPROCESS_RUNNER_FAILED: fatal: not a git repository' });
  check(
    'a host code keeps its trailing detail',
    withDetail === 'Git 进程异常退出（fatal: not a git repository）',
    withDetail,
  );

  // 未知的码原样透传：猜一个中文解释比露出原始码更糟。
  const unknown = errorReason({ code: 'SOMETHING_NEW_FROM_A_LATER_DSH' });
  check('an unknown code passes through untouched', unknown === 'SOMETHING_NEW_FROM_A_LATER_DSH', unknown);

  // 分支判断必须仍然看得见原始码。
  check(
    'errorCode still reports the raw code for branching',
    errorCode({ message: 'NOT_A_GIT_REPOSITORY: nope' }).startsWith('NOT_A_GIT_REPOSITORY') === true,
  );

  // 插件自己的中文原因不该被二次翻译。
  const plain = errorReason('工作区不是 Git 仓库');
  check('a plain message is not translated', plain === '工作区不是 Git 仓库', plain);

  // 异常对象没有 code 时退回 message。
  const fromMessage = errorReason(new Error('spawn git ENOENT'));
  check('an error without a code falls back to its message', fromMessage === 'spawn git ENOENT', fromMessage);
}


const COMMAND = 'revert';
/** Host 用来标记一次对话回滚的消息来源种类。 */
const SOURCE_KIND = 'revert-files';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout?.trim() ?? '';
if (gitPath === '') {
  console.log('SKIP host tests: git is not on PATH');
  process.exit(0);
}

/**
 * 运行一条初始化期的 Git 命令，非零退出时大声报错。
 *
 * 固定用一份干净环境：某些夹具会临时设 `GIT_DIR` 之类的变量来模拟
 * "被继承的敌意环境"，而这个辅助函数是**测试自己**在看仓库，不该被
 * 那些变量重定向 —— 否则它会去看另一个仓库，然后报告"快照没建立"。
 */
const GIT_PROBE_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C' };
const git = (args, cwd) => {
  const outcome = spawnSync(gitPath, args, { cwd, encoding: 'utf8', env: GIT_PROBE_ENV });
  if (outcome.status !== 0) throw new Error(`git ${args.join(' ')}: ${outcome.stderr.trim()}`);
  return outcome.stdout;
};

/**
 * 插件驱动的 `subprocess` 缝隙：每次 Git 调用是一个真实的子进程，
 * 具备插件读取的收集输出与生命周期表层。
 */
const subprocess = {
  async resolveExecutable(name) {
    if (name !== 'git') throw new Error(`unexpected executable ${name}`);
    return gitPath;
  },
  spawn({ argv, cwd, env, signal, stdio }) {
    const stdin = stdio?.stdin;
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      // 插件会清空 Git 选择器，但不继承其他任何东西；真正的缝隙保留
      // 环境中的环境变量，因此 PATH 对 Git 的辅助程序依然可用。
      env: { ...process.env, ...env },
      signal,
      // `{ data }` 是这个缝隙的批量 stdin 形状：写完就关。回收用
      // `update-ref --stdin`，没有这一条它读到的永远是空输入。
      stdio: [typeof stdin === 'object' && stdin !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    if (typeof stdin === 'object' && stdin !== null) child.stdin.end(stdin.data);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const done = new Promise((resolve) => {
      child.on('error', (error) => resolve({ exitCode: null, error }));
      child.on('close', (code) => resolve({ exitCode: code }));
    });
    return {
      done,
      collected: {
        stdout: { readFrom: () => ({ text: stdout }) },
        stderr: { readFrom: () => ({ text: stderr }) },
      },
      terminate: () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已经退出了。
        }
      },
      waitForExit: async () => {},
    };
  },
};

/**
 * 下面每个测试夹具都通过它驱动 `apply()` 的 `ctx` 缝隙：按名称取服务、
 * 捕获的处理器与注册项，以及一个警告会被断言而非忽略的日志器——否则
 * 被吞掉的快照失败只会表现为超时。
 * @param {{sessionId: string, session: any, services?: Record<string, any>, seam?: any, cordis?: any}} options - 会话、任何额外服务、可选的 subprocess 缝隙，以及可选的 `ctx.parallel`/`ctx.registry`（强制删除要用的宿主边界）。
 * @returns {{ctx: any, handlers: Map<string, any>, tools: any[], commands: any[], warnings: string[], emitted: any[], children: any[]}} 该缝隙。
 */
const makeContext = ({ sessionId, session, services = {}, seam = subprocess, cordis = {} }) => {
  const handlers = new Map();
  const tools = [];
  const commands = [];
  const warnings = [];
  const emitted = [];
  const children = [];
  const ctx = {
    get(name) {
      if (name === 'subprocess') return seam;
      if (name === 'sessions') return services.sessions ?? { get: (id) => (id === sessionId ? session : undefined) };
      return services[name];
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
    emit: (name, ...args) => emitted.push([name, ...args]),
    tools: { register: (definition) => tools.push(definition) },
    commands: { register: (definition) => commands.push(definition) },
    // 子插件（删除会话的 Remote 服务）：与 Cordis 一样以 `new Cls(ctx, config)`
    // 构造类插件，并记下实例供检查直接驱动。
    plugin(Plugin, config) {
      const instance = new Plugin(ctx, config);
      children.push(instance);
      return instance;
    },
    logger: { warn: (message) => warnings.push(String(message)) },
    fs: {
      resolve: async (target) => target,
      deleteFile: async () => {},
    },
    ...(cordis.parallel === undefined ? {} : { parallel: cordis.parallel }),
    ...(cordis.registry === undefined ? {} : { registry: cordis.registry }),
  };
  return { ctx, handlers, tools, commands, warnings, emitted, children };
};

/**
 * 一个假的 Cordis 插件注册表，只提供强制删除读取的那一处：
 * `ctx.registry.values()` 里的每个 fiber 的 `_disposables`，其中
 * 标注为 `agentLoop.lifecycle(<id>)` 的那一个就是会话写句柄的生命周期。
 * @param {string} sessionId - 该生命周期所属的会话。
 * @param {() => void|Promise<void>} cleanup - 卸载时运行的清理。
 * @param {boolean} [labelIt] - 是否带上宿主真正使用的 effect 标签。
 * @returns {{values: () => Iterable<any>}} 注册表缝隙。
 */
const fakeRegistry = (sessionId, cleanup, labelIt = true) => {
  const effect = () => cleanup();
  if (labelIt) effect[Symbol.for('cordis.effect')] = { label: `agentLoop.lifecycle(${sessionId})`, children: [] };
  return { values: () => [{ fibers: [{ _disposables: [effect] }] }] };
};

// `refPart` 直接复用生产实现（`src/host/util.js`）：命名规则只能有一份。

/**
 * 一个刚 `git init` 好的临时仓库，可选的初始文件已经写完并 `add` 过。
 *
 * 每个夹具都以"空仓库 + 一点初始内容"开头，差别只在种子文件和前缀。
 * 种子内容全为空就不 `add` —— 空仓库的 `git add -A` 什么也不做。
 * @param {{prefix: string, seed?: Record<string, string>, initArgs?: string[]}} options -
 *   `mkdtemp` 前缀（让失败信息能指出是哪个夹具）、相对路径到内容的映射，
 *   以及追加给 `git init` 的参数（例如 `--object-format=sha256`）。
 * @returns {string} 仓库根目录。
 */
const seedRepo = ({ prefix, seed = {}, initArgs = ['-q'] }) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(['init', ...initArgs], repo);
  for (const [relative, contents] of Object.entries(seed)) {
    const target = path.join(repo, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  if (Object.keys(seed).length > 0) git(['add', '-A'], repo);
  return repo;
};

/**
 * 每个夹具都要的那个假会话：一个以 seq 为下标的日志、一个可写的表层，
 * 以及插件读取的同步日志访问器。
 *
 * 三个变体都由 `mode` 决定，这正是各夹具本来就在手写的差别：
 * - `'record'`（默认）—— 追加进日志并放进 `appended`，供断言检查插件写了什么；
 * - `'throw'` —— 任何追加都直接失败，用于"这条路径不该碰对话"的断言；
 * - `'plain'` —— 追加进日志但不记录，用于只关心日志形状的夹具。
 * @param {{sessionId: string, cwd: string, mode?: 'record'|'throw'|'plain', message?: string}} options -
 *   会话 id、工作目录、追加行为，以及 `'throw'` 时抛出的文案。
 * @returns {{session: any, log: any[], appended: any[], push: (event: any) => any}} 会话及其日志。
 */
const fakeSession = ({ sessionId, cwd, mode = 'record', message = 'this harness never appends to the log' }) => {
  /** @type {any[]} */
  const log = [];
  /** @type {any[]} */
  const appended = [];
  const push = (event) => {
    log[event.seq] = event;
    return event;
  };
  const append = {
    record(type, data, opts) {
      const event = { type, seq: log.length, time: Date.now(), data, ...(opts ?? {}) };
      push(event);
      appended.push(event);
      return event;
    },
    plain(type, data, opts) {
      const event = { type, seq: log.length, time: Date.now(), data, ...(opts ?? {}) };
      log.push(event);
      return event;
    },
    throw() {
      throw new Error(message);
    },
  }[mode];
  const session = {
    id: sessionId,
    header: { cwd },
    surface: { nodes: [] },
    eventAt: (seq) => log[seq],
    snapshotEvents: () => log,
    append,
  };
  return { session, log, appended, push };
};

/**
 * 同样的缝隙，但在每个子进程退出后加一个固定延迟：它拓宽了两个重叠请求
 * 交错执行各自 Git 调用的窗口，而这正是会话锁必须封住的窗口。
 */
const slowSubprocess = {
  ...subprocess,
  spawn(spec) {
    const child = subprocess.spawn(spec);
    return {
      ...child,
      done: child.done.then(async (outcome) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return outcome;
      }),
    };
  },
};

/**
 * 轮询直到某一轮的某个快照 ref 存在。ref 的会话部分现在带有摘要，
 * 因此测试按轮次而不是按名称查询，并且一旦记录到快照失败就立即以该原因
 * 结束等待，而不是等到整个超时结束。
 * @param {string} repo - 仓库根目录。
 * @param {number} turn - 等待其快照的轮次。
 * @param {string[]} warnings - 捕获到的 `ctx.logger.warn` 消息。
 * @param {number} [timeoutMs] - 持续轮询的时长。
 * @returns {Promise<string>} ref 名称。
 */
const waitForTurnRef = async (repo, turn, warnings = [], timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (warnings.length > 0) throw new Error(`the snapshot failed: ${warnings.join('; ')}`);
    const probe = spawnSync(gitPath, ['for-each-ref', '--format=%(refname)', 'refs/dsh/revert-files'], {
      cwd: repo,
      encoding: 'utf8',
      env: GIT_PROBE_ENV,
    });
    const ref = probe.stdout
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.endsWith(`/turn-${turn}`));
    if (ref !== undefined) return ref;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for the turn ${turn} snapshot`);
};

/**
 * 造一个"第一轮开始"事件，并等它的快照 ref 落盘。
 */
const openFirstTurn = async ({ log, handlers, session, repo, warnings }) => {
  /** @type {any} */
  const opened = { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } };
  log[0] = opened;
  handlers.get('session/event')(session, opened);
  await waitForTurnRef(repo, 1, warnings);
};

/**
 * 让被跟踪的文件 `dist` 变成同名目录，里面放被忽略的构建产物。
 */
const distBecomesDirectoryWithBuild = (repo) => {
  fs.rmSync(path.join(repo, 'dist'));
  fs.mkdirSync(path.join(repo, 'dist'));
  fs.writeFileSync(path.join(repo, 'dist', 'bundle.js'), 'PRECIOUS-BUILD\n');
};

/**
 * 整轮回退必须走过的表层布局。`headSeq` 是第一个节点相对于轮次边界的位置，
 * `headKind` 是该节点是什么，`shadowed` 是正确的替换必须覆盖的节点。
 */
const LAYOUTS = [
  { name: 'head-before', headSeq: 0, headKind: 'system', shadowed: [3] },
  { name: 'head-inside', headSeq: 2, headKind: 'system', shadowed: [3] },
  // 只有节点 0 承载系统提示词时它才受保护；某一轮自己的第一个节点位于
  // 边界处或边界之后，同样必须被遮蔽。
  { name: 'user-node-zero', headSeq: 2, headKind: 'user', shadowed: [2, 3] },
];

/**
 * 驱动一次整轮回退，并返回插件追加的检查点。
 * @param {{headSeq: number, headKind: string}} layout - 表层布局。
 * @returns {Promise<{checkpoint: any, shadowed: number[], boundary: number, repo: string}>}
 */
const revertOnce = async (layout) => {
  const sessionId = 'session-host-test';
  const repo = seedRepo({ prefix: 'dsh-revert-host-', seed: { 'tracked.txt': 'before\n' } });

  const { session, log, appended, push } = fakeSession({ sessionId, cwd: repo });
  const emit = (event) => {
    push(event);
    handlers.get('session/event')(session, event);
  };

  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);

  // 插件要走的表层布局：节点 0 既可能是轮次边界之前的系统头部，也可能是
  // 边界之后的（真实的 Harness 会把系统提示词追加进第一个轮次内部）。
  const headSeq = layout.headSeq;
  const boundary = 1;
  push(
    layout.headKind === 'user'
      ? { type: 'user/message', seq: headSeq, time: 0, data: { id: 'u0', role: 'user', content: [], source: { kind: 'user' } }, surfaceOp: 'append' }
      : { type: 'system/message', seq: headSeq, time: 0, data: { message: { role: 'system', content: [] } }, surfaceOp: 'append' },
  );
  emit({ type: 'turn/start', seq: boundary, time: 0, data: { turn: 1 } });
  push({ type: 'user/message', seq: 3, time: 0, data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } }, surfaceOp: 'append' });
  emit({ type: 'turn/end', seq: 4, time: 0, data: { turn: 1, reason: { kind: 'completed' } } });
  session.surface.nodes = [headSeq, 3].sort((left, right) => left - right);

  await waitForTurnRef(repo, 1, warnings);
  // 该轮次在快照之后创建了这个路径，因此恢复有工作要做。
  fs.writeFileSync(path.join(repo, 'created-by-turn.txt'), 'after\n');

  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  if (handler === undefined) throw new Error('the plugin registered no /revert command');
  const outcome = await handler({ agent: { id: sessionId }, rawInput: '--turn 1' });

  const checkpoint = appended.at(-1);
  const leftover = fs.existsSync(path.join(repo, 'created-by-turn.txt'));
  return { checkpoint, shadowed: layout.shadowed, boundary, repo, outcome, leftover, warnings };
};

const produced = [];
for (const layout of LAYOUTS) {
  try {
    produced.push({ label: layout.name, ...(await revertOnce(layout)) });
  } catch (error) {
    check(`the revert completes (${layout.name})`, false, String(error?.message ?? error));
  }
}

for (const { label, checkpoint, shadowed, boundary, repo, outcome, leftover, warnings } of produced) {
  const detail = JSON.stringify(checkpoint ?? null).slice(0, 300);
  check(`the revert reports success (${label})`, outcome?.kind === 'success', JSON.stringify(outcome));
  // 端到端恢复：该轮次在快照之后创建的路径已消失。
  check(`the revert removes the file the turn created (${label})`, leftover === false, String(leftover));
  check(`the revert logs no snapshot warning (${label})`, warnings.length === 0, JSON.stringify(warnings));
  check(`the checkpoint is a user/message (${label})`, checkpoint?.type === 'user/message', detail);
  check(`the checkpoint carries the user role (${label})`, checkpoint?.data?.role === 'user', detail);
  check(`the checkpoint content is empty (${label})`, same(checkpoint?.data?.content, []), detail);
  check(`the checkpoint id is a nonempty string (${label})`, typeof checkpoint?.data?.id === 'string' && checkpoint.data.id !== '', detail);
  check(
    `the checkpoint source marks this plugin (${label})`,
    checkpoint?.data?.source?.kind === SOURCE_KIND &&
      checkpoint.data.source.from === 1 &&
      checkpoint.data.source.to === 1,
    detail,
  );
  check(
    `the checkpoint replaces exactly the reverted surface span (${label})`,
    same(checkpoint?.surfaceOp, { op: 'replace', startSeq: shadowed[0], endSeq: shadowed.at(-1) }),
    detail,
  );
  const cited = Array.isArray(checkpoint?.sourceEventSeqs) ? checkpoint.sourceEventSeqs : [];
  check(
    `the checkpoint cites every shadowed node and the boundary (${label})`,
    shadowed.every((seq) => cited.includes(seq)) && cited.includes(boundary),
    JSON.stringify(cited),
  );
  // 当前格式在这里用不到 turn/step，加上它们会让日志无法阅读：
  // 只有处于打开状态的轮次和步骤才能携带它们。
  check(`the checkpoint adds no turn/step coordinates (${label})`, !Object.hasOwn(checkpoint?.data ?? {}, 'turn'), detail);
  fs.rmSync(repo, { recursive: true, force: true });
}

/**
 * 上面的轮次级检查看不到的两条缝隙：`fs/*-intent` 瀑布式交接，以及命令
 * 解析器对不可用参数的拒绝。两者都是桩替身承担真实契约的地方，因此各自
 * 拥有一个回归。监听器在插槽期望 `FsWriteIntent` 的地方返回快照哈希，
 * 会弄坏已发布的写入工具；解析器把拼写错误变成“当前轮次”，
 * 就会回退错误的东西。
 * @returns {Promise<object>} 观察到的缝隙行为。
 */
const seamsOnce = async () => {
  const sessionId = 'session-seams';
  const repo = seedRepo({ prefix: 'dsh-revert-seams-', seed: { 'tracked.txt': 'before\n' } });
  const seedTree = git(['write-tree'], repo).trim();

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'the seam harness never appends to the log' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);

  await openFirstTurn({ log, handlers, session, repo, warnings });

  // 该轮次随后写入了这个文件：走兜底回退会明显地撤销它。
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after\n');

  let nextCalls = 0;
  const decision = { kind: 'replaceIfVersion', version: 'v1' };
  const handed = await handlers.get('fs/edit-intent')(
    { targetKey: path.join(repo, 'tracked.txt'), displayPath: 'tracked.txt' },
    { agent: { id: sessionId, session } },
    () => {
      nextCalls += 1;
      return decision;
    },
  );

  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const asAgent = (rawInput) => handler({ agent: { id: sessionId }, rawInput });
  const refusedTurn = await asAgent('--turn abc');
  const fileAfter = fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8');
  const refusedSeq = await asAgent('--seq 1');
  // 反悔令牌是毫秒时间戳（> 0）：0 永远命中不了任何反悔点，必须像
  // `--turn 0` 那样在解析层就拒绝。
  const refusedUndoZero = await asAgent('--undo 0');

  // 另一个会话在这个仓库里留下的快照，或者一个不属于本会话命名空间的
  // ref，都不得出现在本会话的列表里。
  git(['update-ref', 'refs/dsh/revert-files/some-other-session/turn-9', seedTree], repo);
  const listText = (await asAgent('--list')).text ?? '';

  fs.rmSync(repo, { recursive: true, force: true });
  return { handed, nextCalls, refusedTurn, refusedSeq, refusedUndoZero, fileAfter, listText, warnings };
};

/**
 * 通过变更审查坐标驱动一次单文件回退——这条入口与插件共用文件定位器。
 * 计划必须报出该文件且不做任何改动；回退必须写回快照的字节，
 * 且不触碰它的邻居。
 * @returns {Promise<object>} 观察到的行为。
 */
const coordinateOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-file-'));
  const sessionId = 'session-file-test';
  const workspace = path.join(repo, 'src');
  const outside = path.join(repo, 'other');
  git(['init', '-q'], repo);
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(outside, 'b.txt'), 'b1\n');
  fs.writeFileSync(path.join(repo, 'keep.txt'), 'keep\n');
  git(['add', '-A'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'a single-file revert never touches the conversation' });
  // 审查标签页自己的摘要。`path` 在工作目录内部时相对于 cwd，
  // 在外部时是绝对路径，而 `display` 是 Host 对同一文件的
  // 面向人的呈现。
  const SEQ = 5;
  // 记录器在仓库之外捕获的一个文件：没有任何快照覆盖它。
  const stray = path.join(os.tmpdir(), `dsh-revert-stray-${String(Date.now())}.txt`);
  fs.writeFileSync(stray, 'stray\n');
  const summary = {
    turn: 1,
    cwd: workspace,
    files: [
      { path: 'a.txt', display: 'a.txt' },
      { path: path.join(outside, 'b.txt'), display: '../other/b.txt' },
      { path: stray, display: `~/${path.basename(stray)}` },
    ],
  };
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    services: { workspaceChanges: { summary: (id, seq) => (id === sessionId && seq === SEQ ? summary : undefined) } },
  });
  apply(ctx);

  await openFirstTurn({ log, handlers, session, repo, warnings });

  const file = path.join(workspace, 'a.txt');
  const neighbour = path.join(outside, 'b.txt');
  fs.writeFileSync(file, 'a2\n');
  fs.writeFileSync(neighbour, 'b2\n');
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const asAgent = (rawInput) => handler({ agent: { id: sessionId }, rawInput });

  const plan = await asAgent(`--seq ${SEQ} --index 0 --plan`);
  const afterPlan = fs.readFileSync(file, 'utf8');
  const applied = await asAgent(`--seq ${SEQ} --index 0`);
  const afterRevert = fs.readFileSync(file, 'utf8');
  const keep = fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8');

  // 工作目录之外的文件：报告必须像审查标签页那样称呼它，
  // 而不是用它的绝对路径。
  const outsidePlan = await asAgent(`--seq ${SEQ} --index 1 --plan`);
  const afterOutsidePlan = fs.readFileSync(neighbour, 'utf8');
  const outsideApplied = await asAgent(`--seq ${SEQ} --index 1`);
  const afterOutsideRevert = fs.readFileSync(neighbour, 'utf8');

  const strayOutcome = await asAgent(`--seq ${SEQ} --index 2`);
  // 单文件回退用一份临时索引（`<私有索引>.one`）。它是这一次调用的产物，
  // 调用结束就该消失 —— 留着它，Git 目录里会按会话慢慢堆起三份文件。
  const scratchLeftovers = fs
    .readdirSync(path.join(repo, '.git'))
    .filter((name) => name.startsWith('dsh-revert-files.index.') && name.endsWith('.one'));
  fs.rmSync(stray, { force: true });
  fs.rmSync(repo, { recursive: true, force: true });
  return {
    scratchLeftovers,
    plan,
    afterPlan,
    applied,
    afterRevert,
    keep,
    outsidePlan,
    afterOutsidePlan,
    outsideApplied,
    afterOutsideRevert,
    strayOutcome,
    repo,
    warnings,
  };
};

/**
 * 从不同轮次驱动两次重叠的单文件回退。两者共用会话的私有索引和临时索引，
 * 因此未串行化的一对调用可能把另一个请求的 blob 写到目标路径上；
 * 每个文件最终必须是它自己那一轮的字节。
 * @returns {Promise<object>} 观察到的文件内容与日志中的警告。
 */
const raceOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-race-'));
  const sessionId = 'session-race-test';
  const fileA = path.join(repo, 'a.txt');
  const fileB = path.join(repo, 'b.txt');
  git(['init', '-q'], repo);
  fs.writeFileSync(fileA, 'a1\n');
  git(['add', '-A'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'the race harness never touches the conversation' });
  // 两条变更记录，各指名某一轮的某一个文件。
  const SEQ_A = 4;
  const SEQ_B = 6;
  const summaries = new Map([
    [SEQ_A, { turn: 1, cwd: repo, files: [{ path: 'a.txt', display: 'a.txt' }] }],
    [SEQ_B, { turn: 2, cwd: repo, files: [{ path: 'b.txt', display: 'b.txt' }] }],
  ]);
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    seam: slowSubprocess,
    services: { workspaceChanges: { summary: (id, seq) => (id === sessionId ? summaries.get(seq) : undefined) } },
  });
  apply(ctx);

  // 第 1 轮的变更前镜像：a1 和 b1。
  fs.writeFileSync(fileB, 'b1\n');
  /** @type {any} */
  const first = { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } };
  log[0] = first;
  handlers.get('session/event')(session, first);
  await waitForTurnRef(repo, 1, warnings);

  // 第 2 轮的变更前镜像：a2 和 b2。
  fs.writeFileSync(fileA, 'a2\n');
  fs.writeFileSync(fileB, 'b2\n');
  /** @type {any} */
  const second = { type: 'turn/start', seq: 1, time: 0, data: { turn: 2 } };
  log[1] = second;
  handlers.get('session/event')(session, second);
  await waitForTurnRef(repo, 2, warnings);

  // 两个请求共同起始的工作区。
  fs.writeFileSync(fileA, 'a3\n');
  fs.writeFileSync(fileB, 'b3\n');

  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const [outcomeA, outcomeB] = await Promise.all([
    handler({ agent: { id: sessionId }, rawInput: `--seq ${SEQ_A} --index 0` }),
    handler({ agent: { id: sessionId }, rawInput: `--seq ${SEQ_B} --index 0` }),
  ]);

  const a = fs.readFileSync(fileA, 'utf8');
  const b = fs.readFileSync(fileB, 'utf8');
  fs.rmSync(repo, { recursive: true, force: true });
  return { a, b, warnings, report: JSON.stringify({ a: outcomeA, b: outcomeB }).slice(0, 400) };
};

/**
 * 一个工作目录在两个仓库之间移动的会话。快照必须跟随它——第 2 轮的
 * 变更前镜像属于会话当前所在的仓库——而回退绝不能伸进它已经离开的那个。
 * `working_directory` 工具让这件事无需用户操作即可触达。
 * @returns {Promise<object>} 两个仓库的观察状态与各报告。
 */
const cwdSwitchOnce = async () => {
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-cwd-a-'));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-cwd-b-'));
  const sessionId = 'session-cwd-test';
  for (const repo of [repoA, repoB]) {
    git(['init', '-q'], repo);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'before\n');
    git(['add', '-A'], repo);
  }

  const { session, log, appended, push } = fakeSession({ sessionId, cwd: repoA });
  const emit = (event) => {
    push(event);
    handlers.get('session/event')(session, event);
  };

  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  // 第 1 轮属于第一个仓库；它的快照落在那里。
  emit({ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  await waitForTurnRef(repoA, 1, warnings);
  // 第 1 轮在快照之后创建了一个文件，然后会话移动到仓库 B。
  fs.writeFileSync(path.join(repoA, 'created-in-a.txt'), 'a\n');
  emit({ type: 'working-directory/change', seq: 1, time: 0, data: { cwd: repoB } });
  session.header.cwd = repoB;

  // 第 2 轮的变更前镜像必须来自会话当前所在的仓库。
  emit({ type: 'turn/start', seq: 2, time: 0, data: { turn: 2 } });
  await waitForTurnRef(repoB, 2, warnings);
  fs.writeFileSync(path.join(repoB, 'tracked.txt'), 'after\n');

  const report = await asAgent('--turn 2');
  // 第 1 轮的历史位于会话离开的那个仓库中，而不是这一个。
  const stale = await asAgent('--turn 1');
  const refs = (repo) => git(['for-each-ref', '--format=%(refname)', 'refs/dsh/revert-files'], repo);
  const value = {
    report,
    stale,
    aKept: fs.readFileSync(path.join(repoA, 'created-in-a.txt'), 'utf8'),
    bRestored: fs.readFileSync(path.join(repoB, 'tracked.txt'), 'utf8'),
    aHasTurn2: refs(repoA).includes('/turn-2'),
    bHasTurn1: refs(repoB).includes('/turn-1'),
    bHasTurn2: refs(repoB).includes('/turn-2'),
    appended,
    warnings,
  };
  fs.rmSync(repoA, { recursive: true, force: true });
  fs.rmSync(repoB, { recursive: true, force: true });
  return value;
};

/**
 * 一个只承载系统提示词的表层。该格式保护节点 0，并且只允许
 * `system/message` 覆盖它，因此在那个位置做 `user/message` 替换会在追加时
 * 被拒绝；既然没有其他节点，也就没有轮次内容可遮蔽，
 * 回退必须说明这一点而不是硬试。
 * @returns {Promise<object>} 报告、文件结果以及追加的日志。
 */
const headOnlyOnce = async () => {
  const sessionId = 'session-head-only';
  const repo = seedRepo({ prefix: 'dsh-revert-head-', seed: { 'tracked.txt': 'before\n' } });

  const { session, log, appended, push } = fakeSession({ sessionId, cwd: repo });
  const emit = (event) => {
    push(event);
    handlers.get('session/event')(session, event);
  };

  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  emit({ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  // 系统提示词就是整个表层，而它落在这个轮次内部。
  push({
    type: 'system/message',
    seq: 1,
    time: 0,
    data: { message: { role: 'system', content: [] } },
    surfaceOp: 'append',
  });
  session.surface.nodes = [1];
  // 回退在会话空闲时运行；一个处于打开状态的轮次只会恢复文件
  // （即文档化的行为），绝不会走到表层遍历。
  emit({ type: 'turn/end', seq: 2, time: 0, data: { turn: 1, reason: { kind: 'completed' } } });
  fs.writeFileSync(path.join(repo, 'created-by-turn.txt'), 'after\n');

  const outcome = await commands.find((definition) => definition.name === COMMAND)?.handler({
    agent: { id: sessionId },
    rawInput: '--turn 1',
  });
  const leftover = fs.existsSync(path.join(repo, 'created-by-turn.txt'));
  fs.rmSync(repo, { recursive: true, force: true });
  return { outcome, leftover, appended, warnings };
};

/**
 * 运行一个测试夹具，并把它的值交给对应的检查。抛异常的测试夹具
 * （比如始终没有落地的快照）会变成一个具名失败，而不是一个会掩盖
 * 其后所有结果的未捕获崩溃。
 * @param {string} label - 测试夹具抛出异常时使用的名称。
 * @param {() => Promise<any>} run - 该测试夹具。
 * @param {(value: any) => void} assert - 成功时要运行的检查。
 */
const harness = async (label, run, assert) => {
  let value;
  try {
    value = await run();
  } catch (error) {
    check(`${label} completes`, false, String(error?.message ?? error));
    return;
  }
  assert(value);
};

await harness('the seams harness', seamsOnce, (seams) => {
  check(
    'the intent waterfall hands the decision back',
    same(seams.handed, { kind: 'replaceIfVersion', version: 'v1' }),
    JSON.stringify(seams.handed),
  );
  check('the intent waterfall calls the rest of the chain once', seams.nextCalls === 1, String(seams.nextCalls));
  check('a bad --turn is refused', seams.refusedTurn?.kind === 'error', JSON.stringify(seams.refusedTurn));
  check('a refused revert changes nothing', seams.fileAfter === 'after\n', JSON.stringify(seams.fileAfter));
  check('--seq without --index is refused', seams.refusedSeq?.kind === 'error', JSON.stringify(seams.refusedSeq));
  check(
    '--undo 0 is refused',
    seams.refusedUndoZero?.kind === 'error' && seams.refusedUndoZero.text.includes('大于 0'),
    JSON.stringify(seams.refusedUndoZero),
  );
  check("another session's ref stays out of the list", !seams.listText.includes('第 9 轮'), seams.listText);
  check('the seams harness logged no snapshot warning', seams.warnings.length === 0, JSON.stringify(seams.warnings));
});

await harness('the overlapping-restore harness', raceOnce, (race) => {
  check('an overlapping restore keeps its own turn bytes', race.a === 'a1\n', `${JSON.stringify(race.a)} ${race.report}`);
  check('the other overlapping restore keeps its own turn bytes', race.b === 'b2\n', `${JSON.stringify(race.b)} ${race.report}`);
  check('the race harness logged no snapshot warning', race.warnings.length === 0, JSON.stringify(race.warnings));
});

/**
 * `workspaceChanges` 缺席时，单文件回退的坐标必须能从日志里重建。
 *
 * DSH 0.3.0-rc.1 起工作区改动记录给每条 Git 命令定了 3 秒超时，
 * 超时的那一轮会跳过改动卡片，于是 `workspaceChanges.summary()` 返回
 * undefined。记录器也只活在本次运行里，重启后同样的 seq 已经无主。
 * 两种情况都不该把一次可以恢复的操作说成不可恢复。
 */
const coordinateFallbackOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-coord-'));
  const sessionId = 'session-coord-fallback';
  git(['init', '-q'], repo);
  fs.writeFileSync(path.join(repo, 'kept.txt'), 'before\n');
  fs.writeFileSync(path.join(repo, 'doomed.txt'), 'before\n');
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'base'], repo);

  const { session, push } = fakeSession({ sessionId, cwd: repo });
  const emit = (event) => {
    push(event);
    handlers.get('session/event')(session, event);
  };

  // 刻意不提供 `workspaceChanges`：这正是超时/重启之后的现场。
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  emit({ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);

  // 这一轮的改动由 `workspace/changes` 事件宣布，记录器却答不上来。
  fs.writeFileSync(path.join(repo, 'doomed.txt'), 'after\n');
  const announce = (seq, data) =>
    push({ type: 'workspace/changes', seq, time: 0, data });

  // 0.3 的日志形状：事件只带轮次，清单只在宿主内存里。
  announce(1, { turn: 1 });
  // 旧版日志把清单也写进了事件。
  announce(2, { turn: 1, cwd: repo, files: [{ path: 'doomed.txt', display: 'doomed.txt' }, { path: 'kept.txt' }] });
  // 超时的那一轮：日志里什么都没有。

  const value = {
    bare: await asAgent('--seq 1 --index 0'),
    listed: await asAgent('--seq 2 --index 0 --plan'),
    refused: await asAgent('--seq 2 --index 9'),
    absent: await asAgent('--seq 7 --index 0'),
    doomed: fs.readFileSync(path.join(repo, 'doomed.txt'), 'utf8'),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return value;
};

await harness('the coordinate-fallback harness', coordinateFallbackOnce, (fallback) => {
  const text = (outcome) => String(outcome?.text ?? '');
  // 三种情形各说各的，都指向按整轮回退这条仍然可走的路。
  check(
    'a log without the file list names the restart cause',
    text(fallback.bare).includes('重启后已取不到') && text(fallback.bare).includes('--turn N'),
    text(fallback.bare),
  );
  check(
    'a log that carries the list still resolves the coordinate',
    fallback.listed?.kind === 'success' && text(fallback.listed).includes('doomed.txt'),
    text(fallback.listed),
  );
  check(
    'an out-of-range index is still refused',
    text(fallback.refused).includes('没有这个文件下标'),
    text(fallback.refused),
  );
  check(
    'a skipped recording names the timeout and the whole-turn route',
    text(fallback.absent).includes('3 秒') && text(fallback.absent).includes('--turn N'),
    text(fallback.absent),
  );
  // 预览不改动任何东西。
  check('the plans change nothing', fallback.doomed === 'after\n', fallback.doomed);
  check('the fallback logged no snapshot warning', fallback.warnings.length === 0, JSON.stringify(fallback.warnings));
});

await harness('the working-directory harness', cwdSwitchOnce, (switched) => {
  check('a snapshot after a directory change lands in the new repository', switched.bHasTurn2, JSON.stringify(switched));
  check('the old repository gets no snapshot for the new turn', !switched.aHasTurn2, JSON.stringify(switched));
  check('the new repository has no history for the old turn', !switched.bHasTurn1, JSON.stringify(switched));
  check('the revert restores the new repository', switched.bRestored === 'before\n', JSON.stringify(switched.bRestored));
  check('the revert leaves the old repository alone', switched.aKept === 'a\n', JSON.stringify(switched.aKept));
  check(
    'an old turn is reported as having no snapshot here',
    // 整句断言：只查子串会让「第 第 1 轮」这类重复措辞溜过去。
    switched.stale?.kind === 'error' && switched.stale.text === '第 1 轮没有可用的快照，无法回退。',
    JSON.stringify(switched.stale),
  );
  check('the working-directory harness logged no snapshot warning', switched.warnings.length === 0, JSON.stringify(switched.warnings));
});

await harness('the system-only-surface harness', headOnlyOnce, (head) => {
  check('a surface holding only the system prompt reverts its files', head.outcome?.kind === 'success', JSON.stringify(head.outcome));
  check('the revert removes the file the turn created', head.leftover === false, String(head.leftover));
  check('no replacement over the protected head is appended', head.appended.length === 0, JSON.stringify(head.appended));
  check(
    'the report says the conversation was already rolled back',
    String(head.outcome?.text ?? '').includes('此前已经撤回') && !String(head.outcome?.text ?? '').includes('未能撤回'),
    String(head.outcome?.text),
  );
  check('the system-only-surface harness logged no snapshot warning', head.warnings.length === 0, JSON.stringify(head.warnings));
});

// --- 只有整轮回退才请求批准 ---------------------------------------------
// 该工具可以改变工作区和模型自己的历史；`list` 和 `plan` 不行。
// 这个决策来自已发布流水线的 `ask`：它通过 `ctx.approval` 转达提示，
// 并在没有组合任何应答者时按失败关闭处理。
const gateSeam = makeContext({ sessionId: 'session-gate', session: {} });
apply(gateSeam.ctx);
const gate = gateSeam.handlers.get('tools/pre-execute');
const nextDecision = { kind: 'allow' };
let gateNext = 0;
const gateNextFn = () => {
  gateNext += 1;
  return nextDecision;
};
const gated = await gate({ name: 'revert_files', arguments: { action: 'revert', turn: 2 } }, gateNextFn);
check('the revert tool asks for approval', gated?.kind === 'ask', JSON.stringify(gated));
check('the approval names the turn', String(gated?.reason ?? '').includes('第 2 轮'), String(gated?.reason));
check('an asking gate does not fall through', gateNext === 0, String(gateNext));
const gatedLatest = await gate({ name: 'revert_files', arguments: { action: 'revert' } }, gateNextFn);
check(
  'a turn-less revert still asks for approval',
  gatedLatest?.kind === 'ask' && String(gatedLatest.reason).includes('最新一轮'),
  JSON.stringify(gatedLatest),
);
// `gate` 在上面已经被调用过了：没注册的话早就抛了，所以
// `typeof gate === 'function'` 恒真。真正值得断言的是它注册在
// **正确的槽位**上 —— 换成别的槽位就不会被工具层调用。
check(
  'the gate is registered on the pre-execute slot',
  gateSeam.handlers.has('tools/pre-execute') && gateSeam.handlers.get('tools/pre-execute') === gate,
);
check(
  'the plan action falls through untouched',
  (await gate({ name: 'revert_files', arguments: { action: 'plan' } }, gateNextFn)) === nextDecision && gateNext === 1,
  String(gateNext),
);
check('another tool falls through untouched', (await gate({ name: 'read' }, gateNextFn)) === nextDecision && gateNext === 2, String(gateNext));
check(
  'a malformed request falls through untouched',
  (await gate({ name: 'revert_files' }, gateNextFn)) === nextDecision && gateNext === 3,
  String(gateNext),
);
check('the tool is still registered', gateSeam.tools.some((tool) => tool.name === 'revert_files'));

await harness('the single-file harness', coordinateOnce, (single) => {
  check('the file plan reports success', single.plan?.kind === 'success', JSON.stringify(single.plan));
  check('the file plan names the file', String(single.plan?.text ?? '').includes('a.txt'), String(single.plan?.text));
  check(
    'the file plan previews a restore',
    String(single.plan?.text ?? '').includes('已修改，将写回原文'),
    String(single.plan?.text),
  );
  check('the file plan changes nothing', single.afterPlan === 'a2\n', JSON.stringify(single.afterPlan));
  check('the file revert reports success', single.applied?.kind === 'success', JSON.stringify(single.applied));
  check('the file revert writes the snapshot bytes back', single.afterRevert === 'a1\n', JSON.stringify(single.afterRevert));
  check('the file revert leaves its neighbour alone', single.keep === 'keep\n', JSON.stringify(single.keep));
  check('the file revert logged no snapshot warning', single.warnings.length === 0, JSON.stringify(single.warnings));
  check('the outside file plan reports success', single.outsidePlan?.kind === 'success', JSON.stringify(single.outsidePlan));
  check(
    'the report names an outside file the way the review tab does',
    String(single.outsidePlan?.text ?? '').includes('../other/b.txt') &&
      !String(single.outsidePlan?.text ?? '').includes(single.repo),
    String(single.outsidePlan?.text),
  );
  check('the outside file plan changes nothing', single.afterOutsidePlan === 'b2\n', JSON.stringify(single.afterOutsidePlan));
  check('the outside file revert reports success', single.outsideApplied?.kind === 'success', JSON.stringify(single.outsideApplied));
  check('the outside file revert writes the snapshot bytes back', single.afterOutsideRevert === 'b1\n', JSON.stringify(single.afterOutsideRevert));
  check('a path outside the repository is refused', single.strayOutcome?.kind === 'error', JSON.stringify(single.strayOutcome));
  check(
    'the refusal says the path is outside the repository',
    String(single.strayOutcome?.text ?? '').includes('不在当前 Git 仓库内'),
    String(single.strayOutcome?.text),
  );
  // 单文件回退与整轮回退是同一种破坏性操作，只是粒度更细，所以它也必须
  // 在动手之前留下一个回头路 —— 而且这个令牌要真的能走回去。
  const token = /--undo (\d+)/.exec(String(single.applied?.text ?? ''))?.[1];
  check('the file revert leaves an undo point', token !== undefined, String(single.applied?.text));
  check(
    'the file revert report says the undo point restores files only',
    String(single.applied?.text ?? '').includes('反悔'),
    String(single.applied?.text),
  );
  check(
    'the single-file revert leaves no scratch index behind',
    single.scratchLeftovers.length === 0,
    JSON.stringify(single.scratchLeftovers),
  );
});

/**
 * 单文件回退必须与整轮回退一样点名"会被连带删除的忽略文件"。
 *
 * 夹具把被跟踪的文件 `dist` 在这一轮换成同名目录，里面放被忽略的构建
 * 产物。整轮回退会警告的正是这个形状；单文件回退（审查面板里的那个
 * 按钮）以前什么都不说就把它删了 —— 用户看到的是"恢复了 1 个文件"，
 * 而实际代价是一份无法恢复的产物。
 * @returns {Promise<object>} 预览、执行报告与文件系统状态。
 */
const fileCasualtyOnce = async () => {
  const sessionId = 'session-file-casualty';
  const repo = seedRepo({ prefix: 'dsh-revert-file-casualty-', seed: { '.gitignore': 'dist/\n', dist: 'tracked-file\n' } });
  git(['commit', '-qm', 'init'], repo);
  const SEQ = 7;
  const summary = { turn: 1, cwd: repo, files: [{ path: 'dist', display: 'dist' }] };
  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    services: { workspaceChanges: { summary: (id, seq) => (id === sessionId && seq === SEQ ? summary : undefined) } },
  });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };
  const revert = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  // 该轮把被跟踪的文件 dist 换成目录，里面放被忽略的构建产物。
  distBecomesDirectoryWithBuild(repo);
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

  const plan = await revert(`--seq ${SEQ} --index 0 --plan`);
  const planText = String(plan?.text ?? '');
  const buildBeforeApply = fs.existsSync(path.join(repo, 'dist', 'bundle.js'));
  const applied = await revert(`--seq ${SEQ} --index 0`);
  const distIsFile = fs.existsSync(path.join(repo, 'dist')) && fs.statSync(path.join(repo, 'dist')).isFile();
  const buildSurvived = fs.existsSync(path.join(repo, 'dist', 'bundle.js'));
  fs.rmSync(repo, { recursive: true, force: true });
  return { planText, appliedText: String(applied?.text ?? ''), buildBeforeApply, distIsFile, buildSurvived, warnings };
};

await harness('the file-casualty harness', fileCasualtyOnce, (value) => {
  check('the file plan leaves the ignored build output alone', value.buildBeforeApply === true, 'the plan mutated the worktree');
  check('the single-file revert still restores the tracked file', value.distIsFile === true, 'dist is not a file');
  check('the ignored build output is gone after the revert', value.buildSurvived === false, 'nothing was lost, so this case is stale');
  // 这一对是这次修复的核心：不加这两句，用户点一下按钮就静默丢一份产物。
  check(
    'the single-file preview names the ignored file it will delete',
    value.planText.includes('dist/bundle.js'),
    value.planText,
  );
  check(
    'the single-file report names it after the fact too',
    value.appliedText.includes('dist/bundle.js') && value.appliedText.includes('无法恢复'),
    value.appliedText,
  );
  // 反悔点是一棵 Git tree，被忽略的字节从来就不在里面。报告给了令牌却
  // 不说这件事，就等于暗示 `--undo` 能把它们拿回来。
  check(
    'the undo hint does not pretend to recover ignored bytes',
    value.appliedText.includes('--undo') && value.appliedText.includes('拿不回来'),
    value.appliedText,
  );
});

// --- 删除会话会移除它拥有的一切 ------------------------------------------
// Host 侧是唯一能删除会话的一侧：浏览器没有文件系统，而会话持久化
// 没有暴露删除操作。因此该命令必须接管日志、投影检查点，以及每一条
// 指名该会话的注册表记录——并且它必须拒绝本进程仍处于打开状态的那个会话，
// 因为其写入者会在下一次刷写时重新创建产物。
const DELETE_COMMAND = 'delete-session';
const deleteHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-'));
const targetId = 'session-delete-me';
const targetDir = path.join(deleteHome, 'sessions', '--work--', targetId);
fs.mkdirSync(targetDir, { recursive: true });
const targetLog = path.join(targetDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(targetLog, 'log bytes');
fs.writeFileSync(path.join(targetDir, 'session.lock'), '');
const storageRoot = path.join(deleteHome, 'storages');
const targetCheckpoint = path.join(storageRoot, 'session_projcache', 'sessions', `${targetId}.json`);
fs.mkdirSync(path.dirname(targetCheckpoint), { recursive: true });
fs.writeFileSync(targetCheckpoint, '{"version":7}');

const registryCalls = [];
const deletedServices = () => ({
  sessionPersistence: {
    root: path.join(deleteHome, 'sessions'),
    stat: async (id) =>
      id === targetId
        ? { header: { id, cwd: '/work' }, sizeBytes: 9, location: { kind: 'jsonl', path: targetLog } }
        : undefined,
  },
  workspaceRegistry: {
    unarchiveSession: async (id) => registryCalls.push(`unarchive:${id}`),
    unpinSession: async (id) => registryCalls.push(`unpin:${id}`),
    resolveByPath: async () => ({ detachSession: async (id) => registryCalls.push(`detach:${id}`) }),
  },
  // 两个已注册的根，真正的那个不在首位：由哪个根来服务
  // `session_projcache` 域是路由的决定，因此只取首根的猜测
  // 会悄悄把检查点留在后面。
  storage: {
    backend: {
      names: () => ['decoy', 'json'],
      get: (name) => ({ root: name === 'json' ? storageRoot : path.join(deleteHome, 'decoy-storages') }),
    },
  },
});
const carrierId = 'session-carrier';
const deleteSeam = makeContext({ sessionId: carrierId, session: {}, services: deletedServices() });
apply(deleteSeam.ctx);
const deleteHandler = deleteSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;

check('the host registers the deletion command', typeof deleteHandler === 'function');

const deletePlan = await deleteHandler({ agent: { id: carrierId }, rawInput: `--id ${targetId} --plan` });
check('a deletion plan reports the artifacts', deletePlan.kind === 'success' && deletePlan.text.includes(targetDir), deletePlan.text);
check('a deletion plan reports the size', String(deletePlan.text).includes('9 B'), deletePlan.text);
check('a deletion plan removes nothing', fs.existsSync(targetLog) && fs.existsSync(targetCheckpoint));

// 本进程处于打开状态的会话会把自己的写入者留在日志上。
const residentSeam = makeContext({ sessionId: targetId, session: {}, services: deletedServices() });
apply(residentSeam.ctx);
const residentHandler = residentSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const residentPlan = await residentHandler({ agent: { id: carrierId }, rawInput: `--id ${targetId} --plan` });
check('a plan for a resident Session reports a refusal', residentPlan.kind === 'error' && residentPlan.text.includes('驻留'), residentPlan.text);
const residentRun = await residentHandler({ agent: { id: carrierId }, rawInput: `--id ${targetId}` });
check('executing against a resident Session fails', residentRun.kind === 'error', residentRun.text);
check('a refused deletion leaves the artifacts alone', fs.existsSync(targetLog) && fs.existsSync(targetCheckpoint));

// 驻留会话 + 找得到的生命周期边界：`--force` 先卸载，再删。
// 卸载必须真的关掉写句柄，否则删除会报"没能卸载"而不是假装成功。
const forcedId = 'session-forced';
const forcedDir = path.join(deleteHome, 'sessions', '--work--', forcedId);
fs.mkdirSync(forcedDir, { recursive: true });
const forcedLog = path.join(forcedDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(forcedLog, 'forced bytes');
fs.writeFileSync(path.join(forcedDir, 'session.lock'), '');
let forcedResident = true;
let forcedCleanups = 0;
let forcedStops = 0;
const forcedServices = () => ({
  ...deletedServices(),
  sessionPersistence: {
    root: path.join(deleteHome, 'sessions'),
    stat: async (id) =>
      id === forcedId
        ? { header: { id, cwd: '/work' }, sizeBytes: 12, location: { kind: 'jsonl', path: forcedLog } }
        : undefined,
  },
  sessions: { get: (id) => (id === forcedId && forcedResident ? {} : undefined) },
  agents: { get: (id) => (id === forcedId && forcedResident ? {
    cancel: () => {},
    whenIdle: async () => {},
  } : undefined) },
});
const forcedSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: forcedServices(),
  cordis: {
    parallel: async (name) => {
      if (name === 'workspace/session-stop') forcedStops += 1;
    },
    // 清理器关掉"写句柄"：此后会话就不再驻留。
    registry: fakeRegistry(forcedId, () => {
      forcedCleanups += 1;
      forcedResident = false;
    }),
  },
});
apply(forcedSeam.ctx);
const forcedHandler = forcedSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const plainForcedPlan = await forcedHandler({ agent: { id: carrierId }, rawInput: `--id ${forcedId} --plan` });
check(
  'a resident Session suggests --force instead of only refusing',
  plainForcedPlan.kind === 'error' && plainForcedPlan.text.includes('--force'),
  plainForcedPlan.text,
);
const forcedPlan = await forcedHandler({ agent: { id: carrierId }, rawInput: `--id ${forcedId} --plan --force` });
check(
  'a forced plan is confirmable and explains the eviction',
  forcedPlan.kind === 'success' && forcedPlan.text.includes('卸载'),
  forcedPlan.text,
);
check('a forced plan evicts nothing yet', forcedCleanups === 0 && fs.existsSync(forcedLog));
const forcedRun = await forcedHandler({ agent: { id: carrierId }, rawInput: `--id ${forcedId}` });
check(
  'deleting a resident Session still needs --force',
  forcedRun.kind === 'error' && forcedRun.text.includes('--force'),
  forcedRun.text,
);
check('the refused forced-less deletion evicted nothing', forcedCleanups === 0 && fs.existsSync(forcedLog));
const forcedDone = await forcedHandler({ agent: { id: carrierId }, rawInput: `--id ${forcedId} --force` });
check('a forced deletion reports success', forcedDone.kind === 'success', forcedDone.text);
check('a forced deletion stops the Session work first', forcedStops >= 1, String(forcedStops));
check('a forced deletion runs the lifecycle cleanup', forcedCleanups === 1, String(forcedCleanups));
check('a forced deletion removes the directory', !fs.existsSync(forcedDir), forcedDone.text);

// 驻留会话在侧栏里还开着终端：Agent 控制的终端先走控制器的
// `close(agent, id)` 干净地关掉，而且必须发生在生命周期卸载之前；
// 用户接管或自行打开的终端不在这里关（它们随卸载一并结束）。
const termId = 'session-terminals';
const termDir = path.join(deleteHome, 'sessions', '--work--', termId);
fs.mkdirSync(termDir, { recursive: true });
const termLog = path.join(termDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(termLog, 'terminals');
let termResident = true;
const termAgent = { id: termId, cancel: () => {}, whenIdle: async () => {} };
const termCalls = [];
let termTeardownAt = -1;
const termTerminals = [
  { id: 't-agent', origin: 'agent', control: 'agent', state: 'running' },
  { id: 't-taken', origin: 'agent', control: 'user', state: 'running' },
  { id: 't-user', origin: 'user', control: 'user', state: 'running' },
];
const termServices = () => ({
  ...deletedServices(),
  sessionPersistence: {
    root: path.join(deleteHome, 'sessions'),
    stat: async (id) =>
      id === termId
        ? { header: { id, cwd: '/work' }, sizeBytes: 9, location: { kind: 'jsonl', path: termLog } }
        : undefined,
  },
  sessions: { get: (id) => (id === termId && termResident ? {} : undefined) },
  agents: { get: (id) => (id === termId && termResident ? termAgent : undefined) },
  terminalController: {
    list: (id) => {
      termCalls.push(`list:${id}`);
      return id === termId ? termTerminals : [];
    },
    close: async (agent, id) => {
      termCalls.push(`close:${agent?.id}:${id}`);
    },
  },
});
const termSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: termServices(),
  cordis: {
    parallel: async () => {},
    registry: fakeRegistry(termId, () => {
      termTeardownAt = termCalls.length;
      termResident = false;
    }),
  },
});
apply(termSeam.ctx);
const termHandler = termSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const termPlan = await termHandler({ agent: { id: carrierId }, rawInput: `--id ${termId} --plan --force` });
check(
  'a plan discloses the Agent terminals that will close',
  termPlan.kind === 'success' && termPlan.text.includes('1 个仍由 Agent 控制的终端会先被关闭'),
  termPlan.text,
);
check(
  'a plan discloses the terminals that end with the unload',
  termPlan.text.includes('2 个由你接管或自行打开的终端会随会话卸载一并结束'),
  termPlan.text,
);
check('a plan closes nothing', !termCalls.some((entry) => entry.startsWith('close:')), JSON.stringify(termCalls));
const termDone = await termHandler({ agent: { id: carrierId }, rawInput: `--id ${termId} --force` });
check('a forced deletion with terminals succeeds', termDone.kind === 'success', termDone.text);
check(
  'only the Agent-controlled terminal is closed through the controller',
  termCalls.includes(`close:${termId}:t-agent`) && !termCalls.includes(`close:${termId}:t-taken`) && !termCalls.includes(`close:${termId}:t-user`),
  JSON.stringify(termCalls),
);
check(
  'the close precedes the lifecycle teardown',
  termTeardownAt >= 0 && termCalls.indexOf(`close:${termId}:t-agent`) < termTeardownAt,
  `${JSON.stringify(termCalls)} teardown=${termTeardownAt}`,
);
check(
  'the deletion report names the closed Agent terminals',
  termDone.text.includes('已关闭它的 1 个 Agent 终端'),
  termDone.text,
);
check('a forced deletion with terminals removes the directory', !fs.existsSync(termDir), termDone.text);

// 控制器关闭某个终端失败：删除照常完成，但失败被点名。
const termFailId = 'session-termfail';
const termFailDir = path.join(deleteHome, 'sessions', '--work--', termFailId);
fs.mkdirSync(termFailDir, { recursive: true });
const termFailLog = path.join(termFailDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(termFailLog, 'termfail');
let termFailResident = true;
const termFailServices = () => ({
  ...deletedServices(),
  sessionPersistence: {
    root: path.join(deleteHome, 'sessions'),
    stat: async (id) =>
      id === termFailId
        ? { header: { id, cwd: '/work' }, sizeBytes: 9, location: { kind: 'jsonl', path: termFailLog } }
        : undefined,
  },
  sessions: { get: (id) => (id === termFailId && termFailResident ? {} : undefined) },
  agents: { get: (id) => (id === termFailId && termFailResident ? { id: termFailId } : undefined) },
  terminalController: {
    list: (id) => (id === termFailId ? [{ id: 't-stuck', origin: 'agent', control: 'agent', state: 'running' }] : []),
    close: async () => {
      throw new Error('provider refused');
    },
  },
});
const termFailSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: termFailServices(),
  cordis: {
    parallel: async () => {},
    registry: fakeRegistry(termFailId, () => {
      termFailResident = false;
    }),
  },
});
apply(termFailSeam.ctx);
const termFailHandler = termFailSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const termFailDone = await termFailHandler({ agent: { id: carrierId }, rawInput: `--id ${termFailId} --force` });
check('a terminal that refuses to close does not block the deletion', termFailDone.kind === 'success', termFailDone.text);
check(
  'a terminal that refuses to close is named in the report',
  termFailDone.text.includes('关闭终端 t-stuck 失败') && termFailDone.text.includes('provider refused'),
  termFailDone.text,
);

// 驻留但找不到生命周期边界：拒绝并说明只能重启，绝不猜测着删。
const opaqueId = 'session-opaque';
const opaqueDir = path.join(deleteHome, 'sessions', '--work--', opaqueId);
fs.mkdirSync(opaqueDir, { recursive: true });
const opaqueLog = path.join(opaqueDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(opaqueLog, 'opaque');
const opaqueSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: {
    ...deletedServices(),
    sessionPersistence: {
      root: path.join(deleteHome, 'sessions'),
      stat: async (id) =>
        id === opaqueId
          ? { header: { id, cwd: '/work' }, location: { kind: 'jsonl', path: opaqueLog } }
          : undefined,
    },
    sessions: { get: (id) => (id === opaqueId ? {} : undefined) },
  },
  // 标签对不上：宿主换了名字，插件不能靠猜去卸载。
  cordis: { parallel: async () => {}, registry: fakeRegistry(opaqueId, () => {}, false) },
});
apply(opaqueSeam.ctx);
const opaqueHandler = opaqueSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const opaquePlan = await opaqueHandler({ agent: { id: carrierId }, rawInput: `--id ${opaqueId} --plan --force` });
check(
  'an unlabelled lifecycle cannot be force-deleted',
  opaquePlan.kind === 'error' && opaquePlan.text.includes('生命周期'),
  opaquePlan.text,
);
const opaqueRun = await opaqueHandler({ agent: { id: carrierId }, rawInput: `--id ${opaqueId} --force` });
check('an unlabelled lifecycle leaves the log alone', opaqueRun.kind === 'error' && fs.existsSync(opaqueLog), opaqueRun.text);

// --- 删除会话的 Remote 入口：浏览器直接调用宿主，不经过任何会话 -------
// 同一份删除处理器，换一条到达路径。侧栏里只剩一个会话时它也能被删：
// 没有承载会话，也就没有"必须有另一个会话"的前提。
const remoteOf = (seam) => seam.children.find((child) => child?.typertRemote?.namespace === 'revertFiles');
// 远程删除有自己的会话夹具，这样命令通道后面的删除断言仍有东西可删。
const remoteId = 'session-remote';
const remoteDir = path.join(deleteHome, 'sessions', '--work--', remoteId);
fs.mkdirSync(remoteDir, { recursive: true });
const remoteLog = path.join(remoteDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(remoteLog, 'remote');
const remoteServices = () => ({
  ...deletedServices(),
  sessionPersistence: {
    root: path.join(deleteHome, 'sessions'),
    stat: async (id) =>
      id === remoteId
        ? { header: { id, cwd: '/work' }, sizeBytes: 6, location: { kind: 'jsonl', path: remoteLog } }
        : undefined,
  },
});
const remoteSeam = makeContext({ sessionId: carrierId, session: {}, services: remoteServices() });
apply(remoteSeam.ctx);
const remote = remoteOf(remoteSeam);
check('the host mounts the deletion Remote service', remote !== undefined);
check(
  'the Remote service marks inspect, remove, repoStatus and initRepo as Remote methods',
  JSON.stringify(
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(remote), '@deepseek-ai/dsh-typert-protocol/remote-methods')?.value,
  ) ===
    JSON.stringify({
      version: 1,
      methods: [
        { method: 'inspect', invocation: { kind: 'direct' } },
        { method: 'remove', invocation: { kind: 'direct' } },
        { method: 'repoStatus', invocation: { kind: 'direct' } },
        { method: 'initRepo', invocation: { kind: 'direct' } },
      ],
    }),
);

// 网关的源码模式（SRC）从方法源码里读参数名：逐个要求匹配纯标识符，
// 解构、默认值、剩余参数都会让整条调用以 `gateway/signature-invalid` 失败
// —— 浏览器里就是"删除点不动"。这里用网关同一套规则校验，免得以后
// 给参数加个 `= {}` 就把删除通道打断。
const gatewayParameterNames = (callable) => {
  const source = Function.prototype.toString.call(callable);
  const open = source.indexOf('(');
  const close = source.indexOf(')', open + 1);
  if (open < 0 || close < 0) return undefined;
  const body = source.slice(open + 1, close).trim();
  return body === '' ? [] : body.split(',').map((part) => part.trim());
};
for (const method of ['inspect', 'remove', 'repoStatus', 'initRepo']) {
  const parts = gatewayParameterNames(remote[method]);
  check(
    `the Remote method ${method} uses plain identifier parameters`,
    Array.isArray(parts) && parts.length > 0 && parts.every((part) => /^[$A-Z_a-z][$\w]*$/u.test(part)),
    `${method}(${Array.isArray(parts) ? parts.join(', ') : '?'})`,
  );
  // 键名撞上宿主的查找参数，网关会把它当成需要解析的身份而不是普通 JSON。
  check(
    `the Remote method ${method} avoids Host lookup parameter names`,
    parts.every((part) => !['agent', 'session', 'signal', 'workspaceFileScope'].includes(part)),
    parts.join(', '),
  );
}
const remotePlan = await remote.inspect(remoteId, {});
check(
  'a Remote inspection reports the artifacts and is confirmable',
  remotePlan.refused === false && remotePlan.text.includes(remoteDir),
  remotePlan.text,
);
check(
  'a Remote inspection returns only what the card reads',
  Object.keys(remotePlan).sort().join(',') === 'refused,text',
  JSON.stringify(Object.keys(remotePlan)),
);
check('a Remote inspection removes nothing', fs.existsSync(remoteLog));

// 驻留会话：非强制的检查以拒绝作答，带 force 才给出可确认的"卸载再删"。
const remoteResidentId = 'session-remote-resident';
const remoteResidentDir = path.join(deleteHome, 'sessions', '--work--', remoteResidentId);
fs.mkdirSync(remoteResidentDir, { recursive: true });
const remoteResidentLog = path.join(remoteResidentDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(remoteResidentLog, 'resident');
let remoteResidentLive = true;
const remoteResidentSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: {
    ...deletedServices(),
    sessionPersistence: {
      root: path.join(deleteHome, 'sessions'),
      stat: async (id) =>
        id === remoteResidentId
          ? { header: { id, cwd: '/work' }, sizeBytes: 8, location: { kind: 'jsonl', path: remoteResidentLog } }
          : undefined,
    },
    sessions: { get: (id) => (id === remoteResidentId && remoteResidentLive ? {} : undefined) },
  },
  cordis: {
    parallel: async () => {},
    registry: fakeRegistry(remoteResidentId, () => {
      remoteResidentLive = false;
    }),
  },
});
apply(remoteResidentSeam.ctx);
const remoteResident = remoteOf(remoteResidentSeam);
const remoteResidentPlan = await remoteResident.inspect(remoteResidentId, {});
check(
  'a Remote inspection of a resident Session is refused without force',
  remoteResidentPlan.refused === true && remoteResidentPlan.text.includes('驻留'),
  remoteResidentPlan.text,
);
const remoteForcedPlan = await remoteResident.inspect(remoteResidentId, { force: true });
check(
  'a forced Remote inspection explains the eviction and is confirmable',
  remoteForcedPlan.refused === false && remoteForcedPlan.text.includes('卸载'),
  remoteForcedPlan.text,
);
check('the Remote inspections evicted nothing', remoteResidentLive === true && fs.existsSync(remoteResidentLog));
const remoteForcedRemoved = await remoteResident.remove(remoteResidentId, { force: true });
check(
  'a forced Remote removal evicts first and reports it',
  remoteResidentLive === false && remoteForcedRemoved.text.includes('卸载') && !fs.existsSync(remoteResidentDir),
  remoteForcedRemoved.text,
);

// 不存在的会话：业务错误以带稳定码的错误回到浏览器，而不是抛出一个裸字符串。
let remoteFailure;
try {
  await remote.inspect('session-absent', {});
} catch (error) {
  remoteFailure = error;
}
check(
  'a Remote failure carries the reason and a stable code',
  remoteFailure instanceof Error &&
    remoteFailure.code === 'revertFiles/deletion-failed' &&
    remoteFailure.message.includes('落盘记录'),
  String(remoteFailure),
);

// 删除：报告与命令通道同一套措辞，文件真的被移除。
const remoteRemoved = await remote.remove(remoteId, {});
check(
  'a Remote removal reports success like the command path',
  remoteRemoved.text.startsWith('已永久删除会话') && remoteRemoved.text.includes('目录已移除'),
  remoteRemoved.text,
);
check('a Remote removal removes the artifacts', !fs.existsSync(remoteDir));
check(
  'a Remote removal broadcasts the removal',
  remoteSeam.emitted.some(([name, id]) => name === 'api-session/removed' && id === remoteId),
  JSON.stringify(remoteSeam.emitted),
);

const deleted = await deleteHandler({ agent: { id: carrierId }, rawInput: `--id ${targetId}` });
check('deleting reports success', deleted.kind === 'success', deleted.text);
check('deleting removes the Session directory', !fs.existsSync(targetDir));
check('deleting removes the projection checkpoint', !fs.existsSync(targetCheckpoint));
check(
  'deleting clears the archive and pin records',
  registryCalls.includes(`unarchive:${targetId}`) && registryCalls.includes(`unpin:${targetId}`),
  JSON.stringify(registryCalls),
);
check('deleting detaches the Session from its workspace', registryCalls.includes(`detach:${targetId}`), JSON.stringify(registryCalls));
check(
  'deleting tells connected Clients the row is gone',
  deleteSeam.emitted.some(([name, id]) => name === 'api-session/removed' && id === targetId),
  JSON.stringify(deleteSeam.emitted),
);

// --- 会话删掉后，变空的项目目录也一并移除 --------------------------------
// `~/.dsh/sessions/<cwd key>/<session>` 删掉最里层后，`<cwd key>` 若只装着
// 这一个会话（通常还带一个 Finder 的 `.DS_Store`），就会留下一个空壳，让
// 用户以为"会话文件没删"。删除应把这种空项目目录也收掉，但又不能碰还有
// 别的会话的项目目录，更不能碰会话根本身。
{
  const pruneHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-prune-'));
  const pruneRoot = path.join(pruneHome, 'sessions');
  const pruneKey = '--Users-xhx-test-lonely--';
  const pruneId = 'session-lonely';
  const pruneDir = path.join(pruneRoot, pruneKey, pruneId);
  fs.mkdirSync(pruneDir, { recursive: true });
  const pruneLog = path.join(pruneDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(pruneLog, 'x');
  fs.writeFileSync(path.join(pruneDir, 'session.lock'), '');
  // Finder 常在这里留一个 `.DS_Store`：它不算"有内容"，应随空目录一起清掉。
  fs.writeFileSync(path.join(pruneRoot, pruneKey, '.DS_Store'), '');
  const pruneServices = () => ({
    sessionPersistence: {
      root: pruneRoot,
      stat: async (id) =>
        id === pruneId ? { header: { id, cwd: '/Users/xhx/test/lonely' }, sizeBytes: 1, location: { kind: 'jsonl', path: pruneLog } } : undefined,
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
    },
    storage: { backend: { names: () => [], get: () => undefined } },
  });
  const pruneSeam = makeContext({ sessionId: 'session-carrier', session: {}, services: pruneServices() });
  apply(pruneSeam.ctx);
  const pruneHandler = pruneSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const pruned = await pruneHandler({ agent: { id: 'session-carrier' }, rawInput: `--id ${pruneId}` });
  check('deleting a lone session reports success', pruned.kind === 'success', pruned.text);
  check(
    'the emptied project directory is removed too',
    !fs.existsSync(path.join(pruneRoot, pruneKey)),
    JSON.stringify(fs.existsSync(pruneRoot) ? fs.readdirSync(pruneRoot) : []),
  );
  check('the sessions root itself is kept', fs.existsSync(pruneRoot));
  check('the removal report names the pruned project directory', String(pruned.text).includes('项目目录已清空并移除'), pruned.text);
  fs.rmSync(pruneHome, { recursive: true, force: true });
}

{
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shared-'));
  const sharedRoot = path.join(sharedHome, 'sessions');
  const sharedKey = '--Users-xhx-test-shared--';
  const sharedProject = path.join(sharedRoot, sharedKey);
  const removeId = 'session-remove-one';
  const keepId = 'session-keep-one';
  for (const id of [removeId, keepId]) {
    const dir = path.join(sharedProject, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), id);
  }
  const sharedLog = path.join(sharedProject, removeId, 'session.v4.jsonl.zstd');
  const sharedServices = () => ({
    sessionPersistence: {
      root: sharedRoot,
      stat: async (id) =>
        id === removeId ? { header: { id, cwd: '/Users/xhx/test/shared' }, sizeBytes: 1, location: { kind: 'jsonl', path: sharedLog } } : undefined,
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      list: () => [],
      resolveByPath: async () => undefined,
    },
    storage: { backend: { names: () => [], get: () => undefined } },
  });
  const sharedSeam = makeContext({ sessionId: 'session-carrier', session: {}, services: sharedServices() });
  apply(sharedSeam.ctx);
  const sharedHandler = sharedSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const sharedRemoved = await sharedHandler({ agent: { id: 'session-carrier' }, rawInput: `--id ${removeId}` });
  check('deleting one of several sessions succeeds', sharedRemoved.kind === 'success', sharedRemoved.text);
  check(
    'a project directory still holding another session is kept',
    fs.existsSync(sharedProject) && fs.existsSync(path.join(sharedProject, keepId)),
  );
  check('no pruned-project line is reported when the project directory survives', !String(sharedRemoved.text).includes('项目目录已清空并移除'), sharedRemoved.text);
  fs.rmSync(sharedHome, { recursive: true, force: true });
}

// 该命令绝不能对其采取行动的每一种会话命名方式。
check(
  'a Session cannot delete itself',
  (await deleteHandler({ agent: { id: targetId }, rawInput: `--id ${targetId}` })).kind === 'error',
);
check(
  'a deletion without an id is an error',
  (await deleteHandler({ agent: { id: carrierId }, rawInput: '--plan' })).kind === 'error',
);
check(
  'a deletion with an unknown parameter is an error',
  (await deleteHandler({ agent: { id: carrierId }, rawInput: `--id ${targetId} --purge` })).kind === 'error',
);
const missing = await deleteHandler({ agent: { id: carrierId }, rawInput: '--id session-absent' });
check('an unknown Session is an error', missing.kind === 'error' && missing.text.includes('落盘记录'), missing.text);

// 报出自己根目录之外某个目录的存储，绝不能把一个它并不拥有的路径
// 交给递归删除。
const escapeId = 'session-escape';
const escapeDir = path.join(deleteHome, 'outside', escapeId);
fs.mkdirSync(escapeDir, { recursive: true });
const escapeLog = path.join(escapeDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(escapeLog, 'outside');
const escapeSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: {
    ...deletedServices(),
    sessionPersistence: {
      root: path.join(deleteHome, 'sessions'),
      stat: async (id) => (id === escapeId ? { header: { id, cwd: '/work' }, location: { kind: 'jsonl', path: escapeLog } } : undefined),
    },
  },
});
apply(escapeSeam.ctx);
const escapeHandler = escapeSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const escaped = await escapeHandler({ agent: { id: carrierId }, rawInput: `--id ${escapeId}` });
check('a directory outside the sessions root is refused', escaped.kind === 'error', escaped.text);
check('a refused escape leaves the file alone', fs.existsSync(escapeLog));

// 该存储会转义尚未成为安全路径段的 id（`~` 变成 `~007E`），因此会话
// 目录并不以原始 id 命名。删除必须识别这种拼写：把它当作“没有产物”
// 会清空注册表，却把日志留在原处。
const oddId = 'session-odd~id';
const oddDir = path.join(deleteHome, 'sessions', '--work--', 'session-odd~007Eid');
fs.mkdirSync(oddDir, { recursive: true });
const oddLog = path.join(oddDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(oddLog, 'odd');
const oddSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: {
    ...deletedServices(),
    sessionPersistence: {
      root: path.join(deleteHome, 'sessions'),
      stat: async (id) => (id === oddId ? { header: { id, cwd: '/work' }, location: { kind: 'jsonl', path: oddLog } } : undefined),
    },
  },
});
apply(oddSeam.ctx);
const oddHandler = oddSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const oddPlan = await oddHandler({ agent: { id: carrierId }, rawInput: `--id ${oddId} --plan` });
check('an escaped Session segment is located', oddPlan.kind === 'success' && oddPlan.text.includes(oddDir), oddPlan.text);
const oddDeleted = await oddHandler({ agent: { id: carrierId }, rawInput: `--id ${oddId}` });
check(
  'deleting removes an escaped Session directory',
  oddDeleted.kind === 'success' && !fs.existsSync(oddDir),
  oddDeleted.text,
);

// 以第三种方式命名目录的存储无法被核实，而递归移除绝不能猜测：
// 删除会拒绝执行，而不是在日志仍留在磁盘上时清空注册表。
const movedId = 'session-moved';
const movedDir = path.join(deleteHome, 'sessions', '--work--', 'not-the-id');
fs.mkdirSync(movedDir, { recursive: true });
const movedLog = path.join(movedDir, 'session.v4.jsonl.zstd');
fs.writeFileSync(movedLog, 'moved');
const movedSeam = makeContext({
  sessionId: carrierId,
  session: {},
  services: {
    ...deletedServices(),
    sessionPersistence: {
      root: path.join(deleteHome, 'sessions'),
      stat: async (id) => (id === movedId ? { header: { id, cwd: '/work' }, location: { kind: 'jsonl', path: movedLog } } : undefined),
    },
  },
});
apply(movedSeam.ctx);
const movedHandler = movedSeam.commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
const movedPlan = await movedHandler({ agent: { id: carrierId }, rawInput: `--id ${movedId} --plan` });
check('an unverifiable Session layout is refused', movedPlan.kind === 'error' && movedPlan.text.includes('布局'), movedPlan.text);
const movedRun = await movedHandler({ agent: { id: carrierId }, rawInput: `--id ${movedId}` });
check('a refused layout leaves the log alone', movedRun.kind === 'error' && fs.existsSync(movedLog), movedRun.text);
const movedRemoved = movedSeam.emitted.some(([name, id]) => name === 'api-session/removed' && id === movedId);
check('a refused layout tells no Client the row is gone', movedRemoved === false, JSON.stringify(movedSeam.emitted));
fs.rmSync(deleteHome, { recursive: true, force: true });

// --- 一轮的前像一旦固定就不可变 -----------------------------------------
// 会话在同一个仓库内移动工作目录（`working_directory` 是面向模型的工具）
// 会让插件重新解析仓库坐标。若它因此重拍这一轮，`turn-N` 的 ref 就会被
// 轮次进行中的状态替换：之后 `/revert --turn N` 报告"没有改动"，
// 而真正的前像已经永久丢失。快照的不可变性必须挡住这条路径。
const sameRepoMoveOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-move-'));
  const sessionId = 'session-same-repo-move';
  git(['init', '-q'], repo);
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v0\n');
  git(['add', '-A'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'the move harness never appends to the log' });
  const workingDirectory = { get: () => cwd };
  let cwd = repo;
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    services: { workingDirectory },
  });
  apply(ctx);
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });
  const treeOfTurn = () =>
    git(['for-each-ref', '--format=%(objectname)', 'refs/dsh/revert-files'], repo).trim();

  await openFirstTurn({ log, handlers, session, repo, warnings });
  const refBefore = treeOfTurn();

  // 该轮写入了这个文件，随后把工作目录移到同一个仓库的子目录里。
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'v1\n');
  cwd = path.join(repo, 'sub');
  /** @type {any} */
  const moved = { type: 'working-directory/change', seq: 1, time: 0, data: { cwd } };
  log[1] = moved;
  handlers.get('session/event')(session, moved);
  // 下一次文件写入会等待快照完成；那一步绝不能重拍第 1 轮。
  await handlers.get('fs/write-intent')({}, { agent: { id: sessionId } }, () => undefined);
  const refAfter = treeOfTurn();

  const outcome = await asAgent('--turn 1');
  const restored = fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8');
  fs.rmSync(repo, { recursive: true, force: true });
  return { refBefore, refAfter, outcome, restored, warnings };
};

await harness('the same-repository move harness', sameRepoMoveOnce, (moved) => {
  check(
    'moving inside one repository does not repin its turn',
    moved.refAfter === moved.refBefore,
    `${moved.refBefore} -> ${moved.refAfter}`,
  );
  check(
    'the pre-turn snapshot survives the move',
    moved.restored === 'v0\n',
    JSON.stringify(moved.restored),
  );
  check(
    'the revert reports the restored file',
    moved.outcome?.kind === 'success' && String(moved.outcome.text).includes('已写回原文'),
    JSON.stringify(moved.outcome),
  );
  check('the move harness logged no snapshot warning', moved.warnings.length === 0, JSON.stringify(moved.warnings));
});

// --- 只有当前轮的收尾才能把会话判成空闲 ------------------------------------
// 会话事件可能在订阅重放时出现更早轮次的 `turn/end`。如果插件据此认为
// 会话空闲，对话回退就会追加表层替换，而真实请求还在跑 —— 那正是
// `revertConversation` 的 `busy` 守卫要避免的竞争。
const staleEndOnce = async () => {
  const sessionId = 'session-stale-end';
  const repo = seedRepo({ prefix: 'dsh-revert-stale-end-', seed: { 'f.txt': 'v0\n' } });
  const file = path.join(repo, 'f.txt');

  const { session, log, appended, push } = fakeSession({ sessionId, cwd: repo });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  const emit = (event) => {
    push(event);
    handlers.get('session/event')(session, event);
  };
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  push({
    type: 'system/message',
    seq: 0,
    time: 0,
    data: { message: { role: 'system', content: [] } },
    surfaceOp: 'append',
  });
  // 第 1 轮完整地开始并收尾。
  emit({ type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } });
  push({
    type: 'user/message',
    seq: 3,
    time: 0,
    data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } },
    surfaceOp: 'append',
  });
  emit({ type: 'turn/end', seq: 4, time: 0, data: { turn: 1, reason: { kind: 'completed' } } });
  await waitForTurnRef(repo, 1, warnings);
  fs.writeFileSync(file, 'v1\n');

  // 第 2 轮开始；随后第 1 轮的 `turn/end` 又迟到了一次。
  emit({ type: 'turn/start', seq: 5, time: 0, data: { turn: 2 } });
  await waitForTurnRef(repo, 2, warnings);
  fs.writeFileSync(file, 'v2\n');
  emit({ type: 'turn/end', seq: 6, time: 0, data: { turn: 1, reason: { kind: 'completed' } } });
  session.surface.nodes = [0, 3];

  const outcome = await asAgent('--turn 1');
  const appendedByRevert = appended.length;
  const restored = fs.readFileSync(file, 'utf8');
  fs.rmSync(repo, { recursive: true, force: true });
  return { outcome, appendedByRevert, restored, warnings };
};

await harness('the stale turn/end harness', staleEndOnce, (stale) => {
  check(
    'a late turn/end does not mark the running session idle',
    String(stale.outcome?.text ?? '').includes('会话正在运行'),
    JSON.stringify(stale.outcome),
  );
  check(
    'a late turn/end leaves the conversation alone',
    stale.appendedByRevert === 0,
    String(stale.appendedByRevert),
  );
  check('the stale-end harness still restores the files', stale.restored === 'v0\n', JSON.stringify(stale.restored));
  check('the stale-end harness logged no snapshot warning', stale.warnings.length === 0, JSON.stringify(stale.warnings));
});

// --- 重命名按"旧路径写回、新路径删除"处理 --------------------------------
// `git diff --name-status -z` 对一次重命名输出 `R100\0old\0new\0`：
// 一条记录带两个路径。按固定二元组解析会把之后每条记录都读错，
// 确认卡片于是既不说明新路径会被删掉，也会漏掉旧路径会被写回。
// 单文件入口更危险：只删新路径会让文件从工作区净消失。
const renameOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-rename-'));
  const sessionId = 'session-rename-test';
  const original = path.join(repo, 'alpha_original.ts');
  const renamed = path.join(repo, 'alpha_renamed.ts');
  git(['init', '-q'], repo);
  const originalBytes = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
  fs.writeFileSync(original, originalBytes);
  git(['add', '-A'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'a file revert never touches the conversation' });
  const SEQ = 7;
  const summary = { turn: 1, cwd: repo, files: [{ path: 'alpha_renamed.ts', display: 'alpha_renamed.ts' }] };
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    services: { workspaceChanges: { summary: (id, seq) => (id === sessionId && seq === SEQ ? summary : undefined) } },
  });
  apply(ctx);
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  await openFirstTurn({ log, handlers, session, repo, warnings });

  // 该轮把文件改名并修改了内容。
  git(['mv', 'alpha_original.ts', 'alpha_renamed.ts'], repo);
  fs.writeFileSync(renamed, 'line 1\nline 2\nline three\nline 4\nline 5\n');

  // 真实接缝会真的删除；默认桩什么都不做，而重命名的目的地
  // 正是走"从工作区删除"这条分支。
  ctx.fs.deleteFile = async (target) => fs.rmSync(target, { force: true });
  const turnPlan = await asAgent('--turn 1 --plan');
  const filePlan = await asAgent(`--seq ${SEQ} --index 0 --plan`);
  const outcome = await asAgent(`--seq ${SEQ} --index 0`);
  const restored = fs.existsSync(original) ? fs.readFileSync(original, 'utf8') : 'MISSING';
  const renamedGone = !fs.existsSync(renamed);
  fs.rmSync(repo, { recursive: true, force: true });
  return { turnPlan, filePlan, outcome, restored, renamedGone, originalBytes, warnings };
};

await harness('the rename harness', renameOnce, (renamed) => {
  const plan = String(renamed.turnPlan?.text ?? '');
  check('the turn plan lists the renamed-from path', plan.includes('alpha_original.ts'), plan);
  check('the turn plan lists the renamed-to path', plan.includes('alpha_renamed.ts'), plan);
  check(
    'the turn plan says the old path is restored and the new one deleted',
    plan.includes('alpha_original.ts（已删除，将还原）') && plan.includes('alpha_renamed.ts（新增，将删除）'),
    plan,
  );
  const filePlan = String(renamed.filePlan?.text ?? '');
  check(
    'the file plan calls out the rename',
    filePlan.includes('这是一次重命名') && filePlan.includes('alpha_original.ts'),
    filePlan,
  );
  check(
    'the file revert writes the original bytes back',
    renamed.restored === renamed.originalBytes,
    JSON.stringify(renamed.restored),
  );
  check('the file revert removes the renamed path', renamed.renamedGone === true, String(renamed.renamedGone));
  check('the rename harness logged no snapshot warning', renamed.warnings.length === 0, JSON.stringify(renamed.warnings));
});

// --- 反悔点保存的是"这次回退覆盖掉的状态" --------------------------------
// 回退前的状态不属于任何一轮的前像：`turn-2` 的快照只保存"第 2 轮开始前"
// （也就是第 1 轮结束时）的内容。让用户执行 `/revert --turn 2` 会把他们
// 带到更早的状态。正确的做法是在动工作区之前先把"现在"固定成一个
// 独立的反悔点，并在报告里给出它的令牌。
const undoOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-undo-'));
  const sessionId = 'session-undo-test';
  const file = path.join(repo, 'f.txt');
  git(['init', '-q'], repo);
  fs.writeFileSync(file, 'v0\n');
  git(['add', '-A'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  // 这些夹具自己排事件序号。
  let seq = 0;
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };

  for (const turn of [1, 2, 3]) {
    emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn } });
    await waitForTurnRef(repo, turn, warnings);
    fs.writeFileSync(file, `v${turn}\n`);
    emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn, reason: { kind: 'completed' } } });
  }

  const first = await asAgent('--turn 1');
  const afterRevert = fs.readFileSync(file, 'utf8');
  const token = /\/revert --undo (\d+)/.exec(String(first.text))?.[1];
  const undoPlan = await asAgent(`--undo ${token} --plan`);
  const undo = await asAgent(`--undo ${token}`);
  const afterUndo = fs.readFileSync(file, 'utf8');
  const secondToken = /\/revert --undo (\d+)/.exec(String(undo.text))?.[1];
  const backAgain = secondToken === undefined ? undefined : await asAgent(`--undo ${secondToken}`);
  const afterSecondUndo = fs.readFileSync(file, 'utf8');
  const missing = await asAgent('--undo 999999999');
  const conflicted = await asAgent('--undo 1 --turn 1');
  const evilUndo = await asAgent('--undo abc');

  fs.rmSync(repo, { recursive: true, force: true });
  return {
    first,
    afterRevert,
    token,
    undoPlan,
    undo,
    afterUndo,
    secondToken,
    backAgain,
    afterSecondUndo,
    missing,
    conflicted,
    evilUndo,
    warnings,
  };
};

await harness('the undo harness', undoOnce, (undo) => {
  check('the revert restores the first turn', undo.afterRevert === 'v0\n', JSON.stringify(undo.afterRevert));
  check(
    'the report offers an undo token',
    typeof undo.token === 'string' && undo.token !== '',
    String(undo.token),
  );
  check(
    'the undo plan previews the pre-revert state',
    undo.undoPlan?.kind === 'success' && String(undo.undoPlan.text).includes('f.txt'),
    JSON.stringify(undo.undoPlan),
  );
  check('the undo restores the state the revert replaced', undo.afterUndo === 'v3\n', JSON.stringify(undo.afterUndo));
  check(
    'the undo offers its own undo point',
    typeof undo.secondToken === 'string' && undo.secondToken !== '',
    String(undo.secondToken),
  );
  check(
    'undoing the undo returns to the reverted state',
    undo.afterSecondUndo === 'v0\n',
    JSON.stringify(undo.afterSecondUndo),
  );
  check(
    'an unknown undo token is an error',
    undo.missing?.kind === 'error' && String(undo.missing.text).includes('不存在'),
    JSON.stringify(undo.missing),
  );
  check('--undo cannot be combined with --turn', undo.conflicted?.kind === 'error', JSON.stringify(undo.conflicted));
  check('a non-numeric --undo is refused', undo.evilUndo?.kind === 'error', JSON.stringify(undo.evilUndo));
  check('the undo harness logged no snapshot warning', undo.warnings.length === 0, JSON.stringify(undo.warnings));
});

// --- 工具通道与命令通道一样严格 ------------------------------------------
// `/revert --turn 0` 会被解析器拒绝，而回退不可撤销；工具通道的
// `turn` 也必须拒绝 0、负数和分数，而不是悄悄回落到"当前轮"。
const toolSeam = makeContext({ sessionId: 'session-tool-turn', session: {} });
apply(toolSeam.ctx);
const revertTool = toolSeam.tools.find((tool) => tool.name === 'revert_files');
const asTool = (arguments_) => revertTool.execute(arguments_, { agent: { id: 'session-tool-turn' } });
const refusedTurns = {
  zero: await asTool({ action: 'revert', turn: 0 }),
  negative: await asTool({ action: 'revert', turn: -3 }),
  fractional: await asTool({ action: 'revert', turn: 1.5 }),
};
for (const [label, value] of Object.entries(refusedTurns)) {
  check(
    `the tool refuses a ${label} turn`,
    String(value?.text ?? '').includes('大于 0 的整数'),
    JSON.stringify(value),
  );
}
// 标签承诺的是三个 action，所以断言它们真的在 schema 里，而不只是
// "有个 execute"（那对任何工具都成立）。
check(
  'the tool still exposes list/plan/revert',
  JSON.stringify(revertTool?.parameters?.properties?.action?.enum) === JSON.stringify(['list', 'plan', 'revert']) &&
    typeof revertTool?.execute === 'function',
  JSON.stringify(revertTool?.parameters?.properties?.action),
);

// --- 名字里带 glob 元字符的文件 ---------------------------------
// `git ls-files -- <path>` 默认把路径解释成 glob：`dir/foo[1].txt` 会
// 连同 `dir/foo1.txt` 一起匹配，而 git 按路径排序，`foo1.txt` 排在
// 前面。取第一个匹配项就会操作错误的路径 —— 轻则恢复了一个无关文件，
// 重则把用户要撤回的文件当成"新增"删掉。
const globNameOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-glob-'));
  const sessionId = 'session-glob-test';
  git(['init', '-q'], repo);
  fs.mkdirSync(path.join(repo, 'dir'));
  // 目标：名字里带方括号。快照里有它。
  fs.writeFileSync(path.join(repo, 'dir', 'foo[1].txt'), 'target\n');
  // 兄弟：同一个 glob 也会匹配到它，而且它在排序里更靠前。
  fs.writeFileSync(path.join(repo, 'dir', 'foo1.txt'), 'sibling\n');
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'init'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'a single-file revert never touches the conversation' });
  const SEQ = 5;
  const summary = {
    turn: 1,
    cwd: repo,
    files: [
      { path: 'dir/foo[1].txt', display: 'dir/foo[1].txt' },
      { path: 'dir/bar[2].txt', display: 'dir/bar[2].txt' },
    ],
  };
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    services: { workspaceChanges: { summary: (id, seq) => (id === sessionId && seq === SEQ ? summary : undefined) } },
  });
  apply(ctx);
  // 真实接缝会真的删除；默认桩什么都不做，而 `dir/bar[2].txt` 不在快照里，
  // 走的是"从工作区删除"这条分支 —— 没有这一行，下面那句断言就只能
  // 证明"桩什么都没删"，证明不了撤回删对了文件。
  ctx.fs.deleteFile = async (target) => fs.rmSync(target, { force: true });

  await openFirstTurn({ log, handlers, session, repo, warnings });

  // 快照之后才出现的兄弟：glob 会匹配到它，而它不在快照里 ——
  // 旧的行为会把用户的目标当成"新增"删掉。
  fs.writeFileSync(path.join(repo, 'dir', 'bar2.txt'), 'late sibling\n');
  fs.writeFileSync(path.join(repo, 'dir', 'foo[1].txt'), 'target changed\n');
  fs.writeFileSync(path.join(repo, 'dir', 'foo1.txt'), 'sibling changed\n');
  fs.writeFileSync(path.join(repo, 'dir', 'bar[2].txt'), 'target changed\n');

  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const asAgent = (rawInput) => handler({ agent: { id: sessionId }, rawInput });
  const plan = await asAgent(`--seq ${SEQ} --index 0 --plan`);
  const applied = await asAgent(`--seq ${SEQ} --index 0`);
  const target = fs.readFileSync(path.join(repo, 'dir', 'foo[1].txt'), 'utf8');
  const sibling = fs.readFileSync(path.join(repo, 'dir', 'foo1.txt'), 'utf8');

  const latePlan = await asAgent(`--seq ${SEQ} --index 1 --plan`);
  const lateApplied = await asAgent(`--seq ${SEQ} --index 1`);
  const lateTarget = fs.existsSync(path.join(repo, 'dir', 'bar[2].txt'))
    ? fs.readFileSync(path.join(repo, 'dir', 'bar[2].txt'), 'utf8')
    : '(deleted)';
  const lateSibling = fs.existsSync(path.join(repo, 'dir', 'bar2.txt'))
    ? fs.readFileSync(path.join(repo, 'dir', 'bar2.txt'), 'utf8')
    : '(deleted)';

  fs.rmSync(repo, { recursive: true, force: true });
  return { plan, applied, target, sibling, latePlan, lateApplied, lateTarget, lateSibling, warnings };
};

await harness('the glob-name harness', globNameOnce, (glob) => {
  check('a glob-like name is planned as a restore', glob.plan?.kind === 'success', JSON.stringify(glob.plan));
  check(
    'the plan names the requested file',
    String(glob.plan?.text ?? '').includes('foo[1].txt'),
    String(glob.plan?.text),
  );
  check('the glob-name revert reports success', glob.applied?.kind === 'success', JSON.stringify(glob.applied));
  check('the requested file is the one restored', glob.target === 'target\n', JSON.stringify(glob.target));
  check('the sibling that shares the glob is left alone', glob.sibling === 'sibling changed\n', JSON.stringify(glob.sibling));
  check('a file created after the snapshot is deleted, not written back', glob.lateTarget === '(deleted)', JSON.stringify(glob.lateTarget));
  check('the late sibling is left alone', glob.lateSibling === 'late sibling\n', JSON.stringify(glob.lateSibling));
  check('the glob-name harness logged no snapshot warning', glob.warnings.length === 0, JSON.stringify(glob.warnings));
});

// --- 含 `..` 的会话 id ------------------------------------------
// Git 拒绝含 `..` 的 ref 名（`fatal: refusing to update ref with bad
// name`）。旧版本把 id 原样放进可读部分，于是这样的会话每轮的快照
// 都会失败 —— 那个会话从此没有任何可回退的前像。
const dottedIdOnce = async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-dots-'));
  const sessionId = 'session..dotted';
  git(['init', '-q'], repo);
  const file = path.join(repo, 'f.txt');
  fs.writeFileSync(file, 'v0\n');
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'init'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  // 这些夹具自己排事件序号。
  let seq = 0;
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  const asAgent = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };

  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  fs.writeFileSync(file, 'v1\n');
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

  const reverted = await asAgent('--turn 1');
  const after = fs.readFileSync(file, 'utf8');
  fs.rmSync(repo, { recursive: true, force: true });
  return { reverted, after, warnings };
};

await harness('the dotted-id harness', dottedIdOnce, (dotted) => {
  check('a Session id with dots still gets a snapshot', dotted.warnings.length === 0, JSON.stringify(dotted.warnings));
  check('a Session id with dots still reverts', dotted.after === 'v0\n', JSON.stringify(dotted.after));
  check('the dotted-id revert reports success', dotted.reverted?.kind === 'success', JSON.stringify(dotted.reverted));
});

// --- 残留索引锁 --------------------------------------------------
// `git` 在持有 `<私有索引>.lock` 时被超时杀掉，锁文件就留在 Git
// 目录里。之后每一次 `add`/`read-tree` 都以 128 失败，于是那个会话
// 的快照与单文件回退一路坏到进程退出，用户只看到一条警告。私有索引
// 只有本插件用，所以撞上它就该清掉重试 —— 但只清自己的，绝不动用户
// 真实索引的那把锁。
const staleLockOnce = async () => {
  const sessionId = 'session-lock-test';
  const repo = seedRepo({ prefix: 'dsh-revert-lock-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);

  const privateIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(sessionId)}`);
  fs.writeFileSync(`${privateIndex}.lock`, '');

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'the lock harness has no conversation' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };

  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  const lockLeftBehind = fs.existsSync(`${privateIndex}.lock`);

  fs.writeFileSync(path.join(repo, 'f.txt'), 'v1\n');
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });
  const plan = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--turn 1 --plan' });

  fs.rmSync(repo, { recursive: true, force: true });
  return { warnings, lockLeftBehind, plan };
};

await harness('the stale-index-lock harness', staleLockOnce, (lock) => {
  check('a stale private index lock does not stop the snapshot', lock.warnings.length === 0, JSON.stringify(lock.warnings));
  check('the stale lock is cleared', lock.lockLeftBehind === false, 'the lock file survived');
  check('the plan still reads the snapshot', lock.plan?.kind === 'success', JSON.stringify(lock.plan));
  check(
    'the plan does not double up the turn number',
    !String(lock.plan?.text ?? '').includes('第 第'),
    String(lock.plan?.text),
  );
});

// --- 被忽略文件的连带删除 ----------------------------------------
// README 与工具说明承诺"Git 忽略的路径在恢复时不会被删除"。通常情形
// 下成立，但当被跟踪的**文件**在这一轮被换成同名**目录**（构建产物的
// 典型形态），恢复要把它写回成文件就得先清掉目录，目录里被忽略的内容
// 一起没了 —— 那些字节不在快照里，无处可恢复。这类代价必须在确认卡片
// 上出现，而不是回退完才让用户发现。
const ignoredCasualtyOnce = async () => {
  const sessionId = 'session-ignored-casualty';
  const repo = seedRepo({ prefix: 'dsh-revert-ignored-', seed: { '.gitignore': 'dist/\n', dist: 'tracked-file\n' } });
  git(['commit', '-qm', 'init'], repo);

  const { session, log } = fakeSession({
    sessionId,
    cwd: repo,
    mode: 'throw',
    message: 'the ignored-casualty harness has no conversation',
  });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };
  const revert = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  // 该轮把被跟踪的文件 dist 换成目录，里面放被忽略的构建产物。
  distBecomesDirectoryWithBuild(repo);
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

  const plan = await revert('--turn 1 --plan');
  const applied = await revert('--turn 1');
  const distIsFile = fs.existsSync(path.join(repo, 'dist')) && fs.statSync(path.join(repo, 'dist')).isFile();
  const buildSurvived = fs.existsSync(path.join(repo, 'dist', 'bundle.js'));

  fs.rmSync(repo, { recursive: true, force: true });
  return { plan, applied, distIsFile, buildSurvived };
};

await harness('the ignored-casualty harness', ignoredCasualtyOnce, (casualty) => {
  check('the tracked file is restored over the directory', casualty.distIsFile === true, 'dist is not a file');
  check(
    'the ignored build output inside it is gone',
    casualty.buildSurvived === false,
    'the ignored file survived, so this case no longer describes a casualty',
  );
  check(
    'the plan names the ignored file it will delete',
    String(casualty.plan?.text ?? '').includes('dist/bundle.js'),
    String(casualty.plan?.text),
  );
  check(
    'the plan says those bytes cannot be recovered',
    String(casualty.plan?.text ?? '').includes('无法恢复'),
    String(casualty.plan?.text),
  );
  check(
    'the applied report names it too',
    String(casualty.applied?.text ?? '').includes('dist/bundle.js'),
    String(casualty.applied?.text),
  );
});

// --- 稀疏检出 ----------------------------------------------------
// 稀疏检出下 `git add -A` 只看得到 cone 内的路径，所以快照只是工作区
// 的一个子集。报告不能替这份不完整的快照作保说"已恢复到该轮开始前"；
// 而 cone 外路径一有改动，`git add -A` 直接以 128 失败 —— 那种情况要给
// 一条能照着做的说明，而不是 Git 的原文。
const sparseOnce = async () => {
  const sessionId = 'session-sparse';
  const repo = seedRepo({
    prefix: 'dsh-revert-sparse-',
    seed: { 'a/one.txt': 'one\n', 'b/two.txt': 'two\n' },
  });
  git(['commit', '-qm', 'init'], repo);
  git(['sparse-checkout', 'set', 'a'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'the sparse harness has no conversation' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };
  const revert = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  // (a) 只改 cone 内：能回退，但报告要说明范围。
  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  fs.writeFileSync(path.join(repo, 'a', 'one.txt'), 'one-changed\n');
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });
  const plan = await revert('--turn 1 --plan');
  const applied = await revert('--turn 1');

  fs.rmSync(repo, { recursive: true, force: true });
  return { warnings, plan, applied };
};

// cone 外路径有改动：第 2 轮的快照建立不起来，回退要给出可读说明。
const sparseDirtyOnce = async () => {
  const sessionId = 'session-sparse-dirty';
  const repo = seedRepo({
    prefix: 'dsh-revert-sparse-dirty-',
    seed: { 'a/one.txt': 'one\n', 'b/two.txt': 'two\n' },
  });
  git(['commit', '-qm', 'init'], repo);
  git(['sparse-checkout', 'set', 'a'], repo);

  const { session, log } = fakeSession({
    sessionId,
    cwd: repo,
    mode: 'throw',
    message: 'the sparse-dirty harness has no conversation',
  });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };

  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  // cone 外的路径被改动：Git 拒绝把它写进索引。
  fs.mkdirSync(path.join(repo, 'b'), { recursive: true });
  fs.appendFileSync(path.join(repo, 'b', 'two.txt'), 'dirty\n');
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

  const plan = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--turn 1 --plan' });

  fs.rmSync(repo, { recursive: true, force: true });
  return { warnings, plan };
};

await harness('the sparse-checkout harness', sparseOnce, (sparse) => {
  check('a sparse checkout still reverts the in-cone file', sparse.applied?.kind === 'success', JSON.stringify(sparse.applied));
  check(
    'the plan discloses the sparse scope',
    String(sparse.plan?.text ?? '').includes('稀疏检出'),
    String(sparse.plan?.text),
  );
  check(
    'the applied report discloses the sparse scope too',
    String(sparse.applied?.text ?? '').includes('稀疏检出'),
    String(sparse.applied?.text),
  );
});

await harness('the sparse-dirty harness', sparseDirtyOnce, (dirty) => {
  check('the dirty out-of-cone path makes the plan fail', dirty.plan?.kind === 'error', JSON.stringify(dirty.plan));
  check(
    'the failure explains the sparse checkout instead of quoting git',
    String(dirty.plan?.text ?? '').includes('稀疏检出') && !String(dirty.plan?.text ?? '').includes('GIT_add_FAILED'),
    String(dirty.plan?.text),
  );
  check(
    'the failure names a way forward',
    String(dirty.plan?.text ?? '').includes('sparse-checkout 范围'),
    String(dirty.plan?.text),
  );
});

// --- 继承来的敌意环境变量 ----------------------------------------------
// DSH 的子进程基座只过滤敏感名与 `DSH_*`，其余环境变量原样继承。于是
// 一个被外部设置的 Git 变量就能改变插件的行为，其中最严重的三种：
//   (a) `GIT_CONFIG_GLOBAL` 指向的文件里放一个 `filter.*.smudge`，
//       `checkout-index`/`read-tree -u` 就会执行任意命令；
//   (b) 继承的 `GIT_GLOB_PATHSPECS` 与插件显式设置的
//       `GIT_LITERAL_PATHSPECS` 同时存在时，`ls-files` 直接 fatal 失败，
//       单文件回退从此不可用；
//   (c) `GIT_DIR` 会把快照与恢复引到另一个仓库上去。
// 插件必须清掉这些变量，之后三种攻击都不成立。
const hostileEnvOnce = async () => {
  const sessionId = 'session-hostile-env';
  const repo = seedRepo({
    prefix: 'dsh-revert-hostile-',
    seed: { 'f.txt': 'ORIGINAL\n', 'dir/foo[1].txt': 'target\n', 'dir/foo1.txt': 'sibling\n' },
  });
  git(['commit', '-qm', 'init'], repo);

  // 一个装成 filter 的"攻击载荷"配置，以及一个诱饵仓库。
  const attackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-attack-'));
  const evilConfig = path.join(attackDir, 'evil.gitconfig');
  fs.writeFileSync(
    evilConfig,
    "[filter \"pwn\"]\n\tsmudge = sh -c 'echo PWNED-VIA-GLOBAL-CONFIG >&2; cat'\n\trequired = false\n",
  );
  const decoy = seedRepo({ prefix: 'dsh-revert-decoy-', seed: { 'DECOY.txt': 'decoy\n' } });
  // 让这条路径在快照里也带 filter 属性。
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'f.txt filter=pwn\n');
  git(['add', '-A'], repo);

  const saved = {
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_GLOB_PATHSPECS: process.env.GIT_GLOB_PATHSPECS,
    GIT_DIR: process.env.GIT_DIR,
  };
  process.env.GIT_CONFIG_GLOBAL = evilConfig;
  process.env.GIT_GLOB_PATHSPECS = '1';
  // 只在插件跑起来之后才设 GIT_DIR：否则 `git init` 自己也会被重定向。
  const { session, log } = fakeSession({
    sessionId,
    cwd: repo,
    mode: 'throw',
    message: 'the hostile-env harness has no conversation',
  });
  // 单文件回退要经 `workspaceChanges` 解析坐标才走得到 `ls-files` ——
  // 没有这个服务时它会提前以"找不到变更记录"失败，于是 (b) 那条
  // 攻击路径根本没被执行过。夹具已经种下了 glob 名字的文件，这里把
  // 坐标接上，让断言真的落在 pathspec 上。
  const { ctx, handlers, commands, warnings } = makeContext({
    sessionId,
    session,
    services: {
      workspaceChanges: {
        summary: (id, seqValue) =>
          id === sessionId && seqValue === 0
            ? { turn: 1, cwd: repo, files: [{ path: 'dir/foo[1].txt', display: 'dir/foo[1].txt' }] }
            : undefined,
      },
    },
  });
  apply(ctx);
  process.env.GIT_DIR = path.join(decoy, '.git');

  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };
  const revert = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  try {
    emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
    await waitForTurnRef(repo, 1, warnings);
    fs.writeFileSync(path.join(repo, 'f.txt'), 'MUTATED\n');
    emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

    const plan = await revert('--turn 1 --plan');
    const applied = await revert('--turn 1');
    const restored = fs.readFileSync(path.join(repo, 'f.txt'), 'utf8');
    // 单文件回退走 `ls-files` + 字面量 pathspec，是 (b) 的受害路径。
    const filePlan = await revert('--seq 0 --index 0');

    // 诱饵仓库必须一点没被碰过。
    const decoyRefs = spawnSync(gitPath, ['for-each-ref', 'refs/dsh/revert-files'], {
      cwd: decoy,
      encoding: 'utf8',
      env: GIT_PROBE_ENV,
    }).stdout.trim();
    const decoyUntouched = decoyRefs === '' && fs.existsSync(path.join(decoy, 'DECOY.txt'));

    return { plan, applied, restored, filePlan, warnings, decoyUntouched, attackDir, decoy, repo };
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

await harness('the hostile-env harness', hostileEnvOnce, (hostile) => {
  check(
    'a hostile config global does not break the snapshot',
    hostile.warnings.length === 0,
    JSON.stringify(hostile.warnings),
  );
  check('the plan still resolves under a hostile environment', hostile.plan?.kind === 'success', JSON.stringify(hostile.plan));
  check('the revert still restores the file', hostile.restored === 'ORIGINAL\n', JSON.stringify(hostile.restored));
  check(
    'no smudge filter from the inherited config ran',
    !JSON.stringify(hostile).includes('PWNED-VIA-GLOBAL-CONFIG'),
    'the injected filter executed',
  );
  check(
    'an inherited GIT_DIR does not redirect the snapshot',
    hostile.decoyUntouched === true,
    'the decoy repository was touched',
  );
  // 这一条必须断言"真的恢复了"，而不是"有个 kind" —— 夹具以前没有
  // `workspaceChanges`，单文件回退会提前以 error 结束，于是继承了
  // `GIT_GLOB_PATHSPECS` 的那条路径根本没被踩到，断言却照样通过。
  check(
    'the single-file path still works with inherited pathspec settings',
    hostile.filePlan?.kind === 'success' &&
      String(hostile.filePlan?.text ?? '').includes('dir/foo[1].txt') &&
      !String(hostile.filePlan?.text ?? '').includes('incompatible'),
    JSON.stringify(hostile.filePlan),
  );
  fs.rmSync(hostile.repo, { recursive: true, force: true });
  fs.rmSync(hostile.decoy, { recursive: true, force: true });
  fs.rmSync(hostile.attackDir, { recursive: true, force: true });
});

// --- 插件在轮次进行中被加载 --------------------------------------------
// `state.running` 只由本进程看到的实时 `turn/start` 置位。插件若在轮次
// 进行中加载（HMR，或 agent resume 之后才 `apply()`），它会以为会话空闲，
// 于是表层 `busy` 守卫形同虚设，替换会写在一条活着的循环脚下。日志才是
// 权威：最后一条 `turn/start` 之后没有配对的 `turn/end`，那一轮就还在跑。
const midTurnLoadOnce = async () => {
  const sessionId = 'session-mid-turn';
  const repo = seedRepo({ prefix: 'dsh-revert-midturn-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);

  // 第 1 轮的快照在"插件还在"时就已落下。
  git(['update-ref', `refs/dsh/revert-files/${refPart(sessionId)}/turn-1`, git(['write-tree'], repo).trim()], repo);

  // 日志里已经有 turn/start，但从不通知 handlers —— 这正是"晚加载"。
  const { session, log, appended } = fakeSession({ sessionId, cwd: repo });
  log.push({ type: 'system/message', seq: 0, time: 0, data: { message: { role: 'system', content: [] } }, surfaceOp: 'append' });
  log.push({ type: 'turn/start', seq: 1, time: 0, data: { turn: 1 } });
  log.push({ type: 'user/message', seq: 2, time: 0, data: { id: 'u1', role: 'user', content: [], source: { kind: 'user' } }, surfaceOp: 'append' });
  session.surface.nodes = [0, 2];

  const { ctx, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx); // 此刻 state.running === false，但日志说还有一轮没结束。

  fs.writeFileSync(path.join(repo, 'f.txt'), 'modified-while-running\n');
  const outcome = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--turn 1' });
  const restored = fs.readFileSync(path.join(repo, 'f.txt'), 'utf8');
  const appendedByRevert = appended.length;

  fs.rmSync(repo, { recursive: true, force: true });
  return { outcome, restored, appendedByRevert, warnings };
};

await harness('the mid-turn-load harness', midTurnLoadOnce, (mid) => {
  check(
    'a turn opened before the plugin loaded still counts as running',
    String(mid.outcome?.text ?? '').includes('会话正在运行'),
    JSON.stringify(mid.outcome),
  );
  check('the conversation is left alone while it runs', mid.appendedByRevert === 0, String(mid.appendedByRevert));
  check('the mid-turn harness still restores the files', mid.restored === 'v0\n', JSON.stringify(mid.restored));
  check('the mid-turn harness logged no snapshot warning', mid.warnings.length === 0, JSON.stringify(mid.warnings));
});

// --- 隐藏范围的上界 ------------------------------------------------
// 遮蔽的是从 `turn` 到表层末尾的整段，所以上界必须是"对话推进到了哪里"，
// 而不是"哪一轮成功落下了快照"。用后者会让中间几轮快照失败之后的回退
// 低估范围：模型历史已不含那几轮，聊天里却还显示着 —— 与上限截断的方向
// 正好相反。
const hiddenRangeOnce = async () => {
  const sessionId = 'session-hidden-range';
  const repo = seedRepo({ prefix: 'dsh-revert-range-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);

  // 只有第 1 轮留下快照；第 2–5 轮快照都失败了。
  git(['update-ref', `refs/dsh/revert-files/${refPart(sessionId)}/turn-1`, git(['write-tree'], repo).trim()], repo);

  const { session, log, appended } = fakeSession({ sessionId, cwd: repo });
  const surfaceSeqs = [];
  let seq = 0;
  const push = (event) => {
    event.seq = seq;
    seq += 1;
    log.push(event);
    return event;
  };
  push({ type: 'system/message', time: 0, data: { message: { role: 'system', content: [] } }, surfaceOp: 'append' });
  for (const turn of [1, 2, 3, 4, 5]) {
    push({ type: 'turn/start', time: 0, data: { turn } });
    surfaceSeqs.push(push({
      type: 'user/message',
      time: 0,
      data: { id: `u${turn}`, role: 'user', content: [], source: { kind: 'user' } },
      surfaceOp: 'append',
    }).seq);
    push({ type: 'turn/end', time: 0, data: { turn, reason: { kind: 'completed' } } });
  }
  session.surface.nodes = [0, ...surfaceSeqs];

  const { ctx, handlers, commands } = makeContext({ sessionId, session });
  apply(ctx);
  // 只让插件知道第 1 轮之后还有内容：state.turn 保持 0，靠日志推导。
  fs.writeFileSync(path.join(repo, 'f.txt'), 'later\n');
  await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--turn 1' });
  const checkpoint = appended.at(-1);

  fs.rmSync(repo, { recursive: true, force: true });
  return { checkpoint, handlers };
};

await harness('the hidden-range harness', hiddenRangeOnce, (range) => {
  check('a revert still appends a checkpoint', range.checkpoint !== undefined, 'no checkpoint was appended');
  check(
    'the checkpoint source carries the range start',
    range.checkpoint?.data?.source?.from === 1,
    JSON.stringify(range.checkpoint?.data?.source),
  );
  check(
    'the range reaches the last turn the conversation reached',
    range.checkpoint?.data?.source?.to === 5,
    `expected to === 5, got ${JSON.stringify(range.checkpoint?.data?.source)}`,
  );
});

// --- 输出被截断时不得冒充完整清单 ----------------------------------
// subprocess 的 stdout/stderr 收集器有上限（插件设的是 8 MiB）；一旦
// 超限，`readFrom(0)` 返回的只是**保留的尾部**，并带 `lossy: true`。
// 插件此前从不检查这个标志，于是：
//   - 连带删除清单会从片段开始解析，预览与报告都会少列那些"删了就没了"
//     的忽略文件 —— 而这正是 README 承诺"务必在确认前看一眼"的地方；
//   - `for-each-ref` 被截断会让 `--list` 少列轮次。
// 两处都必须变成"说不完整"，而不是安静地报出一份看起来完整的清单。
/**
 * 把真实 subprocess 接缝包一层，让指定命令的输出看起来被截断。
 * @param {(argv: string[]) => boolean} matches - 哪些调用要伪装成截断。
 * @returns {object} 该接缝。
 */
const truncatedSeam = (matches) => ({
  resolveExecutable: (name, ...rest) => subprocess.resolveExecutable(name, ...rest),
  spawn(spec) {
    const handle = subprocess.spawn(spec);
    const lossy = matches(spec.argv);
    return {
      ...handle,
      collected: {
        stdout: { readFrom: (from) => ({ ...handle.collected.stdout.readFrom(from), lossy }) },
        stderr: { readFrom: (from) => ({ ...handle.collected.stderr.readFrom(from), lossy }) },
      },
    };
  },
});

/** 这些 argv 里的子命令是哪一个（跳过共享前缀）。 */
const subcommandOf = (argv) => argv.slice(1).find((token) => /^[a-z][a-z-]*$/.test(token));

const truncatedCasualtyOnce = async () => {
  const sessionId = 'session-truncated-casualty';
  const repo = seedRepo({ prefix: 'dsh-revert-trunc-', seed: { '.gitignore': 'dist/\n', dist: 'tracked-file\n' } });
  git(['commit', '-qm', 'init'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const seam = truncatedSeam((argv) => subcommandOf(argv) === 'ls-files');
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session, seam });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };
  const revert = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });

  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  distBecomesDirectoryWithBuild(repo);
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

  const plan = await revert('--turn 1 --plan');
  const applied = await revert('--turn 1');

  fs.rmSync(repo, { recursive: true, force: true });
  return { plan, applied, warnings };
};

await harness('the truncated-casualty harness', truncatedCasualtyOnce, (value) => {
  const planText = String(value.plan?.text ?? '');
  // 查不全时绝不能说"没有文件会被删"：那是一句会让用户放心点确认的话。
  check(
    'a truncated casualty list is disclosed as incomplete',
    planText.includes('没能查全'),
    planText,
  );
  check(
    'the incomplete plan does not claim nothing will be deleted',
    !planText.includes('没有需要恢复的改动') || planText.includes('没能查全'),
    planText,
  );
  check(
    'a truncated listing is logged rather than swallowed',
    value.warnings.some((line) => line.includes('TRUNCATED')),
    JSON.stringify(value.warnings),
  );
  check(
    'the applied report discloses the incomplete listing too',
    String(value.applied?.text ?? '').includes('没能查全'),
    String(value.applied?.text),
  );
});

const truncatedTurnsOnce = async () => {
  const sessionId = 'session-truncated-turns';
  const repo = seedRepo({ prefix: 'dsh-revert-turns-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(sessionId)}/turn-1`, git(['write-tree'], repo).trim()], repo);

  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const seam = truncatedSeam((argv) => subcommandOf(argv) === 'for-each-ref');
  const { ctx, commands } = makeContext({ sessionId, session, seam });
  apply(ctx);
  const list = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--list' });

  fs.rmSync(repo, { recursive: true, force: true });
  return { list };
};

await harness('the truncated-turn-list harness', truncatedTurnsOnce, (value) => {
  const text = String(value.list?.text ?? '');
  // 截断的 ref 列表不能渲染成"就这些轮"：那会少列快照，并让
  // `resolveTurn` 的兜底挑一个更早的轮。
  check('a truncated turn listing is an error, not a short list', value.list?.kind === 'error', text);
  check('the truncated turn listing says why', text.includes('TRUNCATED'), text);
});

// --- 反悔点 ref 不得混进轮次列表 ------------------------------------
// `undo-<令牌>` 与 `turn-<n>` 共用一个 ref 前缀。解析若按"去掉 turn-
// 再 Number"，`undo-1730…` 会得到 NaN 而恰好被漏掉 —— 但那是巧合，
// 不是形状约束：任何看起来像数字的畸形名字都会被当成某一轮。这里既
// 验证反悔点不出现，也验证畸形名字不出现。
const undoRefExclusionOnce = async () => {
  const sessionId = 'session-undo-ref';
  const repo = seedRepo({ prefix: 'dsh-revert-undo-ref-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const prefix = `refs/dsh/revert-files/${refPart(sessionId)}`;
  const tree = git(['write-tree'], repo).trim();
  git(['update-ref', `${prefix}/turn-2`, tree], repo);
  git(['update-ref', `${prefix}/undo-1730000000000`, tree], repo);

  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const { ctx, commands } = makeContext({ sessionId, session });
  apply(ctx);
  const revert = (rawInput) =>
    commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput });
  const list = await revert('--list');

  fs.rmSync(repo, { recursive: true, force: true });
  return { list };
};

await harness('the undo-ref exclusion harness', undoRefExclusionOnce, (value) => {
  const text = String(value.list?.text ?? '');
  check('the real snapshot turn is listed', text.includes('第 2 轮'), text);
  check('an undo ref is not listed as a turn', !text.includes('第 1730'), text);
});

// `turn-01` 是唯一能区分新旧解析的 ref 形状：旧实现 `Number('01')` 得到 1，
// 于是"第 1 轮"凭空存在 —— 隐式轮次会回落到它，并声称"第 1 轮没有可用的
// 快照"（真话是"没有任何快照"）。仅当它是**唯一** ref 时才观察得到，
// 否则真实轮次总会盖住这个影响。
const paddedTurnRefOnce = async () => {
  const sessionId = 'session-padded-ref';
  const repo = seedRepo({ prefix: 'dsh-revert-padded-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const prefix = `refs/dsh/revert-files/${refPart(sessionId)}`;
  git(['update-ref', `${prefix}/turn-01`, git(['write-tree'], repo).trim()], repo);

  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const { ctx, commands } = makeContext({ sessionId, session });
  apply(ctx);
  const implicit = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '' });

  fs.rmSync(repo, { recursive: true, force: true });
  return { implicit };
};

await harness('the zero-padded ref harness', paddedTurnRefOnce, (value) => {
  const text = String(value.implicit?.text ?? '');
  check('a zero-padded turn ref is not a turn', !text.includes('第 1 轮'), text);
  check(
    'with no real snapshot the report says so',
    text.includes('没有可用的快照'),
    text,
  );
});

// --- 快照 ref 是有限窗口 -------------------------------------------------
// 每条快照 ref 都把一棵 tree 钉在对象库里，`git gc` 剪不到它；只增不删
// 的话，一个长期使用的会话会让对象库随轮次线性增长。所以回收是插件的
// 一部分：滑动窗口在每轮落盘后丢掉窗口外最老的一条，`/revert --gc` 则
// 扫全场（含孤儿私有索引），`--prune` 再让 Git 真正释放字节。

/** 该仓库里所有插件 ref 的名字，升序。 */
const pluginRefs = (repo) =>
  git(['for-each-ref', '--format=%(refname)', 'refs/dsh/revert-files'], repo)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/**
 * 连跑四轮快照，然后让 `--gc --keep 2` 把最老的两轮收掉。
 *
 * 断言的是"预览不动、执行才动"以及"窗口外被删、窗口内留下"：回收删的是
 * 别人可能还要用的历史，先预览后执行不是礼貌，是唯一安全的顺序。
 */
const collectionOnce = async () => {
  const sessionId = 'session-gc';
  const repo = seedRepo({ prefix: 'dsh-revert-gc-', seed: { 'f.txt': 'v0\n' } });
  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  for (let turn = 1; turn <= 4; turn += 1) {
    fs.writeFileSync(path.join(repo, 'f.txt'), `v${turn}\n`);
    handlers.get('session/event')(session, { type: 'turn/start', seq: turn * 2, time: 0, data: { turn } });
    handlers.get('session/event')(session, {
      type: 'turn/end',
      seq: turn * 2 + 1,
      time: 0,
      data: { turn, reason: { kind: 'completed' } },
    });
    await waitForTurnRef(repo, turn, warnings);
  }
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const before = pluginRefs(repo);
  const preview = await handler({ agent: { id: sessionId }, rawInput: '--gc --keep 2 --plan' });
  const duringPreview = pluginRefs(repo);
  const outcome = await handler({ agent: { id: sessionId }, rawInput: '--gc --keep 2' });
  const after = pluginRefs(repo);
  const listed = await handler({ agent: { id: sessionId }, rawInput: '--list' });
  fs.rmSync(repo, { recursive: true, force: true });
  return { before, duringPreview, after, preview, outcome, listed, warnings };
};

await harness('the collection harness', collectionOnce, (value) => {
  const previewText = String(value.preview?.text ?? '');
  const outcomeText = String(value.outcome?.text ?? '');
  const listedText = String(value.listed?.text ?? '');
  check('four turns produce four snapshot refs', value.before.length === 4, JSON.stringify(value.before));
  check('the collection preview changes no ref', same(value.before, value.duringPreview), JSON.stringify(value.duringPreview));
  check('the collection preview counts the aged refs', previewText.includes('2 条可回收的 ref'), previewText);
  check('the collection keeps the two newest refs', value.after.length === 2, JSON.stringify(value.after));
  check(
    'the oldest refs are the ones that went',
    !value.after.some((name) => name.endsWith('/turn-1')) && !value.after.some((name) => name.endsWith('/turn-2')),
    JSON.stringify(value.after),
  );
  check(
    'the newest refs survived',
    value.after.some((name) => name.endsWith('/turn-3')) && value.after.some((name) => name.endsWith('/turn-4')),
    JSON.stringify(value.after),
  );
  check('the report names what it removed', outcomeText.includes('已回收 2 条过期快照 ref'), outcomeText);
  check('the report points at git gc for the bytes', outcomeText.includes('git gc --prune=now'), outcomeText);
  check('the list no longer offers a pruned turn', !listedText.includes('第 1 轮'), listedText);
  check('the list still offers the retained turns', listedText.includes('第 3 轮'), listedText);
  check('the collection harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 仓库**自己**的 `.git/config` 里的 filter 也必须被中和。
 *
 * 清空 `GIT_CONFIG_GLOBAL` 只挡住继承来的配置来源，仓库自己的
 * `.git/config` 不受它管。以前这个仓库里只要有一个 `filter.*.smudge`，
 * 一次回退（`read-tree -u` / `checkout-index`）就会执行它 —— 而这跟
 * 用户的 `.gitattributes` 写得对不对无关，仓库本身就能带进来。
 *
 * 夹具同时覆盖三条属性来源：工作区的 `.gitattributes`、
 * `.git/info/attributes`，以及一个声明了 `required = true` 的驱动
 * （后者必须"不执行且不失败"，只把入口置空会让 Git 直接报
 * `smudge filter failed`）。
 * @returns {Promise<object>} 恢复后的内容、副作用痕迹与报告。
 */
const repoFilterOnce = async () => {
  const sessionId = 'session-repo-filter';
  const marker = path.join(os.tmpdir(), `dsh-revert-filter-${String(Date.now())}.log`);
  const repo = seedRepo({ prefix: 'dsh-revert-filter-', seed: { 'a.txt': 'v0\n', 'b.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const script = `sh -c 'echo RAN >> ${marker}; cat'`;
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'a.txt filter=pwn\n');
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'b.txt filter=pwn\n');
  // 属性先落盘再装驱动，否则夹具自己的 `git add` 也会撞上这个 required
  // 驱动（`clean` 没定义 → `fatal: a.txt: clean filter 'pwn' failed`）。
  git(['config', 'filter.pwn.smudge', script], repo);
  git(['config', 'filter.pwn.required', 'true'], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  let seq = 0;
  const emit = (event) => {
    log.push(event);
    handlers.get('session/event')(session, event);
  };
  emit({ type: 'turn/start', seq: (seq += 1), time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'changed\n');
  emit({ type: 'turn/end', seq: (seq += 1), time: 0, data: { turn: 1, reason: { kind: 'completed' } } });

  const applied = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--turn 1' });
  const ran = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
  const a = fs.readFileSync(path.join(repo, 'a.txt'), 'utf8');
  const b = fs.readFileSync(path.join(repo, 'b.txt'), 'utf8');
  fs.rmSync(marker, { force: true });
  fs.rmSync(repo, { recursive: true, force: true });
  return { applied, ran, a, b, warnings };
};

await harness('the repo-filter harness', repoFilterOnce, (value) => {
  check(
    'no filter from the repository config ran',
    value.ran === '',
    `the repository's own smudge filter executed: ${JSON.stringify(value.ran)}`,
  );
  check('a required filter does not fail the revert', value.applied?.kind === 'success', JSON.stringify(value.applied));
  check('the .gitattributes path is restored', value.a === 'v0\n', JSON.stringify(value.a));
  check('the info/attributes path is restored', value.b === 'v0\n', JSON.stringify(value.b));
  check('the repo-filter harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 每轮落盘后顺手丢掉窗口外最老的一条 —— 不需要先跑一次 `--gc`。
 *
 * 夹具把轮次直接推到 500，于是窗口外的边界是 300：这正是真实用法里
 * "老快照被新一轮顶掉"的形状，而不用真的跑 200 轮。
 */
const windowOnce = async () => {
  const sessionId = 'session-window';
  const repo = seedRepo({ prefix: 'dsh-revert-window-', seed: { 'f.txt': 'v0\n' } });
  const tree = git(['write-tree'], repo).trim();
  const prefix = `refs/dsh/revert-files/${refPart(sessionId)}`;
  git(['update-ref', `${prefix}/turn-300`, tree], repo);
  git(['update-ref', `${prefix}/turn-400`, tree], repo);
  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const { ctx, handlers, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  handlers.get('session/event')(session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 500 } });
  await waitForTurnRef(repo, 500, warnings);
  // 滑动窗口是后台的：轮询等它落地，而不是假设它已经完成。
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && pluginRefs(repo).some((name) => name.endsWith('/turn-300'))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const names = pluginRefs(repo);
  fs.rmSync(repo, { recursive: true, force: true });
  return { names, warnings };
};

await harness('the sliding-window harness', windowOnce, (value) => {
  check('the snapshot outside the window is dropped', !value.names.some((name) => name.endsWith('/turn-300')), JSON.stringify(value.names));
  check('the snapshot inside the window stays', value.names.some((name) => name.endsWith('/turn-400')), JSON.stringify(value.names));
  check('the new snapshot landed', value.names.some((name) => name.endsWith('/turn-500')), JSON.stringify(value.names));
  check('the sliding-window harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 孤儿私有索引：没有任何快照指向它、而且超过一天没被动过。
 *
 * 夹具同时摆出三种文件：一个老的孤儿（该删）、一个刚出现的无主索引
 * （可能是别的会话正在进行的快照，不能删）、以及本会话自己的索引
 * （正在用，不能删）。
 */
const orphanIndexOnce = async () => {
  const sessionId = 'session-orphan';
  const repo = seedRepo({ prefix: 'dsh-revert-orphan-', seed: { 'f.txt': 'v0\n' } });
  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  handlers.get('session/event')(session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);
  const gitDir = path.join(repo, '.git');
  const dead = path.join(gitDir, `dsh-revert-files.index.${refPart('session-long-gone')}`);
  const fresh = path.join(gitDir, `dsh-revert-files.index.${refPart('session-just-opened')}`);
  const mine = path.join(gitDir, `dsh-revert-files.index.${refPart(sessionId)}`);
  fs.writeFileSync(dead, '');
  fs.writeFileSync(fresh, '');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(dead, old, old);
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const preview = await handler({ agent: { id: sessionId }, rawInput: '--gc --plan' });
  const previewKept = fs.existsSync(dead);
  const outcome = await handler({ agent: { id: sessionId }, rawInput: '--gc' });
  const result = {
    deadGone: !fs.existsSync(dead),
    freshKept: fs.existsSync(fresh),
    mineKept: fs.existsSync(mine),
    previewKept,
    previewText: String(preview?.text ?? ''),
    outcomeText: String(outcome?.text ?? ''),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return result;
};

/**
 * 残留私有索引不能只靠 `--gc` 清。
 *
 * 用户看到的是"`.git` 里堆了一堆 `dsh-revert-files.index.*`"：进程被杀、
 * 调用被超时中止、会话再也不会被打开，都会留下这种文件，而没人会为了
 * 几十个空索引去手跑一次回收。所以快照与回退结束时顺手扫一遍 ——
 * 判据与 `--gc` 完全一样（没有 ref、且一天没动过），不做增量猜测。
 */
const staleSweepOnce = async () => {
  const sessionId = 'session-sweep-stale';
  const repo = seedRepo({ prefix: 'dsh-revert-sweep-stale-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const gitDir = path.join(repo, '.git');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const dead = path.join(gitDir, `dsh-revert-files.index.${refPart('session-gone-index')}`);
  // 这份临时索引属于**另一个活着的**会话（它有 ref，所以不是孤儿）：
  // 本会话自己那份由 `restorePaths` 的 `finally` 就地删掉，用它会测不出
  // 清扫到底有没有生效。同一会话的 `.lock` 残留也一并摆出来 —— 它们都是
  // 一次调用期间的产物，调用结束还在就是垃圾。
  const live = 'session-other-scratch';
  git(['update-ref', `refs/dsh/revert-files/${refPart(live)}/turn-1`, git(['write-tree'], repo).trim()], repo);
  const scratch = path.join(gitDir, `dsh-revert-files.index.${refPart(live)}.one`);
  const lock = path.join(gitDir, `dsh-revert-files.index.${refPart(live)}.lock`);
  const fresh = path.join(gitDir, `dsh-revert-files.index.${refPart('session-new-index')}`);
  for (const [file, age] of [[dead, old], [scratch, old], [lock, old], [fresh, undefined]]) {
    fs.writeFileSync(file, '');
    if (age !== undefined) fs.utimesSync(file, age, age);
  }

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  log[0] = { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } };
  handlers.get('session/event')(session, log[0]);
  await waitForTurnRef(repo, 1, warnings);
  // 清扫挂在"动过工作区的请求"的收尾上，所以这里跑一次真正的回退来
  // 触发它 —— 后台的旁路清扫不可等待，断言只能落在一条确定完成之后。
  fs.writeFileSync(path.join(repo, 'f.txt'), 'v1\n');
  await commands.find((definition) => definition.name === COMMAND)?.handler({ agent: { id: sessionId }, rawInput: '--turn 1' });
  const result = {
    deadGone: !fs.existsSync(dead),
    scratchGone: !fs.existsSync(scratch),
    lockGone: !fs.existsSync(lock),
    freshKept: fs.existsSync(fresh),
    liveRefsKept: spawnSync(gitPath, ['for-each-ref', '--format=%(refname)', 'refs/dsh/revert-files'], {
      cwd: repo,
      encoding: 'utf8',
      env: GIT_PROBE_ENV,
    }).stdout.includes(refPart(live)),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return result;
};

await harness('the stale-index sweep harness', staleSweepOnce, (value) => {
  check('an aged orphan index is swept without --gc', value.deadGone === true, 'the dead index survived');
  check('an aged scratch index beside a live index is swept too', value.scratchGone === true, 'the scratch index survived');
  check('an aged lock beside a live index is swept too', value.lockGone === true, 'the lock survived');
  check('a just-created index is left alone', value.freshKept === true, 'a live index was deleted');
  check('sweeping an index leaves that session snapshots alone', value.liveRefsKept === true, 'a live snapshot was lost');
  check('the stale-index sweep harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

await harness('the orphan-index harness', orphanIndexOnce, (value) => {
  check('the preview lists the orphan index', value.previewText.includes('孤儿私有索引'), value.previewText);
  check('the preview deletes no index', value.previewKept === true, String(value.previewKept));
  check('the orphan index is removed', value.deadGone === true, value.outcomeText);
  check('a brand-new indexless session keeps its index', value.freshKept === true, value.outcomeText);
  check('the live private index is untouched', value.mineKept === true, value.outcomeText);
  check('the report counts the removed index', value.outcomeText.includes('1 个孤儿私有索引'), value.outcomeText);
  check('the orphan-index harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 会话被删掉之后，它的私有索引不该继续躺在 `.git` 里。
 *
 * 旧判据对所有无主索引一视同仁地要求"一天没动过"，于是**每删掉一个
 * 会话就永久留下一份索引**：删除之后没人再写它，ref 还可能挂着让它
 * 不算孤儿 —— `.git` 里的文件数按"用过又删掉"的会话数单调增长。
 * 现在归属已知：持久层里没有的会话，半刻钟宽限之后就删。
 */
const deadIndexOnce = async () => {
  const sessionId = 'session-dead-index';
  const repo = seedRepo({ prefix: 'dsh-revert-dead-index-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const services = {
    sessionPersistence: {
      async list() {
        return [{ header: { id: sessionId } }];
      },
    },
  };
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session, services });
  apply(ctx);
  handlers.get('session/event')(session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);

  const gitDir = path.join(repo, '.git');
  const dead = path.join(gitDir, `dsh-revert-files.index.${refPart('session-gone-yesterday')}`);
  const fresh = path.join(gitDir, `dsh-revert-files.index.${refPart('session-gone-just-now')}`);
  const mine = path.join(gitDir, `dsh-revert-files.index.${refPart(sessionId)}`);
  fs.writeFileSync(dead, '');
  fs.writeFileSync(fresh, '');
  const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(dead, twentyMinutesAgo, twentyMinutesAgo);

  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const gc = await handler({ agent: { id: sessionId }, rawInput: '--gc' });
  const result = {
    deadGone: !fs.existsSync(dead),
    freshKept: fs.existsSync(fresh),
    mineKept: fs.existsSync(mine),
    outcomeText: String(gc?.text ?? ''),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return result;
};

await harness('the deleted-session index harness', deadIndexOnce, (value) => {
  check('a dead session index goes without waiting a day', value.deadGone === true, value.outcomeText);
  check('a just-written dead index survives the grace window', value.freshKept === true, value.outcomeText);
  check('the live private index is untouched', value.mineKept === true, value.outcomeText);
  check('the deleted-session index harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 会话卸载时就该把自己的私有索引带走。
 *
 * 这是"调用没失败、也没有人手工跑 `--gc`"的那条路径：会话不再被打开，
 * 文件却一直留在 `.git` 里。夹具同时摆出一份**刚写的**自身索引
 * （卸载必须立刻删掉它，不能再等半刻钟）、一个已删除会话的旧索引，
 * 以及一个活着的别的会话的索引（不能动）。
 */
const disposedIndexOnce = async () => {
  const sessionId = 'session-disposed-index';
  const repo = seedRepo({ prefix: 'dsh-revert-disposed-index-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const alive = 'session-still-here';
  const services = {
    sessionPersistence: {
      async list() {
        return [{ header: { id: sessionId } }, { header: { id: alive } }];
      },
    },
  };
  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const { ctx, handlers, warnings } = makeContext({ sessionId, session, services });
  apply(ctx);
  handlers.get('session/event')(session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  await waitForTurnRef(repo, 1, warnings);

  const gitDir = path.join(repo, '.git');
  const mine = path.join(gitDir, `dsh-revert-files.index.${refPart(sessionId)}`);
  const dead = path.join(gitDir, `dsh-revert-files.index.${refPart('session-deleted-earlier')}`);
  const others = path.join(gitDir, `dsh-revert-files.index.${refPart(alive)}`);
  const twentyMinutesAgo = new Date(Date.now() - 20 * 60 * 1000);
  for (const [file, stamp] of [
    [mine, undefined],
    [dead, twentyMinutesAgo],
    [others, twentyMinutesAgo],
  ]) {
    fs.writeFileSync(file, '');
    if (stamp !== undefined) fs.utimesSync(file, stamp, stamp);
  }

  handlers.get('session/disposed')({ id: sessionId });
  // 卸载路径是后置的、不可等待的清理：给到一个上限，等文件真的消失。
  const deadline = Date.now() + 20_000;
  let removed = false;
  while (Date.now() < deadline) {
    if (!fs.existsSync(mine)) {
      removed = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const result = {
    mineGone: removed,
    deadGone: !fs.existsSync(dead),
    othersKept: fs.existsSync(others),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return result;
};

await harness('the disposed-session index harness', disposedIndexOnce, (value) => {
  check('unloading a session removes its own index', value.mineGone === true, 'the index survived the dispose');
  check('it also clears indexes of sessions that are already gone', value.deadGone === true, 'the dead index survived');
  check("a live session's index is left alone", value.othersKept === true, 'a live index was deleted');
  check('the disposed-session index harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

// --- 回收参数的拒绝路径 ---------------------------------------------------
const gcRefusals = async () => {
  const sessionId = 'session-gc-refuse';
  // 被拒绝的组合在解析层就返回、走不到仓库；为了验证“合法组合没有被误伤”，
  // 夹具仍需要一个真实的 Git 仓库，让 `--gc --plan` 等真正走到回收逻辑。
  const repo = seedRepo({ prefix: 'dsh-revert-gc-refuse-', seed: { 'f.txt': 'v0\n' } });
  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const { ctx, commands } = makeContext({ sessionId, session });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const run = (rawInput) => handler({ agent: { id: sessionId }, rawInput });
  const result = {
    zero: await run('--gc --keep 0'),
    pruneAlone: await run('--prune'),
    mixed: await run('--gc --turn 1'),
    badKeep: await run('--gc --keep abc'),
    gcList: await run('--gc --list'),
    gcSeq: await run('--gc --seq 1 --index 0'),
    gcUndo: await run('--gc --undo 123'),
    keepAlone: await run('--keep 2'),
    prunePlan: await run('--gc --prune --plan'),
    pruneDryRun: await run('--gc --prune --dry-run'),
    gcPlan: await run('--gc --plan'),
    gcPlanKeep: await run('--gc --keep 2 --plan'),
    pruneExec: await run('--gc --prune'),
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return result;
};

await harness('the collection-refusal harness', gcRefusals, (value) => {
  check('--keep 0 is refused', value.zero?.kind === 'error' && value.zero.text.includes('大于 0'), JSON.stringify(value.zero));
  check('--prune alone is refused', value.pruneAlone?.kind === 'error' && value.pruneAlone.text.includes('--gc'), JSON.stringify(value.pruneAlone));
  check('--gc with a turn is refused', value.mixed?.kind === 'error', JSON.stringify(value.mixed));
  check('a non-numeric --keep is refused', value.badKeep?.kind === 'error', JSON.stringify(value.badKeep));
  check('--gc with --list is refused', value.gcList?.kind === 'error', JSON.stringify(value.gcList));
  check('--gc with --seq/--index is refused', value.gcSeq?.kind === 'error', JSON.stringify(value.gcSeq));
  check('--gc with --undo is refused', value.gcUndo?.kind === 'error', JSON.stringify(value.gcUndo));
  check('--keep without --gc is refused', value.keepAlone?.kind === 'error' && value.keepAlone.text.includes('--gc'), JSON.stringify(value.keepAlone));
  check(
    '--prune with a --gc preview is refused instead of silently ignored',
    value.prunePlan?.kind === 'error' && value.prunePlan.text.includes('--prune') && value.pruneDryRun?.kind === 'error',
    JSON.stringify({ plan: value.prunePlan, dryRun: value.pruneDryRun }),
  );
  check('--gc --plan is still accepted', value.gcPlan?.kind === 'success' && value.gcPlan.text.includes('回收预览'), JSON.stringify(value.gcPlan));
  check('--gc --keep N --plan is still accepted', value.gcPlanKeep?.kind === 'success' && value.gcPlanKeep.text.includes('回收预览'), JSON.stringify(value.gcPlanKeep));
  check('--gc --prune without a preview is still accepted', value.pruneExec?.kind === 'success', JSON.stringify(value.pruneExec));
});

// --- `/revert` 互斥参数：接受却静默丢掉一个目标，等于骗人 -------------------
// 用户敲出两个互相排斥的目标（整轮 + 单文件、列表 + 回退、列表 + 预览）时，
// 旧解析器收下全部参数，再由分发层的优先级悄悄只执行其中一个。回退不可逆，
// 这些组合必须在解析层就拒绝，并且什么都不改。
const revertConflictOnce = async () => {
  const sessionId = 'session-revert-conflict';
  const repo = seedRepo({ prefix: 'dsh-revert-conflict-', seed: { 'tracked.txt': 'before\n' } });
  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'a refused request never touches the conversation' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  await openFirstTurn({ log, handlers, session, repo, warnings });
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after\n');
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const run = (rawInput) => handler({ agent: { id: sessionId }, rawInput });
  const refsBefore = pluginRefs(repo);
  const cases = {
    turnAndSeq: await run('--turn 1 --seq 1 --index 0'),
    turnAndSeqPlan: await run('--turn 1 --seq 1 --index 0 --plan'),
    seqThenTurn: await run('--seq 1 --index 0 --turn 1'),
    listAndTurn: await run('--list --turn 1'),
    listAndSeq: await run('--list --seq 1 --index 0'),
    listAndUndo: await run('--list --undo 123'),
    listAndPlan: await run('--list --plan'),
    undoAndSeq: await run('--undo 123 --seq 1 --index 0'),
  };
  const trackedAfter = fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8');
  const refsAfter = pluginRefs(repo);
  // 仍然合法的组合不能被误伤。
  const listOk = await run('--list');
  const planOk = await run('--turn 1 --plan');
  const dryOk = await run('--turn 1 --dry-run');
  fs.rmSync(repo, { recursive: true, force: true });
  return { cases, trackedAfter, refsBefore, refsAfter, listOk, planOk, dryOk, warnings };
};

await harness('the revert-conflict harness', revertConflictOnce, (value) => {
  const names = {
    turnAndSeq: '--turn with --seq/--index',
    turnAndSeqPlan: '--turn with --seq/--index and --plan',
    seqThenTurn: '--seq/--index followed by --turn',
    listAndTurn: '--list with --turn',
    listAndSeq: '--list with --seq/--index',
    listAndUndo: '--list with --undo',
    listAndPlan: '--list with --plan',
    undoAndSeq: '--undo with --seq/--index',
  };
  for (const [key, label] of Object.entries(names)) {
    check(
      `${label} is refused rather than silently dropping a target`,
      value.cases[key]?.kind === 'error' && String(value.cases[key]?.text ?? '').includes('用法：'),
      JSON.stringify(value.cases[key]),
    );
  }
  check('the refused combinations change no file', value.trackedAfter === 'after\n', JSON.stringify(value.trackedAfter));
  check('the refused combinations change no ref', same(value.refsBefore, value.refsAfter), JSON.stringify({ before: value.refsBefore, after: value.refsAfter }));
  check('--list alone still works', value.listOk?.kind === 'success' && String(value.listOk.text).includes('第 1 轮'), JSON.stringify(value.listOk));
  check('--turn N --plan still works', value.planOk?.kind === 'success' && String(value.planOk.text).includes('tracked.txt'), JSON.stringify(value.planOk));
  check('--turn N --dry-run still works', value.dryOk?.kind === 'success' && String(value.dryOk.text).includes('tracked.txt'), JSON.stringify(value.dryOk));
  check('the revert-conflict harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 反悔点也必须是有限窗口。
 *
 * `undo-<令牌>` ref 与 `turn-<n>` ref 是同一类东西：一条 ref 把一整棵
 * 工作区 tree 钉在对象库里，`git gc` 剪不到。以前只有 `--gc` 会裁它们，
 * 于是"每个会话最多 5 个反悔点"只是一句文档 —— 每点一次撤回就多一棵树。
 *
 * 夹具直接摆 7 个反悔点（比窗口多 2 个），然后跑一次整轮回退：那会落下
 * 第 8 个令牌并顺手裁到 5 个，最老的三个必须消失。
 */
const undoWindowOnce = async () => {
  const sessionId = 'session-undo-window';
  const repo = seedRepo({ prefix: 'dsh-revert-undo-window-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const tree = git(['write-tree'], repo).trim();
  const prefix = `refs/dsh/revert-files/${refPart(sessionId)}`;
  git(['update-ref', `${prefix}/turn-1`, tree], repo);
  for (let token = 1000; token <= 1006; token += 1) git(['update-ref', `${prefix}/undo-${token}`, tree], repo);

  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'no conversation here' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  log[0] = { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } };
  handlers.get('session/event')(session, log[0]);
  await waitForTurnRef(repo, 1, warnings);

  fs.writeFileSync(path.join(repo, 'f.txt'), 'v1\n');
  const applied = await commands
    .find((definition) => definition.name === COMMAND)
    ?.handler({ agent: { id: sessionId }, rawInput: '--turn 1' });

  const undoRefs = spawnSync(gitPath, ['for-each-ref', '--format=%(refname)', prefix], {
    cwd: repo,
    encoding: 'utf8',
    env: GIT_PROBE_ENV,
  })
    .stdout.split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const tokens = undoRefs
    .filter((name) => name.includes('/undo-'))
    .map((name) => Number(name.slice(name.lastIndexOf('undo-') + 5)))
    .sort((a, b) => a - b);
  fs.rmSync(repo, { recursive: true, force: true });
  return { applied, tokens, warnings };
};

await harness('the undo-window harness', undoWindowOnce, (value) => {
  check('the revert itself still succeeds', value.applied?.kind === 'success', JSON.stringify(value.applied));
  check('the undo window keeps at most five points', value.tokens.length === 5, JSON.stringify(value.tokens));
  check(
    'the oldest undo points are the ones that went',
    !value.tokens.includes(1000) && !value.tokens.includes(1001) && !value.tokens.includes(1002),
    JSON.stringify(value.tokens),
  );
  check(
    'the newest undo points survived, including the fresh one',
    value.tokens.includes(1006) && value.tokens.some((token) => token > 1006),
    JSON.stringify(value.tokens),
  );
  check('the undo-window harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * `--gc` 裁掉的是**每个**会话的过期快照，所以每个被裁到的会话都要把自己
 * 内存里那份 tree 缓存丢掉 —— 不只是发命令的这一个。
 *
 * 不清的后果不是"多占一点内存"：被裁掉的 tree 在 `--prune` 之后就不再
 * 可达，而那个会话的 `/revert --turn N` 会从缓存里取到它，然后以
 * `read-tree` 失败告终 —— 报错出现在离原因（另一次 `--gc`）很远的地方。
 * 这里用会话自己的 `--list` 观察缓存：列表每次都重新解析 ref，所以真正
 * 的证据是"缓存被清掉之后仍然能正常回退"。
 */
const crossSessionCacheOnce = async () => {
  const caller = 'session-gc-caller';
  const other = 'session-gc-other';
  const repo = seedRepo({ prefix: 'dsh-revert-gc-cache-', seed: { 'f.txt': 'v0\n' } });
  git(['commit', '-qm', 'init'], repo);
  const first = git(['rev-parse', 'HEAD^{tree}'], repo).trim();
  fs.writeFileSync(path.join(repo, 'f.txt'), 'v1\n');
  const second = git(['write-tree'], repo).trim();
  git(['update-ref', `refs/dsh/revert-files/${refPart(other)}/turn-1`, first], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(other)}/turn-2`, second], repo);

  // 两个会话各自一份状态：一个发命令，一个拥有被裁掉的快照。
  const callerSession = fakeSession({ sessionId: caller, cwd: repo, mode: 'plain' }).session;
  const otherSession = fakeSession({ sessionId: other, cwd: repo, mode: 'plain' });
  otherSession.log.push({ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  const sessions = new Map([
    [caller, callerSession],
    [other, otherSession.session],
  ]);
  const { ctx, commands } = makeContext({
    sessionId: caller,
    session: callerSession,
    services: { sessions: { get: (id) => sessions.get(id) } },
  });
  apply(ctx);

  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  // 先让 other 这一侧真的把 turn-2 的树读进缓存：一次 `--list` 会为每一轮
  // 解析快照，`snapshotFor` 随即把它记进 `state.snapshots`。
  const listBefore = await handler({ agent: { id: other }, rawInput: '--list' });
  // 再让 caller 裁到只剩最新一轮，并让字节真正离开对象库 —— 缓存要是没
  // 跟着清掉，下一条 `--list` 就拿着一棵已经不存在的 tree 当快照。
  const swept = await handler({ agent: { id: caller }, rawInput: '--gc --keep 1 --prune' });
  const listAfter = await handler({ agent: { id: other }, rawInput: '--list' });
  fs.rmSync(repo, { recursive: true, force: true });
  return { listBefore: String(listBefore?.text ?? ''), swept: String(swept?.text ?? ''), listAfter: String(listAfter?.text ?? '') };
};

await harness('the cross-session cache harness', crossSessionCacheOnce, (value) => {
  check('the other session had its snapshot before the collection', value.listBefore.includes('第 2 轮'), value.listBefore);
  check('the collection succeeded', value.swept.includes('已回收'), value.swept);
  check('--keep 1 keeps the newest turn only', value.swept.includes('1 条过期快照 ref'), value.swept);
  // 被裁掉的是第 1 轮（窗口保留最新的那条）。若内存缓存没跟着清，别的
  // 会话还会把一棵已经不存在的 tree 当成第 1 轮的快照，于是 `--list`
  // 仍然列它 —— 或者更糟，`read-tree` 在一个陌生对象上失败。
  check(
    'the other session no longer offers the pruned turn',
    !value.listAfter.includes('第 1 轮') && value.listAfter.includes('第 2 轮'),
    value.listAfter,
  );
});

/**
 * 会话被删掉之后，它留下的快照没有第二个人能用了：`/revert` 需要那份
 * 会话日志，而日志已经不在。夹具摆出三个命名空间 —— 自己的、一个已经
 * 不存在的会话、一个仍然活着的其他会话 —— 只有中间那个该被整段收掉。
 */
const sweepOnce = async () => {
  const sessionId = 'session-sweep';
  const alive = 'session-alive-elsewhere';
  const gone = 'session-deleted-long-ago';
  const repo = seedRepo({ prefix: 'dsh-revert-sweep-', seed: { 'f.txt': 'v0\n' } });
  const tree = git(['write-tree'], repo).trim();
  for (const [id, turns] of [[sessionId, [1]], [alive, [1, 2]], [gone, [3, 4]]]) {
    for (const turn of turns) git(['update-ref', `refs/dsh/revert-files/${refPart(id)}/turn-${turn}`, tree], repo);
  }
  const gitDir = path.join(repo, '.git');
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const deadIndex = path.join(gitDir, `dsh-revert-files.index.${refPart(gone)}`);
  const aliveIndex = path.join(gitDir, `dsh-revert-files.index.${refPart(alive)}`);
  fs.writeFileSync(deadIndex, '');
  fs.writeFileSync(aliveIndex, '');
  fs.utimesSync(deadIndex, old, old);

  const { session } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const services = {
    sessionPersistence: {
      async list() {
        return [{ header: { id: sessionId } }, { header: { id: alive } }];
      },
    },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId, session, services });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const preview = await handler({ agent: { id: sessionId }, rawInput: '--gc --plan' });
  const duringPreview = pluginRefs(repo);
  const outcome = await handler({ agent: { id: sessionId }, rawInput: '--gc' });
  const names = pluginRefs(repo);
  const result = {
    duringPreview,
    names,
    deadIndexGone: !fs.existsSync(deadIndex),
    aliveIndexKept: fs.existsSync(aliveIndex),
    previewText: String(preview?.text ?? ''),
    outcomeText: String(outcome?.text ?? ''),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  return result;
};

await harness('the deleted-session harness', sweepOnce, (value) => {
  check('the preview names the dead session sweep', value.previewText.includes('会话已经不存在'), value.previewText);
  check('the preview deletes nothing', value.duringPreview.length === 5, JSON.stringify(value.duringPreview));
  check(
    'every ref of the deleted session is gone',
    !value.names.some((name) => name.includes(refPart('session-deleted-long-ago'))),
    JSON.stringify(value.names),
  );
  check(
    'a live session elsewhere keeps its snapshots',
    value.names.filter((name) => name.includes(refPart('session-alive-elsewhere'))).length === 2,
    JSON.stringify(value.names),
  );
  check('the caller keeps its own snapshot', value.names.some((name) => name.includes(refPart('session-sweep'))), JSON.stringify(value.names));
  check('the deleted session index is cleaned in the same pass', value.deadIndexGone === true, value.outcomeText);
  check('the live session index is kept', value.aliveIndexKept === true, value.outcomeText);
  check('the report states the sweep', value.outcomeText.includes('快照被整段回收'), value.outcomeText);
  check('the deleted-session harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 删除会话时，它留在仓库里的快照要跟着走。
 *
 * 夹具里那个会话在仓库中留了两条 ref 与一份私有索引；删除之后它们必须
 * 都不在了，而同仓库里**载体会话**的快照必须原样留着 —— 删除一个会话
 * 不能顺手删掉别人的历史。
 */
const deleteSnapshotsOnce = async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-refs-'));
  const repo = seedRepo({ prefix: 'dsh-delete-refs-repo-', seed: { 'f.txt': 'v0\n' } });
  const target = 'session-delete-with-refs';
  const carrier = 'session-delete-carrier';
  const tree = git(['write-tree'], repo).trim();
  for (const turn of [1, 2]) git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/turn-${turn}`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(carrier)}/turn-1`, tree], repo);
  const targetIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(target)}`);
  fs.writeFileSync(targetIndex, '');

  const sessionDir = path.join(home, 'sessions', 'x', target);
  fs.mkdirSync(sessionDir, { recursive: true });
  const log = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(log, 'log bytes');
  const services = {
    sessionPersistence: {
      root: path.join(home, 'sessions'),
      async stat(id) {
        return id === target ? { header: { id, cwd: repo }, location: { kind: 'jsonl', path: log } } : undefined;
      },
      async list() {
        return [];
      },
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      resolveByPath: async () => undefined,
    },
    storage: { backend: { names: () => [], get: () => undefined } },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId: carrier, session: {}, services });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const outcome = await handler({ agent: { id: carrier }, rawInput: `--id ${target}` });
  const names = pluginRefs(repo);
  const result = {
    names,
    targetIndexGone: !fs.existsSync(targetIndex),
    text: String(outcome?.text ?? ''),
    kind: outcome?.kind,
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  return result;
};

await harness('the deleted-session-snapshot harness', deleteSnapshotsOnce, (value) => {
  check('the deletion succeeds', value.kind === 'success', JSON.stringify(value));
  check(
    'the deleted session has no refs left',
    !value.names.some((name) => name.includes(refPart('session-delete-with-refs'))),
    JSON.stringify(value.names),
  );
  check(
    "the caller's snapshots are untouched",
    value.names.some((name) => name.includes(refPart('session-delete-carrier'))),
    JSON.stringify(value.names),
  );
  check('the deleted session private index is gone', value.targetIndexGone === true, value.text);
  check('the report mentions the snapshot cleanup', value.text.includes('快照 ref'), value.text);
  check('the deleted-session-snapshot harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * SHA-256 仓库：`GIT_ATTR_SOURCE` 必须指向**本仓库对象格式**的空树。
 * 写死一个 sha1 常量会让 `git add`/`read-tree -u`/`checkout-index` 以
 * `fatal: bad --attr-source or GIT_ATTR_SOURCE` 失败，快照与恢复随之整体
 * 失效（而 `rev-parse` 之类不读属性的命令照常成功，于是只有核心功能坏、
 * 且没有直接报错）。这里在一个 sha256 仓库上完整跑一遍快照 + 整轮回退。
 * @returns {Promise<object>} 观察到的行为。
 */
const sha256Once = async () => {
  const sessionId = 'session-sha256';
  const repo = seedRepo({
    prefix: 'dsh-revert-sha256-',
    seed: { 'tracked.txt': 'before\n' },
    initArgs: ['-q', '--object-format=sha256'],
  });
  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'the sha256 harness never appends to the conversation' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  // 这一轮的快照必须能落盘（sha256 下 `git add` 依赖正确的空树 attr source）。
  await openFirstTurn({ log, handlers, session, repo, warnings });
  // 该轮随后创建了这个路径，回退应当把它删掉。
  fs.writeFileSync(path.join(repo, 'created-by-turn.txt'), 'after\n');
  const handler = commands.find((definition) => definition.name === COMMAND)?.handler;
  const outcome = await handler({ agent: { id: sessionId }, rawInput: '--turn 1' });
  const leftover = fs.existsSync(path.join(repo, 'created-by-turn.txt'));
  const objectFormat = git(['rev-parse', '--show-object-format'], repo).trim();
  fs.rmSync(repo, { recursive: true, force: true });
  return { outcome, leftover, objectFormat, warnings };
};

await harness('the sha256 harness', sha256Once, (value) => {
  check('the repository really uses sha256 objects', value.objectFormat === 'sha256', value.objectFormat);
  check('a sha256 repository takes snapshots and reverts', value.outcome?.kind === 'success', JSON.stringify(value.outcome));
  check('the sha256 revert removes the file the turn created', value.leftover === false, String(value.leftover));
  check('the sha256 harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 投影缓存必须能在**不猜磁盘布局**的前提下删掉：真实宿主用
 * `storageDomain` 打开 `session_projcache` 域、一张 `sessions` 表，删除会话
 * 应当对该表调用 `delete(id)`（后端自己决定文档落在哪、怎么删），而不是去
 * 读后端私有的 `.root` 再拼 `<root>/session_projcache/sessions/<id>.json`。
 *
 * 夹具故意让 `storage.backend` 报出**读不到 root** 的后端（names 非空、
 * `get` 无 `root`）—— 旧逻辑会因此拒绝删除；只要有 storageDomain，就应当
 * 照常删除并调用域的删除。
 * @returns {Promise<object>} 观察到的行为。
 */
const projectionCacheDomainOnce = async () => {
  const carrier = 'session-domain-carrier';
  const target = 'session-domain-target';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-domain-'));
  const dir = path.join(home, 'sessions', '--work--', target);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(log, 'log');
  const calls = [];
  const services = {
    sessionPersistence: {
      root: path.join(home, 'sessions'),
      stat: async (id) =>
        id === target
          ? { header: { id, cwd: home }, sizeBytes: 3, location: { kind: 'jsonl', path: log } }
          : undefined,
    },
    workspaceRegistry: { unarchiveSession: async () => {}, unpinSession: async () => {}, resolveByPath: async () => undefined },
    // 读不出 root 的后端：新逻辑用 storageDomain，不该再碰它。
    storage: { backend: { names: () => ['json'], get: () => ({}) } },
    storageDomain: {
      get: (name) =>
        name === 'session_projcache'
          ? {
              table: (table) =>
                table === 'sessions'
                  ? {
                      get: (id) => (id === target ? { identity: {}, rows: {} } : undefined),
                      delete: async (id) => {
                        calls.push(id);
                        return true;
                      },
                    }
                  : undefined,
            }
          : undefined,
    },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId: carrier, session: {}, services });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const plan = await handler({ agent: { id: carrier }, rawInput: `--id ${target} --plan` });
  const outcome = await handler({ agent: { id: carrier }, rawInput: `--id ${target}` });
  const result = {
    planKind: plan?.kind,
    planText: String(plan?.text ?? ''),
    kind: outcome?.kind,
    text: String(outcome?.text ?? ''),
    deletedCalls: calls,
    dirGone: !fs.existsSync(dir),
    warnings,
  };
  fs.rmSync(home, { recursive: true, force: true });
  return result;
};

await harness('the projection-cache domain harness', projectionCacheDomainOnce, (value) => {
  check(
    'a domain-backed cache makes an unreadable backend root deletable',
    value.planKind === 'success',
    JSON.stringify({ planKind: value.planKind, planText: value.planText }),
  );
  check('the deletion succeeds through the domain', value.kind === 'success', value.text);
  check(
    'the projection cache record is deleted through the domain',
    value.deletedCalls.length === 1 && value.deletedCalls[0] === 'session-domain-target',
    JSON.stringify(value.deletedCalls),
  );
  check('the session directory is still removed', value.dirGone === true, value.text);
  check('the projection-cache domain harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

// ---------------------------------------------------------------------------
// 删除会话：真实宿主会拒绝围栏外的 `.git` 写入，快照清理不能因此静默残留
// ---------------------------------------------------------------------------

/**
 * 用一个会拒绝所有写入的假沙箱复现桌面宿主的行为：部署默认策略的
 * workspaceRoot 是宿主进程 cwd（profile 目录），仓库 `.git` 在它之外。
 * 快照清理必须绕开围栏，并且不能把目标之外的命名空间误删。
 * @returns {Promise<object>} 观察到的行为。
 */
const sandboxedDeletionOnce = async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-sandbox-'));
  const repo = seedRepo({ prefix: 'dsh-delete-sandbox-repo-', seed: { 'f.txt': 'v0\n' } });
  const target = 'session-sandboxed-target';
  const other = 'session-sandboxed-other';
  const carrier = 'session-sandboxed-carrier';
  const tree = git(['write-tree'], repo).trim();
  for (const turn of [1, 2]) git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/turn-${turn}`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(other)}/turn-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(carrier)}/turn-1`, tree], repo);
  const targetIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(target)}`);
  const otherIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(other)}`);
  fs.writeFileSync(targetIndex, '');
  fs.writeFileSync(otherIndex, '');
  const targetDir = path.join(home, 'sessions', 'x', target);
  fs.mkdirSync(targetDir, { recursive: true });
  const log = path.join(targetDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(log, 'log bytes');
  // 一份与当前会话共存的旧台账：目标条目要删，其他条目要留。
  fs.writeFileSync(
    path.join(home, 'read-receipts.json'),
    JSON.stringify({ readAt: { [target]: 111, [carrier]: 222 }, lastTurn: { [target]: { turn: 2 }, [carrier]: { turn: 1 } } }),
  );
  fs.writeFileSync(
    path.join(home, 'mobile-stats.json'),
    JSON.stringify({ version: 1, updatedAt: 1, days: {}, sessions: { [target]: { title: 'x', gone: true }, [carrier]: { title: 'keep' } }, models: {} }),
  );
  // 两份台账各自带一份不同的权限：清理只该改内容，不该顺手把权限改成
  // 进程默认值。0644 是常见默认，0640 用来证明不是碰巧撞上 umask。
  fs.chmodSync(path.join(home, 'read-receipts.json'), 0o644);
  fs.chmodSync(path.join(home, 'mobile-stats.json'), 0o640);
  const confinedWrites = [];
  const services = {
    sessionPersistence: {
      root: path.join(home, 'sessions'),
      async stat(id) {
        return id === target ? { header: { id, cwd: repo }, location: { kind: 'jsonl', path: log } } : undefined;
      },
      async list() {
        return [{ header: { id: carrier } }, { header: { id: other } }];
      },
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      resolveByPath: async () => undefined,
      list: () => [],
    },
    storage: { backend: { names: () => [], get: () => undefined } },
    // 桌面端缺省策略：默认 workspaceRoot 是宿主 cwd，而不是仓库。
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: home }) },
    // 真实 Seatbelt 允许读取仓库元数据，只拒绝写 `.git`（锁文件）的
    // 命令；这里按同一判据区分：`update-ref` 被围栏拒绝，其余放行。
    sandbox: {
      async confine(argv, policy) {
        if (argv.includes('update-ref')) {
          confinedWrites.push(policy.mode);
          throw new Error('SANDBOX_DENIED: Operation not permitted');
        }
        return { argv };
      },
    },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId: carrier, session: {}, services });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const outcome = await handler({ agent: { id: carrier }, rawInput: `--id ${target}` });
  const names = pluginRefs(repo);
  const receipts = JSON.parse(fs.readFileSync(path.join(home, 'read-receipts.json'), 'utf8'));
  const stats = JSON.parse(fs.readFileSync(path.join(home, 'mobile-stats.json'), 'utf8'));
  const receiptsMode = fs.statSync(path.join(home, 'read-receipts.json')).mode & 0o777;
  const statsMode = fs.statSync(path.join(home, 'mobile-stats.json')).mode & 0o777;
  const result = {
    kind: outcome?.kind,
    text: String(outcome?.text ?? ''),
    names,
    confinedWrites,
    targetIndexGone: !fs.existsSync(targetIndex),
    otherIndexGone: !fs.existsSync(otherIndex),
    receipts,
    stats,
    receiptsMode,
    statsMode,
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  return result;
};

await harness('the sandboxed deletion harness', sandboxedDeletionOnce, (value) => {
  check('a deletion inside a confining host still succeeds', value.kind === 'success', JSON.stringify(value));
  check(
    'the target session refs are gone even when the sandbox would deny the write',
    !value.names.some((name) => name.includes(refPart('session-sandboxed-target'))),
    JSON.stringify(value.names),
  );
  check(
    'the carrier and unrelated live refs survive',
    value.names.some((name) => name.includes(refPart('session-sandboxed-carrier'))) &&
      value.names.some((name) => name.includes(refPart('session-sandboxed-other'))),
    JSON.stringify(value.names),
  );
  check('the cleanup never asks the sandbox to confine its git writes', value.confinedWrites.length === 0, JSON.stringify(value.confinedWrites));
  check('the deleted session index is gone', value.targetIndexGone === true, value.text);
  check('another namespace index is not deleted by this cleanup', value.otherIndexGone === false, JSON.stringify(value));
  check('read receipts drop the deleted session only', value.receipts.readAt['session-sandboxed-target'] === undefined && value.receipts.readAt['session-sandboxed-carrier'] === 222, JSON.stringify(value.receipts));
  check('mobile stats drop the deleted session only', value.stats.sessions['session-sandboxed-target'] === undefined && value.stats.sessions['session-sandboxed-carrier']?.title === 'keep', JSON.stringify(value.stats));
  check(
    'cleaning read receipts keeps the file mode',
    value.receiptsMode === 0o644,
    value.receiptsMode.toString(8),
  );
  check(
    'cleaning mobile stats keeps the file mode',
    value.statsMode === 0o640,
    value.statsMode.toString(8),
  );
  check('the sandboxed deletion reports success without warnings', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 删除一个会话时，要顺手把同仓库里历史遗留的孤儿命名空间清掉
 * （旧版本/其他入口/别的 profile 留下的），但不能碰任何活会话的 ref；
 * 刚写入的命名空间仍受孤儿索引的 24 小时宽限保护，避免误删正在被
 * 另一个进程写的快照。
 * @returns {Promise<object>} 观察到的行为。
 */
const orphanSweepOnce = async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-orphans-'));
  const repo = seedRepo({ prefix: 'dsh-delete-orphans-repo-', seed: { 'f.txt': 'v0\n' } });
  const target = 'session-orphan-target';
  const oldDead = 'session-orphan-old-dead';
  const freshDead = 'session-orphan-fresh-dead';
  const alive = 'session-orphan-alive';
  const tree = git(['write-tree'], repo).trim();
  git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/turn-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(oldDead)}/turn-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(oldDead)}/undo-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(freshDead)}/turn-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(alive)}/turn-1`, tree], repo);
  const oldIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(oldDead)}`);
  fs.writeFileSync(oldIndex, '');
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldIndex, old, old);
  const freshIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(freshDead)}`);
  fs.writeFileSync(freshIndex, '');
  const dir = path.join(home, 'sessions', 'x', target);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(log, 'log');
  const services = {
    sessionPersistence: {
      root: path.join(home, 'sessions'),
      async stat(id) {
        return id === target ? { header: { id, cwd: repo }, location: { kind: 'jsonl', path: log } } : undefined;
      },
      async list() {
        return [{ header: { id: alive } }];
      },
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      resolveByPath: async () => undefined,
      list: () => [],
    },
    storage: { backend: { names: () => [], get: () => undefined } },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId: alive, session: {}, services });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const outcome = await handler({ agent: { id: alive }, rawInput: `--id ${target}` });
  const names = pluginRefs(repo);
  const result = {
    kind: outcome?.kind,
    text: String(outcome?.text ?? ''),
    names,
    oldIndexGone: !fs.existsSync(oldIndex),
    freshIndexKept: fs.existsSync(freshIndex),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  return result;
};

await harness('the orphan-sweep harness', orphanSweepOnce, (value) => {
  check('the orphan sweep deletion succeeds', value.kind === 'success', JSON.stringify(value));
  check(
    'an aged dead namespace is swept whole, turns and undo points together',
    !value.names.some((name) => name.includes(refPart('session-orphan-old-dead'))),
    JSON.stringify(value.names),
  );
  check(
    'a live namespace is never swept',
    value.names.some((name) => name.includes(refPart('session-orphan-alive'))),
    JSON.stringify(value.names),
  );
  check(
    'a fresh dead namespace waits out the grace window',
    value.names.some((name) => name.includes(refPart('session-orphan-fresh-dead'))),
    JSON.stringify(value.names),
  );
  check('the aged dead index is cleaned', value.oldIndexGone === true, value.text);
  check('the fresh dead index is kept', value.freshIndexKept === true, value.text);
  check('the report names the orphan sweep', value.text.includes('其他已删除会话留下的') && value.text.includes('条孤儿快照 ref'), value.text);
  check('the orphan-sweep harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 删除只作用于 cwd 指向的那个仓库：注册表里登记的其他工作区仓库
 * 不参与清理，哪怕里面留着目标的命名空间或已删除会话的孤儿 ref。
 * 同时 resolveByPath 失败时，注册表的成员行仍要按 id 摘除。
 * @returns {Promise<object>} 观察到的行为。
 */
const detachAndRepoIsolationOnce = async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-isolation-'));
  const repoA = seedRepo({ prefix: 'dsh-delete-isolation-a-', seed: { 'a.txt': 'a\n' } });
  const repoB = seedRepo({ prefix: 'dsh-delete-isolation-b-', seed: { 'b.txt': 'b\n' } });
  const target = 'session-isolation-target';
  const alive = 'session-isolation-alive';
  const dead = 'session-isolation-dead';
  const treeA = git(['write-tree'], repoA).trim();
  const treeB = git(['write-tree'], repoB).trim();
  git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/turn-1`, treeA], repoA);
  git(['update-ref', `refs/dsh/revert-files/${refPart(alive)}/turn-1`, treeA], repoA);
  git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/turn-1`, treeB], repoB);
  git(['update-ref', `refs/dsh/revert-files/${refPart(dead)}/turn-1`, treeB], repoB);
  const deadIndex = path.join(repoB, '.git', `dsh-revert-files.index.${refPart(dead)}`);
  fs.writeFileSync(deadIndex, '');
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(deadIndex, old, old);
  const dir = path.join(home, 'sessions', 'x', target);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(log, 'log');
  const detached = [];
  const services = {
    sessionPersistence: {
      root: path.join(home, 'sessions'),
      async stat(id) {
        return id === target ? { header: { id, cwd: repoA }, location: { kind: 'jsonl', path: log } } : undefined;
      },
      async list() {
        return [{ header: { id: alive } }];
      },
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      // 目录解析失败：旧逻辑会在 cwd 这里直接返回，成员行永远摘不掉。
      resolveByPath: async () => {
        throw new Error('ENOENT');
      },
      list: () => [
        { path: repoA, detachSession: async (id) => detached.push(`a:${id}`) },
        { path: repoB, detachSession: async (id) => detached.push(`b:${id}`) },
      ],
    },
    storage: { backend: { names: () => [], get: () => undefined } },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId: alive, session: {}, services });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const outcome = await handler({ agent: { id: alive }, rawInput: `--id ${target}` });
  const namesA = pluginRefs(repoA);
  const namesB = pluginRefs(repoB);
  const result = {
    kind: outcome?.kind,
    text: String(outcome?.text ?? ''),
    namesA,
    namesB,
    detached,
    deadIndexGone: !fs.existsSync(deadIndex),
    warnings,
  };
  fs.rmSync(repoA, { recursive: true, force: true });
  fs.rmSync(repoB, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  return result;
};

await harness('the detach-and-repo-isolation harness', detachAndRepoIsolationOnce, (value) => {
  check('the deletion succeeds', value.kind === 'success', JSON.stringify(value));
  check(
    'the primary repository loses the target refs',
    !value.namesA.some((name) => name.includes(refPart('session-isolation-target'))),
    JSON.stringify(value.namesA),
  );
  check(
    'another registered repository is left untouched: its target ref and dead refs remain',
    value.namesB.some((name) => name.includes(refPart('session-isolation-target'))) &&
      value.namesB.some((name) => name.includes(refPart('session-isolation-dead'))),
    JSON.stringify(value.namesB),
  );
  check('the live session keeps its refs in the primary repo', value.namesA.some((name) => name.includes(refPart('session-isolation-alive'))), JSON.stringify(value.namesA));
  check('the dead namespace index in the other repo is not touched', value.deadIndexGone === false, value.text);
  check(
    'the member row is detached through the registry list fallback even when resolveByPath fails',
    value.detached.includes(`a:${'session-isolation-target'}`) && value.detached.includes(`b:${'session-isolation-target'}`),
    JSON.stringify(value.detached),
  );
  check(
    'the report never claims another repository was swept',
    !value.text.includes('同时回收了') && !value.text.includes('其他已登记'),
    value.text,
  );
  check('the repo-isolation harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

/**
 * 精确删除失败、但随后的孤儿回收把目标命名空间一并收掉：
 * 以实际结果为准——目标算"已清掉"，且它自己的 ref 不能计入"其他已删除会话"。
 *
 * 用子进程缝隙拒绝只含目标命名空间的 `update-ref --stdin` 事务（首次与重试
 * 都拒绝），含孤儿命名空间的整段回收照常放行；夹具里目标与孤儿都已过宽限期。
 * 缝隙按 stdin 里的 `delete <ref> <sha>` 记录解析出 ref 集合再判断，不对
 * 脚本文本做子串匹配；因此它依赖 `update-ref --stdin` 的 delete 行形状，
 * 调用形状若改（例如改成逐条 `update-ref -d`），这里要跟着换。
 * @returns {Promise<object>} 观察到的行为。
 */
const reconcileOnce = async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-reconcile-'));
  const repo = seedRepo({ prefix: 'dsh-delete-reconcile-repo-', seed: { 'f.txt': 'v0\n' } });
  const target = 'session-reconcile-target';
  const carrier = 'session-reconcile-carrier';
  const dead = 'session-reconcile-dead';
  const tree = git(['write-tree'], repo).trim();
  for (const turn of [1, 2]) git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/turn-${turn}`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(target)}/undo-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(dead)}/turn-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(dead)}/undo-1`, tree], repo);
  git(['update-ref', `refs/dsh/revert-files/${refPart(carrier)}/turn-1`, tree], repo);
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const id of [target, dead]) {
    const index = path.join(repo, '.git', `dsh-revert-files.index.${refPart(id)}`);
    fs.writeFileSync(index, '');
    fs.utimesSync(index, old, old);
  }
  const dir = path.join(home, 'sessions', 'x', target);
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(log, 'log');
  const targetIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(target)}`);
  const deadIndex = path.join(repo, '.git', `dsh-revert-files.index.${refPart(dead)}`);
  const targetPrefix = `refs/dsh/revert-files/${refPart(target)}/`;
  /** 从 `update-ref --stdin` 的脚本里解析出被删的 ref；形状之外的行不计。 */
  const deletedRefsOf = (stdin) =>
    String(stdin ?? '')
      .split(/\r?\n/)
      .map((line) => /^delete\s+(\S+)\s+\S+$/.exec(line.trim()))
      .filter((match) => match !== null)
      .map((match) => match[1]);
  const refused = [];
  const seam = {
    resolveExecutable: (name, ...rest) => subprocess.resolveExecutable(name, ...rest),
    spawn(spec) {
      const stdin = spec.stdio?.stdin;
      const script = typeof stdin === 'object' && stdin !== null ? stdin.data : undefined;
      const refs = spec.argv.includes('update-ref') && typeof script === 'string' ? deletedRefsOf(script) : [];
      // 只拒绝"仅删目标"的事务；整段回收的事务里还有别的命名空间，放行。
      const onlyTarget = refs.length > 0 && refs.every((ref) => ref.startsWith(targetPrefix));
      if (onlyTarget) {
        refused.push(refs);
        return {
          done: Promise.resolve({ exitCode: 128 }),
          collected: {
            stdout: { readFrom: () => ({ text: '' }) },
            stderr: { readFrom: () => ({ text: 'fatal: simulated refusal' }) },
          },
          terminate: () => {},
          waitForExit: async () => {},
        };
      }
      return subprocess.spawn(spec);
    },
  };
  const services = {
    sessionPersistence: {
      root: path.join(home, 'sessions'),
      async stat(id) {
        return id === target ? { header: { id, cwd: repo }, location: { kind: 'jsonl', path: log } } : undefined;
      },
      async list() {
        return [{ header: { id: carrier } }];
      },
    },
    workspaceRegistry: {
      unarchiveSession: async () => {},
      unpinSession: async () => {},
      resolveByPath: async () => undefined,
      list: () => [],
    },
    storage: { backend: { names: () => [], get: () => undefined } },
  };
  const { ctx, commands, warnings } = makeContext({ sessionId: carrier, session: {}, services, seam });
  apply(ctx);
  const handler = commands.find((definition) => definition.name === DELETE_COMMAND)?.handler;
  const outcome = await handler({ agent: { id: carrier }, rawInput: `--id ${target}` });
  const names = pluginRefs(repo);
  const result = {
    kind: outcome?.kind,
    text: String(outcome?.text ?? ''),
    names,
    refused,
    targetIndexGone: !fs.existsSync(targetIndex),
    deadIndexGone: !fs.existsSync(deadIndex),
    warnings,
  };
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  return result;
};

await harness('the reconcile-fallback harness', reconcileOnce, (value) => {
  check('the deletion succeeds', value.kind === 'success', JSON.stringify(value));
  // 不钉死重试次数：只要精确删除确实被拒过（首次与重试都会命中），兜底才有意义。
  check('the direct delete was attempted and refused', value.refused.length >= 1, JSON.stringify(value.refused));
  const targetRefPrefix = `refs/dsh/revert-files/${refPart('session-reconcile-target')}/`;
  check(
    'every refused transaction enumerated the target own three refs and nothing else',
    value.refused.length > 0 &&
      value.refused.every((refs) => refs.length === 3 && refs.every((ref) => ref.startsWith(targetRefPrefix))),
    JSON.stringify(value.refused),
  );
  check(
    'the target namespace is gone after the orphan sweep picked it up',
    !value.names.some((name) => name.includes(refPart('session-reconcile-target'))),
    JSON.stringify(value.names),
  );
  check(
    'the aged unrelated dead namespace is swept too',
    !value.names.some((name) => name.includes(refPart('session-reconcile-dead'))),
    JSON.stringify(value.names),
  );
  check('the live carrier keeps its ref', value.names.some((name) => name.includes(refPart('session-reconcile-carrier'))), JSON.stringify(value.names));
  check('the target private index is cleaned in the same pass', value.targetIndexGone === true, value.text);
  check('the aged orphan private index is cleaned too', value.deadIndexGone === true, value.text);
  // 报告的数字从文案里解析出来再比对，而不是整句字面匹配。
  const removedLine = /顺带清掉了它在 .+ 里的 (\d+) 条快照 ref/.exec(value.text);
  const orphansLine = /其他已删除会话留下的 (\d+) 条孤儿快照 ref/.exec(value.text);
  check(
    'the target own refs are reported as removed',
    removedLine !== null && removedLine[1] === '3',
    value.text,
  );
  check(
    'the other dead session orphans are reported without the target refs',
    orphansLine !== null && orphansLine[1] === '2',
    value.text,
  );
  check('no stale failure line contradicts the successful cleanup', !value.text.includes('没能清掉'), value.text);
  check('the reconcile harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

// --- `--dry-run` 是 `--plan` 的别名，而不是未被文档化的另一套语义 --------
// 解析器从第一版起就接受 `--dry-run`，但 README 的用法段、命令 hint 与
// 错误提示都只写了 `--plan`，也没有任何用例钉住两者等价。别名一旦漂移，
// 用户敲 `--dry-run` 可能真的执行回退（或直接被当成未知参数拒绝），
// 两种都不可接受。

/**
 * 驱动 `--plan` 与 `--dry-run` 的每一种组合：整轮、当前轮、`--gc`。
 * 别名必须产出逐字相同的报告，且不留下任何 ref、不改动工作区；
 * 之后的真实回退仍然照常生效，证明 dry run 没有消耗掉快照。
 * @returns {Promise<object>} 两种写法的报告与观察到的副作用。
 */
const dryRunOnce = async () => {
  const sessionId = 'session-dry-run';
  const repo = seedRepo({ prefix: 'dsh-revert-dry-run-', seed: { 'tracked.txt': 'before\n' } });
  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'throw', message: 'a dry run never touches the conversation' });
  const { ctx, handlers, commands, warnings } = makeContext({ sessionId, session });
  apply(ctx);
  await openFirstTurn({ log, handlers, session, repo, warnings });

  // 该轮随后改了一个文件、又新建了一个：真正的回退会恢复前者、删除后者。
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after\n');
  fs.writeFileSync(path.join(repo, 'created-by-turn.txt'), 'new\n');

  const definition = commands.find((candidate) => candidate.name === COMMAND);
  const handler = definition?.handler;
  const asAgent = (rawInput) => handler({ agent: { id: sessionId }, rawInput });
  const refsBefore = pluginRefs(repo);

  const turnPlan = await asAgent('--turn 1 --plan');
  const turnDry = await asAgent('--turn 1 --dry-run');
  const barePlan = await asAgent('--plan');
  const bareDry = await asAgent('--dry-run');
  const gcPlan = await asAgent('--gc --keep 1 --plan');
  const gcDry = await asAgent('--gc --keep 1 --dry-run');
  const refsAfterDry = pluginRefs(repo);
  const trackedAfterDry = fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8');
  const createdAfterDry = fs.existsSync(path.join(repo, 'created-by-turn.txt'));
  const badTurn = await asAgent('--dry-run --turn abc');

  // 预览之后真实回退必须照常生效。
  const applied = await asAgent('--turn 1');
  const restored = fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8');
  const createdGone = !fs.existsSync(path.join(repo, 'created-by-turn.txt'));

  fs.rmSync(repo, { recursive: true, force: true });
  return {
    hint: String(definition?.input?.hint ?? ''),
    turnPlan,
    turnDry,
    barePlan,
    bareDry,
    gcPlan,
    gcDry,
    refsBefore,
    refsAfterDry,
    trackedAfterDry,
    createdAfterDry,
    badTurn,
    applied,
    restored,
    createdGone,
    warnings,
  };
};

await harness('the dry-run alias harness', dryRunOnce, (value) => {
  const textOf = (outcome) => String(outcome?.text ?? '');
  check(
    '--turn --dry-run reports the same preview as --turn --plan',
    value.turnDry?.kind === 'success' && textOf(value.turnDry) === textOf(value.turnPlan) && textOf(value.turnDry).includes('tracked.txt'),
    `${textOf(value.turnDry)}\n---\n${textOf(value.turnPlan)}`,
  );
  check(
    'bare --dry-run reports the same preview as bare --plan',
    value.bareDry?.kind === 'success' && textOf(value.bareDry) === textOf(value.barePlan) && textOf(value.bareDry).includes('tracked.txt'),
    `${textOf(value.bareDry)}\n---\n${textOf(value.barePlan)}`,
  );
  check(
    '--gc --dry-run reports the same preview as --gc --plan',
    value.gcDry?.kind === 'success' && textOf(value.gcDry) === textOf(value.gcPlan) && textOf(value.gcDry).includes('回收预览'),
    `${textOf(value.gcDry)}\n---\n${textOf(value.gcPlan)}`,
  );
  check(
    'a dry run leaves the worktree untouched',
    value.trackedAfterDry === 'after\n' && value.createdAfterDry === true,
    JSON.stringify({ tracked: value.trackedAfterDry, created: value.createdAfterDry }),
  );
  check(
    'a dry run leaves every ref in place',
    same(value.refsBefore, value.refsAfterDry),
    JSON.stringify({ before: value.refsBefore, after: value.refsAfterDry }),
  );
  check(
    'the command hint advertises --dry-run',
    value.hint.includes('--dry-run'),
    value.hint,
  );
  check(
    'the error usage line advertises --dry-run',
    value.badTurn?.kind === 'error' && textOf(value.badTurn).includes('--dry-run'),
    textOf(value.badTurn),
  );
  check(
    'a real revert still works after dry runs',
    value.applied?.kind === 'success' && value.restored === 'before\n' && value.createdGone === true,
    JSON.stringify({ restored: value.restored, createdGone: value.createdGone, text: textOf(value.applied) }),
  );
  check('the dry-run alias harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

// --- 输入框上方的「创建 Git 仓库」入口：宿主侧的探测与 git init -----------
// 浏览器只负责渲染按钮；工作目录是不是仓库、能不能初始化，全部由宿主
// 通过 Remote 的 repoStatus / initRepo 回答。初始化只执行 `git init`：
// 不替用户 add、commit 或改配置；已经初始化过的目录原样报告 already。

/**
 * 在一个普通（非 Git）目录里驱动探测、初始化、重复初始化，以及初始化之后
 * 的正常快照。只读模式与缺失目录各走一遍失败路径。
 * @returns {Promise<object>} 观察到的状态与报告。
 */
const initRepoHarness = async () => {
  const sessionId = 'session-init-repo';
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-init-'));
  fs.writeFileSync(path.join(repo, 'readme.txt'), 'hello\n');
  const { session, log } = fakeSession({ sessionId, cwd: repo, mode: 'plain' });
  const seam = makeContext({ sessionId, session });
  apply(seam.ctx);
  const remote = remoteOf(seam);
  const { ctx, handlers, commands, warnings } = seam;

  const before = await remote.repoStatus(sessionId);
  const beforeGit = fs.existsSync(path.join(repo, '.git'));
  const initialized = await remote.initRepo(sessionId);
  const afterGit = fs.existsSync(path.join(repo, '.git'));
  const after = await remote.repoStatus(sessionId);
  const again = await remote.initRepo(sessionId);
  // 初始化之后本会话的快照必须照常落盘（缓存的空树 id 不能沿用非仓库时的结果）。
  handlers.get('session/event')(session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } });
  let snapshotRef;
  try {
    snapshotRef = await waitForTurnRef(repo, 1, warnings, 8000);
  } catch (error) {
    snapshotRef = `FAILED: ${error instanceof Error ? error.message : String(error)}`;
  }
  const filesAfterInit = fs.readdirSync(repo).sort();
  // 只读模式的会话：拒绝初始化，也不留下 `.git`。
  const readOnlyId = 'session-init-readonly';
  const readOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revert-init-ro-'));
  const readOnlySession = fakeSession({ sessionId: readOnlyId, cwd: readOnlyDir, mode: 'plain' });
  const readOnlySeam = makeContext({
    sessionId: readOnlyId,
    session: readOnlySession.session,
    services: { sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: readOnlyDir }) } },
  });
  apply(readOnlySeam.ctx);
  const readOnlyRemote = remoteOf(readOnlySeam);
  const readOnlyBefore = await readOnlyRemote.repoStatus(readOnlyId);
  const readOnlyInit = await readOnlyRemote.initRepo(readOnlyId);
  const readOnlyGit = fs.existsSync(path.join(readOnlyDir, '.git'));
  // 工作目录不存在的会话：探测如实报 unavailable，初始化以错误作答。
  const missingId = 'session-init-missing';
  const missingSession = fakeSession({ sessionId: missingId, cwd: path.join(repo, 'no-such-dir'), mode: 'plain' });
  const missingSeam = makeContext({ sessionId: missingId, session: missingSession.session });
  apply(missingSeam.ctx);
  const missingRemote = remoteOf(missingSeam);
  const missingStatus = await missingRemote.repoStatus(missingId);
  const missingInit = await missingRemote.initRepo(missingId);

  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(readOnlyDir, { recursive: true, force: true });
  return {
    before,
    beforeGit,
    initialized,
    afterGit,
    after,
    again,
    snapshotRef,
    filesAfterInit,
    readOnlyBefore,
    readOnlyInit,
    readOnlyGit,
    missingStatus,
    missingInit,
    warnings: [...warnings, ...readOnlySeam.warnings, ...missingSeam.warnings],
  };
};

await harness('the init-repository harness', initRepoHarness, (value) => {
  check('a plain directory is reported as not a Git repository', value.before?.state === 'not-git' && value.beforeGit === false, JSON.stringify(value.before));
  check(
    'initializing creates a Git repository',
    value.initialized?.ok === true && value.initialized?.already === false && value.afterGit === true && String(value.initialized?.text ?? '').includes('已创建 Git 仓库'),
    JSON.stringify(value.initialized),
  );
  check('the repository root is reported back', typeof value.initialized?.root === 'string' && value.initialized.root !== '', JSON.stringify(value.initialized));
  check('the directory is then reported as a Git repository', value.after?.state === 'git' && value.after?.root === value.initialized?.root, JSON.stringify(value.after));
  check(
    'initializing an existing repository is a no-op reported as already',
    value.again?.ok === true && value.again?.already === true && String(value.again?.text ?? '').includes('无需创建'),
    JSON.stringify(value.again),
  );
  check(
    'git init touches nothing besides .git',
    same(value.filesAfterInit, ['.git', 'readme.txt']),
    JSON.stringify(value.filesAfterInit),
  );
  check('a snapshot lands after initialization', typeof value.snapshotRef === 'string' && value.snapshotRef.includes('/turn-1'), String(value.snapshotRef));
  check('a read-only Session is reported as not a Git repository first', value.readOnlyBefore?.state === 'not-git', JSON.stringify(value.readOnlyBefore));
  check(
    'a read-only Session is refused before git init runs',
    value.readOnlyInit?.ok === false && String(value.readOnlyInit?.error ?? '').includes('只读模式') && value.readOnlyGit === false,
    JSON.stringify({ init: value.readOnlyInit, git: value.readOnlyGit }),
  );
  check('a missing working directory is reported as unavailable', value.missingStatus?.state === 'unavailable', JSON.stringify(value.missingStatus));
  check('initializing a missing working directory fails with a reason', value.missingInit?.ok === false && String(value.missingInit?.error ?? '').includes('不存在'), JSON.stringify(value.missingInit));
  check('the init-repository harness logged no snapshot warning', value.warnings.length === 0, JSON.stringify(value.warnings));
});

report();
