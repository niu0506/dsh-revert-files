/**
 * 客户端侧的检查，用 `node test/client.test.mjs` 运行。
 *
 * 浏览器侧依赖它并不拥有的随包标记——消息行上带哈希后缀的 `_actions`
 * 操作条、`data-chat-turn` 行属性，以及
 * `data-conversation-session` Conversation 根节点。一个最小的
 * DOM 与 React 桩代替随包的 Chat，好让这些假设在这里
 * 大声失败，而不是在浏览器里悄无声息地失败：
 *
 * - 撤回控件经 portal/传送门进入该行的操作条，排在已有
 *   控件之后；没有操作条时则回退到气泡上方的座位；
 * - 一次点击会向 Host 请求一份计划并打开确认卡片，且只有
 *   卡片的确认控件才会执行撤回；
 * - 已回滚的轮次只会在该会话的 Conversation 内被隐藏，
 *   前提是其日志携带 Host 的回滚检查点。
 */
import fs from 'node:fs';

import { check, report } from './harness.mjs';

// --- 最小 DOM -----------------------------------------------------------
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.className = '';
    this.attributes = {};
    this.textContent = '';
    // 没有 `style`：`client.js` 从不在任何节点上写 `.style`（隐藏靠注入
    // 样式表，不靠内联样式），留一个空对象只会让桩看起来比契约宽。
  }
  appendChild(node) {
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  remove() {
    if (this.parentElement === null) return;
    const list = this.parentElement.children;
    list.splice(list.indexOf(this), 1);
    this.parentElement = null;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  hasAttribute(name) {
    return name in this.attributes;
  }
  closest(selector) {
    const name = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    let node = this;
    while (node !== null) {
      if (name !== undefined && node.hasAttribute(name)) return node;
      node = node.parentElement;
    }
    return null;
  }
  querySelector(selector) {
    const name = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    const walk = (node) => {
      for (const child of node.children) {
        if (name !== undefined && child.hasAttribute(name)) return child;
        const found = walk(child);
        if (found !== null) return found;
      }
      return null;
    };
    return walk(this);
  }
}

const created = [];
const observerCallbacks = [];
const roots = [];
const document = {
  head: { appendChild: (node) => created.push(node) },
  querySelector: (selector) => {
    const match = /data-plugin-css="([^"]+)"/.exec(selector);
    if (match === null) return null;
    return created.find((node) => node.dataset.pluginCss === match[1]) ?? null;
  },
  createElement: (tag) => {
    const element = new El(tag);
    element.ownerDocument = document;
    return element;
  },
  querySelectorAll: () => roots,
  body: new El('body'),
};

// --- 最小 React ---------------------------------------------------------
const Fragment = Symbol('fragment');
const frames = new Map();
const pendingEffects = [];
/** 已挂载的 effect 的清理函数；下一次 `mount` 会把它们跑掉。 */
const effectCleanups = [];
let current = null;
let tree = null;
let scheduled = false;
const container = new El('div');
container.setAttribute('data-chat-flow-kind', 'user');

const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat() } });
/** 最近一次渲染过程创建的元素，用于按过程断言。 */
let passNodes = [];

function renderChild(child, parent) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    for (const item of child) renderChild(item, parent);
    return;
  }
  if (typeof child === 'string' || typeof child === 'number') {
    parent.textContent += String(child);
    return;
  }
  if (child.portal !== undefined) {
    renderChild(child.portal, child.container);
    return;
  }
  const { type, props } = child;
  if (typeof type === 'function') {
    const owner = current;
    const frame = frames.get(type) ?? { hooks: [], index: 0 };
    frame.index = 0;
    frames.set(type, frame);
    current = frame;
    const out = type(props);
    current = owner;
    renderChild(out, parent);
    return;
  }
  if (type === Fragment) {
    renderChild(props.children, parent);
    return;
  }
  const node = document.createElement(type);
  node.__props = props;
  passNodes.push(node);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (key === 'children' || key === 'ref') continue;
    if (key === 'className') node.className = value;
    else if (typeof value === 'string') node.setAttribute(key, value);
  }
  parent.appendChild(node);
  if (props?.ref !== undefined && props?.ref !== null) props.ref.current = node;
  renderChild(props?.children, node);
}

const schedule = () => {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    render();
  });
};
/**
 * 一次渲染。
 *
 * 与 `mount` 的区别在于它**不**运行 effect 的清理函数：React 的
 * 重新渲染不会卸载组件，只有真正的卸载才会。清理函数在这里被收集起来，
 * 交给下一次 `mount` 执行 —— 这样"卸载后再挂载"（StrictMode 的双挂载、
 * 测试里的重新挂载）才会真的走到清理路径上。
 */
const render = () => {
  passNodes = [];
  current = null;
  renderChild(tree, container);
  const effects = pendingEffects.splice(0, pendingEffects.length);
  for (const effect of effects) {
    const cleanup = effect();
    if (typeof cleanup === 'function') effectCleanups.push(cleanup);
  }
};
/** 卸载当前这棵树：React 会在这里跑一遍 effect 的清理函数。 */
const unmount = () => {
  for (const cleanup of effectCleanups.splice(0, effectCleanups.length)) {
    try {
      cleanup();
    } catch {
      // 清理失败不该挡住下一次挂载。
    }
  }
};
const mount = () => {
  unmount();
  render();
};
/**
 * React StrictMode 的双挂载：组件被卸载后立刻重新挂载，**组件实例与
 * 它的 ref 都是同一个**，而 effect 会再跑一遍。
 *
 * 这一条是"重新挂载后控件还能用"的唯一真实考验：上一次挂载的清理
 * 函数把"已挂载"标志置成了 false，只有第二次 effect 运行才能把它置回
 * true —— 否则之后每一次状态更新都成了空操作。
 */
const strictRemount = () => {
  unmount();
  render();
  const effects = [];
  for (const frame of frames.values()) {
    for (const hook of frame.hooks) {
      if (hook !== undefined && typeof hook.effect === 'function') effects.push(hook.effect);
    }
  }
  for (const effect of effects) {
    const cleanup = effect();
    if (typeof cleanup === 'function') effectCleanups.push(cleanup);
  }
};

const React = {
  createElement,
  Fragment,
  useRef: (initial) => {
    const frame = current;
    const index = frame.index++;
    frame.hooks[index] ??= { current: initial };
    return frame.hooks[index];
  },
  useState: (initial) => {
    const frame = current;
    const index = frame.index++;
    if (!(index in frame.hooks)) frame.hooks[index] = typeof initial === 'function' ? initial() : initial;
    const set = (value) => {
      const next = typeof value === 'function' ? value(frame.hooks[index]) : value;
      if (next === frame.hooks[index]) return;
      frame.hooks[index] = next;
      schedule();
    };
    return [frame.hooks[index], set];
  },
  useCallback: (callback) => {
    current.index += 1;
    return callback;
  },
  useMemo: (factory, deps) => {
    const frame = current;
    const index = frame.index++;
    const previous = frame.hooks[index];
    const changed = previous === undefined || deps === undefined || deps.some((dep, at) => dep !== previous.deps[at]);
    frame.hooks[index] = { deps: deps ?? [], value: changed ? factory() : previous.value };
    return frame.hooks[index].value;
  },
  useEffect: (effect, deps) => {
    const frame = current;
    const index = frame.index++;
    const previous = frame.hooks[index];
    const changed = previous === undefined || deps === undefined || deps.some((dep, at) => dep !== previous.deps[at]);
    frame.hooks[index] = { deps: deps ?? [], effect };
    if (changed) pendingEffects.push(effect);
  },
  useLayoutEffect: (effect, deps) => {
    const frame = current;
    const index = frame.index++;
    const previous = frame.hooks[index];
    const changed = previous === undefined || deps === undefined || deps.some((dep, at) => dep !== previous.deps[at]);
    frame.hooks[index] = { deps: deps ?? [], effect };
    if (changed) pendingEffects.push(effect);
  },
};

const portals = [];
const reactDom = {
  createPortal: (node, target) => {
    portals.push({ node, target });
    return { portal: node, container: target };
  },
};

// --- 加载客户端侧 --------------------------------------------------
const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
let plugin;
new Function('window', 'document', 'MutationObserver', 'Element', source)(
  {
    __ModuleLoader__: {
      load: ({ factory }) =>
        (plugin = factory((id) => {
          if (id === 'react') return React;
          if (id === 'react-dom') return reactDom;
          throw new Error(`unexpected require: ${id}`);
        })),
    },
  },
  document,
  class {
    constructor(callback) {
      observerCallbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  },
  El,
);

const sessionId = 'session-1';
const entries = [];
const journalListeners = new Set();
let boundSession;
/**
 * 真实的客户端会话形状：`eventSource` 是随包 Chat（因而也是本插件）
 * 订阅并读取的快照 store，而
 * `events` 只是会重连的远程日志流，它既不暴露
 * `getSnapshot` 也不暴露 `subscribe`。下面的诱饵有意保持无 store：
 * 一旦回退成读取 `events`，就会得到空窗口并
 * 在这里失败，而不是在浏览器里悄无声息地什么都不隐藏。
 */
const remoteJournalStream = { open: () => {}, restart: () => {}, dispose: () => {} };
const eventSource = () => ({
  getSnapshot: () => ({ entries }),
  subscribe: (listener) => {
    journalListeners.add(listener);
    return () => journalListeners.delete(listener);
  },
});
const fakeSession = { eventSource: eventSource(), events: remoteJournalStream };
const commands = [];
let lifecycleSeq = 0;
const commandSession = {
  eventSource: eventSource(),
  events: remoteJournalStream,
  command: (line) => {
    commands.push(line);
    // Host 会在该调用落定之前持久记录两行生命周期日志。
    const commandId = `cmd-${commands.length}`;
    entries.push({
      event: {
        type: 'command/run',
        seq: (lifecycleSeq += 1),
        data: { commandId, name: 'revert', args: line.replace(/^\/revert\s*/, '') },
      },
    });
    entries.push({
      event: {
        type: 'command/done',
        seq: (lifecycleSeq += 1),
        data: {
          commandId,
          kind: 'success',
          text: line.includes('--plan') ? 'PLAN: revert this turn?' : 'RESTORED turn 4',
        },
      },
    });
    publish();
    return Promise.resolve({ ok: true, value: { matched: true } });
  },
};
const remount = () => {
  for (const callback of observerCallbacks) callback([{ type: 'childList', addedNodes: [new El('div')] }]);
};
const publish = () => {
  for (const listener of journalListeners) listener();
};

let turnComponent;
let overlayComponent;
let fileActionComponent;
/** Client 注册给本插件命名空间的区域设置字典。 */
let registeredDictionaries;
let menuRegistration;
/** Client 为某条 Host 命令自己的 Chat 行所注册的条目。 */
let commandRowEntry;
/** 删除流程可能选作命令承载的那些会话，以及它们的行。 */
const carrierId = 'session-2';
/** 「创建 Git 仓库」入口的注册信息。 */
let initDockEntry;
/** 假宿主回答 repoStatus 时给出的仓库状态。 */
let initState = 'not-git';
/** 非 undefined 时 initRepo 以这个原因失败。 */
let initError;
let snapshotIds = [sessionId, carrierId];
/** 覆盖特定行的列表元数据（`origin`/`blank` 等），用来断言承载者选择。 */
let listRows = {};
let refreshes = 0;
/** Client 依次请求绑定的每一个会话 id。 */
const askedFor = [];
/** 假宿主：与真实宿主同一套措辞规则。 */
const fakeHost = {
  async call(channel, endpoint, payload) {
    remoteCalls.push({ channel, endpoint, args: payload?.args });
    if (channel !== '/api') return { ok: false, error: { code: 'unknown-channel', message: 'unknown channel' } };
    if (endpoint === 'revertFiles/inspect') {
      if (deleteInspectError !== undefined) {
        return { ok: false, error: { code: 'revertFiles/deletion-failed', message: deleteInspectError } };
      }
      const forced = payload?.args?.options?.force === true;
      const refused = deleteResident && !forced;
      return {
        ok: true,
        value: {
          refused,
          text: refused
            ? 'PLAN: remove session-1? 该会话仍在本次 DSH 运行中驻留'
            : forced && deleteResident
              ? 'PLAN: evict and remove session-1?'
              : 'PLAN: remove session-1?',
        },
      };
    }
    if (endpoint === 'revertFiles/remove') {
      if (deleteRemoveError !== undefined) {
        return { ok: false, error: { code: 'revertFiles/deletion-failed', message: deleteRemoveError } };
      }
      return { ok: true, value: { text: 'DELETED session-1' } };
    }
    if (endpoint === 'revertFiles/repoStatus') {
      return { ok: true, value: { state: initState, cwd: '/tmp/workspace', ...(initState === 'git' ? { root: '/tmp/workspace' } : {}) } };
    }
    if (endpoint === 'revertFiles/initRepo') {
      if (initError !== undefined) return { ok: true, value: { ok: false, error: initError } };
      initState = 'git';
      return { ok: true, value: { ok: true, already: false, cwd: '/tmp/workspace', root: '/tmp/workspace', text: '已创建 Git 仓库：/tmp/workspace' } };
    }
    return { ok: false, error: { code: 'gateway/invocation-unavailable', message: 'no such endpoint' } };
  },
};

plugin.apply({
  sessions: {
    binding: (id) => {
      askedFor.push(id);
      // 只有仍在列表里的行才可能有绑定：撤掉的行不能再兜底当选。
      if (!snapshotIds.includes(id)) return undefined;
      if (id === sessionId && boundSession !== undefined) return { session: boundSession };
      return undefined;
    },
    list: {
      getSnapshot: () => ({
        ids: snapshotIds,
        byId: {
          [carrierId]: { retainedBy: { mainView: 1 }, ...(listRows[carrierId] ?? {}) },
          ...Object.fromEntries(
            snapshotIds
              .filter((id) => id !== carrierId && listRows[id] !== undefined)
              .map((id) => [id, listRows[id]]),
          ),
        },
      }),
    },
    refresh: () => {
      refreshes += 1;
      return Promise.resolve();
    },
  },
  connection: { rpc: fakeHost },
  effect: (run) => run(),
  locale: {
    register: (_ns, dicts) => {
      registeredDictionaries = dicts;
      return () => {};
    },
    bind: () => (key) => key,
  },
  contextMenus: {
    register: (input) => {
      menuRegistration = input;
      return () => {};
    },
  },
  slots: {
    inject: (_name, run) => run(),
    register: (seat, component) => {
      if (seat.name === 'conversation.chat.user.before') turnComponent = component;
      if (seat.name === 'shell.overlay') overlayComponent = component;
      if (seat.name === 'conversation.chat.commandview') commandRowEntry = { seat, component };
      if (seat.name === 'deliverables.review.file.actions') fileActionComponent = component;
      if (seat.name === 'conversation.input.dock') initDockEntry = { seat, component };
      return () => {};
    },
  },
});

// --- 一个随包形状的用户行 -------------------------------------------
const chat = {
  nodes: {
    values: () => [{ kind: 'user', data: { source: { rpcId: 'r1' } }, location: { kind: 'turn', turn: { turn: 4 } } }],
  },
};
const rowProps = {
  kind: 'user',
  source: { rpcId: 'r1' },
  sessionId: 'session-1',
  useChat: (select) => select(chat),
  t: (key) => key,
};
const Row = () =>
  createElement(
    'div',
    { className: 'AkCqbG_userRow' },
    createElement(turnComponent, rowProps),
    createElement('div', { className: 'ZITbJG_actions AkCqbG_actions' }, createElement('button')),
  );

tree = createElement(Row);
mount();
await new Promise((resolve) => setTimeout(resolve, 0));

const row = container.children[0];
const strip = row.children.find((child) => String(child.className).includes('_actions'));
const seat = strip === undefined ? null : strip.querySelector('[data-revert-files-seat]');

check('the action strip is found from the seat', strip !== undefined);
check('the seat lands in the action strip', seat !== null);
check('the seat follows the copy control', seat !== null && strip.children.indexOf(seat) === strip.children.length - 1);
check('the last pass renders no fallback', passNodes.every((node) => node.className !== 'dshrvturn'));
check('the hidden seat takes no layout', row.children.some((child) => child.className === 'dshrvanchor'));

const portal = portals.find((entry) => entry.target === seat);
check('the control is portalled into the seat', portal !== undefined);
// 断言落在**渲染出来的 DOM** 上，而不是 React 元素树上：控件的内部
// 结构（组件的拆分）不该被测试钉住，用户看到的东西才该被钉住。
const portalledButton = seat?.children?.find((child) => child.tagName === 'BUTTON');
check('the portalled control is a revert button', portalledButton !== undefined);
check('the control is labelled for the row it belongs to', portalledButton?.__props?.title === 'action.title');

boundSession = commandSession;
portal?.node?.props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
check('clicking asks for a plan instead of executing', commands.length === 1 && commands[0] === '/revert --turn 4 --plan', JSON.stringify(commands));

const card = document.body.querySelector('[role="dialog"]') ?? document.body.children.find((child) => child.className === 'dshrvoverlay')?.children.find((child) => child.className === 'dshrvcard');
check('the confirmation card opens', card !== undefined && card !== null);
const cardText = card === undefined || card === null ? '' : card.children.map((child) => child.textContent).join('|');
check('the card shows the Host plan', cardText.includes('PLAN: revert this turn?'), cardText);
const findClass = (node, className) => {
  if (String(node.className).includes(className)) return node;
  for (const child of node.children) {
    const found = findClass(child, className);
    if (found !== null) return found;
  }
  return null;
};
const confirmButton = card === undefined || card === null ? null : findClass(card, 'dshrvprimary');
check('the card offers a confirm control', confirmButton !== null);

confirmButton?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
check('confirming executes the revert', commands[1] === '/revert --turn 4', JSON.stringify(commands));
check('the card closes after confirming', passNodes.every((node) => node.className !== 'dshrvoverlay'));

// 取消后撤回不会被执行。
const sent = commands.length;
container.children.length = 0;
frames.clear();
tree = createElement(Row);
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
const again = container.children[0].children.find((child) => String(child.className).includes('_actions'));
again?.querySelector('[data-revert-files-seat]')?.children.find((child) => child.tagName === 'BUTTON')?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
const cancelButton = document.body.children.at(-1)?.children[0]?.children.at(-1)?.children.find((child) => String(child.className) === 'dshrvbtn');
cancelButton?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
check('cancelling sends nothing further', commands.length === sent + 1, JSON.stringify(commands));
check('cancelling closes the card', passNodes.every((node) => node.className !== 'dshrvoverlay'));

// 卸载再挂载（React StrictMode 的双挂载就是这个样子）之后，控件
// 仍然要能用：上一次挂载的清理函数把"已挂载"标志置成了 false，
// 如果新的一次挂载不把它置回 true，之后每一次状态更新都会变成
// 空操作，按钮永远停在「检查中…」。
const remountCommands = commands.length;
container.children.length = 0;
tree = createElement(Row);
strictRemount();
await new Promise((resolve) => setTimeout(resolve, 0));
const remountedButton = container.children[0]?.children
  .find((child) => String(child.className).includes('_actions'))
  ?.querySelector('[data-revert-files-seat]')
  ?.children.find((child) => child.tagName === 'BUTTON');
check('a remounted row still offers its control', remountedButton !== undefined);
remountedButton?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
const remountedCard = passNodes.find((node) => node.className === 'dshrvcard');
check('a remounted row still opens its card', remountedCard !== undefined);
check(
  'a remounted row still asks for a plan',
  commands.length === remountCommands + 1 && commands.at(-1) === '/revert --turn 4 --plan',
  JSON.stringify(commands.slice(remountCommands)),
);
passNodes.find((node) => node.className === 'dshrvbtn')?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));

// 缺少操作条的行保留气泡上方的回退座位。
// （这里原本有一个 `plain` 元素的声明，从未被读取 —— 行树由
// `PlainRow` 自己建，它的 `data-chat-flow-kind` 也在下面单独设。）
const PlainRow = () => createElement('div', { className: 'AkCqbG_userRow' }, createElement(turnComponent, rowProps));
tree = createElement(PlainRow);
container.children.length = 0;
frames.clear();
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
const plainRow = container.children[0];
check('a row without a strip keeps the fallback', plainRow.children.some((child) => child.className === 'dshrvturn'));

// --- 已回滚的轮次从转录中消失 ------------------------
const rules = () => {
  const tag = created.find((node) => node.dataset.pluginCss?.endsWith('/rolled-back-turns.css'));
  return tag === undefined ? '' : tag.textContent;
};
/** Host 检查点的形状：一次空的 `user/message` surface 替换。 */
const rollback = (from, to, kind = 'revert-files') => ({
  event: {
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 9 },
    data: { id: `${kind}-${from}`, role: 'user', content: [], source: { kind, from, to } },
  },
});
/** 旧版 Host 构建写成空 developer 消息的检查点。 */
const legacyRollback = (from, to, kind = 'revert-files') => ({
  event: {
    type: 'developer/message',
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 9 },
    data: { message: { id: `${kind}-${from}`, role: 'developer', content: [], source: { kind, from, to } } },
  },
});

roots.push({ getAttribute: () => sessionId });
boundSession = fakeSession;
remount();
check('no rules before any rollback survives', rules() === '', JSON.stringify(rules()));
// 这里原本有一条"日志从 eventSource 读，而不是远程流"的检查，但两个
// 合取项都是夹具自己的属性（诱饵字面量上没有 `getSnapshot`；桩的
// `getSnapshot` 回的就是 `entries`），`client.js` 怎么改都不会让它失败。
// 那条断言想守的东西 —— 回退成读 `events` 会让隐藏整体失效 —— 由
// 下面这条真正的行为断言覆盖：诱饵仍在会话对象上，若客户端读了它，
// 规则就会是空的。

entries.push(rollback(2, 2));
publish();
check('hides a rolled-back turn', rules().includes(`[data-conversation-session="${sessionId}"] [data-chat-turn="2"]`), rules());

entries.push({
  event: {
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 },
    data: { id: 'summary', role: 'user', content: [], source: { kind: 'compact-checkpoint' } },
  },
});
publish();
check('ignores another plugin\'s replacement checkpoint', !rules().includes('data-chat-turn="3"'), rules());

entries.push(rollback(4, 5));
publish();
check(
  'accumulates later rollbacks',
  ['2', '4', '5'].every((turn) => rules().includes(`data-chat-turn="${turn}"`)),
  rules(),
);
check(
  'rules stay scoped to their Session',
  rules().split('\n').every((line) => line.startsWith(`[data-conversation-session="${sessionId}"]`)),
  rules(),
);

entries.push(legacyRollback(6, 6));
publish();
check('still honors an older developer/message checkpoint', rules().includes('data-chat-turn="6"'), rules());

roots.pop();
remount();
check('rules clear once the Conversation unmounts', rules() === '', rules());

// --- 被 Host 拒绝的预览不提供任何可确认的内容 -------------------
// 一份回答为 `kind: 'error'` 的计划——该轮次没有快照、报告无法
// 定位某个文件——意味着同样的点击只会再次失败，而且
// 撤回不可撤销。卡片会展示 Host 自己的报告并去掉
// 那个破坏性控件，与删除卡片完全一致。
const refusedPlanSession = {
  eventSource: fakeSession.eventSource,
  events: remoteJournalStream,
  command: (line) => {
    commands.push(line);
    const commandId = `refused-${commands.length}`;
    entries.push({
      event: {
        type: 'command/run',
        seq: (lifecycleSeq += 1),
        data: { commandId, name: 'revert', args: line.replace(/^\/revert\s*/, '') },
      },
    });
    entries.push({
      event: {
        type: 'command/done',
        seq: (lifecycleSeq += 1),
        data: { commandId, kind: 'error', text: 'NO SNAPSHOT' },
      },
    });
    publish();
    return Promise.resolve({ ok: true, value: { matched: true } });
  },
};
boundSession = refusedPlanSession;
container.children.length = 0;
frames.clear();
tree = createElement(Row);
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
const beforeRefused = commands.length;
portals.at(-1)?.node?.props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
const refusedSent = commands.length;
const refusedPlanCard = passNodes.find((node) => node.className === 'dshrvcard');
const refusedPlanText =
  refusedPlanCard === undefined ? '' : refusedPlanCard.children.map((child) => child.textContent).join('|');
check('a refused preview shows the Host report', refusedPlanText.includes('NO SNAPSHOT'), refusedPlanText);
check(
  'a refused preview offers no confirm control',
  passNodes.every((node) => !String(node.className).includes('dshrvprimary')),
  JSON.stringify(passNodes.map((node) => node.className)),
);
check(
  'a refused preview sends the plan and nothing else',
  refusedSent === beforeRefused + 1 && commands.at(-1) === '/revert --turn 4 --plan',
  JSON.stringify(commands.slice(beforeRefused)),
);
findClass(refusedPlanCard ?? new El('div'), 'dshrvbtn')?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
check('closing a refused preview sends nothing', commands.length === refusedSent, JSON.stringify(commands));

// --- 被拒绝的执行绝不能读作成功 ------------------------------
// `session.command` 只报告是否被接纳，因此结果必须来自
// Host 的 `command/done` 行；否则一次拒绝会被标记为 "reverted"。
const failedExecuteSession = {
  eventSource: fakeSession.eventSource,
  events: remoteJournalStream,
  command: (line) => {
    commands.push(line);
    const commandId = `failed-${commands.length}`;
    const plan = line.includes('--plan');
    entries.push({
      event: {
        type: 'command/run',
        seq: (lifecycleSeq += 1),
        data: { commandId, name: 'revert', args: line.replace(/^\/revert\s*/, '') },
      },
    });
    entries.push({
      event: {
        type: 'command/done',
        seq: (lifecycleSeq += 1),
        data: plan ? { commandId, kind: 'success', text: 'PLAN: revert this turn?' } : { commandId, kind: 'error', text: 'REVERT REFUSED' },
      },
    });
    publish();
    return Promise.resolve({ ok: true, value: { matched: true } });
  },
};
boundSession = failedExecuteSession;
container.children.length = 0;
frames.clear();
tree = createElement(Row);
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
portals.at(-1)?.node?.props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
const failedConfirm = passNodes.find((node) => String(node.className).includes('dshrvprimary'));
check('a readable plan still offers a confirm control', failedConfirm !== undefined);
failedConfirm?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
const afterFailure = passNodes.find((node) => node.tagName === 'BUTTON' && node.className === 'dshrvact');
check(
  'a refused revert shows the Host report',
  afterFailure?.__props?.title === 'REVERT REFUSED',
  JSON.stringify(afterFailure?.__props?.title),
);
check(
  'a refused revert is labelled as failed',
  String(afterFailure?.__props?.children ?? '').includes('action.failed'),
  JSON.stringify(afterFailure?.__props?.children),
);

// --- 删除会话是 Host 操作，由浏览器直接调用宿主 -------
// 删除不再借任何会话承载命令：浏览器通过连接的 `/api` 通道直接调用
// 宿主的 `revertFiles/inspect` 与 `revertFiles/remove`。于是侧栏里只剩
// 一个会话时，它也能被删除 —— 没有承载会话，也就没有"必须有另一个
// 会话"的前提。该行菜单自己的条目会打开确认卡片；在确认控件运行之前
// 什么都不会被移除；驻留且可卸载的会话，卡片按"强制"重新索取一份
// 预览，于是用户看到的是"卸载再删"而不是一个只会失败的按钮。
/** 浏览器向宿主发出的每一次 Remote 调用。 */
const remoteCalls = [];
/** 让假宿主回答"这个会话仍驻留在本次运行中"。 */
let deleteResident = false;
/** 让假宿主在检查时以业务错误作答。 */
let deleteInspectError;
/** 让假宿主在删除时以业务错误作答。 */
let deleteRemoveError;
const Overlay = () => createElement(overlayComponent, { t: (key) => key });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const cardOf = () => passNodes.find((node) => node.className === 'dshrvcard');
const buttonOf = () => passNodes.find((node) => String(node.className).includes('dshrvprimary'));
/** 卡片自身的文案：标题和正文在其子节点上，而不是卡片节点上。 */
const cardTextOf = (card) => (card === undefined ? '' : card.children.map((child) => child.textContent).join('|'));
/** 假宿主收到的检查与删除调用，各自单独列出。 */
const inspectCalls = () => remoteCalls.filter((call) => call.endpoint === 'revertFiles/inspect');
const removeCalls = () => remoteCalls.filter((call) => call.endpoint === 'revertFiles/remove');

container.children.length = 0;
document.body.children.length = 0;
frames.clear();
askedFor.length = 0;
tree = createElement(Overlay);
mount();
await tick();

const actions = menuRegistration?.resolve({ sessionId, displayTitle: 'Rollback demo' }) ?? [];
check(
  'the Session row menu offers permanent deletion',
  actions.length === 1 && actions[0].id === 'delete' && actions[0].danger === true,
  JSON.stringify(actions.map((action) => action.id)),
);
check('the deletion entry is labelled for its locale', actions[0]?.label === 'menu.deleteSession', String(actions[0]?.label));
check('the deletion entry follows the shipped archive entry', menuRegistration?.order > 600, String(menuRegistration?.order));
check(
  'the deletion command renders no card of its own in Chat',
  commandRowEntry?.seat?.key === 'delete-session' &&
    commandRowEntry.component({ node: { name: 'delete-session', args: ` --id ${sessionId} --plan` } }) === null,
  JSON.stringify(commandRowEntry?.seat),
);

actions[0]?.run();
await tick();
check(
  'a deletion click asks the Host to inspect the Session first',
  inspectCalls().length === 1 && inspectCalls()[0]?.args?.sessionId === sessionId && inspectCalls()[0]?.args?.options?.force !== true,
  JSON.stringify(remoteCalls),
);
check(
  'the inspection reaches the Host directly, through no Session',
  !askedFor.includes(sessionId) && !askedFor.includes(carrierId),
  JSON.stringify(askedFor),
);
const deleteCard = cardOf();
check(
  'the confirmation card shows the Host inspection',
  cardTextOf(deleteCard).includes('PLAN: remove session-1?'),
  cardTextOf(deleteCard),
);
check('a deletable Session offers a confirm control', buttonOf() !== undefined);

buttonOf()?.__props?.onClick?.();
await tick();
check(
  'confirming executes the deletion once',
  removeCalls().length === 1 && removeCalls()[0]?.args?.sessionId === sessionId && removeCalls()[0]?.args?.options?.force !== true,
  JSON.stringify(remoteCalls),
);
check('the card closes once the Host removed the Session', cardOf() === undefined);
check('the Session baseline is re-pulled after a deletion', refreshes === 1, String(refreshes));

// 驻留会话：普通预览被拒绝，卡片按"强制"再问一次，于是用户看到的
// 是"卸载再删"而不是一个只会失败的按钮。
deleteResident = true;
remoteCalls.length = 0;
menuRegistration.resolve({ sessionId, displayTitle: 'Rollback demo' })[0].run();
await tick();
check(
  'a resident Session is re-inspected with force',
  inspectCalls().length === 2 && inspectCalls()[1]?.args?.options?.force === true,
  JSON.stringify(remoteCalls),
);
const forcedCard = cardOf();
check(
  'the forced card shows what the eviction will do',
  cardTextOf(forcedCard).includes('PLAN: evict and remove session-1?'),
  cardTextOf(forcedCard),
);
// 桩把 children 拍平成数组，所以标签文字要拼回来再比。区域设置桩
// 原样回 key，因此断言 key 本身就是断言"走了强制删除那条词条"，
// 而不是普通删除的 `delete.confirm`。
const forcedLabel = [buttonOf()?.__props?.children ?? []].flat().join('');
check(
  'the forced card labels its control as a force delete',
  forcedLabel === 'delete.forceConfirm',
  forcedLabel,
);
buttonOf()?.__props?.onClick?.();
await tick();
check(
  'confirming a forced deletion passes force',
  removeCalls().length === 1 && removeCalls()[0]?.args?.options?.force === true,
  JSON.stringify(remoteCalls),
);
check('the forced card closes once the Host removed the Session', cardOf() === undefined);
deleteResident = false;

// 宿主以业务错误拒绝检查（存储布局不符这类无法靠卸载解决的原因）时，
// 卡片先按"强制"再问一次，仍被拒绝就只展示宿主给出的原因。
deleteInspectError = '会话目录的命名与存储布局不符，拒绝删除。';
remoteCalls.length = 0;
menuRegistration.resolve({ sessionId, displayTitle: 'Rollback demo' })[0].run();
await tick();
await tick();
const refusedCard = cardOf();
check(
  'a refused inspection is shown in the card',
  cardTextOf(refusedCard).includes('会话目录的命名与存储布局不符'),
  cardTextOf(refusedCard),
);
check('a refused deletion offers no confirm control', refusedCard !== undefined && buttonOf() === undefined);
check(
  'a doubly refused deletion asks for force once and then stops',
  inspectCalls().length === 2 && removeCalls().length === 0,
  JSON.stringify(remoteCalls),
);
passNodes.find((node) => node.className === 'dshrvbtn')?.__props?.onClick?.();
await tick();
deleteInspectError = undefined;

// 列表里只剩目标自己：这是用户报告的场景。删除不依赖任何会话，
// 所以这一次必须照常走到确认卡片，而不是预先拒绝。
snapshotIds = [sessionId];
remoteCalls.length = 0;
menuRegistration.resolve({ sessionId, displayTitle: 'Rollback demo' })[0].run();
await tick();
const onlyCard = cardOf();
check(
  'the only Session in the sidebar can still be deleted',
  onlyCard !== undefined && cardTextOf(onlyCard).includes('PLAN: remove session-1?') && buttonOf() !== undefined,
  cardTextOf(onlyCard),
);
check(
  'deleting the only Session asks no other Session for anything',
  askedFor.length === 0 && inspectCalls().length === 1,
  JSON.stringify({ askedFor, remoteCalls }),
);
buttonOf()?.__props?.onClick?.();
await tick();
check('confirming removes the only Session', removeCalls().length === 1 && cardOf() === undefined, JSON.stringify(remoteCalls));
snapshotIds = [sessionId, carrierId];

// 宿主在删除时报错：卡片留下并展示原因，而不是假装成功。
deleteRemoveError = '没能把这个会话从本次运行中卸载，重启 DSH 后再删除。';
remoteCalls.length = 0;
menuRegistration.resolve({ sessionId, displayTitle: 'Rollback demo' })[0].run();
await tick();
buttonOf()?.__props?.onClick?.();
await tick();
const failedCard = cardOf();
check(
  'a failed removal keeps the card and names the reason',
  failedCard !== undefined && cardTextOf(failedCard).includes('没能把这个会话从本次运行中卸载'),
  cardTextOf(failedCard),
);
passNodes.find((node) => node.className === 'dshrvbtn')?.__props?.onClick?.();
await tick();
deleteRemoveError = undefined;

// 删除已经走 Remote 的 JSON 参数，不再拼命令行：任何非空字符串 id 都该
// 原样送到宿主，不能被旧命令通道留下的字符白名单挡在卡片之前。
const oddId = 'session odd/id';
remoteCalls.length = 0;
menuRegistration.resolve({ sessionId: oddId, displayTitle: 'Odd id' })[0].run();
await tick();
check(
  'a Session id with unusual characters still reaches the Host inspection',
  inspectCalls().length === 1 && inspectCalls()[0]?.args?.sessionId === oddId && cardOf() !== undefined,
  JSON.stringify(remoteCalls),
);
buttonOf()?.__props?.onClick?.();
await tick();
check(
  'confirming passes an unusual Session id through verbatim',
  removeCalls().length === 1 && removeCalls()[0]?.args?.sessionId === oddId,
  JSON.stringify(remoteCalls),
);

// --- 输入框上方的「创建 Git 仓库」入口 ---------------------------
// 入口通过 conversation.input.dock 注册，只在宿主报告工作目录还不是
// Git 仓库时渲染；点击后调用 Remote 的 initRepo，成功短暂停留后消失，
// 失败则保留按钮并展示原因。已经是仓库时什么都不渲染。
const initCalls = () => remoteCalls.filter((call) => call.endpoint === 'revertFiles/initRepo');
const statusCalls = () => remoteCalls.filter((call) => call.endpoint === 'revertFiles/repoStatus');
const initButtonOf = () => passNodes.find((node) => node.className === 'dshrvinitbtn');
const initDockOf = () => passNodes.find((node) => node.className === 'dshrvdock');
const initTextOf = () => passNodes.map((node) => node.textContent).join('|');
const mountInitDock = async () => {
  const Dock = () => createElement(initDockEntry.component, { sessionId, t: (key) => key });
  container.children.length = 0;
  frames.clear();
  tree = createElement(Dock);
  mount();
  await tick();
  await tick();
};

check(
  'the init-repo entry is registered above the composer',
  initDockEntry?.seat?.name === 'conversation.input.dock' &&
    initDockEntry.seat.id === 'revert-files.init-repo' &&
    typeof initDockEntry.seat.order === 'number' &&
    initDockEntry.seat.locale === '@local/revert-files',
  JSON.stringify(initDockEntry?.seat),
);

initState = 'not-git';
initError = undefined;
remoteCalls.length = 0;
await mountInitDock();
check(
  'a non-Git workspace asks the Host for its repository status',
  statusCalls().length === 1 && statusCalls()[0]?.args?.sessionId === sessionId,
  JSON.stringify(remoteCalls),
);
check(
  'a non-Git workspace shows the init entry with a create button',
  initDockOf() !== undefined && initButtonOf() !== undefined && initTextOf().includes('init.hint'),
  JSON.stringify({ dock: initDockOf() !== undefined, button: initButtonOf() !== undefined, text: initTextOf() }),
);
check(
  'the create button is labelled for its locale and not disabled',
  [initButtonOf()?.__props?.children ?? []].flat().join('') === 'init.create' && initButtonOf()?.__props?.disabled !== true,
  JSON.stringify(initButtonOf()?.__props),
);

initButtonOf()?.__props?.onClick?.();
await tick();
check(
  'clicking the button initializes the repository through the Host',
  initCalls().length === 1 && initCalls()[0]?.args?.sessionId === sessionId && initCalls()[0]?.channel === '/api',
  JSON.stringify(remoteCalls),
);
check(
  'a successful initialization reports the created repository and drops the button',
  initTextOf().includes('init.done') && initButtonOf() === undefined && initDockOf() !== undefined,
  JSON.stringify({ text: initTextOf(), button: initButtonOf() !== undefined }),
);

// 已经是 Git 仓库：入口完全不渲染，也不该多发一次 initRepo。
initState = 'git';
remoteCalls.length = 0;
await mountInitDock();
check(
  'an existing Git repository renders no init entry',
  statusCalls().length === 1 && initDockOf() === undefined && initButtonOf() === undefined && initCalls().length === 0,
  JSON.stringify({ remoteCalls, text: initTextOf() }),
);

// 宿主拒绝（例如只读模式）：展示原因、保留按钮供重试。
initState = 'not-git';
initError = '当前会话是只读模式，无法在工作目录里创建 Git 仓库；请切换到可写模式后重试。';
remoteCalls.length = 0;
await mountInitDock();
initButtonOf()?.__props?.onClick?.();
await tick();
check(
  'a refused initialization keeps the entry and shows the Host reason',
  initTextOf().includes('只读模式') && initButtonOf() !== undefined && initDockOf() !== undefined,
  JSON.stringify({ text: initTextOf(), button: initButtonOf() !== undefined }),
);
// 修好之后再点一次即可成功。
initError = undefined;
initButtonOf()?.__props?.onClick?.();
await tick();
check(
  'retrying after the cause is fixed succeeds',
  initCalls().length === 2 && initTextOf().includes('init.done') && initButtonOf() === undefined,
  JSON.stringify({ calls: initCalls().length, text: initTextOf() }),
);
initState = 'not-git';
initError = undefined;

// --- 宿主认领了命令却从不回报 ---------------------------
// 这种情况下没有一份可以照着做的清单。撤回不可逆，所以卡片
// 必须只留「关闭」—— 绝不能给用户一个"确认撤回"的按钮，
// 让他在没看到任何预览的情况下执行整轮回退。
const silentSession = {
  eventSource: fakeSession.eventSource,
  events: remoteJournalStream,
  command: (line) => {
    commands.push(line);
    // 认领了这条命令，却永远不写 `command/done` 行。
    return Promise.resolve({ ok: true, value: { matched: true } });
  },
};
boundSession = silentSession;
container.children.length = 0;
frames.clear();
tree = createElement(Row);
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
const beforeSilent = commands.length;
portals.at(-1)?.node?.props?.onClick?.();
// 客户端等 2.5s 才放弃；再留一点余量。
await new Promise((resolve) => setTimeout(resolve, 2700));
const silentCard = passNodes.find((node) => node.className === 'dshrvcard');
check('a silent Host still opens a card', silentCard !== undefined);
check(
  'a silent Host names the missing report',
  silentCard !== undefined && silentCard.children.map((child) => child.textContent).join('|').includes('dialog.noHost'),
  silentCard === undefined ? '' : silentCard.children.map((child) => child.textContent).join('|'),
);
check(
  'a silent Host offers no confirm control',
  passNodes.every((node) => !String(node.className).includes('dshrvprimary')),
  JSON.stringify(passNodes.map((node) => node.className)),
);
check(
  'a silent Host sent the plan and nothing else',
  commands.length === beforeSilent + 1 && commands.at(-1) === '/revert --turn 4 --plan',
  JSON.stringify(commands.slice(beforeSilent)),
);

// --- 别人的运行不能被当成本插件的预览 -------------------
// 用户在插件请求计划期间手敲了另一条 `/revert --turn 9 --plan`。
// 插件必须认自己的那一条：认错了的话，卡片显示的是第 9 轮的文件
// 清单，确认时执行的却是另一轮。
const crossTalkSession = {
  eventSource: fakeSession.eventSource,
  events: remoteJournalStream,
  command: (line) => {
    commands.push(line);
    const mine = `mine-${commands.length}`;
    entries.push({
      event: {
        type: 'command/run',
        seq: (lifecycleSeq += 1),
        data: { commandId: mine, name: 'revert', args: line.replace(/^\/revert\s*/, '') },
      },
    });
    entries.push({
      event: {
        type: 'command/done',
        seq: (lifecycleSeq += 1),
        data: { commandId: mine, kind: 'success', text: 'PLAN: revert this turn?' },
      },
    });
    // 另一条同名命令的日志行，出现在后面。
    entries.push({
      event: {
        type: 'command/run',
        seq: (lifecycleSeq += 1),
        data: { commandId: 'other-1', name: 'revert', args: '--turn 9 --plan' },
      },
    });
    entries.push({
      event: {
        type: 'command/done',
        seq: (lifecycleSeq += 1),
        data: { commandId: 'other-1', kind: 'success', text: 'PLAN: some other turn' },
      },
    });
    publish();
    return Promise.resolve({ ok: true, value: { matched: true } });
  },
};
boundSession = crossTalkSession;
container.children.length = 0;
frames.clear();
tree = createElement(Row);
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
portals.at(-1)?.node?.props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
const crossTalkCard = passNodes.find((node) => node.className === 'dshrvcard');
const crossTalkText = crossTalkCard === undefined ? '' : crossTalkCard.children.map((child) => child.textContent).join('|');
check('another run of the same command is not adopted', crossTalkText.includes('PLAN: revert this turn?'), crossTalkText);
check('another run does not replace the plan', !crossTalkText.includes('some other turn'), crossTalkText);
passNodes.find((node) => node.className === 'dshrvbtn')?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));

// --- 审查面板里的单文件撤回 ---------------------------
// 这个入口此前完全没有被测过：坐标解析、命令拼装、以及
// 一条非法坐标（`1e3`）必须被挡住。
boundSession = commandSession;
container.children.length = 0;
frames.clear();
tree = createElement(fileActionComponent, {
  actionUrl: `api/changes.open?sessionId=${sessionId}&seq=5&index=0`,
  t: (key) => key,
});
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
const fileButton = passNodes.find((node) => node.className === 'dshrvfile');
check('the review tab offers a per-file revert', fileButton !== undefined);
const beforeFile = commands.length;
fileButton?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  'the per-file revert asks for a plan of its coordinates',
  commands.length === beforeFile + 1 && commands.at(-1) === '/revert --seq 5 --index 0 --plan',
  JSON.stringify(commands.slice(beforeFile)),
);
passNodes.find((node) => node.className === 'dshrvbtn')?.__props?.onClick?.();
await new Promise((resolve) => setTimeout(resolve, 0));

container.children.length = 0;
frames.clear();
tree = createElement(fileActionComponent, {
  actionUrl: `api/changes.open?sessionId=${sessionId}&seq=1e3&index=0`,
  t: (key) => key,
});
mount();
await new Promise((resolve) => setTimeout(resolve, 0));
// `every` 在空渲染上是空真：`parseCoordinates` 返回 null 时组件什么都
// 不渲染，`passNodes` 就是空的。先断言"确实什么都没渲染"，这条才有意义。
check(
  'a coordinate the Host would reject offers no control',
  passNodes.length === 0 && passNodes.every((node) => node.className !== 'dshrvfile'),
  JSON.stringify(passNodes.map((node) => node.className)),
);

// --- 区域设置字典 -------------------------------------
// 运行时在当前语言缺失时回退到 `en`，再回退到裸 key。只注册中文的
// 时候，英文界面下每个按钮都会显示成它的 key。
const dictionaries = registeredDictionaries ?? {};
check('an English dictionary is registered', typeof dictionaries.en === 'object', JSON.stringify(Object.keys(dictionaries)));
const zhKeys = Object.keys(dictionaries.zh ?? {}).sort();
const enKeys = Object.keys(dictionaries.en ?? {}).sort();
check(
  'the English dictionary covers every Chinese key',
  zhKeys.length > 0 && zhKeys.join('|') === enKeys.join('|'),
  JSON.stringify({ missing: zhKeys.filter((key) => !enKeys.includes(key)) }),
);
check(
  'the deletion dictionaries carry no key for the retired command channel',
  !zhKeys.includes('delete.badId') && !enKeys.includes('delete.badId'),
  JSON.stringify({ zh: zhKeys.filter((key) => key.startsWith('delete.')), en: enKeys.filter((key) => key.startsWith('delete.')) }),
);

// --- 两端共享的常量必须一致 -----------------------------------------
// `MAX_HIDDEN_TURNS` 在宿主与浏览器两边各有一份。一旦只改一边，宿主会
// 遮蔽更多轮次而浏览器只隐藏更少 —— 模型历史已经不含那几轮，聊天里却
// 还显示着，而这种不一致没有任何运行时症状。契约只能有一份数值。
/** 读出一个 `const NAME = <字面量>` 的值（数字或字符串）。 */
const constantIn = (file, name) => {
  const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const match = new RegExp(`(?:const|let)\\s+${name}\\s*=\\s*(?:'([^']*)'|"([^"]*)"|([0-9_]+))`).exec(source);
  if (match === null) return undefined;
  if (match[1] !== undefined) return match[1];
  if (match[2] !== undefined) return match[2];
  return Number(match[3].replace(/_/g, ''));
};
const hostLimit = constantIn('src/shared/contract.js', 'MAX_HIDDEN_TURNS');
const clientLimit = constantIn('client.js', 'MAX_HIDDEN_TURNS');
check(
  'both halves share one hidden-turn limit',
  hostLimit !== undefined && hostLimit === clientLimit,
  `host=${hostLimit} client=${clientLimit}`,
);

// 检查点协议是第二份跨端契约：宿主写下空 `user/message` 并把 source
// 标成 `revert-files`，浏览器按同一对值把它认回来。两边各写一遍，改了
// 一边不会报错 —— 只是那条轮次不再隐藏。
const hostKind = constantIn('src/shared/contract.js', 'CONVERSATION_SOURCE_KIND');
const clientKind = constantIn('client.js', 'ROLLBACK_SOURCE_KIND');
const hostEvent = constantIn('src/shared/contract.js', 'CONVERSATION_EVENT_TYPE');
const clientEvent = constantIn('client.js', 'ROLLBACK_EVENT_TYPE');
check(
  'the two halves agree on the checkpoint protocol',
  hostKind !== undefined && hostKind === clientKind && hostEvent !== undefined && hostEvent === clientEvent,
  `kind host=${hostKind} client=${clientKind}; event host=${hostEvent} client=${clientEvent}`,
);

// 回退座位上的按钮没有 `dshrvact`（那套样式属于操作条内的紧凑外观），
// 它靠 `.dshrvturn button` 拿到自己的尺寸与边框。改掉类名就会让没有
// 操作条的行渲染成一个完全裸的按钮 —— 而这里断言的是那个容器里的
// 按钮确实是本插件渲染的按钮，不是别的东西。
check(
  'the fallback seat holds the revert button',
  plainRow.children.some(
    (child) =>
      child.className === 'dshrvturn' &&
      (child.children ?? []).some((button) => button.__props?.title === 'action.title'),
  ),
  JSON.stringify(plainRow.children.map((child) => child.className)),
);

report();
