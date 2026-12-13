import type Database from 'better-sqlite3';
import { McpClient, stdioTransportFactory, type McpServerConfig, type McpTransport } from './client.js';

// 第四阶段 §4.2-3 调用桥：ToolExecutor `impls` Miss 且 kind=external → MCP client tools/call。
// attempt/timeout 语义由 ToolExecutor 既有循环承载（toolTimeoutMs / maxAttempts / Tool 子类归因
// 原样适用——A-14 同构断言）；server 按需 spawn（首次调用启动、进程内复用、close 释放——无常驻后台进程）；
// 断连/不可达 → 抛错走既有重试与终局语义（F-10-①：不静默跳过、不缓存结果）。
//
// §4.3-4（批次二，D-34）结果注入防护最小对策：MCP 结果进模型上下文前包裹显式边界标记
// `<tool-result source="mcp:<server>">…</tool-result>`（缩小攻击面，非消除——诚实标注）；
// F-10-④ 超长截断：拼接文本超过配置上限即截断 + 载荷标注 truncated（预算保护，截断后标记仍闭合）。

/** D-34 边界标记（模型可见；与 D-13 记忆注入防护同款最小对策——system prompt 固定声明配套，见 executor） */
export function wrapToolResult(source: string, text: string): string {
  return `<tool-result source="${source}">${text}</tool-result>`;
}

/** 截断上限缺省（配置面 mcp.resultMaxChars 可覆盖；F-10-④ 预算保护） */
export const DEFAULT_MCP_RESULT_MAX_CHARS = 20000;

export interface McpBridgeDeps {
  db: Database.Database;
  servers: Record<string, McpServerConfig>;
  transportFactory?: (name: string, cfg: McpServerConfig) => McpTransport;
  /** §4.3-4 / F-10-④：单次调用结果拼接文本的字符上限（缺省 20000；超限截断 + truncated 标注） */
  resultMaxChars?: number;
}

export interface McpBridgeResult {
  content: string;
  /** F-10-④：结果发生截断时标注 true（载荷可观测） */
  truncated?: boolean;
}

export class McpToolBridge {
  private readonly db: Database.Database;
  private readonly servers: Record<string, McpServerConfig>;
  private readonly resultMaxChars: number;

  constructor(deps: McpBridgeDeps) {
    this.db = deps.db;
    this.servers = deps.servers;
    this.transportFactory = deps.transportFactory;
    this.resultMaxChars = deps.resultMaxChars ?? DEFAULT_MCP_RESULT_MAX_CHARS;
  }

  private readonly transportFactory?: (name: string, cfg: McpServerConfig) => McpTransport;
  private clients = new Map<string, McpClient>();
  /** 在途连接（F-02 单飞）：握手未落定的连接 Promise 与其 transport（close() 时可回收） */
  private connecting = new Map<string, InFlightConnection>();
  /** close() 后终局：不再建立连接（runtime 关停后调用桥不复用） */
  private closed = false;

  /** 调用桥入口：external 工具分派（toolId → source=mcp:<server> → tools/call） */
  async call(toolId: string, args: Record<string, unknown>): Promise<unknown> {
    const row = this.db.prepare('SELECT kind, source FROM tool_registry WHERE toolId = ?').get(toolId) as
      | { kind: string; source: string | null }
      | undefined;
    if (!row || row.kind !== 'external') {
      throw new Error(`工具 ${toolId} 非 external 登记或不存在——MCP 调用桥只分派 kind=external（§4.2-3）`);
    }
    const serverName = row.source?.startsWith('mcp:') ? row.source.slice('mcp:'.length) : null;
    if (!serverName) {
      throw new Error(`external 工具 ${toolId} 的 source 非 mcp:<server> 形态（收到 ${row.source ?? 'NULL'}）`);
    }
    const client = await this.clientFor(serverName);
    const result = await client.callTool(mcpToolName(serverName, toolId), args);
    if (result.isError) {
      // F-10-②：返回 isError → Tool(execution_failed)（message 走既有管道）
      throw new Error(`MCP 工具 ${toolId} 返回错误：${joinText(result.content).slice(0, 200)}`);
    }
    // 结果标准化（§4.2-4）+ D-34 边界标记 + F-10-④ 超长截断
    const source = `mcp:${serverName}`;
    let text = joinText(result.content);
    if (text.length > this.resultMaxChars) {
      text = text.slice(0, this.resultMaxChars);
      return { content: wrapToolResult(source, text), truncated: true };
    }
    return { content: wrapToolResult(source, text) };
  }

  private async clientFor(serverName: string): Promise<McpClient> {
    if (this.closed) {
      throw new Error('MCP 调用桥已关闭——不再建立连接（runtime 已关停，调用桥终局）');
    }
    const existing = this.clients.get(serverName);
    if (existing) {
      // F-03：活连接复用；死连接（已报连接级失败——server 崩溃 / 不可达）摘除并释放后重建，
      // 不再向已退出的 server 写请求后干等（在途请求本身已由连接级错误通道结构化 reject）
      if (!existing.connectionFailure) return existing;
      this.clients.delete(serverName);
      void Promise.allSettled([existing.close()]); // 释放尽力而为：失败不阻断重建（进程已退出时 close 直接落定）
    }
    // F-02 单飞：同 server 的并发连接复用同一个进行中的连接 Promise（握手只进行一次）
    const inflight = this.connecting.get(serverName);
    if (inflight) return inflight.promise;
    const cfg = this.servers[serverName];
    if (!cfg) {
      throw new Error(`server「${serverName}」未在 mcpServers 配置（工具登记于 ${Object.keys(this.servers).join(', ') || '无配置'}）`);
    }
    const transport = this.transportFactory ? this.transportFactory(serverName, cfg) : stdioTransportFactory(cfg);
    let entry!: InFlightConnection;
    const promise = this.establish(serverName, transport).finally(() => {
      if (this.connecting.get(serverName) === entry) this.connecting.delete(serverName); // 成败均摘除在途条目
    });
    entry = { transport, promise };
    this.connecting.set(serverName, entry);
    return promise;
  }

  /** 建连：握手完成才入 clients（握手失败 / 连接级失败不入表——下次调用重建） */
  private async establish(serverName: string, transport: McpTransport): Promise<McpClient> {
    const client = await McpClient.connect(transport);
    if (this.closed) {
      // close() 先于握手完成且 transport 未因关闭而失败：迟到的连接立即回收，不遗留
      await client.close();
      throw new Error('MCP 调用桥已关闭——连接在关闭后才完成，已立即回收');
    }
    this.clients.set(serverName, client);
    return client;
  }

  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.clients.values()];
    this.clients.clear();
    const inflight = [...this.connecting.values()];
    this.connecting.clear();
    // F-02：先回收在途握手的 transport（等待方经连接级错误通道拿到结构化失败）并等回收落定；
    // 不等在途连接 Promise 本身——握手迟到完成时由 establish 自行回收并拒绝。
    // 释放一律尽力而为：单个连接释放失败不阻断其余连接的释放与关停（runtime.close 不等待本函数）
    await Promise.allSettled(inflight.map((entry) => entry.transport.close()));
    await Promise.allSettled(clients.map((client) => client.close()));
  }
}

interface InFlightConnection {
  transport: McpTransport;
  promise: Promise<McpClient>;
}

function mcpToolName(serverName: string, toolId: string): string {
  return toolId.slice(serverName.length + 1); // toolId = `<serverName>-<mcpName>`
}

function joinText(content: { type: string; text?: string }[]): string {
  return content.filter((p) => typeof p.text === 'string').map((p) => p.text as string).join('\n');
}
