/**
 * 两个测试文件共用的断言脚手架。
 *
 * 它只做一件事：把一条断言记成一行 `PASS …` / `FAIL …`，最后由各自的
 * 文件统一打印并决定退出码。放在共享模块里是因为两个文件原本各有一份，
 * 且两份的 `detail` 处理并不一致（一份只在失败时附、一份总是附）——
 * 断言输出不该因为断言写在哪个文件里而不同。
 */

/** 已记录的断言结果行（只在本模块内使用）。 */
const results = [];

/**
 * 记录一条断言。
 * @param {string} label - 断言的名称，失败时用它定位。
 * @param {unknown} ok - 真值表示通过。
 * @param {string} [detail] - 失败时附在行尾的上下文。
 * @returns {void}
 */
export const check = (label, ok, detail = '') =>
  results.push(`${ok ? 'PASS' : 'FAIL'} ${label}${ok || detail === '' ? '' : `: ${detail}`}`);

/**
 * 按记录顺序打印全部断言，并在有失败时设置退出码。
 * @returns {void}
 */
export const report = () => {
  for (const line of results) console.log(line);
  const failed = results.filter((line) => line.startsWith('FAIL'));
  console.log(failed.length === 0 ? 'ALL PASS' : 'FAILURES');
  if (failed.length > 0) process.exitCode = 1;
};