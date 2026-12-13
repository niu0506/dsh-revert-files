/**
 * 回退请求服务：预览、报告文案、按轮 / 按文件 / 按反悔点执行，以及统一的请求分发 `executeRequest`。
 *
 * 只依赖注入进来的服务与函数，不 import index.js。
 */
import path from 'node:path';

import { MAX_LISTED_FILES, MAX_LISTED_TURNS, MAX_SNAPSHOT_TURNS, MAX_UNDO_POINTS } from './limits.js';
import { NO_SNAPSHOT_MESSAGE, NOT_A_REPOSITORY_MESSAGE, SPARSE_DIRTY_MESSAGE } from './messages.js';
import { errorCode, errorReason, isPositiveTurn, isRecord } from './util.js';

export function createRevertService({ ctx, stateFor, withLock, policyFor, repoFor, runGit, snapshotFor, snapshotForUndo, snapshotTurns, refreshIndex, changedPaths, renameSourceOf, casualtiesFor, restoreTree, restorePaths, revertConversation, reportConversation, collectSnapshots, sweepStaleIndexes }) {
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

  /**
   * 从会话日志里回读一条 `workspace/changes` 事件，取回它宣布过的轮次。
   *
   * 事件在 0.3 的日志里只带 `{ turn }`：文件清单与 cwd 只存在宿主
   * 记录器的内存里（`workspaceChanges.summary()`）。所以这里能可靠找回
   * 的是轮次；`files` 与 `cwd` 只在旧版日志真的写了它们时才带上。
   *
   * @param {string} sessionId - 该事件所属会话。
   * @param {number} seq - 事件的 seq。
   * @returns {{turn: number, files?: Array<any>, cwd?: string}|undefined} 事件里读到的部分。
   */
  const recoverSummaryFromLog = (sessionId, seq) => {
    try {
      const session = ctx.get('sessions')?.get(sessionId);
      if (session === undefined) return undefined;
      const event =
        typeof session.eventAt === 'function'
          ? session.eventAt(seq)
          : Array.isArray(session.snapshotEvents?.())
            ? session.snapshotEvents().find((candidate) => candidate?.seq === seq)
            : undefined;
      if (!isRecord(event) || event.type !== 'workspace/changes') return undefined;
      const payload = isRecord(event.data) ? event.data : event;
      if (!isPositiveTurn(payload.turn)) return undefined;
      const files = Array.isArray(payload.files)
        ? payload.files.filter((file) => isRecord(file) && typeof file.path === 'string' && file.path !== '')
        : undefined;
      const cwd = typeof payload.cwd === 'string' && payload.cwd !== '' ? payload.cwd : undefined;
      return {
        turn: payload.turn,
        ...(files === undefined ? {} : { files }),
        ...(cwd === undefined ? {} : { cwd }),
      };
    } catch {
      return undefined;
    }
  };

  /**
   * 把一个 `workspace/changes` 条目解析成其仓库相对路径和轮次。
   *
   * 首选 `workspaceChanges.summary()`，那是宿主的权威记录：只有它持有
   * 文件清单。它答不上来有两种情形，处理不同：
   *
   * - 记录器已空（重启之后），但日志里那条 `workspace/changes` 事件还在：
   *   轮次找得回，文件清单找不回 —— 见 `recoverSummaryFromLog`。
   * - DSH 0.3.0-rc.1 起工作区改动记录给每条 Git 命令定了 3 秒默认超时，
   *   **超时的那一轮不追加事件**，日志里也没有可回读的东西。
   *
   * 两种都只影响单文件这一条入口；整轮回退走 `--turn`，不经过这里。
   * 报错要说清楚是哪一种、还能怎么办，而不是笼统的「找不到记录」。
   */
  const targetFromCoordinates = async (sessionId, seq, index) => {
    const changes = ctx.get('workspaceChanges');
    const recorded = changes?.summary(sessionId, seq);
    const summary = recorded !== undefined ? recorded : recoverSummaryFromLog(sessionId, seq);
    if (summary === undefined) return { error: 'no-recorded-summary' };
    // 轮次找得回、清单找不到：下标无从对应，只能如实拒绝。
    if (!Array.isArray(summary.files)) return { error: 'no-file-list', turn: summary.turn };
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

  /** 某一轮没有快照时的报告；预览与执行说的是同一句话。 */
  const noSnapshotMessage = (turn) => `${describeTurn(turn)}没有可用的快照，无法回退。`;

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
        return '找不到该文件所属的变更记录：宿主没有记下这一轮的改动清单（大仓库里记录 Git 改动超过 3 秒就会被跳过）。改用 /revert --plan --turn N 按整轮预览与回退。';
      case 'no-file-list':
        return '这一轮的改动清单只存在于当时运行的宿主里，重启后已取不到。改用 /revert --plan --turn N 按整轮预览与回退。';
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
      // 分支判断必须用原始码：`NOT_A_GIT_REPOSITORY` 是本插件自己造的，
      // 归一成中文之后就再也认不出来了。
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
      refreshError = errorReason(error);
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
          summary = `无法比较：${errorReason(error)}`;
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
      // 两个分支看的是原始码，展示给用户的那句才归一。
      const code = errorCode(error);
      // 稀疏检出里 cone 外的路径一有改动，`add -A` 就以 128 失败。原文对
      // 用户毫无意义，换成一条能照着做的说明；其余失败照旧透传诊断。
      if (code.includes('SPARSE_PATHSPEC_REFUSED')) {
        return { kind: 'error', text: SPARSE_DIRTY_MESSAGE };
      }
      return {
        kind: 'error',
        text: code.startsWith('NOT_A_GIT_REPOSITORY') ? NOT_A_REPOSITORY_MESSAGE : `回退失败：${errorReason(error)}`,
      };
    }
  };


  return { executeRequest };
}
