import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

// 第四阶段 §4.2（D-28 退路形态）：MCP stdio client 最小子集——自实现 JSON-RPC over stdio
// （ndjson 帧），仅 initialize / tools/list / tools/call 三方法。
// 依赖探针结论（2026-09-25）：官方 @modelcontextprotocol/sdk 1.30.1（MIT）传递依赖 17 项
// （express / express-rate-limit / cors / hono / jose / eventsource / ajv…），web 服务面
// 与 stdio client 子集无关，依赖面不可接受 → 按 D-28 既定退路自实现。

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

export interface McpContentPart {
  type: string;
  text?: string;
}

export interface McpCallResult {
  content: McpContentPart[];
  isError?: boolean;
}

/** server initialize 应答的身份信息（implVersion 派生锚点） */
export interface McpServerInfo {
  name?: string;
  version?: string;
}

/** 传输抽象：stdio 子进程与进程内 in-proc（测试夹具主形态，§14.2-2）同一接口 */
export interface McpTransport {
  send(message: object): void;
  onMessage(handler: (msg: unknown) => void): void;
  /** P1-1 修复（裁决选项 A）：连接级错误（spawn 失败 / 意外退出）专用通道——client 直接
   * reject 全部 pending 请求，不伪造 id:null 消息走消息分发。in-proc 夹具无连接级失败场景，可不实现。 */
  onError?(handler: (err: Error) => void): void;
  close(): Promise<void>;
}

/** mcpServers 配置段（§4.2：首期 stdio；http/sse 字段位预留本期拒绝） */
export interface McpServerConfig {
  transport?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  /** D-29：凭据唯一通道 = 环境变量引用占位（${VAR}），值永不落任何落盘面 */
  envRefs?: Record<string, string>;
}

/**
 * envRefs 占位正则（P3-1′ 单一导出源，批次三收敛）：值必须是 ${VAR} 占位形态。
 * 此前内联于本函数、releaseScan（ENVREF_PLACEHOLDER）与测试三处复制——现收敛为单一导出、三处消费同一源（消除漂移风险）。
 */
export const ENVREF_PLACEHOLDER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/**
 * envRefs 解析（spawn 时注入）：值必须是 ${VAR} 占位形态，否则 fail-fast；
 * 环境变量缺失同样 fail-fast——不降级、不留明文通道。
 */
export function resolveEnvRefs(envRefs: Record<string, string>, env: NodeJS.ProcessEnv): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, ref] of Object.entries(envRefs)) {
    const m = ENVREF_PLACEHOLDER.exec(ref);
    if (!m) {
      throw new Error(`envRefs.${key} 值必须为 \${VAR} 环境变量引用形态（收到：非占位值；D-29 凭据策略——值永不落配置/库/Trace）`);
    }
    const value = env[m[1]];
    if (value === undefined || value === '') {
      throw new Error(`envRefs.${key} 引用的环境变量 ${m[1]} 缺失（spawn 前置校验 fail-fast）`);
    }
    resolved[key] = value;
  }
  return resolved;
}

/** stdio transport 工厂：校验 transport 字段位与 command 完整性 */
export function stdioTransportFactory(cfg: McpServerConfig): StdioMcpTransport {
  const transport = cfg.transport ?? 'stdio';
  if (transport !== 'stdio') {
    throw new Error(`mcpServers.transport=${transport} 本期仅实现 stdio（http/sse 为字段位预留，§4.2）`);
  }
  if (!cfg.command) {
    throw new Error('mcpServers 配置不完整：stdio transport 需要 command（§4.2 配置段）');
  }
  const env = cfg.envRefs ? { ...process.env, ...resolveEnvRefs(cfg.envRefs, process.env) } : process.env;
  return new StdioMcpTransport(cfg.command, cfg.args ?? [], env);
}

/**
 * F-19（部分，TASK-401）：MCP 子进程环境永不继承的键——门户 Token（`SHANHAI_PORTAL_TOKEN`）是操作者会话凭据，
 * 不属 MCP server 所需；键比较大小写不敏感（Windows 环境变量名不区分大小写）。
 * 剔除对子进程环境整体生效（继承面与 envRefs 注入面合并之后）：envRefs 机制不变——引用什么值就解析什么值，
 * 但按引用方给定的键名落地；模型服务密钥等其余环境变量的继承属信任模型内行为（F-19 整体），本清单不动、仅文档声明。
 */
const MCP_ENV_DENY_KEYS: readonly string[] = ['SHANHAI_PORTAL_TOKEN'];

/** 子进程环境：整体展开后剔除 MCP_ENV_DENY_KEYS（大小写不敏感）；不改入参，其余键原样保留 */
function mcpChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (MCP_ENV_DENY_KEYS.includes(key.toUpperCase())) delete env[key];
  }
  return env;
}

/** 真实子进程 stdio transport（ndjson JSON-RPC；stderr 继承——server 错误不静默） */
export class StdioMcpTransport implements McpTransport {
  private child: ChildProcess;
  private listener: ((msg: unknown) => void) | null = null;
  private errorListener: ((err: Error) => void) | null = null;
  private closed = false;

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
    this.child = spawn(command, args, { env: mcpChildEnv(env), stdio: ['pipe', 'pipe', 'inherit'] });
    // P1-1 修复（裁决选项 A）：spawn 失败（如 ENOENT——command 打错）与意外退出（未经 close()，
    // 如 server 启动即崩溃/中途死亡）走连接级错误通道 reject client 全部 pending——快速结构化失败，
    // 不伪造 id:null 消息走分发通道（分发通道忽略无 id 消息 = 错误信号被吞 = 永久挂死）
    this.child.on('error', (err) =>
      this.errorListener?.(new Error(`MCP server spawn 失败：${err?.message ?? '未知错误'}`)));
    this.child.on('exit', (code, signal) => {
      if (!this.closed) {
        this.errorListener?.(new Error(`MCP server 意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}，未经 close()——请求不可达`));
      }
    });
    // F-03 返修（TASK-401 P1-2）：server 退出到父侧 exit 回调派发之间，向已死管道写请求会在 stdin 流上抛
    // EPIPE——无监听即宿主进程未捕获异常。转发到连接级错误通道：在途请求结构化失败、调用桥据此摘除重建。
    // 关闭中不转发：close() 里 stdin.end() 之后的写失败属正常关停，不是连接级失败。
    this.child.stdin?.on('error', (err) => {
      if (!this.closed) {
        this.errorListener?.(new Error(`MCP server 连接已断（stdin 写入失败：${err.message}，未经 close()——请求不可达`));
      }
    });
    const rl = createInterface({ input: this.child.stdout! });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed === '' || this.closed) return;
      try {
        this.listener?.(JSON.parse(trimmed));
      } catch { /* 非 JSON 行忽略（server 杂散输出） */ }
    });
  }

  send(message: object): void {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  onMessage(handler: (msg: unknown) => void): void {
    this.listener = handler;
  }

  onError(handler: (err: Error) => void): void {
    this.errorListener = handler;
  }

  /** 子进程已退出：exitCode / signalCode 任一已置（spawn 失败为负 errno——此时 exit 事件不会再来） */
  private get exited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // F-03（TASK-401）：在途请求先经连接级错误通道结构化失败——不随退出宽限（最长 3s）一起等
    this.errorListener?.(new Error('MCP transport 已关闭——在途请求不可达'));
    // F-03（TASK-401）：子进程已退出则直接落定，不等不会到来的 exit 事件
    if (this.exited) return;
    await new Promise<void>((resolve) => {
      this.child.once('exit', () => resolve());
      this.child.stdin?.end();
      const killTimer = setTimeout(() => { if (!this.exited) this.child.kill(); }, 3000);
      killTimer.unref();
    });
  }
}

/** 进程内 transport（测试夹具主形态：handler 直接应答，无子进程——防 Windows 进程启停抖动） */
export class InProcMcpTransport implements McpTransport {
  private listener: ((msg: unknown) => void) | null = null;

  constructor(private readonly handler: (msg: unknown) => Promise<unknown>) {}

  send(message: object): void {
    void (async () => {
      let response: unknown;
      try {
        response = await this.handler(message);
      } catch (err) {
        const req = message as { id?: number | string | null };
        response = { jsonrpc: '2.0', id: req.id ?? null, error: { code: -32603, message: (err as Error).message } };
      }
      if (response !== null && response !== undefined) this.listener?.(response);
    })();
  }

  onMessage(handler: (msg: unknown) => void): void {
    this.listener = handler;
  }

  async close(): Promise<void> {
    this.listener = null;
  }
}

interface JsonRpcError {
  code: number;
  message: string;
}

/**
 * F-03（TASK-401）：`McpClient.connect` 握手内建超时缺省值（ms），可经 `opts.connectTimeoutMs` 覆盖；不新增用户配置项
 * （运行时调用桥与 `tool mcp connect` 均用缺省）。与 `toolTimeoutMs` 相互独立：`toolTimeoutMs` 只约束调用方单次 attempt
 * 的等待（超时后调用方放弃，握手不取消——同 server 的后续 attempt / 并发调用经调用桥单飞共享同一进行中的连接）；
 * 本超时约束握手本身的上限，到期按连接失败处理并回收子进程，挂死型 server 的握手不再永驻。
 */
export const DEFAULT_MCP_CONNECT_TIMEOUT_MS = 60_000;

/** connect 可覆盖项：握手超时（ms）与 clientInfo；均为调用方内部选项，不进配置面 */
export interface McpConnectOptions {
  clientName?: string;
  clientVersion?: string;
  connectTimeoutMs?: number;
}

/** 最小 MCP client：initialize 握手 + tools/list + tools/call */
export class McpClient {
  readonly serverInfo: McpServerInfo = {};
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private transport: McpTransport | null = null;
  /** 最近一次连接级失败（spawn 失败 / 意外退出 / 握手超时前被关闭等）；null = 未发生 */
  private failure: Error | null = null;

  /** 连接级失败（连接已不可用）；null = 未报连接级失败。调用桥据此摘除死连接、下次调用重建。 */
  get connectionFailure(): Error | null {
    return this.failure;
  }

  static async connect(transport: McpTransport, opts: McpConnectOptions = {}): Promise<McpClient> {
    const client = new McpClient();
    client.attach(transport);
    const timeoutMs = opts.connectTimeoutMs ?? DEFAULT_MCP_CONNECT_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      const init = (await Promise.race([
        client.request('initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: opts.clientName ?? 'shanhai-runtime', version: opts.clientVersion ?? '0.1.0' },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP 握手超时（${timeoutMs}ms 内未收到 initialize 应答）——按连接失败处理，连接已回收`)), timeoutMs);
        }),
      ])) as { serverInfo?: McpServerInfo };
      if (init.serverInfo) {
        client.serverInfo.name = init.serverInfo.name;
        client.serverInfo.version = init.serverInfo.version;
      }
      transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return client;
    } catch (err) {
      // 握手失败（超时 / spawn 失败 / 启动即退出）：先回收连接（子进程）再向上抛——回收失败不掩盖握手失败本身
      try {
        await client.close();
      } catch {
        // 回收尽力而为：以握手失败原因为准上抛
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  attach(transport: McpTransport): void {
    this.transport = transport;
    // P1-1 修复：连接级错误 → reject 全部 pending（快速结构化失败，不静默挂起）
    transport.onError?.((err) => {
      this.failure = err; // F-03：记为连接级失败——调用桥据此摘除死连接
      for (const [, waiter] of this.pending) waiter.reject(err);
      this.pending.clear();
    });
    transport.onMessage((msg) => {
      const resp = msg as { id?: number | string | null; result?: unknown; error?: JsonRpcError };
      if (resp.id === null || resp.id === undefined) return; // 通知/请求（server→client）本期不处理
      const waiter = this.pending.get(Number(resp.id));
      if (!waiter) return; // 未知 id（重复/迟到响应）忽略
      this.pending.delete(Number(resp.id));
      if (resp.error) waiter.reject(new Error(`MCP ${resp.error.code}: ${resp.error.message}`));
      else waiter.resolve(resp.result);
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.transport) throw new Error('MCP client 未连接（transport 缺失）');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport!.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = (await this.request('tools/list')) as { tools?: McpToolInfo[] };
    return result.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return (await this.request('tools/call', { name, arguments: args })) as McpCallResult;
  }

  async close(): Promise<void> {
    for (const [, waiter] of this.pending) waiter.reject(new Error('MCP client 已关闭'));
    this.pending.clear();
    await this.transport?.close();
    this.transport = null;
  }
}
