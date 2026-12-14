/**
 * 宿主侧无副作用的小工具：类型判定、错误码提取、会话 id 组件、路径段编码。
 *
 * 这些都是纯函数（唯一的依赖是 Node 的 `crypto`），不接触 `ctx`，所以从
 * `index.js` 里抽出来单独成模块：既能被后续拆出的宿主模块复用，也能被
 * 单测直接引用。注意：`refPart` 的 16 位摘要是有意为之的短标识，改它会
 * 改变已有会话的快照命名空间，务必谨慎。
 */
import crypto from 'node:crypto';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 一个正的、安全整数的轮次。
 *
 * 轮次判定在好几处出现：会话事件、命令解析、快照解析。它们问的是
 * 同一个问题，所以答案也该只有一份。
 * @param {unknown} value - 候选轮次。
 * @returns {boolean} 它是大于 0 的安全整数时为 true。
 */
export const isPositiveTurn = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * 一份清单里某一类条目的数量：预览要分别说"多少轮快照"和"多少个反悔点"。
 * @param {Array<{kind: string}>} items - 条目。
 * @param {'turn'|'undo'} kind - 要数的种类。
 * @returns {number} 数量。
 */
export const countKind = (items, kind) => items.filter((item) => item.kind === kind).length;

/**
 * 宿主错误码到用户可读原因的归一表。
 *
 * DSH 0.3.0-rc.1 起，工具失败会带回结构化的错误名与错误码，并且
 * **一部分已有错误码改了名**（公告原文：“部分已有错误码已改名”）。
 * 本插件把 `error.code` 直接拼进中文提示，所以不改这张表的话，
 * 用户会在一句话正中间看到 `SUBPROCESS_RUNNER_IPC_FAILED` 这种新名字，
 * 而不再是原来那句人话。
 *
 * 归一的目标不是抹掉诊断，而是把**已知**的宿主码翻成本插件一贯的
 * 中文说法；未知的码依旧原样透传 —— 猜一个中文解释比露出原始码更糟，
 * 那会让一次陌生的失败看起来像是已经解释清楚的失败。
 *
 * 键是码的完整形式；值是要替换成的中文原因。
 * @type {Readonly<Record<string, string>>}
 */
const HOST_ERROR_LABELS = Object.freeze({
  SUBPROCESS_SERVICE_MISSING: '子进程服务不可用',
  SUBPROCESS_INVALID_ARGV: 'Git 命令参数不合法',
  SUBPROCESS_EXECUTABLE_NOT_FOUND: '找不到 git 可执行文件',
  SUBPROCESS_SPAWN_NOT_FOUND: '子进程入口缺失',
  SUBPROCESS_SPAWN_FAILED: '启动 Git 进程失败',
  SUBPROCESS_RUNNER_FAILED: 'Git 进程异常退出',
  SUBPROCESS_RUNNER_IPC_FAILED: '与 Git 进程通信失败',
  SUBPROCESS_PTY_UNAVAILABLE: '终端不可用',
  ENOENT: '文件或命令不存在',
});

/**
 * 把一个错误压成一行可显示的原因。
 *
 * 与 `errorCode` 的区别只有一处：已知的宿主编码会被翻成中文说法，
 * 未知的码原样保留。所有面向用户的拼接都应该走这里；需要拿码做
 * 分支判断的地方（例如 `NOT_A_GIT_REPOSITORY`）继续用 `errorCode`，
 * 因为归一之后就不再是码了。
 *
 * @param {unknown} error - 捕获到的错误、错误码字符串或任意值。
 * @returns {string} 一行原因，永不为空。
 */
export const errorReason = (error) => {
  const raw = errorCode(error);
  const mapped = HOST_ERROR_LABELS[raw];
  if (mapped !== undefined) return mapped;
  // 形如 `SUBPROCESS_RUNNER_FAILED: spawn git ENOENT` 的码前缀，
  // 取冒号前的部分查表，后缀留着作为细节。
  const separator = raw.indexOf(':');
  if (separator > 0) {
    const head = raw.slice(0, separator).trim();
    const tail = raw.slice(separator + 1).trim();
    const label = HOST_ERROR_LABELS[head];
    if (label !== undefined) return tail === '' ? label : `${label}（${tail}）`;
  }
  return raw;
};

/** @param {unknown} error @returns {string} */
export const errorCode = (error) => {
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
export const firstLine = (text) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? 'no diagnostic';

/**
 * 从实时会话按 seq 读一条事件，不需要异步读取器。
 *
 * 优先用 `session.eventAt(seq)`；缺席或抛错时退回 `session.snapshotEvents()`
 * 按 seq 查找。对话回滚与变更坐标回读都要问同一个问题，所以答案只有一份。
 * @param {any} session - 实时会话。
 * @param {number} seq - 该事件在日志中的位置。
 * @returns {any} 该事件；日志读不到时为 undefined。
 */
export const eventAtSeq = (session, seq) => {
  try {
    if (typeof session?.eventAt === 'function') return session.eventAt(seq);
  } catch {
    // 回落到快照读取器。
  }
  try {
    // 按 seq 匹配：`snapshotEvents()` 的下标是位置，不是序列号。
    if (typeof session?.snapshotEvents === 'function') {
      const events = session.snapshotEvents();
      return Array.isArray(events) ? events.find((candidate) => candidate?.seq === seq) : undefined;
    }
  } catch {
    // 日志读不到时，调用方按"没有该事件"处理。
  }
  return undefined;
};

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
export const refPart = (value) => {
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
export const encodeSegment = (value) => {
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
