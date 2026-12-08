import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { makeHarness, type Harness } from './helpers.js';
import {
  InProcMcpTransport, McpClient, StdioMcpTransport, stdioTransportFactory, type McpServerConfig,
} from '../src/mcp/client.js';
import { connectMcpServer } from '../src/mcp/connect.js';
import { McpToolBridge } from '../src/mcp/bridge.js';

// TASK-390 第九十七批：`mcp/*` C 类 branches 加固。
// 基线（main @ 03a8306）coverage-final.json 零计数路径 → 本文件用例映射：
//   client.ts:83 binary   → #1  mcpServers 配置省略 transport（默认 stdio）
//   client.ts:91 binary   → #1  同上（stdioTransportFactory 配置省略 args）
//   client.ts:90 cond     → #2  stdioTransportFactory 传入含 envRefs 的配置（解析后并入子进程环境）
//   client.ts:195 if      → #3  initialize 应答不含 serverInfo（client.serverInfo 保持空对象）
//   client.ts:232 binary  → #4  tools/list 应答不含 tools 字段（listTools 回退空数组）
//   connect.ts:106 binary → #5  工具缺 description（candidate.description 回退空串）
//   connect.ts:107 binary → #5  工具缺 inputSchema（回退 { type: 'object', properties: {} }）
//   connect.ts:141 binary → #5  工具 description 为空串（登记名回退工具名）
//   connect.ts:70 binary  → #6  tools/list 返回 inputSchema 缺 properties 的工具
//   connect.ts:74 cond ×2 → #7  参数 schema 单边 range（仅 minimum / 仅 maximum）
//   connect.ts:132 binary → #8  serverInfo 缺 version（implVersion = mcp-unknown）
//   connect.ts:87 binary  → #9  mcpServers 为空对象时 connect 未知 server（错误文案「可用：无」）
//   connect.ts:93 cond    → #10 不注入 transportFactory → 默认 stdio 路径（真实子进程夹具）
//   bridge.ts:60 binary   → #11 external 工具 source=null（错误文案 NULL 分支）
//   bridge.ts:85 cond     → #12 调用桥不注入 transportFactory → 默认 stdio 路径（真实子进程夹具）
// 未闭合（本文件不含用例）：
//   client.ts:110 binary —— `code ?? 'null'` 右臂须子进程「因信号退出」（exit code=null）。Windows 平台
//     事实：仅经本进程 ChildProcess#kill()（libuv 记录 exit_signal）才上报 signal，而 StdioMcpTransport
//     唯一的 kill() 调用位于 close() 且已置 closed=true（错误回调被守卫短路）；外部终止（含自杀）上报
//     exit(code=1, signal=null)。本机探针：child.kill() → (null,'SIGTERM')；子进程自杀 → (1,null)。
//     即该臂在 win32 经公开 API 不可达（POSIX 下外部 SIGKILL 可达），留记录不强行凑盖。

function dbOf(h: Harness): Database.Database {
  return (h.rt as unknown as { db: Database.Database }).db;
}

const echoServerPath = fileURLToPath(new URL('./fixtures/mcpEchoServer.mjs', import.meta.url));
const ECHO_SERVER: McpServerConfig = { command: process.execPath, args: [echoServerPath] };

/** 应答形状可控的 in-proc handler：initialize / tools/list 的 result 由用例给定（信任边界测试替身） */
function shapeHandler(initResult: unknown, listResult: unknown): (msg: unknown) => Promise<unknown> {
  return async (msg: unknown): Promise<unknown> => {
    const req = msg as { id?: number | string; method?: string };
    if (req.method === 'initialize') return { jsonrpc: '2.0', id: req.id, result: initResult };
    if (typeof req.method === 'string' && req.method.startsWith('notifications/')) return null;
    if (req.method === 'tools/list') return { jsonrpc: '2.0', id: req.id, result: listResult };
    return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `method not found: ${req.method}` } };
  };
}

const inProc = (initResult: unknown, listResult: unknown) => (): InProcMcpTransport =>
  new InProcMcpTransport(shapeHandler(initResult, listResult));

const INIT_FULL = {
  protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'shape-server', version: '3.0.0' },
};

describe('TASK-390 MCP client：stdio 工厂缺省值与应答形状回退', () => {
  it('#1 stdioTransportFactory 省略 transport 与 args → 默认 stdio + 空参数数组（真实子进程，stdin 关闭即退出）', { timeout: 20_000 }, async () => {
    const transport = stdioTransportFactory({ command: process.execPath });
    expect(transport).toBeInstanceOf(StdioMcpTransport);
    await transport.close(); // node 无参数时从 stdin 读脚本：空输入 → 正常退出
  });

  it('#2 stdioTransportFactory 传入 envRefs → 引用值经 resolveEnvRefs 解析后随子进程环境注入；缺失变量 spawn 前 fail-fast', { timeout: 20_000 }, async () => {
    const KEY = 'WP97_MCP_ENV_PROBE';
    const backup = process.env[KEY];
    process.env[KEY] = 'resolved-value';
    let withRefs: StdioMcpTransport | undefined;
    try {
      withRefs = stdioTransportFactory({ transport: 'stdio', command: process.execPath, envRefs: { PROBE: '${WP97_MCP_ENV_PROBE}' } });
      expect(withRefs).toBeInstanceOf(StdioMcpTransport);
      expect(() => stdioTransportFactory({ command: process.execPath, envRefs: { PROBE: '${WP97_MCP_ENV_MISSING}' } })).toThrow(/WP97_MCP_ENV_MISSING/);
    } finally {
      await withRefs?.close();
      if (backup === undefined) delete process.env[KEY];
      else process.env[KEY] = backup;
    }
  });

  it('#3 initialize 应答不含 serverInfo → client.serverInfo 保持空对象（不抛、不伪造）', async () => {
    const client = await McpClient.connect(new InProcMcpTransport(shapeHandler({ protocolVersion: '2024-11-05', capabilities: {} }, {})));
    expect(client.serverInfo).toEqual({});
    await client.close();
  });

  it('#4 tools/list 应答不含 tools 字段 → listTools 回退空数组', async () => {
    const client = await McpClient.connect(new InProcMcpTransport(shapeHandler(INIT_FULL, {})));
    expect(await client.listTools()).toEqual([]);
    await client.close();
  });
});

describe('TASK-390 connect 流水线：工具形状 / Schema 单边 range / serverInfo / 配置缺省', () => {
  async function connectShape(h: Harness, init: unknown, tools: unknown[], servers: Record<string, McpServerConfig> = { shape: { command: 'unused' } }) {
    return connectMcpServer(
      { registry: h.rt.registry, servers, who: 'tester', transportFactory: inProc(init, { tools }) },
      'shape',
      { yes: true },
    );
  }

  it('#5 工具缺 description / 缺 inputSchema / description 为空串 → 候选回退 + 登记名回退工具名', async () => {
    const h = makeHarness([]);
    const result = await connectShape(h, INIT_FULL, [
      { name: 'bare' },
      { name: 'emptydesc', description: '', inputSchema: { type: 'object', properties: {} } },
    ]);
    const bare = result.candidates.find((c) => c.mcpName === 'bare')!;
    expect(bare.description).toBe(''); // 缺 description → 空串（不抛）
    expect(bare.inputSchema).toEqual({ type: 'object', properties: {} }); // 缺 inputSchema → 空对象 schema
    const emptydesc = result.candidates.find((c) => c.mcpName === 'emptydesc')!;
    expect(emptydesc.description).toBe('');
    // 登记行：name 取 description || name → 空串回退工具名；paramSchema = 回退后的 inputSchema 原样序列化
    expect(h.rt.registry.getTool('shape-bare')!.name).toBe('bare');
    expect(h.rt.registry.getTool('shape-emptydesc')!.name).toBe('emptydesc');
    expect(JSON.parse(h.rt.registry.getTool('shape-bare')!.paramSchema)).toEqual({ type: 'object', properties: {} });
  });

  it('#6 工具 inputSchema 缺 properties → paramRanges 为空对象且不抛', async () => {
    const h = makeHarness([]);
    const result = await connectShape(h, INIT_FULL, [{ name: 'noprops', inputSchema: { type: 'object' } }]);
    expect(result.candidates[0].paramRanges).toEqual({});
    expect(result.candidates[0].enumNotes).toEqual([]);
  });

  it('#7 参数 schema 单边 range：仅 minimum → paramRanges 只含 min；仅 maximum → 只含 max', async () => {
    const h = makeHarness([]);
    const result = await connectShape(h, INIT_FULL, [{
      name: 'sided',
      inputSchema: {
        type: 'object',
        properties: { lo: { type: 'number', minimum: 1 }, hi: { type: 'number', maximum: 9 } },
      },
    }]);
    expect(result.candidates[0].paramRanges).toEqual({ lo: { min: 1 }, hi: { max: 9 } }); // 键缺席，而非 undefined 占位
    // 单边 range 同样镜像进 Spec 声明片段（受控字段执行面 = Spec 声明）
    const snippet = JSON.parse(result.specSnippet) as { controlledFields?: { paramRanges: unknown } }[];
    expect(snippet[0].controlledFields).toEqual({ paramRanges: { lo: { min: 1 }, hi: { max: 9 } } });
  });

  it('#8 serverInfo 缺 version → 登记行 implVersion = mcp-unknown', async () => {
    const h = makeHarness([]);
    const result = await connectShape(h, { protocolVersion: '2024-11-05', serverInfo: { name: 'noversion' } }, [{ name: 'echo' }]);
    expect(result.serverInfo).toEqual({ name: 'noversion' });
    expect(h.rt.registry.getTool('shape-echo')!.implVersion).toBe('mcp-unknown');
  });

  it('#9 mcpServers 为空对象时 connect 未知 server → 拒绝文案「可用：无」', async () => {
    const h = makeHarness([]);
    await expect(connectShape(h, INIT_FULL, [], {})).rejects.toThrow(/不存在 server「shape」（可用：无）/);
  });

  it('#10 不注入 transportFactory → 默认 stdio 路径（真实子进程夹具：initialize + tools/list + 登记）', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    const result = await connectMcpServer(
      { registry: h.rt.registry, servers: { sub: ECHO_SERVER }, who: 'tester' },
      'sub',
      { yes: true },
    );
    expect(result.serverInfo).toEqual({ name: 'fixture-subprocess', version: '1.2.3' });
    expect(result.registrations.map((r) => r.toolId)).toEqual(['sub-echo']);
    expect(h.rt.registry.getTool('sub-echo')!.source).toBe('mcp:sub');
  });
});

describe('TASK-390 调用桥：source 形态与默认 stdio 路径', () => {
  it('#11 external 工具 source=null → 调用桥拒绝，文案标注「收到 NULL」', async () => {
    const h = makeHarness([]);
    h.rt.registry.registerTool(
      {
        toolId: 'nosrc-op', name: '无来源', kind: 'external', riskLevel: 'L2',
        implVersion: 'mcp-9', paramSchema: '{}', controlledFieldsSchema: null, status: 'active', source: null,
      },
      'tester',
    );
    const bridge = new McpToolBridge({ db: dbOf(h), servers: {} });
    await expect(bridge.call('nosrc-op', {})).rejects.toThrow(/source 非 mcp:<server> 形态（收到 NULL）/);
  });

  it('#12 调用桥不注入 transportFactory → 默认 stdio 路径（真实子进程夹具：tools/call 回显 + 边界标记）', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    h.rt.registry.registerTool(
      {
        toolId: 'sub-echo', name: '回显', kind: 'external', riskLevel: 'L2',
        implVersion: 'mcp-9', paramSchema: '{}', controlledFieldsSchema: null, status: 'active', source: 'mcp:sub',
      },
      'tester',
    );
    const bridge = new McpToolBridge({ db: dbOf(h), servers: { sub: ECHO_SERVER } });
    const result = (await bridge.call('sub-echo', { hello: 'world' })) as { content: string; truncated?: boolean };
    expect(result.content).toBe('<tool-result source="mcp:sub">echo:{"hello":"world"}</tool-result>');
    expect(result.truncated).toBeUndefined();
    await bridge.close();
  });
});
