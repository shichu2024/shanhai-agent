import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SCAN_CONFIG, SECRET_PATTERNS, runReleaseScanCli, scanForRelease, type ScanConfig } from '../src/scripts/releaseScan.js';
import { defaultRedactionPolicy, redactEventPayload, redactString } from '../src/modules/redaction.js';
import { makeTempDir } from './helpers.js';

// TASK-485（第八阶段 8D 走查遗留项 D-6）：发布安全扫描把长标识误报为密钥——扫描侧为 sk 前缀的三条密钥规则加词边界。
// 裁决：扫描加词边界，脱敏不动。本文件钉死——
//   ① 规则清单源文本不变：17 条规则的 name / pattern 与顺序同基线（main 562c7aa）逐字相同；扫描侧字段只标在三条 sk 前缀规则上；
//   ② 扫描：词尾长标识（task- / risk- / desk- 起头）不再命中；凭据样本在各种前导字符后照常命中；
//       被排除的词尾候选不掩盖同一文件内其后的凭据样本；
//   ③ 脱敏：对同样的输入，输出与基线逐字相同（词尾标识仍被遮掉，凭据样本仍被遮掉）；SECRET_PATTERNS 不带边界；
//   ④ 本地 scan 段追加的规则没有扫描侧字段 → 按原样生效（不加边界）。
// 测试源码不得出现完整密钥模式（T3 惯例）：凭据样例一律运行期拼装；误报样本可以原样书写。

type ScanRule = ScanConfig['secretPatterns'][number];

/** 基线（main 562c7aa）的 17 条密钥规则——逐字钉死（只增不减；源文本与顺序不变） */
const BASELINE_RULES: { name: string; pattern: string }[] = [
  { name: 'OpenAI sk- 密钥', pattern: 'sk-[A-Za-z0-9_-]{20,}' },
  { name: 'Anthropic sk-ant- 密钥', pattern: 'sk-ant-[A-Za-z0-9_-]{20,}' },
  { name: 'AWS AKIA 访问键', pattern: 'AKIA[0-9A-Z]{16}' },
  { name: 'GitHub token (ghp_/gho_/ghu_/ghs_)', pattern: 'gh[pous]_[A-Za-z0-9]{36,}' },
  { name: 'Slack xox 令牌', pattern: 'xox[abprs]-[A-Za-z0-9-]{10,}' },
  { name: 'Google AIza 密钥', pattern: 'AIza[0-9A-Za-z_-]{35}' },
  { name: '通用 Bearer 长令牌（可能的私钥/JWT）', pattern: '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----' },
  { name: 'GitHub fine-grained token (github_pat_)', pattern: 'github_pat_[A-Za-z0-9_]{22,}' },
  { name: 'GitHub refresh token (ghr_)', pattern: 'ghr_[A-Za-z0-9]{36,}' },
  { name: 'Stripe live secret key (sk_live_)', pattern: 'sk_live_[A-Za-z0-9]{16,}' },
  { name: 'npm access token (npm_)', pattern: 'npm_[A-Za-z0-9]{36,}' },
  { name: 'JWT（eyJ 头.载荷.签名）', pattern: '(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*' },
  { name: 'PGP 私钥块', pattern: '-----BEGIN PGP PRIVATE KEY BLOCK-{5}' },
  {
    name: 'Authorization: Bearer 凭据头',
    pattern:
      "[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn][\"']?\\s*[:=]\\s*[\"']?[Bb][Ee][Aa][Rr][Ee][Rr]\\s+(?![A-Za-z]+(?:-[A-Za-z]+)+-0{8,}(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9._~+/=-]{16,}",
  },
  {
    name: 'bigmodel 形态密钥（<32hex id>.<16 位 secret>）',
    pattern: '(?<![A-Za-z0-9.])[0-9A-Fa-f]{32}\\.[A-Za-z0-9]{16}(?![A-Za-z0-9])',
  },
  {
    name: '门户 Token（64 hex，token 键名语境）',
    pattern:
      "(?:[Kk][Ee][Yy]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Pp][Aa][Ss][Ss][Ww][Dd]|[Aa][Uu][Tt][Hh])[\"']?\\s*[:=]\\s*[\"']?[0-9A-Fa-f]{64,}(?![0-9A-Za-z])",
  },
  {
    name: '通用 32 hex 密钥（key/secret/token/password 键名语境）',
    pattern:
      "(?:[Kk][Ee][Yy]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Pp][Aa][Ss][Ss][Ww][Dd]|[Aa][Uu][Tt][Hh])[\"']?\\s*[:=]\\s*[\"']?[0-9A-Fa-f]{32,63}(?![0-9A-Za-z])",
  },
];

/** 本批加词边界的三条规则（清单第 1、2、10 条；顺序即清单顺序） */
const SK_RULES = [
  { rule: 'OpenAI sk- 密钥', sample: () => ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join(''), hits: 1 },
  // sk-ant- 形态同时满足 OpenAI 族 → 双正则各报一条（基线既有口径）
  { rule: 'Anthropic sk-ant- 密钥', sample: () => ['sk-ant-api', '03-bbbbbbbbbb', 'bbbbbbbbbbbbbb'].join(''), hits: 2 },
  { rule: 'Stripe live secret key (sk_live_)', sample: () => 'sk_live_' + 'j'.repeat(24), hits: 1 },
];

/** 8D 走查 D-6 的原始形态：截图文件名里的长标识（以 sk 结尾的词 task- 起头，后接 20 个以上字母或连字符） */
const D6_IDENTIFIER = 'task-input-history-block-status-lines';

/** 词尾误报样本（可原样书写）：命中起点紧挨着前一个词的末字母 */
const WORD_TAIL_FILES: Record<string, string> = {
  'fp-task.txt': `x=${D6_IDENTIFIER}\n`,
  'fp-risk.txt': 'x=risk-assessment-summary-panel-hidden-flag\n',
  'fp-desk.txt': 'x=desk-reference-layout-overview-notes\n',
  'fp-mask.txt': 'x=input-mask-visible-state-transition-timer\n',
  'fp-digit.txt': 'x=phase2sk-review-checklist-items-block-notes\n', // 前一个字符是数字：同样排除
  'fp-ant.txt': 'x=task-ant-design-review-checklist-items\n', // Anthropic 族前缀 sk-ant- 的词尾形态
  'fp-stripe.txt': 'x=my-desk_live_dashboard20261225x\n', // Stripe 族前缀 sk_live_ 的词尾形态
  'styles.css': '.risk-assessment-summary-panel-hidden-flag { display: none; }\n', // 样式类名
  'case.ts': "it('desk-reference-layout-overview-notes', () => {});\n", // 用例标题
};

/** 临时扫描根（每个文件按相对路径写入） */
function buildRoot(files: Record<string, string>): string {
  const root = makeTempDir('t485-scan');
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

/** 指定文件的密钥命中明细（detail 列表） */
function secretDetails(findings: ReturnType<typeof scanForRelease>, file: string): string[] {
  return findings.filter((f) => f.file === file && f.kind === 'secret').map((f) => f.detail);
}

describe('① 规则清单：源文本与顺序同基线，扫描侧字段只标在三条 sk 前缀规则上', () => {
  it('17 条规则的 name / pattern 与基线逐字相同（只增不减：允许尾部追加，基线 17 条的源文本与顺序不变）', () => {
    const rules = DEFAULT_SCAN_CONFIG.secretPatterns.map((p) => ({ name: p.name, pattern: p.pattern }));
    expect(rules.length).toBeGreaterThanOrEqual(BASELINE_RULES.length);
    expect(rules.slice(0, BASELINE_RULES.length)).toEqual(BASELINE_RULES);
  });

  it('扫描侧词边界字段 scanWordBoundary 只标在 OpenAI sk- / Anthropic sk-ant- / Stripe sk_live_ 三条上', () => {
    const flagged = DEFAULT_SCAN_CONFIG.secretPatterns.filter((p) => p.scanWordBoundary === true).map((p) => p.name);
    expect(flagged).toEqual(SK_RULES.map((s) => s.rule));
  });
});

describe('② 扫描：词尾长标识不再误报，凭据样本照常命中', () => {
  it('词尾长标识（task- / risk- / desk- 起头，含样式类名与用例标题）→ 密钥命中为 0', () => {
    const findings = scanForRelease(buildRoot(WORD_TAIL_FILES), DEFAULT_SCAN_CONFIG);
    expect(findings, JSON.stringify(findings)).toEqual([]);
  });

  it('D-6 原始场景：文件名与内容同为长标识的文本文件 → 零命中；CLI（等价 npm run release-scan）exit 0', () => {
    const root = buildRoot({ [`${D6_IDENTIFIER}.txt`]: `${D6_IDENTIFIER}\n` });
    expect(scanForRelease(root, DEFAULT_SCAN_CONFIG)).toEqual([]);
    // CLI 的配置装载目录与扫描根分离：不含 config.local.json → 默认清单
    const out: string[] = [];
    const err: string[] = [];
    const code = runReleaseScanCli([root], { cwd: makeTempDir('t485-cli'), stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toContain(`清单 ${BASELINE_RULES.length} 密钥正则`);
    expect(out[out.length - 1]).toBe('零命中：通过（T3 发布安全断言）');
  });

  it.each(SK_RULES.map((s) => [s.rule, s] as const))('%s：凭据样本在文件开头、等号后、引号后、空格后、换行后、中文后、下划线后、连字符后均命中', (_rule, s) => {
    const contexts: [string, string][] = [
      ['文件开头', ''],
      ['等号后', 'key='],
      ['双引号后', '"'],
      ['单引号后', "'"],
      ['空格后', 'OPENAI KEY '],
      ['换行后', 'line one\n'],
      ['中文后', '密钥'],
      ['下划线后', 'backup_'],
      ['连字符后', 'backup-'],
    ];
    const files: Record<string, string> = {};
    contexts.forEach(([, prefix], i) => {
      files[`tp-${i}.txt`] = `${prefix}${s.sample()}\n`;
    });
    const findings = scanForRelease(buildRoot(files), DEFAULT_SCAN_CONFIG);
    contexts.forEach(([why, prefix], i) => {
      const mine = secretDetails(findings, `tp-${i}.txt`);
      expect(mine, `${s.rule} / ${why}`).toHaveLength(s.hits); // 命中条数同基线（每条规则至多报一条）
      expect(mine.some((d) => d.startsWith(`${s.rule}：`)), `${s.rule} / ${why}`).toBe(true);
      // 报告的是凭据样本所在位置（前导字符不计入命中）
      expect(mine.every((d) => d.endsWith(`（位置 ${prefix.length}）`)), `${s.rule} / ${why}`).toBe(true);
    });
  });

  it('前一个字符是英文字母或数字（各取边界字符 A / z / 0 / 9）→ 不算命中', () => {
    const sample = SK_RULES[0].sample();
    const files: Record<string, string> = {};
    ['A', 'z', '0', '9'].forEach((ch, i) => {
      files[`prev-${i}.txt`] = `${ch}${sample}\n`;
    });
    expect(scanForRelease(buildRoot(files), DEFAULT_SCAN_CONFIG)).toEqual([]);
  });

  it('被排除的词尾候选不占报告名额：同一文件内词尾标识之后另有凭据样本 → 仍命中，且报告的是凭据样本的位置', () => {
    const sample = SK_RULES[0].sample();
    const lead = `${D6_IDENTIFIER}:\n`;
    const text = `${lead}key=${sample}\n`;
    const findings = scanForRelease(buildRoot({ 'masked.txt': text }), DEFAULT_SCAN_CONFIG);
    expect(secretDetails(findings, 'masked.txt')).toEqual([`OpenAI sk- 密钥：${sample.slice(0, 8)}…（位置 ${text.indexOf(sample)}）`]);
  });

  it('词尾标识与凭据样本之间只隔一个连字符（连字符后的样本照常命中，不因落在被排除候选的延长段内而漏报）', () => {
    const sample = SK_RULES[0].sample();
    const text = `${D6_IDENTIFIER}-${sample}\n`;
    const findings = scanForRelease(buildRoot({ 'abutting.txt': text }), DEFAULT_SCAN_CONFIG);
    expect(secretDetails(findings, 'abutting.txt')).toEqual([`OpenAI sk- 密钥：${sample.slice(0, 8)}…（位置 ${D6_IDENTIFIER.length + 1}）`]);
  });

  it('解码扫描路径同样带边界：UTF-16LE 文本里的词尾标识不命中，同文件内的凭据样本照常命中', () => {
    const sample = SK_RULES[0].sample();
    const text = `x=${D6_IDENTIFIER}\nkey=${sample}\n`;
    const root = makeTempDir('t485-utf16');
    // 带 BOM 的 UTF-16LE 码元（按名文本路径：先判 BOM，再按对应编码解码后扫描）
    writeFileSync(path.join(root, 'wide.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
    const findings = scanForRelease(root, DEFAULT_SCAN_CONFIG);
    expect(secretDetails(findings, 'wide.txt')).toEqual([`OpenAI sk- 密钥：${sample.slice(0, 8)}…（位置 ${text.indexOf(sample)}）`]);
  });

  it('扫描侧字段的三种取值：缺省 / false 不加边界（词尾形态照常命中），true 加边界（词尾形态不命中、凭据形态照常命中）', () => {
    const pattern = 'zz-[A-Za-z0-9_-]{20,}';
    const tail = 'buzz-history-block-status-lines'; // 词尾形态：命中起点紧挨着 buzz 的 z
    const credential = `key=zz-${'c'.repeat(24)}`; // 凭据形态（运行期拼装）
    const scan = (rule: ScanRule, content: string): string[] => secretDetails(scanForRelease(buildRoot({ 'probe.txt': content }), { ...DEFAULT_SCAN_CONFIG, secretPatterns: [rule] }), 'probe.txt');
    const unbounded: ScanRule[] = [{ name: '示例', pattern }, { name: '示例', pattern, scanWordBoundary: false }];
    for (const rule of unbounded) {
      expect(scan(rule, tail), '不加边界：词尾形态').toHaveLength(1);
      expect(scan(rule, credential), '不加边界：凭据形态').toHaveLength(1);
    }
    const bounded: ScanRule = { name: '示例', pattern, scanWordBoundary: true };
    expect(scan(bounded, tail), '加边界：词尾形态').toEqual([]);
    expect(scan(bounded, credential), '加边界：凭据形态').toHaveLength(1);
  });
});

describe('③ 脱敏：输出与基线逐字相同（宁可多遮，词尾标识仍被遮掉）', () => {
  const openai = SK_RULES[0].sample;
  const anthropic = SK_RULES[1].sample;
  const stripe = SK_RULES[2].sample;

  it('redactString 对词尾标识与凭据样本的输出同基线', () => {
    const policy = defaultRedactionPolicy();
    const cases: [string, string][] = [
      [`x=${D6_IDENTIFIER}`, 'x=ta[REDACTED:secret-1]'],
      [`key=${openai()}`, 'key=[REDACTED:secret-1]'],
      [`key=${anthropic()}`, 'key=[REDACTED:secret-1]'], // 先过 OpenAI 族（secret-1），整体遮掉
      [`key=${stripe()}`, 'key=[REDACTED:secret-10]'],
      [`${D6_IDENTIFIER}-${openai()}`, 'ta[REDACTED:secret-1]'], // 连成一串的标识与样本被同一条规则整体遮掉
      ['task-ant-design-review-checklist-items', 'ta[REDACTED:secret-1]'],
      ['my-desk_live_dashboard20261225x', 'my-de[REDACTED:secret-10]'],
    ];
    for (const [input, expected] of cases) expect(redactString(input, policy), input).toBe(expected);
  });

  it('redactEventPayload 的改写结果与摘要计数同基线', () => {
    const input = `回显 ${D6_IDENTIFIER} 与 ${openai()} 结束`;
    const expected = { payload: { note: '回显 ta[REDACTED:secret-1] 与 [REDACTED:secret-1] 结束' }, redacted: [{ ruleId: 'secret-1', count: 2 }] };
    expect(redactEventPayload({ note: input }, defaultRedactionPolicy())).toEqual(expected);
  });

  it('脱敏侧编译的正则不带边界：SECRET_PATTERNS 的 source 等于规则源文本，且无标志', () => {
    const compiled = SECRET_PATTERNS.map((p) => [p.name, p.re.source, p.re.flags]);
    expect(compiled.slice(0, BASELINE_RULES.length)).toEqual(BASELINE_RULES.map((p) => [p.name, p.pattern, '']));
    expect(compiled.every(([, , flags]) => flags === '')).toBe(true);
  });
});

describe('④ 本地 scan 段追加的规则没有扫描侧字段 → 按原样生效', () => {
  const localPattern = 'zz-[A-Za-z0-9_-]{20,}';
  const localName = '本地示例令牌';

  function run(): { code: number; out: string; err: string } {
    const cwd = makeTempDir('t485-local-cli');
    writeFileSync(path.join(cwd, 'config.local.json'), JSON.stringify({ scan: { secretPatterns: [{ name: localName, pattern: localPattern }] } }));
    const root = buildRoot({
      'local.txt': 'x=buzz-history-block-status-lines\n', // 本地规则的词尾形态：没有扫描侧字段 → 不加边界 → 照常命中
      'default.txt': `x=${D6_IDENTIFIER}\n`, // 默认规则的词尾形态：加边界 → 不命中
    });
    const out: string[] = [];
    const err: string[] = [];
    const code = runReleaseScanCli([root], { cwd, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }

  it('本地规则照常命中（不加边界）、清单 N+1、追加行照出；默认规则的词尾标识不命中', () => {
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain(`清单 ${BASELINE_RULES.length + 1} 密钥正则`);
    expect(r.out).toContain('本地 scan 追加：密钥规则 +1 / 豁免 +0');
    expect(r.out).toContain(`本地 scan 追加：密钥规则：${localName}`);
    expect(r.out).toContain('- [secret] local.txt: 本地示例令牌：');
    expect(r.out).not.toContain('default.txt');
    expect(r.err).toBe('');
  });
});
