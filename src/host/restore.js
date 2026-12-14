/**
 * 恢复引擎：按快照树恢复整个工作区或单个路径，并算出连带删除的忽略文件。
 *
 * 只依赖注入的 ctx / repoFor / runGit / gitOk / pinUndo，不 import index.js。
 * 「预览/报告文案」在 revert-service.js，「对话回滚」在 conversation.js，保持职责单一。
 */
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { parseNameStatus } from './parse.js';
import { errorReason } from './util.js';

export function createRestore({ ctx, repoFor, runGit, gitOk, pinUndo }) {
  /** 让私有索引与工作区保持同步。 */
  const refreshIndex = async (sessionId, repo) => {
    await gitOk(sessionId, ['add', '-A', '--', '.'], { cwd: repo.root, env: { GIT_INDEX_FILE: repo.index } });
  };

  /**
   * 按 Git 自己的分类，哪些工作区路径与某个快照不同。
   * `A` 标记快照中没有的路径（恢复会删除它）；`M` 和
   * `D` 标记恢复会从快照写回的路径。
   *
   * 重命名检测在这里被明确关掉：一次重命名对回退来说是"旧路径写回、
   * 新路径删除"，用户必须在确认卡片上看到这两条，而不是一条被压扁的
   * `R`（它既不是"修改"，也没说明新路径会被删掉）。
   * @param {boolean} [refresh] - 是否先刷新私有索引。
   * @returns {Promise<Array<{status: string, path: string}>>} 改动路径。
   */
  const changedPaths = async (sessionId, repo, tree, refresh = true) => {
    const env = { GIT_INDEX_FILE: repo.index };
    // 私有索引已刷新到工作区，所以 `--cached` 也能看到
    // 未跟踪的新建文件，而工作区 diff 会漏掉它们。
    if (refresh) await refreshIndex(sessionId, repo);
    const result = await gitOk(sessionId, ['diff', '--cached', '--no-renames', '--name-status', '-z', tree], {
      cwd: repo.root,
      env,
    });
    return parseNameStatus(result.stdout);
  };

  /**
   * 当前工作区里，`relPath` 是不是由某个更早的路径重命名而来。
   * 只有 `relPath` 不在快照里时才需要问这个问题，此时它被当作
   * "新增，将删除"是错的：那一轮的语义是"把旧路径挪到这里"。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @param {string} tree - 该轮的快照树。
   * @param {string} relPath - 仓库相对路径。
   * @returns {Promise<string|undefined>} 重命名来源，没有时为 undefined。
   */
  const renameSourceOf = async (sessionId, repo, tree, relPath) => {
    const env = { GIT_INDEX_FILE: repo.index };
    // 私有索引可能还停在快照那一刻，那样 diff 里根本不会有这次重命名。
    await refreshIndex(sessionId, repo);
    const result = await runGit(sessionId, ['diff', '--cached', '-M', '--name-status', '-z', tree], {
      cwd: repo.root,
      env,
    });
    if (result.code !== 0) return undefined;
    for (const entry of parseNameStatus(result.stdout)) {
      if (entry.status === 'R' && entry.path === relPath) return entry.from;
    }
    return undefined;
  };

  /**
   * 回退会连带删掉哪些被 Git 忽略的文件。
   *
   * README 与工具说明承诺"Git 忽略的路径在恢复时不会被删除"，这条在
   * 通常情形下成立 —— 忽略文件根本不进私有索引，`read-tree --reset -u`
   * 看不见它们。但当某个被跟踪的**文件**在这一轮被换成了同名**目录**
   * （典型形态就是构建产物目录：`dist` 从文件变成 `dist/…`），恢复要把
   * 它写回成文件，就必须先清掉那个目录，于是目录里被忽略的内容一起没了
   * —— 那些字节既不在快照里，也无处可恢复。
   *
   * 这里只做**报告**，不改变恢复行为：那些文件确实挡在恢复目标的位置上。
   * 让用户在确认卡片上看见它们，比悄悄删掉要好。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @param {Array<{status: string, path: string}>} changed - 已算出的改动路径。
   * @returns {Promise<string[]>} 会被连带删除的忽略文件，已排序。
   */
  const ignoredCasualtiesOf = async (sessionId, repo, changed) => {
    // 只有"恢复要把某个路径写回成文件"的那些路径才可能连带删东西：
    // 它们在快照里，而工作区里同名的位置已经不是文件。
    const restoring = changed.filter((item) => item.status === 'M' || item.status === 'D');
    if (restoring.length === 0) return [];
    const casualties = [];
    for (const item of restoring) {
      // 该路径在工作区里是目录时，忽略文件才可能藏在它下面。
      let isDirectory = false;
      try {
        isDirectory = (await stat(path.resolve(repo.root, item.path))).isDirectory();
      } catch {
        continue;
      }
      if (!isDirectory) continue;
      const listed = await runGit(
        sessionId,
        ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', item.path],
        { cwd: repo.root, env: { GIT_LITERAL_PATHSPECS: '1' } },
      );
      if (listed.code !== 0) continue;
      // 被截断的输出只是保留的尾部：用它拼出来的清单会漏掉前面的文件，
      // 而这份清单唯一的用途就是"点名会被永久删除的东西"。宁可抛给
      // `casualtiesFor` 记一条警告，也不要把半份清单当成整份 ——
      // 少列一个文件，用户就会在确认卡片上少看见一笔无法恢复的代价。
      if (listed.truncated === true) throw new Error('GIT_ls-files_OUTPUT_TRUNCATED');
      for (const entry of listed.stdout.split('\u0000')) {
        if (entry !== '') casualties.push(entry);
      }
    }
    return [...new Set(casualties)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  };

  /**
   * 上面那份连带删除清单，查不到时必须留痕。
   *
   * 这个函数的唯一职责就是"点名会被一并删除、且无法恢复的文件"，而
   * 预览卡片正是用户唯一能看见这笔代价的地方。把它的失败吞成空数组，
   * 等于"查不到就说没有"—— 报告会安静地少掉那段警告，读起来与"确实
   * 没有文件会被连带删除"完全一样。函数内部已经逐项容忍单条
   * `ls-files` 失败（`continue`），所以能走到这里的是一次真异常，
   * 不该被当成"没有"。
   *
   * 所以返回值分两栏：`paths` 是查到的文件，`complete` 说明这份清单
   * 是否完整。查询失败或输出被截断时 `complete` 为 false —— 报告据此
   * 说"没能查全"，而不是声称"没有"。
   * @param {string} sessionId - 所属会话。
   * @param {object} repo - 已解析的仓库。
   * @param {Array<{status: string, path: string}>} changed - 已算出的改动路径。
   * @returns {Promise<{paths: string[], complete: boolean}>} 连带删除清单与它是否完整。
   */
  const casualtiesFor = async (sessionId, repo, changed) => {
    try {
      return { paths: await ignoredCasualtiesOf(sessionId, repo, changed), complete: true };
    } catch (error) {
      ctx.logger?.warn?.(`revert-files: ignored-file casualties could not be listed: ${errorReason(error)}`);
      return { paths: [], complete: false };
    }
  };

  /**
   * 把整个工作区恢复到一棵 tree，并在动工作区之前先把
   * "现在"固定成反悔点 —— 那才是这次回退真正覆盖掉的状态。
   * @param {string} sessionId - 所属会话。
   * @param {string} tree - 目标 tree。
   * @returns {Promise<{changed: object[], repo: object, undo: number|undefined, casualties: {paths: string[], complete: boolean}}>} 结果。
   */
  const restoreTree = async (sessionId, tree) => {
    const repo = await repoFor(sessionId);
    // 这次调用会刷新私有索引；随后 write-tree 就得到当前工作区的树。
    const changed = await changedPaths(sessionId, repo, tree);
    // 必须在 read-tree 之前问：之后工作区就已经被改写，目录也没了。
    const casualties = await casualtiesFor(sessionId, repo, changed);
    // 反悔点是尽力而为的：它失败绝不能挡下回退本身。
    const undo = await pinUndo(sessionId, repo).catch(() => undefined);
    const env = { GIT_INDEX_FILE: repo.index };
    // 把刷新后的索引与快照做双向合并：该轮触碰过的每个路径
    // 都会被写回，而该轮新建的路径会被删除。
    await gitOk(sessionId, ['read-tree', '--reset', '-u', tree], { cwd: repo.root, env });
    return { changed, repo, undo, casualties };
  };

  /**
   * 只从某一棵快照树恢复指定的工作区路径。
   *
   * 它与 `restoreTree` 是同一件事的两种粒度，所以代价也必须一样地
   * 披露出来：恢复一个被跟踪的**文件**到它原来的位置时，若那里现在是
   * 一个同名**目录**，`checkout-index` 会先把目录清掉 —— 目录里被 Git
   * 忽略的内容一并消失。这条整轮回退会在预览里点名，单文件回退不点名
   * 就等于"点一下就静默丢字节"，而它恰恰是用户最容易随手点的那个按钮。
   * 同理，它也在动手之前落一个反悔点：粒度越细，越需要一个回头的路。
   * @param {string} sessionId - 所属会话。
   * @param {string} tree - 持有改动前字节的快照树。
   * @param {Array<{relPath: string, displayPath: string, present?: boolean, remove: () => Promise<void>}>} items -
   *   解析出的目标。`present` 是调用方已经问过的"该路径在快照树里吗"的答案；
   *   给出时不再重复探测。
   * @returns {Promise<{reverted: object[], skipped: object[], repo: object, undo: number|undefined, casualties: {paths: string[], complete: boolean}}>} 每个路径的结果，以及这次操作留下的反悔点与被连带删除的忽略文件。
   */
  const restorePaths = async (sessionId, tree, items) => {
    const repo = await repoFor(sessionId);
    const scratch = { GIT_INDEX_FILE: `${repo.index}.one` };
    // 先把"某个路径在快照里吗"全部问完：连带删除清单只关心那些会从
    // 快照写回成文件的路径，而删掉的路径（快照里没有）不会碰目录。
    const targets = [];
    for (const item of items) {
      const present =
        typeof item.present === 'boolean'
          ? item.present
          : (await runGit(sessionId, ['cat-file', '-e', `${tree}:${item.relPath}`], { cwd: repo.root })).code === 0;
      targets.push({ ...item, present });
    }
    // 必须在 `checkout-index` 之前问：之后目录就没了，清单必然为空。
    const casualties = await casualtiesFor(
      sessionId,
      repo,
      targets.filter((item) => item.present).map((item) => ({ status: 'M', path: item.relPath })),
    );
    // 反悔点说的是"这次操作之前"。私有索引可能还停在上一轮快照那一刻，
    // 所以先与工作区同步一次 —— 用一份过期的索引 `write-tree`，固定下来
    // 的"现在"根本不是现在。
    await refreshIndex(sessionId, repo);
    // 反悔点是尽力而为的：它失败绝不能挡下回退本身。
    const undo = await pinUndo(sessionId, repo).catch(() => undefined);
    const reverted = [];
    const skipped = [];
    try {
      await gitOk(sessionId, ['read-tree', tree], { cwd: repo.root, env: scratch });
      for (const item of targets) {
        try {
          if (item.present) {
            // 二进制安全：blob 直接写入文件，绝不经过文本。
            await gitOk(sessionId, ['checkout-index', '-f', '--', item.relPath], { cwd: repo.root, env: scratch });
            reverted.push({ path: item.displayPath, action: 'restored' });
          } else {
            await item.remove();
            reverted.push({ path: item.displayPath, action: 'deleted' });
          }
        } catch (error) {
          skipped.push({ path: item.displayPath, reason: errorReason(error) });
        }
      }
    } finally {
      // 临时索引只服务这一次恢复。留着它就是 Git 目录里一份没人会再用、
      // 也没人会清的文件 —— 每个会话一份，逐次累积。
      for (const leftover of [scratch.GIT_INDEX_FILE, `${scratch.GIT_INDEX_FILE}.lock`]) {
        await rm(leftover, { force: true }).catch(() => undefined);
      }
    }
    return { reverted, skipped, repo, undo, casualties };
  };

  return { refreshIndex, changedPaths, renameSourceOf, casualtiesFor, restoreTree, restorePaths };
}
