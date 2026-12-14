/**
 * 宿主面向用户的固定文案。
 *
 * 与 `util.js` 一样是纯数据、不依赖 `ctx`，所以单独成模块。带参数的
 * 文案（例如 `noSnapshotMessage(turn)`）留在 `revert-service.js`，因为要
 * 复用那里的 `describeTurn`。
 */

/** 工作区不是 Git 仓库时的统一文案。 */
export const NOT_A_REPOSITORY_MESSAGE = '当前工作区不是 Git 仓库，无法使用基于 Git 的文件追踪。';

/**
 * 稀疏检出里 cone 外路径有改动时的说明。
 *
 * 这不是本插件的 bug，而是稀疏检出的语义：`git add -A` 拒绝把 cone 外的
 * 路径写进索引，于是快照根本建立不起来。用户能做的是把那个路径纳入
 * cone、或者先提交/还原它的改动，所以文案要说清这两条路。
 */
export const SPARSE_DIRTY_MESSAGE =
  '该仓库启用了稀疏检出，而 sparse-checkout 范围外的路径有未提交的改动，' +
  'Git 拒绝在这种情况下建立快照，因此无法回退。' +
  '可以先处理那些改动（提交或还原），或把它们纳入 sparse-checkout 范围后再试。';

/** 这个会话一个快照都没有时的报告。 */
export const NO_SNAPSHOT_MESSAGE =
  '没有可用的快照。快照在每一轮开始时建立，只有文件工具之外、由 shell 命令造成的改动也包含在其中。';
