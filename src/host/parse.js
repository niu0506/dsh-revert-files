/**
 * 宿主侧的纯解析函数：Git 输出（ref 列表、`--name-status`）与命令行参数。
 *
 * 它们只吃字符串、只吐数据结构，不接触 `ctx`，所以从 `index.js` 抽出来
 * 单独成模块，可被单测直接引用。两个命令解析器共用 `tokenize` / `countArgument`，
 * 保证同一个输入不会在 `/revert` 与 `/delete-session` 之间被两种口径接受。
 */

/**
 * `git for-each-ref --format=%(refname) %(objectname)` 的一行一条。
 * 形状不对的行整条丢掉：回收要的是"能精确核对旧值的 ref"，读错一行的
 * 后果是删错东西。
 * @param {string} stdout - 命令输出。
 * @returns {Array<{name: string, sha: string}>} 解析后的 ref。
 */
export const parseRefPairs = (stdout) => {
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

/**
 * 解析 `git diff --name-status -z` 的输出。重命名与复制记录带
 * **两个**路径（`R100\0old\0new\0`），其余状态只带一个 —— 记录长度
 * 必须跟着状态走，按固定二元组配对会把之后每一条记录都读错。
 * @param {string} stdout - NUL 分隔的输出。
 * @returns {Array<{status: string, path: string, from?: string}>} 解析后的记录。
 */
export const parseNameStatus = (stdout) => {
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
 * 把一行命令输入切成词元。
 *
 * 两个解析器（`/revert`、`/delete-session`）必须按同一种方式切分，
 * 否则同一个输入会在一处被接受、在另一处被拒绝。
 * @param {unknown} line - 原始命令输入。
 * @returns {string[]} 非空词元。
 */
export const tokenize = (line) =>
  String(line ?? '')
    .split(/\s+/)
    .filter((token) => token !== '');

/** 一个完整的非负十进制参数；其他任何内容都为 undefined。 */
export const countArgument = (value) => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};
