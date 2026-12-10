import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runReleaseScanCli, scanForRelease, DEFAULT_SCAN_CONFIG, type ScanConfig } from '../src/scripts/releaseScan.js';
import { makeTempDir } from './helpers.js';

// TASK-399 安全修复批 B · F-06：T3 发布扫描 UTF-16 文本逃逸（P2）。
// 缺陷：按名判定的文本扩展名直读 UTF-8，UTF-16 文本（含 / 不含 BOM）零命中且不计「二进制残余」
// （PowerShell 5.1 `>` 重定向缺省即 UTF-16LE）。
// 修复口径：按名文本先做 BOM / NUL 探测——带 UTF-16 BOM 的按 BOM 字节序解码后扫描；无 BOM 但含 NUL 的
// 走「解码扫描」（择项说明：UTF-8 宽松解码 + UTF-16LE + UTF-16BE 三序并扫，任一序命中即报告；
// 不计二进制残余——文件已被扫描而非跳过）。未知扩展名的 NUL 探测路径本批不动（残余仍可观测）。

/** 合成密钥样例（拆分构造——源码零完整模式命中，T3 惯例） */
function fakeSk(): string {
  return ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
}

const UTF16_ENCODINGS = ['utf16le-bom', 'utf16le-nobom', 'utf16be-bom', 'utf16be-nobom'] as const;
type Utf16Encoding = (typeof UTF16_ENCODINGS)[number];

function encodeUtf16(text: string, encoding: Utf16Encoding): Buffer {
  const body = Buffer.from(text, 'utf16le');
  const swapped = encoding.startsWith('utf16be') ? Buffer.from(body).swap16() : body;
  const bom = encoding === 'utf16le-bom' ? Buffer.from([0xff, 0xfe]) : encoding === 'utf16be-bom' ? Buffer.from([0xfe, 0xff]) : Buffer.alloc(0);
  return Buffer.concat([bom, swapped]);
}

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

  it('白名单外扩展名 + NUL 的 UTF-16 文本 → 仍走二进制探测：残余可观测（本批不扩面，如实登记）', () => {
    const root = buildRoot({ 'notes.dat': encodeUtf16(`k=${fakeSk()}\n`, 'utf16le-bom') });
    const r = cli([root], root);
    expect(r.out).toContain('二进制残余 1 个文件');
    expect(r.out).not.toContain('- [secret]');
  });
});
