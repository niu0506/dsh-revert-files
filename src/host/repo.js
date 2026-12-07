/**
 * 宿主侧的仓库坐标层：发现会话工作目录所在的 Git 检出、按会话缓存仓库坐标、
 * 生成 ref 命名空间与私有索引路径。
 *
 * 只依赖注入进来的 `stateFor` / `cwdOf` / `runGit` / `forgetFilterCache`，
 * 不 import `index.js`，也不直接取 `ctx`，保持单向依赖。
 */
import path from 'node:path';

import { firstLine, refPart } from './util.js';

/** 存放每个会话轮次一个固定快照的 ref 命名空间。 */
export const REF_ROOT = 'refs/dsh/revert-files';

/** 私有索引在 Git 目录里的文件名前缀：`<gitDir>/dsh-revert-files.index.<会话>`。 */
export const INDEX_PREFIX = 'dsh-revert-files.index.';

/**
 * 构造仓库坐标层。
 * @param {{
 *   stateFor: (sessionId: string) => any,
 *   cwdOf: (sessionId: string) => string|undefined,
 *   runGit: Function,
 *   forgetFilterCache: (cwd: string|undefined) => void,
 * }} deps - 会话状态读取器、工作目录读取器、git 执行器、filter 缓存清理器。
 * @returns {{discoverRepoAt: Function, discoverRepo: Function, forgetRepoState: Function, repoFor: Function, namespaceOf: Function, refFor: Function, undoRefFor: Function}} 仓库坐标层。
 */
export function createRepo({ stateFor, cwdOf, runGit, forgetFilterCache }) {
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
   * @param {any} state - 每个会话的簿记状态。
   * @returns {void}
   */
  const forgetRepoState = (state) => {
    state.repoGeneration += 1;
    // filter 清单也是按工作目录缓存的：会话离开这个检出以后，那份清单
    // 讲的是另一个仓库的配置。
    if (state.repoCwd !== undefined) forgetFilterCache(state.repoCwd);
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

  return { discoverRepoAt, forgetRepoState, repoFor, namespaceOf, refFor, undoRefFor };
}
