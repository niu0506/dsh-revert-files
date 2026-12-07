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
