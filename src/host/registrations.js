/**
 * 对外暴露层：`revert_files` 工具与 `/revert`、`/delete-session` 两条命令。
 *
 * 这一层只做「注册」：把宿主服务（`ctx.tools` / `ctx.commands`）与已经装配好的
 * 处理器接上，不包含快照/恢复/删除的实现。注册所需的处理器通过参数注入，
 * 因此本模块不 import index.js，保持单向依赖。
 */
import { countArgument, tokenize } from './parse.js';
import { isPositiveTurn, isRecord } from './util.js';
import { deletionRefused, describeRemoval } from './deletion.js';

const TOOL_NAME = 'revert_files';
const COMMAND_NAME = 'revert';
const DELETE_COMMAND_NAME = 'delete-session';

/**
 * 解析一行 `/revert`。不可用的参数是错误，绝不静默
 * 回落：回退对对话是破坏性且不可恢复的，
 * 所以 `--turn abc` 绝不能悄悄回退当前轮次。
 * @param {unknown} line - 原始命令输入。
 * @returns {{list: boolean, plan: boolean, gc: boolean, prune: boolean, keep?: number, turn?: number, seq?: number, index?: number, undo?: number, error?: string}} 请求。
 */
const parseCommandLine = (line) => {
  const request = {
    list: false,
    plan: false,
    gc: false,
    prune: false,
    keep: undefined,
    turn: undefined,
    seq: undefined,
    index: undefined,
    undo: undefined,
    error: undefined,
  };
  const tokens = tokenize(line);
  for (let position = 0; position < tokens.length; position += 1) {
    const token = tokens[position];
    const value = tokens[position + 1];
    if (token === '--list') request.list = true;
    // `--dry-run` 是 `--plan` 的别名：两者都只预览，不执行、不改动任何东西。
    else if (token === '--plan' || token === '--dry-run') request.plan = true;
    else if (token === '--gc') request.gc = true;
    else if (token === '--prune') request.prune = true;
    else if (token === '--keep') {
      const parsed = countArgument(value);
      if (parsed === undefined || parsed === 0) {
        // 0 会把每一轮都删掉，包括正在进行的那一轮 —— 那不是回收，
        // 那是把回退功能关掉。
        request.error = '--keep 需要一个大于 0 的整数。';
        return request;
      }
      request.keep = parsed;
      position += 1;
    } else if (token === '--undo') {
      const parsed = countArgument(value);
      // 反悔令牌是毫秒时间戳（> 0），`--undo 0` 永远不会命中任何反悔点。
      // 和 `--turn 0` 一样直接拒绝，别让一个无意义的令牌走到"不存在或
      // 已被清理"那条更令人困惑的报错上。
      if (parsed === undefined || parsed === 0) {
        request.error = '--undo 需要一个大于 0 的反悔点令牌。';
        return request;
      }
      request.undo = parsed;
      position += 1;
    } else if (token === '--turn' || token === '--seq' || token === '--index') {
      const parsed = countArgument(value);
      if (parsed === undefined) {
        request.error = `${token} 需要一个非负整数。`;
        return request;
      }
      if (token === '--turn' && parsed === 0) {
        request.error = '--turn 需要一个大于 0 的轮次。';
        return request;
      }
      request[token.slice(2)] = parsed;
      position += 1;
    } else {
      request.error = `未知参数 ${token}。`;
      return request;
    }
  }
  // 下面每一条都是“接受却会静默丢掉某个参数”的组合：回退不可逆，用户敲出
  // 两个互相排斥的目标时，宁可报错让他改，也不能悄悄挑一个执行。
  if ((request.seq === undefined) !== (request.index === undefined)) {
    request.error = '--seq 与 --index 必须同时给出。';
    return request;
  }
  if (request.turn !== undefined && request.seq !== undefined) {
    request.error = '--turn 与 --seq/--index 不能同时给出：整轮回退和单文件回退是两件事，请只选一个。';
    return request;
  }
  if (request.undo !== undefined && (request.turn !== undefined || request.seq !== undefined)) {
    request.error = '--undo 不能与 --turn 或 --seq 一起使用。';
    return request;
  }
  if (request.list && (request.plan || request.turn !== undefined || request.seq !== undefined || request.undo !== undefined)) {
    request.error = '--list 不能与 --plan、--turn、--seq/--index 或 --undo 一起使用。';
    return request;
  }
  if ((request.gc || request.prune || request.keep !== undefined) && (request.turn !== undefined || request.seq !== undefined || request.undo !== undefined || request.list)) {
    request.error = '--gc 不能与 --turn、--seq、--undo、--list 一起使用。';
    return request;
  }
  if (!request.gc && (request.prune || request.keep !== undefined)) {
    request.error = '--prune 与 --keep 只对 --gc 有意义。';
    return request;
  }
  if (request.gc && request.plan && request.prune) {
    // 预览从不执行回收，`--prune` 在预览里永远不会运行；与其收下再忽略，
    // 不如明说它只在真正执行 `--gc` 时生效。
    request.error = '--prune 只在执行 --gc 时生效，不能与 --plan/--dry-run 一起使用。';
    return request;
  }
  return request;
};

/**
 * 注册 `revert_files` 工具，并把它的 `revert` 放进审批流水线。
 * @param {any} ctx - 插件上下文。
 * @param {{executeRequest: Function}} deps - 请求分发器。
 * @returns {void}
 */
export function registerRevertTool(ctx, { executeRequest }) {
  /**
   * 整轮回退对之后的一切改动都是破坏性的，所以把它暴露给模型的
   * 这个工具被置于随附的审批流水线之后：
   * `ask` 决策由工具层经 `ctx.approval` 路由，
   * 当组合中没有应答者时它会失败关闭，并把拒绝变成
   * 一次普通的工具拒绝。`list` 和 `plan` 不改变任何东西，直接通过，
   * 其他所有工具也一样。
   * @param {unknown} exec - 准备好的工具执行。
   * @param {() => any} next - 执行前链的其余部分。
   * @returns {Promise<any>|any} 本插件贡献的决策。
   */
  const gateRevertTool = (exec, next) => {
    const toolName = isRecord(exec) ? exec.name : undefined;
    const request = isRecord(exec) && isRecord(exec.arguments) ? exec.arguments : {};
    if (toolName !== TOOL_NAME || request.action !== 'revert') return typeof next === 'function' ? next() : { kind: 'allow' };
    const turn = isPositiveTurn(request.turn) ? request.turn : undefined;
    // 一个拼错的轮次会被 `execute` 直接拒绝、什么也不改；先弹一次
    // 审批只会让用户习惯于不看内容就点同意。
    if (request.turn !== undefined && turn === undefined) return typeof next === 'function' ? next() : { kind: 'allow' };
    return {
      kind: 'ask',
      reason:
        turn === undefined
          ? '撤回整个工作区与对话（基于 Git 快照，会覆盖最新一轮之后的改动）'
          : `撤回整个工作区与对话（第 ${turn} 轮，基于 Git 快照，会覆盖该轮之后的改动）`,
    };
  };

  ctx.on('tools/pre-execute', gateRevertTool);

  ctx.tools.register({
    name: TOOL_NAME,
    description:
      'Restore the worktree and the conversation to the state they held before one Agent turn, from Git snapshots this plugin takes at the start of every turn. ' +
      'A whole-turn revert also rolls the conversation back: that turn and everything after it stop reaching the model and are hidden in the transcript. ' +
      'Call it with action "list" to see which turns have snapshots and what differs, or action "plan" to see exactly which files one revert would restore, then action "revert" with a turn number. ' +
      'The whole worktree is restored: files the turn modified or deleted come back, and files the turn created are removed. ' +
      'Gitignored paths are outside the snapshot, and a revert normally leaves them alone — except when a tracked file was replaced by a directory of the same name: restoring the file means clearing that directory, which deletes the ignored content inside it irrecoverably. The plan reports those paths so the user can see them first. ' +
      'Reverting is destructive to every later change, so revert only the turns the user asked to undo; ' +
      'action "revert" asks the user for approval first, and the denial is an ordinary tool error.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'plan', 'revert'],
          description: 'list reports the snapshot per turn; plan previews the files one revert would restore; revert restores them.',
        },
        turn: {
          type: 'integer',
          description: 'Agent turn whose pre-turn state to restore; omit to use the latest turn the Session reached.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: isRecord(value) && typeof value.text === 'string' ? value.text : '' }],
    },
    async execute(args, exec) {
      const sessionId = exec.agent?.id;
      if (sessionId === undefined) return { text: '这次调用不属于任何会话。' };
      const input = isRecord(args) ? args : {};
      if (input.action !== 'list' && input.action !== 'plan' && input.action !== 'revert') {
        return { text: 'action 只能是 "list"、"plan" 或 "revert"。' };
      }
      // 命令通道对 `--turn 0`/`--turn abc` 直接报错，工具通道必须
      // 同样严格：一个拼错的轮次会被当成"当前轮"，而回退不可撤销。
      if (input.turn !== undefined && !isPositiveTurn(input.turn)) {
        return { text: 'turn 必须是大于 0 的整数；省略它才会使用最新的一轮。' };
      }
      const turn = input.turn;
      const outcome = await executeRequest(sessionId, {
        list: input.action === 'list',
        plan: input.action === 'plan',
        turn,
      });
      return { text: outcome.text };
    },
  });
}

/**
 * 注册 `/revert` 与 `/delete-session` 两条命令。
 * @param {any} ctx - 插件上下文。
 * @param {{executeRequest: Function, inspectDeletion: Function, describeDeletion: Function, removeSession: Function, parseDeleteLine: Function}} deps - 处理器。
 * @returns {void}
 */
export function registerCommands(ctx, { executeRequest, inspectDeletion, describeDeletion, removeSession, parseDeleteLine }) {
  ctx.commands.register({
    name: COMMAND_NAME,
    description: '把工作区和对话恢复到某一轮对话开始前的状态（基于 Git 快照）',
    input: { hint: '[--list] [--plan|--dry-run] [--turn N] [--seq N --index N] [--undo N] [--gc [--keep N] [--prune] [--plan|--dry-run]]' },
    async handler(invocation) {
      const sessionId = invocation.agent?.id;
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { kind: 'error', text: '无法确定所属会话。' };
      }
      const request = parseCommandLine(invocation.rawInput);
      if (request.error !== undefined) {
        return {
          kind: 'error',
          text: `${request.error}\n用法：/revert [--list] [--plan|--dry-run] [--turn N] [--seq N --index N] [--undo N] [--gc [--keep N] [--prune] [--plan|--dry-run]]`,
        };
      }
      const outcome = await executeRequest(sessionId, request);
      return { kind: outcome.kind === 'error' ? 'error' : 'success', text: outcome.text };
    },
  });

  ctx.commands.register({
    name: DELETE_COMMAND_NAME,
    description: '永久删除一个会话：它的落盘日志、投影缓存，以及工作区注册表里的归档、置顶与成员记录（不可恢复）；--force 会先把仍驻留在本次运行中的会话卸载掉',
    input: { hint: '--id <sessionId> [--plan] [--force]' },
    async handler(invocation) {
      const carrierId = invocation.agent?.id;
      const request = parseDeleteLine(invocation.rawInput);
      if (request.error !== undefined) {
        return {
          kind: 'error',
          text: `${request.error}\n用法：/delete-session --id <sessionId> [--plan] [--force]`,
        };
      }
      if (request.sessionId === carrierId) {
        return { kind: 'error', text: '这条命令正运行在该会话里，无法删除它自己：请先切换到另一个会话。' };
      }
      try {
        const inspection = await inspectDeletion(request.sessionId);
        // 当删除不能运行时，预览会以 `error` 作答，这样
        // 浏览器半边可以在用户确认之前就拒绝。要求了 `--force`
        // 的预览说明卸载之后会做什么，因此它是可确认的。
        if (request.plan) {
          const blocked = deletionRefused(inspection, request.force === true);
          return { kind: blocked ? 'error' : 'success', text: describeDeletion(inspection, { force: request.force === true }) };
        }
        const removal = await removeSession(request.sessionId, {
          force: request.force === true,
          policySession: carrierId,
        });
        const lines = describeRemoval(removal);
        return { kind: 'success', text: lines.join('\n') };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { kind: 'error', text: `删除会话失败：${reason}` };
      }
    },
  });
}
