/**
 * 宿主与浏览器两端共享的契约。
 *
 * 这两半运行在不同的环境里：
 * - 宿主（Node 进程）可以直接 `import` 本文件；
 * - 浏览器半边是单文件产物（`window.__ModuleLoader__.load` 一次性加载），
 *   运行时无法相对 `import` 本地模块。
 *
 * 因此这里放的是**两端必须逐字一致**、且一旦漂移就「没有运行时症状」的
 * 常量与协议，作为唯一权威来源。浏览器那份副本由 `test/client.test.mjs`
 * 里 `the two halves agree on the checkpoint protocol` 一族断言对照本文件校验。
 * 以后新增跨端常量，先加到这里，再让宿主引用、让测试盯住浏览器副本。
 */

/** 一次回滚最多可隐藏的轮次数，作为与浏览器半边共享的失控保护。 */
export const MAX_HIDDEN_TURNS = 1000;

/** 标记一个对话回滚检查点的消息来源 kind。 */
export const CONVERSATION_SOURCE_KIND = 'revert-files';

/**
 * 落下一个对话回滚检查点的事件类型。在没有打开的轮次时，表层
 * 替换只能是 `user/message`：当前的
 * 会话格式要求每个 `system/message`、`developer/message` 和
 * `assistant/attempt` 都与已打开的轮次和步匹配，而回退是在
 * 会话空闲时运行的。消息体本身就是检查点，所以是它的
 * source —— 而不是 `data.message.source` —— 携带被隐藏的轮次范围。
 */
export const CONVERSATION_EVENT_TYPE = 'user/message';
