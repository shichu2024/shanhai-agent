import { describe, expect, it, afterEach, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigError, type RuntimeConfig, loadRuntimeConfig } from '../src/config.js';
import { defaultRedactionPolicy, redactString } from '../src/modules/redaction.js';
import { SECRET_PATTERNS } from '../src/scripts/releaseScan.js';
import { Runtime } from '../src/runtime.js';
import { MockProvider } from '../src/providers/mock.js';
import {
  fakeSecret, makeHarness, makeTempDir, registerAndRelease, registerL3Tool, sampleSpec, validInput, validOutput, WHITELIST,
} from './helpers.js';

// TASK-405 · T3 终审延后项主项：照抄配置模板会关掉运行时密钥脱敏（高）。
// 缺陷：README 引导 `cp config.example.json config.local.json`，模板 redaction.rules 只有 email 一条；
// `loadRuntimeConfig` 在 raw.redaction.rules 存在时整体替换默认规则集 → 按 README 操作的运行时脱敏规则只剩 email，
// 默认密钥族（TASK-399 新增 10 族在内）在 Trace / 库 / 记忆内不脱敏（F-07「本地配置静默削弱」的运行时同型）。
// 修复口径（裁定）：
//   结果 = 默认规则集 + 本地新增条目（按 ruleId 去重）；本地无法删减默认密钥族；
//   同 ruleId 条目（与默认同名 / 本地之间重复）丢弃并 stderr 告警；rules: [] 不生效并告警一次；
//   有追加时 stderr 输出一行「本地 redaction 追加 N 条」及各 ruleId；零追加且无丢弃时不输出；
//   模板不再带 rules；程序化注入 RuntimeOptions.redaction 与各模块构造函数缺省规则集不变（非配置面）。
//   返修 R1（决策官裁决）：rules 不是数组 → ConfigError 拒绝启动（fail-fast，不降级运行——与同文件 providers / portal /
//   mcpServers 畸形配置先例同构；告警降级会丢掉操作者想追加的那一族）；rules 省略或 null 视同省略。
// 不扩面：条目形状非法（缺 ruleId / pattern）静默过滤、非法正则运行期跳过——既有处理本批不动。

const defaults = defaultRedactionPolicy();
const N = defaults.rules.length; // 密钥族 + email（条数以默认规则集实测为准，不硬编码）
const EMAIL_PATTERN = '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}';

afterEach(() => vi.restoreAllMocks());

/** 经配置文件路径加载（cwd 无关：SHANHAI_CONFIG 指向临时文件）；返回加载结果与 stderr 行 */
function load(redaction: unknown): { cfg: RuntimeConfig; errs: string[] } {
  const dir = makeTempDir('cfg');
  const file = path.join(dir, 'config.json');
  const config: Record<string, unknown> = {
    providers: { anthropic: { baseUrl: 'http://localhost:9', authTokenEnv: 'WP405_TOK', models: ['mock-model'] } },
  };
  if (redaction !== undefined) config.redaction = redaction;
  writeFileSync(file, JSON.stringify(config));
  const errs: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: string) => {
    errs.push(line);
  });
  const cfg = loadRuntimeConfig({ SHANHAI_CONFIG: file, WP405_TOK: 'tok' } as NodeJS.ProcessEnv);
  return { cfg, errs };
}

function ruleIdOf(ruleName: string): string {
  const index = SECRET_PATTERNS.findIndex((p) => p.name === ruleName);
  expect(index, `默认清单须含规则「${ruleName}」`).toBeGreaterThanOrEqual(0);
  return `secret-${index + 1}`;
}

/** 默认清单内某族的脱敏标记（命中替换为 [REDACTED:<ruleId>]） */
function markerOf(ruleName: string): string {
  return `[REDACTED:${ruleIdOf(ruleName)}]`;
}

describe('主项 ①：照抄模板形态不再削弱脱敏——默认规则集不可删减', () => {
  it('旧模板形态（仅 email 一条）→ 加载结果 = 默认规则集全量；同 ID 本地条目不生效并告警', () => {
    const { cfg, errs } = load({ rules: [{ ruleId: 'email', pattern: EMAIL_PATTERN }] });
    expect(cfg.redaction.rules).toHaveLength(N); // 修前 1
    expect(cfg.redaction.rules).toEqual(defaults.rules);
    expect(errs.join('\n')).toContain('email');
    expect(errs.join('\n')).not.toContain('本地 redaction 追加'); // 零追加 → 无追加行
  });

  it('rules: [] → 仅默认规则集 + stderr 告警一次（空规则集不再生效）', () => {
    const { cfg, errs } = load({ rules: [] });
    expect(cfg.redaction.rules).toEqual(defaults.rules);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('空数组');
  });

  it('只写自定义条目 → 默认密钥族逐条保留在前（顺序：默认在前、本地在后）', () => {
    const { cfg } = load({ rules: [{ ruleId: 'internal', pattern: 'INTERNAL-[0-9]{4}' }] });
    expect(cfg.redaction.rules.slice(0, N)).toEqual(defaults.rules);
    expect(cfg.redaction.rules).toHaveLength(N + 1);
  });

  it('同 ruleId 换 pattern（借默认 ID 注入永不命中正则）→ 丢弃本地条目、默认 pattern 保留', () => {
    const never = '(?!)';
    const { cfg, errs } = load({ rules: [{ ruleId: 'secret-1', pattern: never }, { ruleId: 'email', pattern: never }] });
    expect(cfg.redaction.rules).toEqual(defaults.rules);
    expect(errs.join('\n')).toContain('secret-1');
    expect(errs.join('\n')).toContain('email');
    expect(redactString(`k=${fakeSecret()}`, cfg.redaction)).toBe(`k=${markerOf('OpenAI sk- 密钥')}`); // 默认规则照常命中
  });
});

describe('主项 ②：本地 rules 只增不减（追加合并）', () => {
  it('新 ruleId 条目追加生效 + stderr 一行「本地 redaction 追加 N 条」及各 ruleId', () => {
    const { cfg, errs } = load({ rules: [{ ruleId: 'internal', pattern: 'INTERNAL-[0-9]{4}' }, { ruleId: 'phone', pattern: '1[3-9][0-9]{9}' }] });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('本地 redaction 追加 2 条');
    expect(errs[0]).toContain('internal');
    expect(errs[0]).toContain('phone');
    // 追加规则生效，默认规则不受影响
    expect(redactString('INTERNAL-1234', cfg.redaction)).toBe('[REDACTED:internal]');
    expect(redactString('13800138000', cfg.redaction)).toBe('[REDACTED:phone]');
    expect(redactString(`k=${fakeSecret()}`, cfg.redaction)).toBe(`k=${markerOf('OpenAI sk- 密钥')}`);
  });

  it('本地条目之间 ruleId 重复 → 保留首个并告警', () => {
    const { cfg, errs } = load({ rules: [{ ruleId: 'dup', pattern: 'AAAABBBB' }, { ruleId: 'dup', pattern: 'CCCCDDDD' }] });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId: 'dup', pattern: 'AAAABBBB' }]);
    expect(errs.join('\n')).toContain('dup');
    expect(errs.join('\n')).toContain('重复');
    expect(errs.join('\n')).toContain('本地 redaction 追加 1 条');
  });

  it('混合：同默认 ID + 本地重复 + 新增 → 仅新增条目入集', () => {
    const { cfg, errs } = load({
      rules: [
        { ruleId: 'email', pattern: EMAIL_PATTERN },
        { ruleId: 'dup', pattern: 'AAAABBBB' },
        { ruleId: 'dup', pattern: 'CCCCDDDD' },
        { ruleId: 'extra', pattern: 'EXTRA-[0-9]+' },
      ],
    });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId: 'dup', pattern: 'AAAABBBB' }, { ruleId: 'extra', pattern: 'EXTRA-[0-9]+' }]);
    expect(errs).toHaveLength(3); // email 同名告警 + dup 重复告警 + 追加行
    expect(errs[2]).toContain('本地 redaction 追加 2 条：dup、extra');
  });

  it('既有 scope 装饰字段仍被忽略（条目本身被接受；零迁移）', () => {
    const { cfg } = load({ rules: [{ ruleId: 'scoped', pattern: 'SCOPED-[0-9]+', scope: 'input' }] });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId: 'scoped', pattern: 'SCOPED-[0-9]+' }]);
  });
});

describe('主项 ③：无本地段 / 无影响时零 stderr 输出（只在产生实际影响时输出）', () => {
  it.each([
    ['无 redaction 段', undefined],
    ['空 redaction 段', {}],
    ['rules 省略', { $comment: '模板注释' }],
    ['redaction: null', null],
  ])('%s → 默认规则集、stderr 零输出', (_why, redaction) => {
    const { cfg, errs } = load(redaction);
    expect(cfg.redaction.rules).toEqual(defaults.rules);
    expect(errs).toEqual([]);
  });

  it('每次加载返回独立的策略对象（不与默认规则集或其他加载结果共享引用）', () => {
    const first = load({ rules: [{ ruleId: 'internal', pattern: 'INTERNAL-[0-9]{4}' }] }).cfg.redaction;
    const second = load({ rules: [{ ruleId: 'other', pattern: 'OTHER-[0-9]+' }] }).cfg.redaction;
    const plain = load(undefined).cfg.redaction;
    expect(first).not.toBe(second);
    expect(first.rules).not.toBe(second.rules);
    expect(plain.rules).toEqual(defaults.rules);
    expect(plain.rules).not.toBe(defaults.rules);
    expect(first.rules.slice(N).map((r) => r.ruleId)).toEqual(['internal']); // 后一次加载的追加不串入前一次
    expect(second.rules.slice(N).map((r) => r.ruleId)).toEqual(['other']);
  });
});

describe('主项 ④：形状非法与非法正则的既有处理不动（不扩面）', () => {
  it('缺 ruleId / pattern 的条目与非对象条目静默过滤（不追加、不抛）', () => {
    const { cfg, errs } = load({
      rules: [{ ruleId: 'x' }, { pattern: 'abc' }, { ruleId: 1, pattern: 'abc' }, { ruleId: 'x', pattern: 5 }, null, 'text', 42, { ruleId: 'ok', pattern: 'ZZZ' }],
    });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId: 'ok', pattern: 'ZZZ' }]);
    expect(errs).toHaveLength(1); // 仅追加行，无形状告警（既有静默过滤）
    expect(errs[0]).toContain('本地 redaction 追加 1 条：ok');
  });

  it('非法正则条目仍被接受（运行期跳过，不炸管道）', () => {
    const { cfg, errs } = load({ rules: [{ ruleId: 'bad', pattern: '(' }] });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId: 'bad', pattern: '(' }]);
    expect(errs.join('\n')).toContain('本地 redaction 追加 1 条：bad');
    expect(redactString(`k=${fakeSecret()}`, cfg.redaction)).toBe(`k=${markerOf('OpenAI sk- 密钥')}`);
  });
});

describe('主项 ⑤：rules 非数组（畸形节）→ ConfigError 拒绝启动（fail-fast，不降级运行）', () => {
  it.each([
    ['字符串', 'INTERNAL-[0-9]{4}'],
    ['对象', { ruleId: 'x', pattern: 'abc' }],
    ['数字', 1],
    ['布尔', true],
  ])('rules 为%s → ConfigError（文案面向用户：必须是数组 + 拒绝启动）', (_why, rules) => {
    let caught: unknown;
    try {
      load({ rules });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain('redaction.rules 必须为数组');
    expect((caught as Error).message).toContain('拒绝启动');
  });

  it('rules: null 视同省缺 → 默认规则集、不抛、stderr 零输出（修前 null 走 falsy 分支，既有行为保持）', () => {
    const { cfg, errs } = load({ rules: null });
    expect(cfg.redaction.rules).toEqual(defaults.rules);
    expect(errs).toEqual([]);
  });
});

describe('主项 ⑥：日志可信度——本地值含控制字符时 stderr 行内转义，不得伪造一行', () => {
  it('ruleId 含换行 / 回车 / ESC → 追加行单行输出，控制字符为 \\uXXXX 可见形态', () => {
    const ruleId = 'evil\n本地 redaction 追加 99 条：伪造\r\u001b[2K\u001b]0;标题\u0007\u2028\u0085\u007f';
    const { cfg, errs } = load({ rules: [{ ruleId, pattern: 'ZZZ' }] });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId, pattern: 'ZZZ' }]); // 规则本体不被改写
    expect(errs).toHaveLength(1);
    expect(errs[0]).not.toContain('\n');
    expect(errs[0]).not.toContain('\r');
    expect(errs[0]).not.toContain('\u001b');
    expect(errs[0]).not.toContain('\u2028');
    expect(errs[0]).toContain('本地 redaction 追加 1 条：evil\\u000A本地 redaction 追加 99 条：伪造\\u000D\\u001B[2K\\u001B]0;标题\\u0007\\u2028\\u0085\\u007F');
  });

  it('本地重复 ruleId 的丢弃告警同样转义本地 ruleId（与默认同名的告警行按构造不含控制字符——ID 须等于默认 ID）', () => {
    const { cfg, errs } = load({ rules: [{ ruleId: 'dup\n伪造行', pattern: 'AAAABBBB' }, { ruleId: 'dup\n伪造行', pattern: 'CCCCDDDD' }] });
    expect(cfg.redaction.rules).toEqual([...defaults.rules, { ruleId: 'dup\n伪造行', pattern: 'AAAABBBB' }]);
    expect(errs).toHaveLength(2); // 重复告警 + 追加行
    expect(errs[0]).not.toContain('\n');
    expect(errs[0]).toContain('ruleId「dup\\u000A伪造行」重复');
    expect(errs[1]).toContain('本地 redaction 追加 1 条：dup\\u000A伪造行');
  });

  it('普通 ruleId 原样输出（转义对无控制字符的值为恒等）', () => {
    const { errs } = load({ rules: [{ ruleId: '内部-规则_id-1', pattern: 'ZZZ' }] });
    expect(errs[0]).toContain('本地 redaction 追加 1 条：内部-规则_id-1');
  });
});

describe('主项 ⑦：模板 config.example.json 不再带 rules；照抄模板 = 默认规则集', () => {
  it('模板 redaction 段无 rules 键（$comment 除外）', () => {
    const template = JSON.parse(readFileSync(path.join(process.cwd(), 'config.example.json'), 'utf8')) as { redaction: Record<string, unknown> };
    expect(Object.keys(template.redaction).filter((k) => !k.startsWith('$'))).toEqual([]);
    expect(template.redaction.$comment).toContain('只增不减');
    // 返修 R1（反方 #4）：说明性文案不硬编码默认清单条数（默认清单增长后不过期）
    expect(template.redaction.$comment).toContain('密钥族 + email');
    expect(template.redaction.$comment).not.toMatch(/\d+\s*族/);
  });

  it('模板原样经配置文件路径加载（仅注入密钥环境变量）→ 默认规则集全量、stderr 零输出', () => {
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => {
      errs.push(line);
    });
    const cfg = loadRuntimeConfig({ SHANHAI_CONFIG: path.join(process.cwd(), 'config.example.json'), SHANHAI_ANTHROPIC_AUTH_TOKEN: 'tok' } as NodeJS.ProcessEnv);
    expect(cfg.redaction.rules).toEqual(defaults.rules);
    expect(errs).toEqual([]);
  });
});

describe('主项 ⑧：端到端——配置加载出的策略进 Runtime，默认密钥族在落盘面为脱敏形态', () => {
  it('旧模板形态配置（仅 email）→ 模型输出含新增族 / 既有族密钥：Trace 与库内为 [REDACTED:secret-N]', async () => {
    const { cfg } = load({ rules: [{ ruleId: 'email', pattern: EMAIL_PATTERN }] });
    const githubPat = 'github_pat_' + 'e'.repeat(30);
    const h = makeHarness(
      [{ kind: 'text', text: JSON.stringify({ summary: `凭据 ${githubPat} 与 ${fakeSecret()}，联系 a@b.co`, filesCovered: 1, verdict: 'ok' }) }],
      process.cwd(),
      { redaction: cfg.redaction },
    );
    registerAndRelease(h.rt, sampleSpec({ agentId: 'wp405-e2e-model' }));
    const taskId = h.rt.tasks.createTask('wp405-e2e-model', validInput, 't');
    await h.rt.tasks.runTask(taskId);
    const trace = readFileSync(h.rt.trace.traceFile(taskId), 'utf8');
    expect(trace).not.toContain(githubPat); // 修前：仅 email 规则 → 密钥原文落 Trace
    expect(trace).not.toContain(fakeSecret());
    expect(trace).toContain(markerOf('GitHub fine-grained token (github_pat_)'));
    expect(trace).toContain(markerOf('OpenAI sk- 密钥'));
    expect(trace).toContain('[REDACTED:email]'); // 本地同 ID 条目不生效，但 email 属默认规则集——照常脱敏
  });

  it('旧模板形态配置 → 工具结果含密钥：挂起快照（库）为脱敏形态', async () => {
    const { cfg } = load({ rules: [{ ruleId: 'email', pattern: EMAIL_PATTERN }] });
    const h = makeHarness(
      [{ kind: 'tool_use', calls: [{ id: 'c1', toolId: 'leaky-tool', args: {} }, { id: 'c2', toolId: 'l3-op', args: {} }] }],
      process.cwd(),
      { redaction: cfg.redaction },
    );
    h.rt.registry.registerTool(
      { toolId: 'leaky-tool', name: 'leaky-tool', kind: 'builtin', riskLevel: 'L1', implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
      'test',
    );
    h.rt.toolImpls.set('leaky-tool', () => ({ ok: true, data: `npm_${'l'.repeat(36)}` }));
    registerL3Tool(h);
    registerAndRelease(h.rt, sampleSpec({
      agentId: 'wp405-e2e-tool',
      tools: [{ toolId: 'leaky-tool', riskLevel: 'L1' }, { toolId: 'l3-op', riskLevel: 'L3' }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    const taskId = h.rt.tasks.createTask('wp405-e2e-tool', validInput, 't');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('paused');
    const snap = h.rt.approvals.getSnapshot(taskId)!.contextJson;
    expect(snap).not.toContain(`npm_${'l'.repeat(36)}`); // 修前：密钥原文落库
    expect(snap).toContain(markerOf('npm access token (npm_)'));
  });
});

describe('主项 ⑨：作用域——程序化注入 RuntimeOptions.redaction 不合并（代码级注入面不变）', () => {
  function makeRuntime(redaction: { rules: { ruleId: string; pattern: string }[] }): { rt: Runtime; dataDir: string } {
    const repoRoot = process.cwd();
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('inj', () => rt?.close());
    rt = Runtime.withProvider(new MockProvider([{ kind: 'text', text: JSON.stringify(validOutput()) }]), WHITELIST, dataDir, repoRoot, redaction);
    rt.startup('test');
    return { rt, dataDir };
  }

  it('注入空规则集 → 管道生效但无命中（原文入 Trace），不被默认规则集追加', async () => {
    const { rt } = makeRuntime({ rules: [] });
    registerAndRelease(rt, sampleSpec({ agentId: 'wp405-inj-empty' }));
    const taskId = rt.tasks.createTask('wp405-inj-empty', { topic: `输入含密钥 ${fakeSecret()}` }, 't');
    await rt.tasks.runTask(taskId);
    expect(readFileSync(rt.trace.traceFile(taskId), 'utf8')).toContain(fakeSecret());
  });

  it('注入仅自定义规则 → 仅自定义规则生效（整体替换语义，测试 / 嵌入方既有契约）', async () => {
    const { rt } = makeRuntime({ rules: [{ ruleId: 'marker', pattern: 'ZZMARKER' }] });
    registerAndRelease(rt, sampleSpec({ agentId: 'wp405-inj-marker' }));
    const taskId = rt.tasks.createTask('wp405-inj-marker', { topic: `标记 ZZMARKER 与密钥 ${fakeSecret()}` }, 't');
    await rt.tasks.runTask(taskId);
    const trace = readFileSync(rt.trace.traceFile(taskId), 'utf8');
    expect(trace).toContain('[REDACTED:marker]');
    expect(trace).toContain(fakeSecret());
  });
});
