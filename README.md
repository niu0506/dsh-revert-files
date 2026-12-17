# revert-files

一个 DeepSeek Harness（DSH）插件：**用 Git 快照，把工作区与对话回退到某一轮 Agent 对话开始之前**；另带 DSH 没有的**永久删除会话**（连 `~/.dsh/sessions` 下该会话的目录、以及因此变空的项目目录一并清掉），以及输入框上方的一键**创建 Git 仓库**入口。

> 撤销的是**整轮**：该轮改过的文件写回原文、该轮新建的删除、该轮删掉的还原。不是「撤销上一步编辑」。

## 功能一览

| 功能 | 入口 | 主要实现 |
| --- | --- | --- |
| 回退 | 消息行「撤回」、审查面板单文件「撤回」、`/revert`、`revert_files` 工具 | `src/host/snapshot.js` `restore.js` `conversation.js` `revert-service.js` |
| 删除会话（永久） | 会话行 `…` 菜单（浏览器直连宿主）、`/delete-session` | `src/host/deletion.js` `src/host/remote.js` |
| 创建 Git 仓库 | 输入框上方 `conversation.input.dock` 条目（仅非 Git 工作目录出现） | `src/host/init.js` `src/host/remote.js` `client.js` |

> 「删除会话（永久）」与 DSH 自带的「归档会话」不是一回事：归档只是隐藏、可撤销，不删任何文件；删除会物理移除日志（以及因此变空的项目目录），不可恢复。

## 目录结构

```
├── index.js                  # 宿主入口：只做装配与事件接线（~300 行）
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
│       ├── deletion.js       # 删除会话（含空项目目录回收）
│       ├── init.js           # 一键创建 Git 仓库（探测 + git init）
│       ├── remote.js         # 浏览器直连宿主的 Remote 入口（删除会话、仓库状态与初始化）
│       ├── revert-service.js # 预览 / 报告 / 执行编排
│       └── registrations.js  # 工具与命令注册
└── test/{harness,host.test,client.test}.mjs
```

依赖单向：`contract → util/parse/limits → git → repo → snapshot/restore/conversation/deletion/init → revert-service → registrations → index`；`remote.js` 只依赖装配好的删除与初始化处理器。各模块用 `createXxx({...})` 注入依赖，互不回头依赖，无循环。

## 工作原理（简述）

**回退**
1. **快照**：`turn/start` → `git add -A`（私有索引）→ `write-tree` → `update-ref refs/dsh/revert-files/<会话>/turn-N`。文件写入意图会等快照落盘；取自工作区，所以 `bash` 改动也被覆盖。
2. **入口与预览**：四类入口统一走 `executeRequest`；按钮先 `--plan` 取真实文件清单，**只有宿主回报计划后才出现可点的确认按钮**。
3. **恢复**：整轮 `read-tree --reset -u <tree>`，单文件 `checkout-index`；动手前先 `write-tree` 落一个反悔点。
4. **对话回滚**：追加一次空 `user/message` 表层替换，遮蔽该轮及之后；`source` 携带轮次范围，浏览器据此隐藏聊天行。
5. **回收**：每会话保留最近 200 轮快照 + 5 个反悔点，落点即裁；`/revert --gc [--keep N] [--prune]` 扫全场并清孤儿私有索引。

**删除会话**
`inspectDeletion`（校验目录/缓存/根，并统计该会话在侧栏里的持久终端）→ 预览卡片 → `removeSession`：驻留会话需 `--force`，先 `workspace/session-stop`，再通过 `terminalController.close(agent, id)` 关掉仍由 Agent 控制的终端，然后调用 `agentLoop.lifecycle` 卸载（其余终端随 owner 清理一并结束），最后删会话目录、投影缓存、注册表记录、仓库快照 ref，并广播 `api-session/removed`。会话目录删掉后，若它所在的项目目录 `--<工作目录>--` 因此变空（只剩 `.DS_Store` 也算空），该空项目目录也一并移除；`~/.dsh/sessions` 不会留下该会话的空壳。

快照清理不套会话沙箱：被删会话已经没有自己的策略，而部署默认的 `workspaceRoot` 是宿主进程 cwd（桌面端为 profile 目录），仓库 `.git` 在它之外，围栏会拒绝 `update-ref`。清理只作用于 cwd 指向的那一个仓库，同时做两件事：删目标命名空间（若这一步失败而随后的孤儿回收把它一并收掉了，以实际结果为准并如实报数）；整段回收该仓库里过了宽限期、无活会话认领的孤儿命名空间。不跨仓库清扫——注册表里其他工作区仓库的残留由它们自己的 `/revert --gc` 处理。注册表成员行先按 cwd 摘除，`resolveByPath` 失败时再按 `registry.list()` 兜底。最后按 id 清掉 `read-receipts.json` 与 `mobile-stats.json` 中的该会话条目。

**删除不依赖任何会话。** 浏览器侧的删除卡片通过连接的 `/api` 通道直接调用宿主的 Remote 方法 `revertFiles/inspect` 与 `revertFiles/remove`（`src/host/remote.js`，网关按源码模式发现），不借任何会话承载命令，所以侧栏里只剩一个会话时它也能被删除。`/delete-session` 命令仍可供 Agent 使用，两条通道共用同一份删除处理器。

持久终端（DSH 的「Persistent terminals」）归 `terminalController` 的 owner 记录所有，而 owner 挂在会话 Agent 的 `agent.ctx` 上：Agent 卸载即全部结束。所以非驻留会话没有终端可关；强制删除驻留会话时，预览会点名终端数量，Agent 终端先被逐个关闭并在报告里列出，关闭失败只点名、不阻塞删除。

**「归档」不是「删除」。** DSH 原生会话菜单里的「归档会话」只把会话 id 写进工作区注册表（`~/.dsh/storages/workspace.json` 的 `archivedSessionIds`），会话文件原样保留、可随时取消归档；「删除工作区」也只摘掉注册记录，同样保留文件夹与会话。真正把 `~/.dsh/sessions` 下该会话的目录删掉的是本插件的「删除会话（永久）」——它在移除会话目录后，若项目目录 `--<工作目录>--` 因此变空（只含 `.DS_Store` 也算空），会把该空项目目录一并移除，但不会碰会话根、也不会碰仍装着其他会话的目录。这两类入口互不替代。

## 关键保证

- **不碰用户 Git**：私有索引 + `refs/dsh/revert-files/…`，用户真实的索引 / HEAD / 分支不被读写。
- **恢复不执行仓库声明的 filter**：属性来源指向空树，并按名中和每个 `filter.*`；继承来的 Git 环境变量按类别清空。
- **SHA-1 与 SHA-256 仓库都支持**：中和属性来源用的空树对象 id 按仓库对象格式在运行时算出（`git mktree`），不写死成 sha1 常量。
- **先预览后执行**；`revert_files` 的 `revert` 走 `ctx.approval`，无应答审批者时失败关闭。
- **连带删除的忽略文件会点名**：整轮与单文件的预览、报告都列出。
- **日志只追加**：对话回滚不物理删除，且**不可撤销**。
- **删除会话不留残留**：会话目录、变空的项目目录、投影缓存、注册表记录、本仓库里的目标/孤儿快照 ref、附属台账条目一并清掉；清理写入绕开会话沙箱，且只碰 cwd 指向的仓库。

## 环境要求

- DSH，装配 `@deepseek-ai/dsh-client-ui-chat`、`-deliverables`、`-context-menu`。
- 宿主注入 `fs`、`tools`、`commands`（必需）；`subprocess`、`sessions`（回退必需）；`sessionPersistence`、`workspaceRegistry`、`storage`（删除必需）；`terminalController`、`agents`（删除时清理持久终端，缺失则跳过）。
- 浏览器侧删除依赖客户端自带的 `connection` 服务；宿主侧 Remote 入口依赖 `@deepseek-ai/dsh-typert-protocol`，已在 `peerDependencies` 声明，由 DSH 的运行时解析从安装目录提供。
- 会话工作目录须是 **Git 仓库**，`git` 在 `PATH`。不是仓库时可用输入框上方的「创建 Git 仓库」一键 `git init`（也可通过 Remote 的 `revertFiles/repoStatus` 与 `revertFiles/initRepo` 查询状态与初始化）。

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
- `/revert [--list] [--plan|--dry-run] [--turn N] [--seq N --index N] [--undo N] [--gc [--keep N] [--prune]]`
- `/delete-session --id <id> [--plan] [--force]`
  - 永久删除会移除 `~/.dsh/sessions` 下该会话的目录、其投影缓存与注册表记录；若移除后项目目录变空（只剩 `.DS_Store` 也算空），该空目录也一并清掉。`--plan` 只预览，`--force` 先卸载仍驻留本进程的会话。
- 输入框上方「创建 Git 仓库」：仅当会话的工作目录还不是 Git 仓库时出现。点击后宿主在该目录执行 `git init`（不替用户 add/commit、不改配置）；已是仓库时原样报告、不执行任何命令；只读模式会被提前拒绝并说明原因。
- `revert_files` 工具：`action` = `list` / `plan` / `revert`，`turn` 可选。
- `--dry-run` 是 `--plan` 的别名，同样只预览、不改动任何 ref 或文件；可单独使用，也可与 `--turn` / `--seq --index` / `--undo` / `--gc` 组合。
- 互斥参数在解析层直接报错、什么都不执行：`--turn` 与 `--seq/--index`、`--list` 与 `--plan/--turn/--seq/--index/--undo`、`--gc` 与 `--turn/--seq/--undo/--list`、`--undo` 与 `--turn/--seq`、`--prune` 与 `--plan/--dry-run`（预览不会执行回收）、`--prune/--keep` 不带 `--gc`。

## 主要限制

- `.gitignore` 命中的路径不参与快照；被跟踪**文件**换成同名**目录**时，恢复会连带删除目录内被忽略的文件（预览会点名）。
- 不是字节级快照（LFS 等 filter 下存的是指针文本）。
- 稀疏检出只覆盖 cone 内路径。
- 会话运行中只恢复文件；一轮首条命令是 `bash` 时前像可能不准（写入屏障只拦文件工具）。
- 快照 / 反悔点是有限窗口（200 轮 / 5 个），更早的不可用。
- 大仓库每轮全仓 `git add -A`；预览 2.5s 超时易撞；单次 Git 输出上限 8 MiB（超出即拒绝作答）。
- **`/revert --gc` 的「已删除会话整段回收」按本进程会话清单判定存活**：多个 profile 若共用同一个 Git 仓库并都装本插件，空闲超过一天的其它 profile 会话，其快照可能被一次 `--gc` 整段回收。只在「多 profile 共用同一仓库」时成立，回退历史会丢，不影响工作区文件。
- **只有本插件的「删除会话（永久）」会删文件**：DSH 原生「归档会话」只隐藏、不删 `~/.dsh/sessions`，「删除工作区」也只摘注册记录、保留会话文件。

## 开发与测试

零依赖、零构建。`npm test` = `node test/client.test.mjs && node test/host.test.mjs`；`host.test` 在没有 `git` 时打印 `SKIP`。

## 更新记录

- 2026-12-18：删除会话在移除会话目录后，若其项目目录因此变空（只剩 `.DS_Store` 也算空）则一并移除，`~/.dsh/sessions` 不再留下该会话的空壳；预览与结果报告同步披露该行为。

## License

[MIT](LICENSE)
