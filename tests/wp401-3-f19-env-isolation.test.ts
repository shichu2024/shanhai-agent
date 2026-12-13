import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClient, StdioMcpTransport, stdioTransportFactory, type McpServerConfig } from '../src/mcp/client.js';

// TASK-401 每日优化第一百零四批 · F-19（部分）：MCP 子进程环境继承——门户 Token 隔离
// （来源 TASK-396 安全审查 4E4）。缺陷形态：stdioTransportFactory / StdioMcpTransport 把父进程全部环境变量
// 原样下发给 MCP server 子进程，含经环境配置的门户 Token（SHANHAI_PORTAL_TOKEN）。
// 裁定口径（本文件钉死）：
//   ① MCP 子进程环境剔除门户 Token（键比较大小写不敏感——Windows 环境变量名不区分大小写）；
//   ② envRefs 机制行为不变：`${VAR}` 引用值照常解析注入，其余父进程环境变量照常继承；剔除对子进程环境整体生效——
//      引用键名与门户 Token 同名（含大小写变体）时该键同样不落地，操作者显式接线须用别的键名；
//   ③ 模型服务密钥等其他环境变量的继承属信任模型内行为（F-19 整体不改，仅文档声明）——不在本文件断言面。
// 夹具为真实子进程，仅回报「门户 Token 键是否存在」与探针变量值，不回报任何真实环境值。

const PORTAL_TOKEN = 'SHANHAI_PORTAL_TOKEN';
const PROBE = 'WP401_ENV_PROBE';
const ALIASED = 'WP401_ENV_ALIASED';

/** 环境回报夹具：initialize 正常应答；tools/call 回报子进程环境内的键名与探针值 */
const ENV_REPORT_SERVER: McpServerConfig = {
  command: process.execPath,
  args: ['-e', [
    "let buf = '';",
    "process.stdin.on('data', (d) => {",
    '  buf += d; let i;',
    "  while ((i = buf.indexOf('\\n')) >= 0) {",
    '    const line = buf.slice(0, i); buf = buf.slice(i + 1);',
    '    if (!line.trim()) continue;',
    '    const m = JSON.parse(line); let result = {};',
    "    if (m.method === 'initialize') result = { serverInfo: { name: 'env', version: '1.0.0' } };",
    '    else if (m.method === \'tools/call\') {',
    "      const names = Object.keys(process.env);",
    "      result = { content: [{ type: 'text', text: JSON.stringify({",
    "        portalKeys: names.filter((k) => k.toUpperCase() === 'SHANHAI_PORTAL_TOKEN'),",
    '        envKeyCount: names.length,',
    `        probe: process.env.${PROBE} ?? null,`,
    `        aliased: process.env.${ALIASED} ?? null,`,
    '      }) }] };',
    '    }',
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');",
    '  }',
    '});',
  ].join('\n')],
};

interface EnvReport {
  portalKeys: string[];
  envKeyCount: number;
  probe: string | null;
  aliased: string | null;
}

async function reportOf(transport: StdioMcpTransport): Promise<EnvReport> {
  const client = await McpClient.connect(transport);
  try {
    const result = await client.callTool('env', {});
    return JSON.parse(result.content[0].text ?? '{}') as EnvReport;
  } finally {
    await client.close();
  }
}

describe('TASK-401 F-19：MCP 子进程环境隔离门户 Token', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('父进程经环境配置门户 Token → stdio 工厂 spawn 的子进程环境不含该变量', async () => {
    vi.stubEnv(PORTAL_TOKEN, 'f'.repeat(64));
    const report = await reportOf(stdioTransportFactory(ENV_REPORT_SERVER));
    expect(report.portalKeys).toEqual([]); // 修前：['SHANHAI_PORTAL_TOKEN']
    expect(report.envKeyCount).toBeGreaterThan(0); // 只剔除门户 Token，其余环境照常继承
  });

  it('键名大小写不敏感：门户 Token 以非大写形态配置时同样被剔除', async () => {
    vi.stubEnv('shanhai_portal_token', 'f'.repeat(64));
    const report = await reportOf(stdioTransportFactory(ENV_REPORT_SERVER));
    expect(report.portalKeys).toEqual([]); // 修前：['shanhai_portal_token']
  });

  it('直接构造 StdioMcpTransport（缺省继承父环境）同样不继承门户 Token', async () => {
    vi.stubEnv(PORTAL_TOKEN, 'f'.repeat(64));
    const report = await reportOf(new StdioMcpTransport(ENV_REPORT_SERVER.command!, ENV_REPORT_SERVER.args!));
    expect(report.portalKeys).toEqual([]); // 修前：['SHANHAI_PORTAL_TOKEN']
  });

  it('envRefs 机制不变：`${VAR}` 引用值照常解析注入；显式引用门户 Token 属操作者显式接线，按引用键名注入', async () => {
    vi.stubEnv(PROBE, 'probe-value');
    vi.stubEnv(PORTAL_TOKEN, 'a'.repeat(64));
    const report = await reportOf(stdioTransportFactory({
      ...ENV_REPORT_SERVER,
      envRefs: { [PROBE]: '${WP401_ENV_PROBE}', [ALIASED]: '${SHANHAI_PORTAL_TOKEN}' },
    }));
    expect(report.probe).toBe('probe-value');
    expect(report.aliased).toBe('a'.repeat(64)); // envRefs 行为不变：引用什么就注入什么
    expect(report.portalKeys).toEqual([]); // 修前：['SHANHAI_PORTAL_TOKEN']（继承面与 envRefs 注入面是两回事）
  });

  it('envRefs 键名与门户 Token 同名（含大小写变体）→ 该键同样不落地：剔除对子进程环境整体生效，其余引用照常注入', async () => {
    vi.stubEnv(PROBE, 'probe-value');
    vi.stubEnv(PORTAL_TOKEN, 'a'.repeat(64));
    const report = await reportOf(stdioTransportFactory({
      ...ENV_REPORT_SERVER,
      envRefs: { [PROBE]: '${WP401_ENV_PROBE}', SHANHAI_PORTAL_TOKEN: '${SHANHAI_PORTAL_TOKEN}', shanhai_portal_token: '${SHANHAI_PORTAL_TOKEN}' },
    }));
    expect(report.probe).toBe('probe-value');
    expect(report.portalKeys).toEqual([]); // 修前：继承 + 同名引用 → ['SHANHAI_PORTAL_TOKEN']
  });

  it('未配置门户 Token 时子进程环境行为不变（无剔除副作用）', async () => {
    vi.stubEnv(PORTAL_TOKEN, undefined); // 未配置门户 Token（用例后由 unstubAllEnvs 还原）
    const report = await reportOf(stdioTransportFactory(ENV_REPORT_SERVER));
    expect(report.portalKeys).toEqual([]);
    expect(report.envKeyCount).toBeGreaterThan(0);
  });
});
