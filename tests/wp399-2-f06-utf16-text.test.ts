import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runReleaseScanCli, scanForRelease, DEFAULT_SCAN_CONFIG, type ScanConfig } from '../src/scripts/releaseScan.js';
import { makeTempDir } from './helpers.js';

// TASK-399 安全修复批 B · F-06：T3 发布扫描 UTF-16 文本逃逸（P2）。
// 缺陷：按名判定的文本扩展名直读 UTF-8，UTF-16 文本（含 / 不含 BOM）零命中且不计「二进制残余」
// （PowerShell 5.1 `>` 重定向缺省即 UTF-16LE）。
// 修复口径：按名文本先做 BOM / NUL 探测——带 UTF-16 BOM 的按 BOM 字节序解码后扫描；无 BOM 但含 NUL 的
// 走「解码扫描」（择项说明：UTF-8 宽松解码 + UTF-16LE / BE + UTF-32LE / BE 并扫，任一序命中即报告；
// 不计二进制残余——文件已被扫描而非跳过）。
// 返修 R1（决策官裁决，反方 P1 / P2）：白名单外扩展名的二进制探测分支同样先判 BOM——4 字节 UTF-32 BOM 优先于
// 2 字节 UTF-16 BOM，带 BOM 即解码扫描、不计二进制残余；按名文本白名单补常见文本扩展名（反方探针 10 项）。
// BOM 判定位于权重扩展名 / 魔数 / safetensors 嗅探之后，不得吞掉既有权重命中。
// 已知残余（裁定接受风险）：白名单外扩展名且无 BOM 的 UTF-16 文本仍计「二进制残余」；无 BOM 的 UTF-32 于
// 白名单外扩展名不在覆盖范围。

/** 合成密钥样例（拆分构造——源码零完整模式命中，T3 惯例） */
function fakeSk(): string {
  return ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
}

const UTF16_ENCODINGS = ['utf16le-bom', 'utf16le-nobom', 'utf16be-bom', 'utf16be-nobom'] as const;
type Utf16Encoding = (typeof UTF16_ENCODINGS)[number];
/** 返修 R1 探针矩阵的编码维度：UTF-16LE / BE × 含 / 不含 BOM + UTF-32LE / BE 含 BOM（无 BOM UTF-32 另测） */
const WIDE_ENCODINGS = [...UTF16_ENCODINGS, 'utf32le-bom', 'utf32be-bom', 'utf32le-nobom', 'utf32be-nobom'] as const;
type WideEncoding = (typeof WIDE_ENCODINGS)[number];

/** 宽字符编码器：`utf{16,32}{le,be}-{bom,nobom}`（UTF-32 逐码点写入——Buffer 无 utf32 编码名） */
function encodeWide(text: string, encoding: WideEncoding): Buffer {
  const utf32 = encoding.startsWith('utf32');
  const bigEndian = encoding.includes('be');
  const bom = !encoding.endsWith('-bom') ? [] : utf32 ? (bigEndian ? [0x00, 0x00, 0xfe, 0xff] : [0xff, 0xfe, 0x00, 0x00]) : bigEndian ? [0xfe, 0xff] : [0xff, 0xfe];
  const prefix = Buffer.from(bom);
  if (!utf32) {
    const body = Buffer.from(text, 'utf16le');
    return Buffer.concat([prefix, bigEndian ? Buffer.from(body).swap16() : body]);
  }
  const body = Buffer.alloc([...text].length * 4);
  [...text].forEach((ch, i) => (bigEndian ? body.writeUInt32BE(ch.codePointAt(0)!, i * 4) : body.writeUInt32LE(ch.codePointAt(0)!, i * 4)));
  return Buffer.concat([prefix, body]);
}

const encodeUtf16 = (text: string, encoding: Utf16Encoding): Buffer => encodeWide(text, encoding);

function buildRoot(files: Record<string, string | Buffer>): string {
  const root = makeTempDir('f06-scan');
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function cli(argv: string[], cwd: string): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runReleaseScanCli(argv, { cwd, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const FIXTURES_ABS = path.join(process.cwd(), 'tests', 'fixtures', 'positive-controls');
const noExemptions = (): ScanConfig => ({ ...DEFAULT_SCAN_CONFIG, exemptions: [] });

describe('F-06 UTF-16 文本含合成密钥 → 命中（修前零命中 exit 0）', () => {
  it.each(UTF16_ENCODINGS)('%s：.txt 含合成密钥 → [secret] 命中、exit 1', (encoding) => {
    const root = buildRoot({ 'leak.txt': encodeUtf16(`k=${fakeSk()}\n`, encoding) });
    const r = cli([root], root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] leak.txt');
  });

  it.each(UTF16_ENCODINGS)('%s：密钥顶格（文件首字符即密钥、无任何前缀）→ 无 BOM 形态同样命中（解码不得丢首码元）', (encoding) => {
    const root = buildRoot({ 'bare.txt': encodeUtf16(fakeSk(), encoding) });
    const findings = scanForRelease(root, noExemptions());
    expect(findings.some((f) => f.kind === 'secret' && f.file === 'bare.txt'), encoding).toBe(true);
  });

  it.each(UTF16_ENCODINGS)('%s：按名文本扩展名族逐项对照（含无扩展名 / 多段 / .json 载体）全部命中', (encoding) => {
    for (const name of ['a.md', 'b.ts', 'c.log', 'd.env.local', 'sub/README', 'e.json']) {
      const root = buildRoot({ [name]: encodeUtf16(`k=${fakeSk()}\n`, encoding) });
      const findings = scanForRelease(root, noExemptions());
      expect(findings.some((f) => f.kind === 'secret'), `${encoding} / ${name}`).toBe(true);
    }
  });

  it.each(UTF16_ENCODINGS)('%s：干净 UTF-16 文本 → 零命中 exit 0，二进制残余 0（不因编码判二进制）', (encoding) => {
    const root = buildRoot({ 'clean.txt': encodeUtf16('plain notes\n', encoding) });
    const r = cli([root], root);
    expect(r.code).toBe(0);
    expect(r.out).toContain('零命中');
    expect(r.out).toContain('二进制残余 0 个文件');
  });

  it.each(UTF16_ENCODINGS)('%s：阳性对照夹具在册——无豁免配置命中；默认豁免不误报', (encoding) => {
    const file = `positive-control.${encoding}.txt`;
    expect(existsSync(path.join(FIXTURES_ABS, file)), file).toBe(true);
    const strict = scanForRelease(FIXTURES_ABS, noExemptions()).filter((f) => f.file === file);
    expect(strict.some((f) => f.kind === 'secret'), file).toBe(true);
    // 既有豁免不误报（仓库根形态：夹具按仓库内相对路径镜像，豁免段序列 = 相对路径前缀）——
    // 同一镜像树下无豁免即命中、默认豁免零发现
    const mirror = buildRoot({ [`tests/fixtures/positive-controls/${file}`]: readFileSync(path.join(FIXTURES_ABS, file)) });
    expect(scanForRelease(mirror, noExemptions()).some((f) => f.kind === 'secret')).toBe(true);
    expect(scanForRelease(mirror, DEFAULT_SCAN_CONFIG)).toEqual([]);
  });

  it('UTF-16 JSON 配置的 envRefs 字面值位 → credential_ref 命中（解码后的文本进 envRefs 规则族）', () => {
    const literal = JSON.stringify({ mcpServers: { x: { envRefs: { K: 'literal-placeholder-value' } } } });
    const placeholder = JSON.stringify({ mcpServers: { x: { envRefs: { K: '${MY_SECRET}' } } } });
    const root = buildRoot({
      'literal.json': encodeUtf16(literal, 'utf16le-bom'),
      'ok.json': encodeUtf16(placeholder, 'utf16le-bom'),
    });
    const findings = scanForRelease(root, noExemptions());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'credential_ref', file: 'literal.json' });
  });

  it('UTF-16 文件尾随孤字节（奇数长度）→ 截尾解码不抛、仍命中', () => {
    const root = buildRoot({
      'odd-be.txt': Buffer.concat([encodeUtf16(`k=${fakeSk()}\n`, 'utf16be-bom'), Buffer.from([0x41])]),
      'odd-le.txt': Buffer.concat([encodeUtf16(`k=${fakeSk()}\n`, 'utf16le-nobom'), Buffer.from([0x41])]),
    });
    const findings = scanForRelease(root, noExemptions());
    expect(findings.map((f) => f.file).sort()).toEqual(['odd-be.txt', 'odd-le.txt']);
  });

  it('BOM-only / 空文件 → 零命中不抛（解码边界）', () => {
    const root = buildRoot({ 'bom-only.txt': Buffer.from([0xff, 0xfe]), 'empty.txt': '' });
    const r = cli([root], root);
    expect(r.code).toBe(0);
    expect(r.out).toContain('零命中');
  });

  it('白名单外扩展名、首 8KB 无 NUL 的带 BOM UTF-16 文本 → 探测放行后按 BOM 解码命中', () => {
    // 纯 CJK 的 UTF-16LE 首部不含 NUL（探测判文本）——带 BOM 即须按 UTF-16 解码，密钥段不逃逸
    const cjk = '\u6d4b\u8bd5'.repeat(3000); // 6000 个 CJK 码元 = 12000 字节，探测窗口内无 NUL
    const root = buildRoot({ 'cjk.dat': encodeUtf16(`${cjk} k=${fakeSk()}\n`, 'utf16le-bom') });
    const r = cli([root], root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] cjk.dat');
    expect(r.out).toContain('二进制残余 0 个文件');
  });
});

describe('F-06 回归：既有编码路径不变', () => {
  it('UTF-8（含 / 不含 BOM）文本含密钥 → 照常命中', () => {
    const root = buildRoot({
      'plain.txt': `k=${fakeSk()}\n`,
      'bom.txt': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`k=${fakeSk()}\n`)]),
    });
    const r = cli([root], root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] plain.txt');
    expect(r.out).toContain('- [secret] bom.txt');
  });

  it('伪 BOM 前缀 + UTF-8 载荷（FF FE / FE FF 开头但非 UTF-16）→ UTF-8 视图并扫，不弱于修前直扫', () => {
    const key = Buffer.from(`k=${fakeSk()}\n`);
    const root = buildRoot({
      'fake-le.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), key]),
      'fake-be.txt': Buffer.concat([Buffer.from([0xfe, 0xff]), key]),
    });
    const findings = scanForRelease(root, noExemptions());
    expect(findings.map((f) => f.file).sort()).toEqual(['fake-be.txt', 'fake-le.txt']);
  });

  it('首两字节形似 BOM 但不是（FF 01 / FE ED）→ 不误判 UTF-16，仍按 UTF-8 命中', () => {
    const key = Buffer.from(`k=${fakeSk()}\n`);
    const root = buildRoot({
      'ff.txt': Buffer.concat([Buffer.from([0xff, 0x01]), key]),
      'fe.txt': Buffer.concat([Buffer.from([0xfe, 0xed]), key]),
      'one.txt': Buffer.from([0xff]), // 单字节文件（不足 BOM 长度）
    });
    const findings = scanForRelease(root, noExemptions());
    expect(findings.map((f) => f.file).sort()).toEqual(['fe.txt', 'ff.txt']);
  });

  it('按名文本含 NUL 的真二进制（改名伪装）→ 解码扫描不记二进制残余；UTF-8 内嵌密钥仍命中', () => {
    const prefix = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x0d, 0x00]);
    const root = buildRoot({
      'disguised.md': Buffer.concat([prefix, Buffer.from(`k=${fakeSk()}\n`)]),
      'clean-binary.md': prefix,
    });
    const r = cli([root], root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] disguised.md');
    expect(r.out).toContain('二进制残余 0 个文件'); // 择项：解码扫描（已扫描），不计残余
  });

  it('白名单外扩展名 + NUL 的无 BOM UTF-16 / UTF-32 文本 → 仍走二进制探测：残余可观测（裁定接受风险的已知残余）', () => {
    const root = buildRoot({
      'notes.dat': encodeWide(`k=${fakeSk()}\n`, 'utf16le-nobom'),
      'wide.xyz': encodeWide(`k=${fakeSk()}\n`, 'utf32le-nobom'),
      'clean.dat': 'plain',
    });
    const r = cli([root], root);
    expect(r.out).toContain('二进制残余 2 个文件');
    expect(r.out).not.toContain('- [secret]');
  });
});

describe('返修 R1：扩展名 × 编码矩阵 + 白名单外扩展名 BOM 解码 + UTF-32（反方 P1 / P2）', () => {
  /** 按名文本白名单补充的常见文本扩展名：反方探针 10 项（.py .tsx .csv .xml .svg .toml .bat .cmd .psm1 .go）+ 同类常见 6 项 */
  const PROBE_EXTS = ['.py', '.tsx', '.csv', '.xml', '.svg', '.toml', '.bat', '.cmd', '.psm1', '.go'];
  const EXTRA_EXTS = ['.jsx', '.rs', '.java', '.rb', '.php', '.vue'];
  /** 白名单外扩展名（二进制探测分支） */
  const UNKNOWN_EXTS = ['.dat', '.xyz', '.qqq'];

  /** 带 BOM 的 6 种编码：按名文本与白名单外扩展名均须命中 */
  const BOM_ENCODINGS = ['utf16le-bom', 'utf16be-bom', 'utf32le-bom', 'utf32be-bom'] as const;

  it.each(WIDE_ENCODINGS)('%s：常见文本扩展名（探针 10 + 同类 6）逐项命中 exit 1、二进制残余 0', (encoding) => {
    for (const ext of [...PROBE_EXTS, ...EXTRA_EXTS]) {
      const root = buildRoot({ [`leak${ext}`]: encodeWide(`k=${fakeSk()}\n`, encoding) });
      const r = cli([root], root);
      expect(r.code, `${encoding} / ${ext}`).toBe(1);
      expect(r.out, `${encoding} / ${ext}`).toContain(`- [secret] leak${ext}`);
      expect(r.out, `${encoding} / ${ext}`).toContain('二进制残余 0 个文件');
    }
  });

  it.each(BOM_ENCODINGS)('%s：白名单外扩展名（二进制探测分支）带 BOM → 解码扫描命中 exit 1，不计二进制残余', (encoding) => {
    for (const ext of UNKNOWN_EXTS) {
      const root = buildRoot({ [`leak${ext}`]: encodeWide(`k=${fakeSk()}\n`, encoding) });
      const r = cli([root], root);
      expect(r.code, `${encoding} / ${ext}`).toBe(1);
      expect(r.out, `${encoding} / ${ext}`).toContain(`- [secret] leak${ext}`);
      expect(r.out, `${encoding} / ${ext}`).toContain('二进制残余 0 个文件');
    }
  });

  it.each(['utf32le-bom', 'utf32be-bom'] as const)('%s：UTF-32 BOM 优先于 2 字节 UTF-16 BOM 判定（UTF-32LE 的前两字节即 UTF-16LE BOM）', (encoding) => {
    const root = buildRoot({ 'wide.txt': encodeWide(`k=${fakeSk()}\n`, encoding) });
    expect(scanForRelease(root, noExemptions()).some((f) => f.kind === 'secret' && f.file === 'wide.txt')).toBe(true);
  });

  it('UTF-16LE BOM + 首码元低字节为 0（U+0100，前 4 字节 FF FE 00 01）→ 仍按 UTF-16LE 解码命中，不误判 UTF-32', () => {
    const root = buildRoot({ 'u0100.txt': encodeWide(`\u0100k=${fakeSk()}\n`, 'utf16le-bom') });
    expect(scanForRelease(root, noExemptions()).some((f) => f.kind === 'secret')).toBe(true);
  });

  it('UTF-32 解码边界：非法码点（> U+10FFFF）替换不抛、尾随残字节截尾——密钥段仍命中', () => {
    const bad = Buffer.from([0x00, 0x00, 0x11, 0x00]); // UTF-32LE 码点 0x00110000（越界）
    const root = buildRoot({
      'invalid.txt': Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), bad, encodeWide(`k=${fakeSk()}\n`, 'utf32le-nobom')]),
      'tail.txt': Buffer.concat([encodeWide(`k=${fakeSk()}\n`, 'utf32be-bom'), Buffer.from([0x41, 0x42])]),
      'nobom-be.txt': Buffer.concat([Buffer.from([0x00, 0x00, 0xfe, 0x41]), encodeWide(`k=${fakeSk()}\n`, 'utf32be-nobom')]), // 首字符 U+FE41，形似 UTF-32BE BOM 但第 4 字节非 FF
    });
    const findings = scanForRelease(root, noExemptions());
    expect(findings.map((f) => f.file).sort()).toEqual(['invalid.txt', 'nobom-be.txt', 'tail.txt']);
  });

  it('BOM 分支不吞权重命中：带 BOM 的权重扩展名文件 / safetensors 结构文件仍报 model_weight', () => {
    // 权重扩展名：内容为 UTF-16LE + BOM 文本——扩展名族先行命中并短路，不进解码扫描
    const gguf = buildRoot({ 'w.gguf': encodeWide(`k=${fakeSk()}\n`, 'utf16le-bom') });
    expect(scanForRelease(gguf, noExemptions())).toEqual([{ kind: 'model_weight', file: 'w.gguf', detail: '模型权重文件扩展名 .gguf' }]);
    // safetensors 结构：UTF-16LE BOM 的前 8 字节恰构成合法 LE headerLen（0x0020FEFF）+ 第 9 字节 '{'——嗅探先行命中并短路
    const headerLen = 0x0020feff;
    const st = Buffer.alloc(8 + headerLen);
    Buffer.from([0xff, 0xfe, 0x20, 0x00]).copy(st, 0);
    st[8] = 0x7b;
    encodeWide(`k=${fakeSk()}\n`, 'utf16le-nobom').copy(st, 10);
    const sniffed = buildRoot({ 'model.dat': st });
    expect(scanForRelease(sniffed, noExemptions())).toEqual([{ kind: 'model_weight', file: 'model.dat', detail: 'safetensors 结构嗅探命中（headerLen + JSON header）' }]);
  });

  it('白名单外扩展名、带 BOM 的干净文本 → 零命中 exit 0，二进制残余 0（已扫描，不因扩展名计残余）', () => {
    const root = buildRoot({ 'clean.dat': encodeWide('plain notes\n', 'utf32be-bom'), 'notes.xyz': encodeWide('plain notes\n', 'utf16le-bom') });
    const r = cli([root], root);
    expect(r.code).toBe(0);
    expect(r.out).toContain('二进制残余 0 个文件');
  });

  it.each([
    'positive-control.utf32le-bom.txt', // UTF-32LE + BOM（按名文本）
    'positive-control.utf32be-bom.txt', // UTF-32BE + BOM（按名文本）
    'positive-control.utf16le-bom.dat', // 白名单外扩展名 + UTF-16LE BOM（二进制探测分支）
    'positive-control.utf32le-bom.dat', // 白名单外扩展名 + UTF-32LE BOM（二进制探测分支）
  ])('阳性对照夹具补齐：%s——无豁免即命中；默认豁免不误报', (file) => {
    expect(existsSync(path.join(FIXTURES_ABS, file)), file).toBe(true);
    const strict = scanForRelease(FIXTURES_ABS, noExemptions()).filter((f) => f.file === file);
    expect(strict.some((f) => f.kind === 'secret'), file).toBe(true);
    const mirror = buildRoot({ [`tests/fixtures/positive-controls/${file}`]: readFileSync(path.join(FIXTURES_ABS, file)) });
    expect(scanForRelease(mirror, noExemptions()).some((f) => f.kind === 'secret')).toBe(true);
    expect(scanForRelease(mirror, DEFAULT_SCAN_CONFIG)).toEqual([]);
  });
});
