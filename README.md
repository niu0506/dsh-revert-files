# revert-files

一个 DeepSeek Harness（DSH）插件：**用 Git 快照，把工作区与对话回退到某一轮 Agent 对话开始之前**；另带 DSH 没有的**永久删除会话**。

> 撤销的是**整轮**：该轮改过的文件写回原文、该轮新建的删除、该轮删掉的还原。不是「撤销上一步编辑」。

## 两个功能

| 功能 | 入口 | 主要实现 |
| --- | --- | --- |
| 回退 | 消息行「撤回」、审查面板单文件「撤回」、`/revert`、`revert_files` 工具 | `src/host/snapshot.js` `restore.js` `conversation.js` `revert-service.js` |
| 删除会话 | 会话行 `…` 菜单、`/delete-session` | `src/host/deletion.js` |

## 目录结构

```
├── index.js                  # 宿主入口：只做装配与事件接线（~280 行）
├── client.js                 # 浏览器半边（单文件产物）
├── cordis.patch.yml          # 组合树插入声明
├── icon.svg / LICENSE
├── locale/{en,zh}.json       # 插件元信息
├── src/
│   ├── shared/contract.js    # 跨端契约常量（唯一权威）
│   └── host/
│       ├── util / parse / messages / format / limits   # 纯函数与常量
│       ├── git.js            # git 执行层（环境净化 / filter 中和 / 残留锁）
│       ├── repo.js           # 仓库坐标与 ref 命名
│       ├── snapshot.js       # 快照 / 滑动窗口 / 回收
│       ├── restore.js        # 文件恢复引擎
│       ├── conversation.js   # 对话回滚
│       ├── deletion.js       # 删除会话
│       ├── revert-service.js # 预览 / 报告 / 执行编排
│       └── registrations.js  # 工具与命令注册
└── test/{harness,host.test,client.test}.mjs
```

依赖单向：`contract → util/parse/limits → git → repo → snapshot/restore/conversation/deletion → revert-service → registrations → index`，各模块用 `createXxx({...})` 注入依赖，互不回头依赖，无循环。

## 工作原理（简述）

**回退**
1. **快照**：`turn/start` → `git add -A`（私有索引）→ `write-tree` → `update-ref refs/dsh/revert-files/<会话>/turn-N`。文件写入意图会等快照落盘；取自工作区，所以 `bash` 改动也被覆盖。
2. **入口与预览**：四类入口统一走 `executeRequest`；按钮先 `--plan` 取真实文件清单，**只有宿主回报计划后才出现可点的确认按钮**。
3. **恢复**：整轮 `read-tree --reset -u <tree>`，单文件 `checkout-index`；动手前先 `write-tree` 落一个反悔点。
4. **对话回滚**：追加一次空 `user/message` 表层替换，遮蔽该轮及之后；`source` 携带轮次范围，浏览器据此隐藏聊天行。
5. **回收**：每会话保留最近 200 轮快照 + 5 个反悔点，落点即裁；`/revert --gc [--keep N] [--prune]` 扫全场并清孤儿私有索引。

**删除会话**
`inspectDeletion`（校验目录/缓存/根）→ 预览卡片 → `removeSession`：驻留会话需 `--force`，先 `workspace/session-stop` + 调用 `agentLoop.lifecycle` 卸载，再删会话目录、投影缓存、注册表记录、仓库快照 ref，最后广播 `api-session/removed`。

## 关键保证

- **不碰用户 Git**：私有索引 + `refs/dsh/revert-files/…`，用户真实的索引 / HEAD / 分支不被读写。
- **恢复不执行仓库声明的 filter**：属性来源指向空树，并按名中和每个 `filter.*`；继承来的 Git 环境变量按类别清空。
- **先预览后执行**；`revert_files` 的 `revert` 走 `ctx.approval`，无应答审批者时失败关闭。
- **连带删除的忽略文件会点名**：整轮与单文件的预览、报告都列出。
- **日志只追加**：对话回滚不物理删除，且**不可撤销**。

## 环境要求

- DSH，装配 `@deepseek-ai/dsh-client-ui-chat`、`-deliverables`、`-context-menu`。
- 宿主注入 `fs`、`tools`、`commands`（必需）；`subprocess`、`sessions`（回退必需）；`sessionPersistence`、`workspaceRegistry`、`storage`（删除必需）。
- 会话工作目录须是 **Git 仓库**，`git` 在 `PATH`。

## 安装与启用

通过 profile 的 `package.json` 以 `link:` 接入，并加入 bundle 列表：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": { "@local/revert-files": "link:/absolute/path/to/dsh-revert-files" },
  "dsh": { "profile": { "bundles": ["@local/revert-files"] } }
}
```

改完重启 DSH（`index.js` 由宿主进程加载）；`client.js` 刷新页面即可。

## 用法

- 消息行「撤回」：先预览，再确认 → 整轮回退（文件 + 对话）。
- 审查面板单文件「撤回」→ `/revert --seq N --index N`。
- `/revert [--list] [--plan] [--turn N] [--seq N --index N] [--undo N] [--gc [--keep N] [--prune]]`
- `/delete-session --id <id> [--plan] [--force]`
- `revert_files` 工具：`action` = `list` / `plan` / `revert`，`turn` 可选。

## 主要限制

- `.gitignore` 命中的路径不参与快照；被跟踪**文件**换成同名**目录**时，恢复会连带删除目录内被忽略的文件（预览会点名）。
- 不是字节级快照（LFS 等 filter 下存的是指针文本）。
- 稀疏检出只覆盖 cone 内路径。
- 会话运行中只恢复文件；一轮首条命令是 `bash` 时前像可能不准（写入屏障只拦文件工具）。
- 快照 / 反悔点是有限窗口（200 轮 / 5 个），更早的不可用。
- 大仓库每轮全仓 `git add -A`；预览 2.5s 超时易撞；单次 Git 输出上限 8 MiB（超出即拒绝作答）。

## 开发与测试

零依赖、零构建。`npm test` = `node test/client.test.mjs && node test/host.test.mjs`；`host.test` 在没有 `git` 时打印 `SKIP`。

## License

[MIT](LICENSE)
