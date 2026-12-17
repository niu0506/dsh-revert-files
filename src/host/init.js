/**
 * 一键初始化 Git 仓库：查看会话的工作目录是不是 Git 仓库，不是就执行 `git init`。
 *
 * 只依赖注入的 cwdOf / policyFor / runGit / discoverRepoAt / forgetFilterCache /
 * stateFor / withLock，不 import index.js，保持单向依赖。
 */
import { stat } from 'node:fs/promises';

import { errorCode, errorReason, firstLine, isRecord } from './util.js';

/**
 * 构造仓库初始化器。
 * @param {{
 *   cwdOf: (sessionId: string) => string|undefined,
 *   policyFor: (sessionId: string) => any,
 *   runGit: Function,
 *   discoverRepoAt: (sessionId: string, cwd: string) => Promise<{root: string, gitDir: string}>,
 *   forgetFilterCache: (cwd: string|undefined) => void,
 *   stateFor: (sessionId: string) => any,
 *   withLock: (state: any, task: () => Promise<any>) => Promise<any>,
 * }} deps - 工作目录读取器、沙箱策略解析器、Git 执行器、仓库发现器、filter 缓存清理器、会话状态与锁。
 * @returns {{repositoryStatus: Function, initializeRepository: Function}} 初始化器。
 */
export function createInit({ cwdOf, policyFor, runGit, discoverRepoAt, forgetFilterCache, stateFor, withLock }) {
  /**
   * 会话当前的工作目录；不存在或不是目录时给出可读原因。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<{cwd: string}|{error: string}>} 目录，或不能使用的原因。
   */
  const workingDirectoryOf = async (sessionId) => {
    const cwd = cwdOf(sessionId);
    if (typeof cwd !== 'string' || cwd === '') return { error: '找不到这个会话的工作目录。' };
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) return { error: `工作目录不是一个目录：${cwd}` };
    } catch {
      return { error: `工作目录不存在：${cwd}` };
    }
    return { cwd };
  };

  /**
   * 工作目录当前的仓库状态。只读查询，不写任何东西，供浏览器决定是否
   * 显示「创建 Git 仓库」按钮。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<{state: 'git', cwd: string, root: string}|{state: 'not-git', cwd: string}|{state: 'unavailable', cwd?: string, reason: string}>} 状态。
   */
  const repositoryStatus = async (sessionId) => {
    const located = await workingDirectoryOf(sessionId);
    if (located.error !== undefined) return { state: 'unavailable', reason: located.error };
    try {
      const repo = await discoverRepoAt(sessionId, located.cwd);
      return { state: 'git', cwd: located.cwd, root: repo.root };
    } catch (error) {
      if (errorCode(error).startsWith('NOT_A_GIT_REPOSITORY')) return { state: 'not-git', cwd: located.cwd };
      return { state: 'unavailable', cwd: located.cwd, reason: errorReason(error) };
    }
  };

  /**
   * 在会话的工作目录里创建 Git 仓库（`git init`）。
   *
   * 幂等：已经是仓库时不再执行 `git init`，直接报告 already。只读模式的
   * 会话在动手前就拒绝 —— 围栏会挡住 `.git` 的写入，提前说明比拿到一句
   * 底层报错更清楚。成功后丢掉按 cwd 缓存的 Git 派生值：非仓库时探测出的
   * 空树 id 是 undefined，不清掉的话这个会话接下来的快照仍然拿不到
   * `GIT_ATTR_SOURCE`。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<{ok: true, already: boolean, cwd: string, root: string, text: string}|{ok: false, error: string}>} 结果。
   */
  const initializeRepository = async (sessionId) => {
    const status = await repositoryStatus(sessionId);
    if (status.state === 'git') {
      return { ok: true, already: true, cwd: status.cwd, root: status.root, text: `当前工作目录已经在 Git 仓库里（${status.root}），无需创建。` };
    }
    if (status.state === 'unavailable') return { ok: false, error: status.reason };
    const cwd = status.cwd;
    const policy = policyFor(sessionId);
    if (isRecord(policy) && policy.mode === 'read-only') {
      return { ok: false, error: '当前会话是只读模式，无法在工作目录里创建 Git 仓库；请切换到可写模式后重试。' };
    }
    const result = await runGit(sessionId, ['init'], { cwd });
    if (result.code !== 0) {
      const reason = firstLine(result.stderr);
      const hint = /permission denied|operation not permitted|read-only file system|eacces/i.test(result.stderr)
        ? '；当前会话的权限可能不允许写入这个目录'
        : '';
      return { ok: false, error: `创建 Git 仓库失败：${reason}${hint}` };
    }
    // `git init` 写的是工作目录里的 `.git`，而 filter 清单与空树 id 是按
    // cwd 缓存的：非仓库时它们探测到的是空清单与 undefined，必须丢掉，
    // 否则初始化之后这个会话的快照仍会沿用那份错误结果。
    forgetFilterCache(cwd);
    let repo;
    try {
      repo = await discoverRepoAt(sessionId, cwd);
    } catch (error) {
      return { ok: false, error: `仓库已创建，但无法确认：${errorReason(error)}` };
    }
    return { ok: true, already: false, cwd, root: repo.root, text: `已创建 Git 仓库：${repo.root}` };
  };

  /**
   * 在会话锁里执行创建，避免与同一会话的快照/回退交错。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<object>} 初始化结果。
   */
  const initializeInLock = async (sessionId) => await withLock(stateFor(sessionId), () => initializeRepository(sessionId));

  return { repositoryStatus, initializeRepository: initializeInLock };
}
