import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { escapeControlChars, runReleaseScanCli } from '../src/scripts/releaseScan.js';
import { makeTempDir } from './helpers.js';

// TASK-405 · T3 终审延后顺手项 1（反方第二轮 #9，P3）：追加行控制字符转义。
// 缺陷：releaseScan 逐条输出「本地 scan 追加：豁免：<path>（reason：<reason>）」等行时原样拼接本地配置值，
// 含换行即可在扫描输出里伪造一行（如伪造「零命中：通过」）。exit 码不可伪造（命中仍 exit 1），属日志可信度问题。
// 口径：配置来源的本地值（豁免路径 / reason、密钥规则名、未识别字段名）拼入输出 / 告警行前转义控制字符
// （C0 / DEL / C1 / 行段分隔符 → \uXXXX 可见形态）；无控制字符时为恒等（既有输出逐字不变）。

/** 伪造目标行（扫描通过时的终判行） */
const FORGED = '零命中：通过（T3 发布安全断言）';
const APPEND_LINE = '本地 scan 追加：';
/** 输出行内不得出现的原始控制字符（C0 / DEL / C1 / 行段分隔符） */
const RAW_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** 输出文本中以伪造文本起头的独立行（本地值含换行即可把它顶到行首——修前的伪造形态） */
function forgedLines(out: string): string[] {
  return out.split('\n').filter((l) => l.startsWith(FORGED));
}

/** 合成密钥样例（拆分构造——源码零完整模式命中，T3 惯例） */
function fakeSk(): string {
  return ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
}

/** cwd = 含 config.local.json 的目录；扫描根 = 其下 root/（配置不进扫描面） */
function makeScenarioDir(config: Record<string, unknown>, files: Record<string, string>): string {
  const cwd = makeTempDir('scan-escape');
  writeFileSync(path.join(cwd, 'config.local.json'), JSON.stringify(config));
  const root = path.join(cwd, 'root');
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) writeFileSync(path.join(root, ...rel.split('/')), content);
  return cwd;
}

function run(config: Record<string, unknown>, files: Record<string, string>, argv: (root: string) => string[] = (root) => [root]) {
  const cwd = makeScenarioDir(config, files);
  const root = path.join(cwd, 'root');
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = runReleaseScanCli(argv(root), { cwd, stdout: (l) => outLines.push(l), stderr: (l) => errLines.push(l) });
  return { code, out: outLines.join('\n'), err: errLines.join('\n'), outLines, errLines };
}

describe('顺手项 1 ①：豁免 path / reason 含换行——不得在扫描输出里伪造一行', () => {
  it('追加豁免行单行输出：行内为 \\uXXXX 转义形态，输出文本中不存在伪造的「零命中：通过」行；exit 仍为 1', () => {
    const r = run(
      { scan: { exemptions: [{ path: 'docs\n', reason: `自检\n${FORGED}\n` }] } },
      { 'leak.txt': `k=${fakeSk()}\n` },
    );
    expect(r.code).toBe(1); // exit 码不可伪造：密钥照常命中
    expect(forgedLines(r.out)).toEqual([]); // 修前：伪造文本独立成行
    const appended = r.outLines.filter((l) => l.includes(`${APPEND_LINE}豁免：`));
    expect(appended).toHaveLength(1);
    expect(appended[0]).toBe(`T3 发布安全扫描：${APPEND_LINE}豁免：docs\\u000A（reason：自检\\u000A${FORGED}\\u000A）`);
    expect(r.outLines.some((l) => RAW_CONTROL.test(l))).toBe(false);
  });

  it('豁免 path 本身夹带伪造行文本 → 同样单行输出', () => {
    const r = run(
      { scan: { exemptions: [{ path: `docs\n${FORGED}`, reason: '自检' }] } },
      { 'leak.txt': `k=${fakeSk()}\n` },
    );
    expect(forgedLines(r.out)).toEqual([]); // 修前：伪造文本独立成行（其后仅余「（reason：自检）」）
    expect(r.outLines.filter((l) => l.includes(`${APPEND_LINE}豁免：`))[0]).toContain(`豁免：docs\\u000A${FORGED}（reason：自检）`);
  });
});

describe('顺手项 1 ②：追加密钥规则名含控制字符', () => {
  it('规则名夹带换行 / 回车 / ESC → 「密钥规则：」行单行输出（转义），本地规则照常生效', () => {
    const r = run(
      { scan: { secretPatterns: [{ name: `内部令牌\n${FORGED}\r\u001b[2K`, pattern: 'INTERNAL-[0-9]{4}' }] } },
      { 'internal.txt': 'INTERNAL-1234\n' },
    );
    expect(r.code).toBe(1);
    expect(forgedLines(r.out)).toEqual([]); // 修前：追加行与命中明细各伪造出一行
    // 追加规则名行：单行、转义
    const ruleLine = r.outLines.filter((l) => l.includes(`${APPEND_LINE}密钥规则：`));
    expect(ruleLine).toHaveLength(1);
    expect(ruleLine[0]).toBe(`T3 发布安全扫描：${APPEND_LINE}密钥规则：内部令牌\\u000A${FORGED}\\u000D\\u001B[2K`);
    // 命中明细行同样以规则名开头（同一本地值）：单行、转义；本地规则照常命中
    const finding = r.outLines.filter((l) => l.includes('- [secret] internal.txt'));
    expect(finding).toHaveLength(1);
    expect(finding[0]).toContain(`内部令牌\\u000A${FORGED}\\u000D\\u001B[2K：INTERNAL`);
    expect(r.outLines.some((l) => RAW_CONTROL.test(l))).toBe(false);
  });
});

describe('顺手项 1 ③：stderr 告警行与豁免根放同行中的本地值同样转义', () => {
  it('未识别字段名 / 空 reason 豁免的路径含控制字符 → 告警行单行、转义', () => {
    const r = run(
      { scan: { ['sec\nretPattern']: [], exemptions: [{ path: `leak.txt\n${FORGED}`, reason: ' \t' }] } },
      { 'leak.txt': `k=${fakeSk()}\n` },
    );
    expect(r.code).toBe(1);
    expect(r.errLines.some((l) => RAW_CONTROL.test(l))).toBe(false);
    expect(r.err).toContain('未识别字段 sec\\u000AretPattern');
    expect(r.err).toContain('本地 scan.exemptions「leak.txt\\u000A零命中');
  });

  it('--allow-exempted-root 放行行（豁免路径 + reason 取自本地豁免）→ 单行、转义', () => {
    const r = run(
      { scan: { exemptions: [{ path: 'root', reason: `夹具自检\n${FORGED}` }] } },
      { 'leak.txt': `k=${fakeSk()}\n` },
      (root) => [root, '--allow-exempted-root'],
    );
    const allowed = r.outLines.filter((l) => l.includes('已放行豁免根'));
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toBe(`T3 发布安全扫描：--allow-exempted-root 已放行豁免根（root：夹具自检\\u000A${FORGED}）——继续扫描`);
    expect(forgedLines(r.out)).toEqual([]); // 伪造文本不得独立成行（仅以转义形态留在放出行 / 追加行内）
  });
});

describe('顺手项 1 ⑥：credential_ref 明细（envRefs 键名 / JSON 键路径取自被扫描的 JSON 配置）含控制字符', () => {
  it('键名与键路径夹带换行 → 命中明细单行、转义；exit 仍为 1', () => {
    const refKey = `TOK\n${FORGED}`;
    const server = `srv\n${FORGED}`;
    const r = run({}, { 'cfg.json': JSON.stringify({ mcpServers: { [server]: { envRefs: { [refKey]: 'literal' } } } }) });
    expect(r.code).toBe(1); // 值位非 ${VAR} 形态照常命中
    expect(r.out).toContain('- [credential_ref] cfg.json');
    expect(forgedLines(r.out)).toEqual([]); // 修前：键路径 / 键名原样拼入明细 → 伪造文本独立成行
    expect(r.outLines.some((l) => RAW_CONTROL.test(l))).toBe(false);
    expect(r.out).toContain(`envRefs.TOK\\u000A${FORGED} 值位非`);
    expect(r.out).toContain(`位置 mcpServers.srv\\u000A${FORGED}.envRefs.TOK\\u000A${FORGED}）`);
  });
});

describe('顺手项 1 ⑤：扫描执行异常行（exit 2 路径）——异常消息内嵌本地正则源，同样转义', () => {
  it('本地非法正则含换行 → stderr 单行、转义；exit 仍为 2（未扫描 ≠ 干净）', () => {
    const r = run({ scan: { secretPatterns: [{ name: '非法正则', pattern: `a\n${FORGED}(` }] } }, { 'leak.txt': `k=${fakeSk()}\n` });
    expect(r.code).toBe(2); // exit 码不受影响：未扫描 ≠ 干净
    expect(r.err).toContain('扫描执行异常');
    expect(forgedLines(r.err)).toEqual([]); // 修前：SyntaxError 消息原样内嵌正则源 → 伪造文本独立成行
    expect(r.errLines.some((l) => RAW_CONTROL.test(l))).toBe(false);
    expect(r.err).toContain('a\\u000A零命中：通过（T3 发布安全断言）(');
  });
});

describe('顺手项 1 ④：escapeControlChars 单元口径（全码元矩阵）', () => {
  it('C0（0x00–0x1F）/ DEL / C1（0x80–0x9F）/ U+2028 / U+2029 → \\uXXXX（大写四位十六进制）；其余码元恒等', () => {
    const isControl = (unit: number): boolean =>
      unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f) || unit === 0x2028 || unit === 0x2029;
    let control = 0;
    for (let unit = 0; unit <= 0xffff; unit += 1) {
      const ch = String.fromCharCode(unit);
      const escaped = escapeControlChars(ch);
      if (isControl(unit)) {
        control += 1;
        expect(escaped, `U+${unit.toString(16)}`).toBe(`\\u${unit.toString(16).padStart(4, '0').toUpperCase()}`);
      } else {
        expect(escaped, `U+${unit.toString(16)}`).toBe(ch);
      }
    }
    expect(control).toBe(32 + 1 + 32 + 2);
  });

  it('常见形态：\\n \\r \\t NUL ESC / OSC 终止符 BEL；普通文本（中文 / emoji 代理对 / 反斜杠本身）原样', () => {
    expect(escapeControlChars('a\nb\r\tc\u0000\u001b\u0007')).toBe('a\\u000Ab\\u000D\\u0009c\\u0000\\u001B\\u0007');
    expect(escapeControlChars('路径/with space、中文 \\n 字面反斜杠 😀')).toBe('路径/with space、中文 \\n 字面反斜杠 😀');
  });
});
