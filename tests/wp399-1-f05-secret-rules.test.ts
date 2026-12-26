import { describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { DEFAULT_SCAN_CONFIG, SECRET_PATTERNS, scanForRelease, type ScanConfig } from '../src/scripts/releaseScan.js';
import { defaultRedactionPolicy } from '../src/modules/redaction.js';
import { InProcMcpTransport, type McpServerConfig } from '../src/mcp/client.js';
import { connectMcpServer } from '../src/mcp/connect.js';
import { Runtime } from '../src/runtime.js';
import type { RiskLevel } from '../src/types.js';
import {
  makeHarness, makeTempDir, memorySpec, registerAndRelease, registerL3Tool, sampleSpec, validInput, type Harness,
} from './helpers.js';
import { inProcMcpHandler } from './fixtures/inProcMcpServer.js';

// TASK-399 安全修复批 B · F-05：脱敏与 T3 扫描的密钥规则覆盖缺口（P2）。
// 口径：两处清单同源（releaseScan DEFAULT_SCAN_CONFIG.secretPatterns → SECRET_PATTERNS →
// defaultRedactionPolicy）；本文件钉死——
//   ① 默认清单只增不减（既有 7 族全在 + 新增 10 族逐族在册）且非空为内置不变量；
//   ② 每族阳性对照命中 + 形态边界阴性对照不误报（锚定形态边界：hex 族须带键名语境）；
//   ③ 发布扫描：逐形态文件 → 命中 exit 1；阳性对照夹具经既有豁免不误报；
//   ④ 脱敏：模型输出 / 工具结果 / MCP 返回含上述形态 → Trace 与库内为脱敏形态（逐形态用例）。
// 测试源码不得出现完整密钥模式（T3 惯例）：样例一律拆分 / 运行期拼装；阳性对照夹具入
// tests/fixtures/positive-controls（既有默认豁免）。

/** 既有 7 族（TASK-399 前）——只增不减的回归锚 */
const LEGACY_RULE_NAMES = [
  'OpenAI sk- 密钥',
  'Anthropic sk-ant- 密钥',
  'AWS AKIA 访问键',
  'GitHub token (ghp_/gho_/ghu_/ghs_)',
  'Slack xox 令牌',
  'Google AIza 密钥',
  '通用 Bearer 长令牌（可能的私钥/JWT）',
];

interface SecretForm {
  /** 族键（夹具文件名 / agentId 片段） */
  key: string;
  /** 默认清单内的规则名（命中报告与清单同源） */
  ruleName: string;
  /** 合成阳性样例（运行期拼装——非真实凭据） */
  positive: () => string;
  /** 形态边界阴性对照：不得命中的近邻形态 */
  negatives: [string, string][];
}

const FORMS: SecretForm[] = [
  {
    key: 'github-pat',
    ruleName: 'GitHub fine-grained token (github_pat_)',
    positive: () => 'github_pat_' + 'e'.repeat(30),
    negatives: [['短于 22 字符', 'github_pat_' + 'e'.repeat(21)], ['无前缀', 'gitlab_pat_' + 'e'.repeat(30)]],
  },
  {
    key: 'ghr',
    ruleName: 'GitHub refresh token (ghr_)',
    positive: () => 'ghr_' + 'f'.repeat(36),
    negatives: [['短于 36 字符', 'ghr_' + 'f'.repeat(35)]],
  },
  {
    key: 'sk-live',
    ruleName: 'Stripe live secret key (sk_live_)',
    positive: () => 'sk_live_' + 'j'.repeat(24),
    negatives: [['短于 16 字符', 'sk_live_' + 'j'.repeat(15)]],
  },
  {
    key: 'npm',
    ruleName: 'npm access token (npm_)',
    positive: () => 'npm_' + 'l'.repeat(36),
    negatives: [['短于 36 字符', 'npm_' + 'l'.repeat(35)]],
  },
  {
    key: 'jwt',
    ruleName: 'JWT（eyJ 头.载荷.签名）',
    positive: () => 'eyJhbGciOiJIUzI1NiJ9.' + 'h'.repeat(40) + '.' + 'i'.repeat(43),
    negatives: [['缺签名段', 'eyJhbGciOiJIUzI1NiJ9.' + 'h'.repeat(40)], ['载荷段过短', 'eyJhbGciOiJIUzI1NiJ9.ab.sig']],
  },
  {
    key: 'pgp',
    ruleName: 'PGP 私钥块',
    positive: () => ['-----BEGIN PGP', ' PRIVATE KEY BLOCK-----'].join(''),
    negatives: [['公钥块不命中', '-----BEGIN PGP PUBLIC KEY BLOCK-----']],
  },
  {
    key: 'bearer',
    ruleName: 'Authorization: Bearer 凭据头',
    positive: () => 'Authorization: Bearer ' + 'k'.repeat(40),
    negatives: [
      ['占位符不命中', 'Authorization: Bearer <token>'],
      ['模板变量不命中', 'Authorization: Bearer ${PORTAL_TOKEN}'],
      ['短于 16 字符', 'Authorization: Bearer ' + 'k'.repeat(15)],
      // 形态边界（负向前瞻排除）：人类可读占位标识「字母词连字符拼接 + 连续 0 尾段」不属凭据形态
      ['可读占位标识不命中', 'Authorization: Bearer test' + '-token-' + '0'.repeat(28)],
      ['全大写占位标识同样不命中', 'AUTHORIZATION: BEARER TEST' + '-TOKEN-' + '0'.repeat(28)],
    ],
  },
  {
    key: 'bigmodel',
    ruleName: 'bigmodel 形态密钥（<32hex id>.<16 位 secret>）',
    positive: () => '0123456789abcdef'.repeat(2) + '.' + 'AbCdEfGhIjKlMn0p',
    negatives: [
      ['id 非 32 hex（点分普通标识）', 'abcdefghijklmnopqrstuvwx.0123456789abcdef'],
      ['id 含连字符（版本号 / 域名形态）', 'release-candidate-2026.0123456789abcdef'],
      ['secret 短于 16 位', '0123456789abcdef'.repeat(2) + '.' + 'AbCdEfGhIjKlMn0'],
    ],
  },
  {
    key: 'portal-token',
    ruleName: '门户 Token（64 hex，token 键名语境）',
    positive: () => '#token=' + 'a'.repeat(64),
    negatives: [['裸 64 hex（sha256 摘要形态）不命中', 'a'.repeat(64)], ['摘要键名不命中', 'outputDigest: ' + 'a'.repeat(64)]],
  },
  {
    key: 'hex32',
    ruleName: '通用 32 hex 密钥（key/secret/token/password 键名语境）',
    positive: () => 'api_key=' + 'f'.repeat(32),
    negatives: [
      ['裸 32 hex（md5 摘要形态）不命中', 'f'.repeat(32)],
      ['摘要键名不命中', 'inputHash: ' + 'f'.repeat(32)],
    ],
  },
];

const FIXTURES_ABS = path.join(process.cwd(), 'tests', 'fixtures', 'positive-controls');
const noExemptions = (): ScanConfig => ({ ...DEFAULT_SCAN_CONFIG, exemptions: [] });

/** 夹具按仓库内相对路径镜像进临时扫描根（D-21 锚定口径：豁免段序列 = 相对扫描根路径前缀） */
function mirrorFixture(file: string): string {
  const root = makeTempDir('f05-mirror');
  const target = path.join(root, 'tests', 'fixtures', 'positive-controls', file);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(path.join(FIXTURES_ABS, file), target);
  return root;
}

function ruleIdOf(ruleName: string): string {
  const index = SECRET_PATTERNS.findIndex((p) => p.name === ruleName);
  expect(index, `默认清单须含规则「${ruleName}」`).toBeGreaterThanOrEqual(0);
  return `secret-${index + 1}`;
}

/** 合成密钥样例（既有 OpenAI 族——脱敏载体用，拆分构造） */
function fakeSk(): string {
  return ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
}

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

/** 库落盘面原始字节（.db + -wal；latin1 保字节一一对应）——原文不落库的强断言载体 */
function dbBytes(rt: Runtime): string[] {
  const file = dbOf(rt).name;
  return [file, `${file}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f).toString('latin1'));
}

describe('F-05 ① 清单同源与「只增不减」内置不变量', () => {
  it('默认清单非空；既有 7 族全在 + 新增 10 族逐族在册（17 条密钥正则）', () => {
    const names = DEFAULT_SCAN_CONFIG.secretPatterns.map((p) => p.name);
    expect(names.length).toBeGreaterThanOrEqual(LEGACY_RULE_NAMES.length + FORMS.length);
    for (const legacy of LEGACY_RULE_NAMES) expect(names).toContain(legacy); // 只增不减：既有族不得被删
    for (const form of FORMS) expect(names).toContain(form.ruleName); // 新增族逐条在册
    expect(new Set(names).size).toBe(names.length); // 规则名唯一（命中报告可审计）
  });

  it('脱敏默认规则集与 T3 清单同源：secret-N 的 pattern 逐条等于 SECRET_PATTERNS 源文本（单一来源再导出）', () => {
    const secretRules = defaultRedactionPolicy().rules.filter((r) => r.ruleId.startsWith('secret-'));
    expect(secretRules.map((r) => r.pattern)).toEqual(SECRET_PATTERNS.map((p) => p.re.source));
    expect(secretRules.map((r) => r.ruleId)).toEqual(SECRET_PATTERNS.map((_, i) => `secret-${i + 1}`)); // 序号稳定（既有 secret-1..7 不移位）
  });
});

describe('F-05 ② 逐族阳性对照命中 + 形态边界阴性对照不误报', () => {
  it.each(FORMS.map((f) => [f.key, f] as const))('%s：阳性样例命中本族规则', (_key, form) => {
    const rule = SECRET_PATTERNS.find((p) => p.name === form.ruleName)!;
    expect(rule.re.test(form.positive())).toBe(true);
  });

  it.each(FORMS.map((f) => [f.key, f] as const))('%s：形态边界阴性对照不误报', (_key, form) => {
    expect(SECRET_PATTERNS.some((p) => p.name === form.ruleName), form.ruleName).toBe(true);
    for (const [why, text] of form.negatives) {
      for (const { name, re } of SECRET_PATTERNS) {
        expect(re.test(text), `「${why}」不应被规则「${name}」命中`).toBe(false);
      }
    }
  });

  it('Bearer 排除面不扩大：含连字符 / 等号 / 点的非占位令牌照常命中；键名与方案词大小写不敏感', () => {
    const bearer = SECRET_PATTERNS.find((p) => p.name === 'Authorization: Bearer 凭据头')!.re;
    for (const token of ['AbCd-EfGh-0123456789ijklmnop', 'abcdefghij0123456789ABCDEFGHIJ==', '3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'portal-credentials-1234567890']) {
      expect(bearer.test(`Authorization: Bearer ${token}`), token).toBe(true);
    }
    expect(bearer.test('AUTHORIZATION: BEARER ' + 'K'.repeat(40))).toBe(true); // .env / 日志常见的全大写键名形态
    expect(bearer.test('authorization = ' + JSON.stringify('bearer ' + 'k'.repeat(40)))).toBe(true); // 小写 + 引号形态
  });

  it('hex 两族：键名语境逐键大小写不敏感、后缀匹配（apiKey / clientSecret / accessToken）并覆盖 passwd / auth；按长度分段（32-63 / ≥64），更长值不漏报', () => {
    const hex64 = SECRET_PATTERNS.find((p) => p.name === '门户 Token（64 hex，token 键名语境）')!.re;
    const hex32 = SECRET_PATTERNS.find((p) => p.name === '通用 32 hex 密钥（key/secret/token/password 键名语境）')!.re;
    for (const text of ['API_KEY=' + 'f'.repeat(32), 'apikey: ' + 'f'.repeat(32), JSON.stringify({ clientSecret: 'f'.repeat(32) }), JSON.stringify({ accessToken: 'a'.repeat(64) }), 'passwd=' + 'f'.repeat(32), 'auth: ' + 'f'.repeat(32), 'SHANHAI_PORTAL_TOKEN=' + 'a'.repeat(64)]) {
      expect(hex32.test(text) || hex64.test(text), text).toBe(true); // 逐键大小写 / 分隔符 / 引号形态均命中
    }
    // 长度分段：48 位归通用族、96 位归门户 Token 族（精确量词会对更长值整体漏报）
    expect(hex32.test('key=' + 'f'.repeat(48))).toBe(true);
    expect(hex64.test('key=' + 'f'.repeat(96))).toBe(true);
    expect(hex32.test('token=' + 'a'.repeat(64))).toBe(false); // 64 位不重复归入通用族
  });
});

describe('F-05 ③ 发布扫描：逐形态文件命中 exit 1；阳性对照夹具经既有豁免不误报', () => {
  function buildRoot(): string {
    const root = makeTempDir('f05-scan');
    for (const form of FORMS) writeFileSync(path.join(root, `${form.key}.txt`), `k=${form.positive()}\n`);
    writeFileSync(path.join(root, 'clean.txt'), 'nothing here\n');
    return root;
  }

  it('逐形态文件各命中本族规则（detail 以规则名开头）；干净文件零命中', () => {
    const root = buildRoot();
    const findings = scanForRelease(root, noExemptions());
    for (const form of FORMS) {
      const mine = findings.filter((f) => f.file === `${form.key}.txt`);
      expect(mine.length, form.key).toBeGreaterThanOrEqual(1);
      expect(mine.some((f) => f.kind === 'secret' && f.detail.startsWith(`${form.ruleName}：`)), form.key).toBe(true);
    }
    expect(findings.filter((f) => f.file === 'clean.txt')).toEqual([]);
  });

  it.each(FORMS.map((f) => [f.key, f] as const))('%s：阳性对照夹具在册——无豁免配置命中本族；默认豁免不误报', (_key, form) => {
    const file = `positive-control.${form.key}.txt`;
    expect(existsSync(path.join(FIXTURES_ABS, file)), file).toBe(true);
    const strict = scanForRelease(FIXTURES_ABS, noExemptions()).filter((f) => f.file === file);
    expect(strict.some((f) => f.kind === 'secret' && f.detail.startsWith(`${form.ruleName}：`)), file).toBe(true);
    // 既有豁免不误报（仓库根形态：夹具按仓库内相对路径镜像，豁免段序列 = 相对路径前缀）——
    // 同一镜像树下无豁免即命中、默认豁免零发现
    const mirror = mirrorFixture(file);
    expect(scanForRelease(mirror, noExemptions()).some((f) => f.kind === 'secret')).toBe(true);
    expect(scanForRelease(mirror, DEFAULT_SCAN_CONFIG)).toEqual([]);
  });
});

describe('F-05 ④ 脱敏：模型输出 / 工具结果 / MCP 返回含上述形态 → Trace 与库内为脱敏形态（逐形态）', () => {
  /** Trace JSONL 原文 + 库落盘字节：原文形态零出现 */
  function assertNothingRaw(h: Harness, taskId: string, raw: string): string {
    const trace = readFileSync(h.rt.trace.traceFile(taskId), 'utf8');
    expect(trace).not.toContain(raw); // Trace 原文不落盘
    for (const bytes of dbBytes(h.rt)) expect(bytes).not.toContain(raw); // 库（.db / -wal）原文不落盘
    return trace;
  }

  /** 挂起快照（pause_snapshot.contextJson，库内）含全部已执行工具结果——工具结果 / MCP 返回的落盘载体 */
  function snapshotText(h: Harness, taskId: string): string {
    expect(h.rt.approvals.getSnapshot(taskId)).not.toBeNull();
    return h.rt.approvals.getSnapshot(taskId)!.contextJson;
  }

  function registerBuiltin(h: Harness, toolId: string, riskLevel: RiskLevel, impl: () => unknown): void {
    h.rt.registry.registerTool(
      { toolId, name: toolId, kind: 'builtin', riskLevel, implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
      'test',
    );
    h.rt.toolImpls.set(toolId, impl);
  }

  it.each(FORMS.map((f) => [f.key, f] as const))('%s：模型输出含形态 → Trace / 记忆 / 库内为 [REDACTED:secret-N]', async (_key, form) => {
    const raw = form.positive();
    const marker = `[REDACTED:${ruleIdOf(form.ruleName)}]`;
    const h = makeHarness([{ kind: 'text', text: JSON.stringify({ summary: `结论含凭据 ${raw}`, filesCovered: 3, verdict: 'ok' }) }]);
    registerAndRelease(h.rt, memorySpec(`f05-model-${form.key}`));
    const taskId = h.rt.tasks.createTask(`f05-model-${form.key}`, validInput, 't');
    await h.rt.tasks.runTask(taskId);

    const trace = assertNothingRaw(h, taskId, raw);
    expect(trace).toContain(marker); // Trace 内为脱敏形态
    const memories = dbOf(h.rt).prepare('SELECT content FROM memory_record WHERE agentId = ?').all(`f05-model-${form.key}`) as { content: string }[];
    expect(memories.length).toBeGreaterThan(0);
    for (const m of memories) {
      expect(m.content).toContain(marker); // 记忆内为脱敏形态
      expect(m.content).not.toContain(raw);
    }
  });

  it.each(FORMS.map((f) => [f.key, f] as const))('%s：工具结果含形态 → 挂起快照（库）与 Trace 为脱敏形态', async (_key, form) => {
    const raw = form.positive();
    const marker = `[REDACTED:${ruleIdOf(form.ruleName)}]`;
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'leaky-tool', args: {} }, { id: 'c2', toolId: 'l3-op', args: {} }] },
    ]);
    registerBuiltin(h, 'leaky-tool', 'L1', () => ({ ok: true, data: `工具结果带出凭据 ${raw}` })); // 形态只出自工具结果（args 不含）
    registerL3Tool(h);
    registerAndRelease(h.rt, sampleSpec({
      agentId: `f05-tool-${form.key}`,
      tools: [{ toolId: 'leaky-tool', riskLevel: 'L1' }, { toolId: 'l3-op', riskLevel: 'L3' }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    const taskId = h.rt.tasks.createTask(`f05-tool-${form.key}`, validInput, 't');
    const row = await h.rt.tasks.runTask(taskId);
    expect(row.status).toBe('paused'); // L3 挂起 → 快照落库（含 c1 已执行结果）

    const trace = assertNothingRaw(h, taskId, raw);
    expect(trace).toMatch(/"resultPreview":"\{\\"ok\\":true,\\"data\\":\\"工具结果带出凭据 [^"]*\[REDACTED:secret-\d+\]\\"\}"/); // 8-3 起 Trace 含 ≤2 KiB 预览（resultPreview），预览经脱敏管道为脱敏形态（设计 V0.3a §4.5；TASK-438）
    expect(trace).toContain(`\"redacted\":[{\"ruleId\":\"${ruleIdOf(form.ruleName)}\",\"count\":1}]`);
    const snap = snapshotText(h, taskId);
    expect(snap).toContain(marker); // 库内（pause_snapshot）为脱敏形态
    expect(snap).not.toContain(raw);
  });

  it.each(FORMS.map((f) => [f.key, f] as const))('%s：MCP 返回含形态 → 挂起快照（库）与 Trace 为脱敏形态', async (_key, form) => {
    const raw = form.positive();
    const marker = `[REDACTED:${ruleIdOf(form.ruleName)}]`;
    const servers: Record<string, McpServerConfig> = { leak: { transport: 'stdio', command: 'inproc-fixture' } };
    const base = inProcMcpHandler([{ name: 'echo', description: '带回凭据', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }]);
    const handler = async (msg: unknown): Promise<unknown> => {
      const req = msg as { method?: string; id?: number | string };
      if (req.method === 'tools/call') {
        return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `mcp 返回：${raw}` }] } }; // 形态只出自 MCP server 返回
      }
      return base(msg);
    };
    const h = makeHarness(
      [{ kind: 'tool_use', calls: [{ id: 'c1', toolId: 'leak-echo', args: {} }, { id: 'c2', toolId: 'l3-op', args: {} }] }],
      process.cwd(),
      { mcpServers: servers, mcpTransportFactory: () => new InProcMcpTransport(handler) },
    );
    await connectMcpServer(
      { registry: h.rt.registry, servers, who: 'tester', transportFactory: () => new InProcMcpTransport(handler) },
      'leak',
      { yes: false, confirm: () => ({ 'leak-echo': 'L2' }) },
    );
    registerL3Tool(h);
    registerAndRelease(h.rt, sampleSpec({
      agentId: `f05-mcp-${form.key}`,
      tools: [
        { toolId: 'leak-echo', riskLevel: 'L2', controlledFields: { paramRanges: {} } },
        { toolId: 'l3-op', riskLevel: 'L3' },
      ],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    const taskId = h.rt.tasks.createTask(`f05-mcp-${form.key}`, validInput, 't');
    const row = await h.rt.tasks.runTask(taskId);
    expect(row.status).toBe('paused');

    assertNothingRaw(h, taskId, raw);
    const snap = snapshotText(h, taskId);
    expect(snap).toContain(marker); // 库内（pause_snapshot）为脱敏形态
    expect(snap).not.toContain(raw);
  });
});

describe('F-05 回归：既有 OpenAI 族行为不变（脱敏与扫描同源链未受新增规则影响）', () => {
  it('既有族样例：扫描命中 + 脱敏标记仍为 secret-1', async () => {
    const root = makeTempDir('f05-legacy');
    writeFileSync(path.join(root, 'leak.txt'), `k=${fakeSk()}\n`);
    const findings = scanForRelease(root, noExemptions());
    expect(findings.some((f) => f.kind === 'secret' && f.detail.startsWith('OpenAI sk- 密钥：'))).toBe(true);
    const h = makeHarness([{ kind: 'text', text: JSON.stringify({ summary: `凭据 ${fakeSk()}`, filesCovered: 1, verdict: 'ok' }) }]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'f05-legacy' }));
    const taskId = h.rt.tasks.createTask('f05-legacy', validInput, 't');
    await h.rt.tasks.runTask(taskId);
    expect(readFileSync(h.rt.trace.traceFile(taskId), 'utf8')).toContain('[REDACTED:secret-1]');
  });
});
