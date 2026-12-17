/**
 * 删除会话的 Remote 入口：浏览器直接调用宿主，不经过任何会话。
 *
 * 浏览器侧原来的删除通道是「借一个会话承载 `/delete-session` 命令」：
 * 命令要由承载会话的 Agent 执行，所以侧栏里只剩一个会话时它删不了自己。
 * 本服务把同一套删除逻辑暴露成 Typert Remote 方法，由浏览器以 `owner`
 * 身份直接调用 —— 没有会话参与，也就没有「必须有另一个会话」的前提。
 *
 * 网关按「源码模式」发现本服务：读取 `typertRemote` 绑定与原型上的
 * Remote 方法标记，参数按名以 JSON 传递。参数名因此不能撞上任何宿主
 * 查找参数（`agent`、`session`、`signal`、`workspaceFileScope`），
 * 否则网关会把它当成需要解析的身份。
 *
 * 参数还必须写成**纯标识符**：网关从方法源码里切出参数列表，逐个要求
 * 匹配 `/^[$A-Z_a-z][$\w]*$/`，所以解构、默认值、剩余参数都会让整条
 * 调用以 `gateway/signature-invalid` 失败（浏览器里表现为"删除点不动"）。
 * 可选性由 SRC 通道自己承担：缺席的 JSON 参数以 `undefined` 到达。
 *
 * 标记通常由 `@Remote` 装饰器写入原型上的一个字符串键属性；本插件是
 * 纯 JavaScript，不经过 DSH 的 TypeScript 加载器，所以直接写同一个
 * 属性，形状与 `dsh-typert-protocol` 的 `mark()` 写出的完全一致。
 *
 * 删除逻辑本身仍在 `deletion.js`：由宿主入口装配好之后作为插件
 * 配置交给本服务，命令通道与 Remote 通道因此共用同一份实现。
 */
import { deletionRefused, describeRemoval } from './deletion.js';

/** `@Remote` 装饰器存放方法标记的原型属性名（`dsh-typert-protocol` 的常量）。 */
const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods';

/**
 * `TypertRemoteService` 基类：在 DSH 里由宿主提供（本包在
 * `peerDependencies` 里声明它，DSH 的运行时解析把链接目录里的导入
 * 路由到安装副本）。脱离 DSH 跑测试时没有那份副本，于是退回到一个
 * 只复刻本插件用到的表面的本地替身：`super(ctx, name)` 记下 `ctx` 与
 * `name`，并把网关读取的 `typertRemote` 绑定挂到实例上。替身不向
 * `ctx` 注册服务，因此脱离 DSH 时 Remote 入口存在但不可达。
 */
const TypertRemoteService = await import('@deepseek-ai/dsh-typert-protocol')
  .then((module) => module.TypertRemoteService)
  .catch(() =>
    class LocalTypertRemoteService {
      constructor(ctx, serviceKey) {
        this.ctx = ctx;
        this.name = serviceKey;
        this.typertRemote = Object.freeze({ service: this, serviceKey, namespace: serviceKey });
      }
    },
  );

/**
 * 把若干方法名标记为 Remote 方法，等价于逐个加上 `@Remote`。
 * @param {Function} service - 服务类。
 * @param {readonly string[]} methods - 原型上的公共方法名。
 * @returns {void}
 */
const markRemote = (service, methods) => {
  Object.defineProperty(service.prototype, REMOTE_METHODS, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze(
        methods.map((method) => Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) })),
      ),
    }),
  });
};

/**
 * 一次 Remote 调用的失败：宿主的业务错误以带稳定码的错误回到浏览器，
 * 文案原样保留，卡片据此显示原因。
 * @param {unknown} error - 捕获到的错误。
 * @returns {Error} 带 `revertFiles/deletion-failed` 码的错误。
 */
const asRemoteError = (error) => {
  const reason = error instanceof Error ? error.message : String(error);
  return Object.assign(new Error(reason), { code: 'revertFiles/deletion-failed' });
};

/** 把一个异常压成一行原因（用于不抛出、而是以 `{ok:false,error}` 返回的操作）。 */
const errorReasonOf = (error) => (error instanceof Error ? error.message : String(error));

/** 是否要求了强制删除；参数来自浏览器，形状必须自查。 */
const wantsForce = (options) => options !== null && typeof options === 'object' && options.force === true;

/**
 * 删除会话的 Remote 服务。它的全部依赖都由宿主入口装配后随配置传入，
 * 所以没有 `inject`：缺少持久层的宿主照样能加载本插件，只是调用会以
 * 缺失服务作答。
 */
export default class RevertFilesRemote extends TypertRemoteService {
  static inject = [];

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
   * @param {{inspectDeletion: Function, describeDeletion: Function, removeSession: Function, repositoryStatus: Function, initializeRepository: Function}} config - 装配好的删除与仓库初始化处理器。
   */
  constructor(ctx, config) {
    super(ctx, 'revertFiles');
    const { inspectDeletion, describeDeletion, removeSession, repositoryStatus, initializeRepository } = config;
    this.inspectDeletion = inspectDeletion;
    this.describeDeletion = describeDeletion;
    this.removeSession = removeSession;
    this.repositoryStatus = repositoryStatus;
    this.initializeRepository = initializeRepository;
  }

  /**
   * 检查一个会话能否删除、删除会动什么。不触碰任何东西。
   * @param {string} sessionId - 要检查的会话。
   * @param {{force?: boolean}} options - 按"是否强制"来措辞报告。
   * @returns {Promise<{text: string, refused: boolean}>} 卡片正文与是否被拒绝 —— 这正是卡片会读取的全部字段。
   */
  async inspect(sessionId, options) {
    try {
      const inspection = await this.inspectDeletion(sessionId);
      const force = wantsForce(options);
      // 与命令通道的预览同一套判定（`deletionRefused` 是唯一一份）：
      // 驻留会话在非强制、或不可卸载时，报告以拒绝作答，卡片据此只留「关闭」。
      const refused = deletionRefused(inspection, force);
      const text = this.describeDeletion(inspection, { force });
      return { text, refused };
    } catch (error) {
      throw asRemoteError(error);
    }
  }

  /**
   * 永久删除一个会话；`force` 先把仍驻留的会话从本次运行中卸载。
   * @param {string} sessionId - 要删除的会话。
   * @param {{force?: boolean}} options - 是否卸载驻留会话。
   * @returns {Promise<{text: string}>} 删除报告。
   */
  async remove(sessionId, options) {
    try {
      const { inspection, evicted, terminals, snapshots, pruned } = await this.removeSession(sessionId, { force: wantsForce(options) });
      return { text: describeRemoval({ inspection, evicted, terminals, snapshots, pruned }).join('\n') };
    } catch (error) {
      throw asRemoteError(error);
    }
  }
  /**
   * 查询一个会话的工作目录是不是 Git 仓库。只读，不写任何东西。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<{state: 'git'|'not-git'|'unavailable', cwd?: string, root?: string, reason?: string}>} 仓库状态。
   */
  async repoStatus(sessionId) {
    try {
      return await this.repositoryStatus(sessionId);
    } catch (error) {
      throw asRemoteError(error);
    }
  }

  /**
   * 在会话的工作目录里创建 Git 仓库（`git init`）；已经是仓库时原样报告。
   * @param {string} sessionId - 所属会话。
   * @returns {Promise<{ok: boolean, already?: boolean, cwd?: string, root?: string, text?: string, error?: string}>} 结果与面向用户的文案。
   */
  async initRepo(sessionId) {
    try {
      return await this.initializeRepository(sessionId);
    } catch (error) {
      return { ok: false, error: errorReasonOf(error) };
    }
  }
}

markRemote(RevertFilesRemote, ['inspect', 'remove', 'repoStatus', 'initRepo']);
