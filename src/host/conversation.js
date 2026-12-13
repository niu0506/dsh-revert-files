/**
 * 对话回滚：用一次空的 `user/message` 表层替换遮蔽某轮及之后的对话，
 * 使其从模型历史中消失；`source` 里携带被隐藏的轮次范围，供浏览器端隐藏聊天行。
 *
 * 只依赖注入的 ctx / stateFor / snapshotTurns，不 import index.js。
 */
import { CONVERSATION_EVENT_TYPE, CONVERSATION_SOURCE_KIND, MAX_HIDDEN_TURNS } from '../shared/contract.js';

import { errorReason, isPositiveTurn, isRecord, refPart } from './util.js';

export function createConversation({ ctx, stateFor, snapshotTurns }) {
  // ---------------------------------------------------------------------------
  // 对话回滚
  // ---------------------------------------------------------------------------

  /**
   * 某一轮的 `turn/start` seq：本进程看到过该轮时取自实时事件流，
   * 否则取自重新打开的会话自己的日志。
   * @param {string} sessionId - 所属会话。
   * @param {any} session - 实时会话。
   * @param {number} turn - 要定位的轮次。
   * @returns {number|undefined} 边界 seq；未知时为 undefined。
   */
  const turnStartSeq = (sessionId, session, turn) => {
    const tracked = stateFor(sessionId).turnStarts.get(turn);
    if (typeof tracked === 'number') return tracked;
    if (typeof session.snapshotEvents !== 'function') return undefined;
    try {
      for (const event of session.snapshotEvents()) {
        if (event?.type === 'turn/start' && event?.data?.turn === turn && typeof event?.seq === 'number') return event.seq;
      }
    } catch {
      // 日志不可读会使该轮无法解析；由调用方报告。
    }
    return undefined;
  };

  /**
   * 读取会话日志中的一个事件，不需要异步读取器。
   * @param {any} session - 实时会话。
   * @param {number} seq - 该事件在日志中的位置。
   * @returns {any} 该事件；日志无法读取时为 undefined。
   */
  const eventAtSeq = (session, seq) => {
    try {
      if (typeof session.eventAt === 'function') return session.eventAt(seq);
    } catch {
      // 回落到快照读取器。
    }
    try {
      // 按 seq 匹配：`snapshotEvents()` 目前恰好返回整个日志，
      // 但它的下标是位置，不是序列号。
      if (typeof session.snapshotEvents === 'function') {
        const events = session.snapshotEvents();
        return Array.isArray(events) ? events.find((candidate) => candidate?.seq === seq) : undefined;
      }
    } catch {
      // 日志不可读时，调用方会报告为没有变化。
    }
    return undefined;
  };

  /**
   * 某个表层替换的回滚来源；对任何其他事件为 undefined。
   * 旧版 `developer/message` 检查点仍会被识别，因此更早版本
   * 写出的日志仍然会隐藏它的记录行。
   * @param {any} event - 一个已加载的会话事件。
   * @returns {Record<string, unknown>|undefined} 携带 `from`/`to` 的来源。
   */
  const checkpointSource = (event) => {
    if (!isRecord(event?.surfaceOp) || event.surfaceOp.op !== 'replace') return undefined;
    const source = event.type === CONVERSATION_EVENT_TYPE ? event.data?.source : event.data?.message?.source;
    if (!isRecord(source) || source.kind !== CONVERSATION_SOURCE_KIND) return undefined;
    return source;
  };

  /** 某个表层节点是否是覆盖 `turn` 的回滚检查点。 */
  const coversTurn = (event, turn) => {
    const source = checkpointSource(event);
    if (source === undefined) return false;
    return Number.isSafeInteger(source.from) && Number.isSafeInteger(source.to) && source.from <= turn && turn <= source.to;
  };

  /**
   * 日志里是否还有一轮没结束。
   *
   * `state.running` 只由本进程看到的实时 `turn/start` 置位，所以插件在
   * 轮次进行中被加载（HMR，或 agent resume 之后再 `apply()`）时，它以为
   * 会话是空闲的 —— 于是表层的 `busy` 守卫形同虚设，替换会写在一条
   * 活着的循环脚下。日志是唯一的权威：最后一条 `turn/start` 之后如果
   * 没有与之配对的 `turn/end`，那一轮就还在跑。
   * @param {any} session - 实时会话。
   * @returns {boolean} 仍有一轮未结束时为 true。
   */
  const logHasOpenTurn = (session) => {
    if (typeof session?.snapshotEvents !== 'function') return false;
    let events;
    try {
      events = session.snapshotEvents();
    } catch {
      // 读不到日志时不做断言：谎报"忙"会挡住合理的回退。
      return false;
    }
    if (!Array.isArray(events)) return false;
    let open = 0;
    for (const event of events) {
      if (event?.type === 'turn/start') open += 1;
      else if (event?.type === 'turn/end') open -= 1;
    }
    return open > 0;
  };

  /**
   * 隐藏范围的最后一个轮次。
   *
   * 遮蔽的是从 `turn` 到表层末尾的整段，所以上界必须是"对话实际推进到
   * 了哪里"，而不是"哪一轮成功地落下了快照"。用后者会让中间几轮快照
   * 失败（竞态、稀疏检出的拒绝、残留锁）之后的回退低估范围：模型历史
   * 已经不含那几轮，聊天里却还显示着 —— 与上限截断的方向正好相反。
   * @param {string} sessionId - 所属会话。
   * @param {any} session - 实时会话。
   * @param {number} turn - 起算轮次。
   * @returns {Promise<number>} 被隐藏的最后一个轮次。
   */
  const lastHiddenTurn = async (sessionId, session, turn) => {
    const state = stateFor(sessionId);
    let latest = Math.max(turn, state.turn);
    // 日志里出现过的最大轮次：它不是"快照存在"，而是"这一轮真的跑过"。
    try {
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
      for (const event of Array.isArray(events) ? events : []) {
        const value = event?.data?.turn;
        if (isPositiveTurn(value) && value > latest) latest = value;
      }
    } catch {
      // 日志不可读时退回已知的轮次。
    }
    // 已固定的快照是对话推进到哪里的持久记录；会话重新打开后
    // `state.turn` 是 0，这份记录是唯一还剩的线索。
    for (const pinned of await snapshotTurns(sessionId).catch(() => [])) {
      if (pinned > latest) latest = pinned;
    }
    return Math.min(latest, turn + MAX_HIDDEN_TURNS - 1);
  };

  /**
   * 把对话本身滚回，而不只是文件。日志是
   * 仅追加的，所以这里追加一次空的 `user/message` 替换，
   * 它会遮蔽从 `turn` 开始到表层末尾的每个表层节点：
   * 模型不再看到那一轮及其之后的任何内容，而
   * 记录仍保留其持久来源材料。在没有打开轮次时，只有 `user/message` 可以
   * 替换一段表层，而回退正是在这种状态下运行；
   * 它的空内容不携带任何文本，provider 适配器会丢掉
   * 空节点。该替换的
   * 消息来源为浏览器半边携带被隐藏的轮次范围。
   * @see CONVERSATION_EVENT_TYPE
   * @param {string} sessionId - 所属会话。
   * @param {number} turn - 要隐藏的第一个轮次。
   * @returns {Promise<object>} 发生了什么，供报告使用。
   */
  const revertConversation = async (sessionId, turn) => {
    const session = ctx.get('sessions')?.get(sessionId);
    if (session === undefined || typeof session.append !== 'function') return { kind: 'unavailable' };
    const state = stateFor(sessionId);
    // 实时事件与日志取或：前者在插件晚加载时是空的，后者才是权威。
    if (state.running || logHasOpenTurn(session)) return { kind: 'busy' };
    const nodes = Array.isArray(session.surface?.nodes) ? [...session.surface.nodes] : [];
    if (nodes.length === 0) return { kind: 'empty' };
    // 表层的尾部是本插件自己更早的检查点，它
    // 已经移除了这一轮：第二次替换只会再遮蔽它一次。
    if (coversTurn(eventAtSeq(session, nodes[nodes.length - 1]), turn)) return { kind: 'already' };
    const boundary = turnStartSeq(sessionId, session, turn);
    if (boundary === undefined) return { kind: 'unknown' };
    let startIndex = nodes.findIndex((seq) => seq >= boundary);
    // 边界处及其之后没有幸存的表层节点：更早的一次回退
    // 已经遮蔽了这一轮。
    if (startIndex === -1) return { kind: 'already' };
    // 只有当节点 0 确实承载系统提示词时才保护它：
    // 该格式只允许对那个节点做 `system/message` 替换，而一轮自己的
    // 内容从不需要它。任何其他节点 0 都属于这一轮（其 seq
    // 在边界处或之后），必须和其余节点一起被遮蔽。
    if (startIndex === 0 && eventAtSeq(session, nodes[0])?.type === 'system/message') {
      // 对节点 0 的替换本身必须是对那个节点的 `system/message`，
      // 那样什么也隐藏不了：没有别的节点时，
      // 表层上已经没有该轮的内容可供遮蔽。
      if (nodes.length === 1) return { kind: 'already' };
      startIndex = 1;
    }
    const shadowed = nodes.slice(startIndex);
    // 浏览器半边需要最后一个被隐藏的轮次来隐藏同样的记录行；
    // 它取自对话实际推进到的位置，而不是"哪一轮有快照"。
    const to = await lastHiddenTurn(sessionId, session, turn);
    try {
      session.append(
        CONVERSATION_EVENT_TYPE,
        {
          // 用户消息本身就是消息体：id、role、content 和 source 位于
          // 顶层，而不是 `message` 之下。
          id: `revert-files-${refPart(sessionId)}-${turn}-${Date.now()}`,
          role: 'user',
          content: [],
          source: { kind: CONVERSATION_SOURCE_KIND, from: turn, to },
        },
        {
          surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed[shadowed.length - 1] },
          // 每个被遮蔽的节点都必须被引用；边界节点说明了原因。
          sourceEventSeqs: [...new Set([...shadowed, boundary])].sort((left, right) => left - right),
        },
      );
    } catch (error) {
      return { kind: 'failed', reason: errorReason(error) };
    }
    return { kind: 'reverted', from: turn, to };
  };

  /** 回退中对话那部分的一行报告（如果有的话）。 */
  const reportConversation = (conversation) => {
    switch (conversation?.kind) {
      case 'reverted':
        return `已撤回对话内容：第 ${conversation.from}–${conversation.to} 轮的对话已从模型历史中移除，聊天里的这些消息也已隐藏（日志只追加，这一步无法撤销）。`;
      case 'already':
        return '对话内容此前已经撤回。';
      case 'unknown':
        return '无法在对话中定位这一轮，本次只恢复了文件。';
      case 'busy':
        return '会话正在运行，本次只恢复了文件。';
      case 'failed':
        return `对话内容未能撤回：${conversation.reason}`;
      default:
        return undefined;
    }
  };


  return { revertConversation, reportConversation };
}
