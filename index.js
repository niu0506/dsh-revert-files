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

import { rm } from 'node:fs/promises';

import RevertFilesRemote from './src/host/remote.js';
import { isRecord, isPositiveTurn, errorReason } from './src/host/util.js';
import { createGit } from './src/host/git.js';
import { createRepo } from './src/host/repo.js';
import { createSnapshots } from './src/host/snapshot.js';
import { createRestore } from './src/host/restore.js';
import { createConversation } from './src/host/conversation.js';
import { createDeletion } from './src/host/deletion.js';
import { createInit } from './src/host/init.js';
import { createRevertService } from './src/host/revert-service.js';
import { registerRevertTool, registerCommands } from './src/host/registrations.js';

/** 本插件缺失就无法工作的服务。 */
export const inject = ['fs', 'tools', 'commands'];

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

  /**
   * 一个会话当前的工作目录，也就是 Git 应该在上面动手的那个检出。
   *
   * `workingDirectory.get(session)` 是宿主的投影式目录，也是工作树
   * 感知的那一层：DSH 0.3 的 `enter_worktree` / `exit_worktree` 内部
   * 调用的正是 `workingDirectory.set(agent, path)`，进出工作树时移动的
   * 就是这条投影（已对着 0.3.0-rc.1 的 `dsh-experimental-worktree` 核实）。
   * 所以这里不需要再去读 `worktree` 投影来修正它 —— 那份投影在退出
   * 工作树之后仍留着 `entered` 记录，拿它覆盖反而会把快照指向已经离开
   * 的目录。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {string|undefined} 该会话当前检出目录；无法确定时为 undefined。
   */
  const cwdOf = (sessionId) => {
    const session = ctx.get('sessions')?.get(sessionId);
    if (session === undefined) return undefined;
    const workingDirectory = ctx.get('workingDirectory');
    try {
      const current = workingDirectory?.get(session);
      if (typeof current === 'string' && current !== '') return current;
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

  const { runGit, gitOk, forgetFilterCache } = createGit({ ctx, policyFor });

  const { discoverRepoAt, forgetRepoState, repoFor, namespaceOf, refFor, undoRefFor } = createRepo({ stateFor, cwdOf, runGit, forgetFilterCache });

  const { ensureSnapshot, snapshotFor, snapshotTurns, refsUnder, sweepOrphanIndexes, sweepDeadNamespaces, sweepStaleIndexes, collectSnapshots, pinUndo, snapshotForUndo } = createSnapshots({ ctx, states, stateFor, withLock, repoFor, namespaceOf, refFor, undoRefFor, runGit, gitOk });

  const { refreshIndex, changedPaths, renameSourceOf, casualtiesFor, restoreTree, restorePaths } = createRestore({ ctx, repoFor, runGit, gitOk, pinUndo });

  const { revertConversation, reportConversation } = createConversation({ ctx, stateFor, snapshotTurns });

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
      ctx.logger?.warn?.(`revert-files: snapshot for turn ${turn} failed: ${errorReason(error)}`);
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
        //
        // 用 Node 的 `rm` 而不是 `ctx.fs.deleteFile`：这些文件在 Git
        // 目录里、是本插件自己的草稿，不该被工作区沙箱策略挡下来。
        // 一次被拒就是一份**永久**残留 —— 会话卸载不会再来第二次通知，
        // 那正是 `.git` 里的文件随"用过又删掉"的会话数单调增长的来源。
        for (const scratch of [repo.index, `${repo.index}.one`]) {
          for (const leftover of [scratch, `${scratch}.lock`]) {
            try {
              await rm(leftover, { force: true });
            } catch {
              // 遗留的索引与锁都是无害的，而且位于 Git 目录内。
            }
          }
        }
        // 同一个仓库里**已经不存在的**会话留下的索引也一并收掉：它们
        // 的主人再也不会有卸载通知，只能在这里或下一次回收里清。
        await sweepOrphanIndexes(sessionId, repo).catch(() => undefined);
      })
      .catch(() => undefined);
  });

  const { executeRequest } = createRevertService({ ctx, stateFor, withLock, policyFor, repoFor, runGit, snapshotFor, snapshotForUndo, snapshotTurns, refreshIndex, changedPaths, renameSourceOf, casualtiesFor, restoreTree, restorePaths, revertConversation, reportConversation, collectSnapshots, sweepStaleIndexes });

  const { inspectDeletion, describeDeletion, removeSession, parseDeleteLine } = createDeletion({ ctx, discoverRepoAt, refsUnder, runGit, sweepOrphanIndexes, sweepDeadNamespaces, namespaceOf });

  const { repositoryStatus, initializeRepository } = createInit({ cwdOf, policyFor, runGit, discoverRepoAt, forgetFilterCache, stateFor, withLock });

  registerRevertTool(ctx, { executeRequest });
  registerCommands(ctx, { executeRequest, inspectDeletion, describeDeletion, removeSession, parseDeleteLine });

  // 浏览器直连宿主的 Remote 入口：删除会话，以及输入框上方「创建 Git 仓库」
  // 按钮所需的仓库状态查询与初始化。不借任何会话承载命令；作为子插件挂在
  // `ctx` 下，本插件卸载时它随之卸载，网关的发现也同步撤回。
  ctx.plugin(RevertFilesRemote, { inspectDeletion, describeDeletion, removeSession, repositoryStatus, initializeRepository });
}
