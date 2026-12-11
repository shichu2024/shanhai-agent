import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runReleaseScanCli } from '../src/scripts/releaseScan.js';
import { makeTempDir } from './helpers.js';

// TASK-405 · T3 终审延后顺手项 4（反方第二轮 #11，原裁定接受风险 → 可选补扩）：按名文本白名单仍为枚举式。
// 修前：未列入的常见文本扩展名（.c .h .kt .swift .properties .tf .scss）在无 BOM 的宽字符文本下走二进制探测 →
// 判「二进制残余」exit 0（可观测、未扫描）。带 BOM 路径已与扩展名无关（F-06 返修 R1）。
// 口径：按名文本白名单只增不减——补 7 项常见文本扩展名（纯文本格式，不收固有二进制扩展名）；
// 白名单外扩展名的二进制探测分支不变。

/** 本批补入的常见文本扩展名 */
const NEW_EXTS = ['.c', '.h', '.kt', '.swift', '.properties', '.tf', '.scss'];
/** 既有按名文本扩展名（回归锚：行为不变） */
const KNOWN_EXTS = ['.py', '.go', '.ts'];
/** 白名单外扩展名（二进制探测分支——行为不变） */
const UNKNOWN_EXTS = ['.dat', '.xyz'];

const WIDE_ENCODINGS = ['utf16le-bom', 'utf16le-nobom', 'utf16be-bom', 'utf16be-nobom', 'utf32le-bom', 'utf32be-bom', 'utf32le-nobom', 'utf32be-nobom'] as const;
type WideEncoding = (typeof WIDE_ENCODINGS)[number];

/** 合成密钥样例（拆分构造——源码零完整模式命中，T3 惯例） */
function fakeSk(): string {
  return ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
}

/** 宽字符编码器：`utf{16,32}{le,be}-{bom,nobom}`（UTF-32 逐码点写入——Buffer 无 utf32 编码名） */
function encodeWide(text: string, encoding: WideEncoding): Buffer {
  const utf32 = encoding.startsWith('utf32');
  const bigEndian = encoding.includes('be');
  const bom = encoding.endsWith('-bom') ? (utf32 ? (bigEndian ? [0x00, 0x00, 0xfe, 0xff] : [0xff, 0xfe, 0x00, 0x00]) : bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]) : [];
  const prefix = Buffer.from(bom);
  if (!utf32) {
    const body = Buffer.from(text, 'utf16le');
    return Buffer.concat([prefix, bigEndian ? Buffer.from(body).swap16() : body]);
  }
  const body = Buffer.alloc([...text].length * 4);
  [...text].forEach((ch, i) => (bigEndian ? body.writeUInt32BE(ch.codePointAt(0)!, i * 4) : body.writeUInt32LE(ch.codePointAt(0)!, i * 4)));
  return Buffer.concat([prefix, body]);
}

function buildRoot(files: Record<string, string | Buffer>): string {
  const root = makeTempDir('wp405-ext');
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function cli(root: string): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runReleaseScanCli([root], { cwd: root, stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('顺手项 4：按名文本白名单补常见文本扩展名（只增不减）', () => {
  it.each(WIDE_ENCODINGS)('%s：新增 7 扩展名逐项命中 exit 1、二进制残余 0（修前无 BOM 形态计残余 exit 0）', (encoding) => {
    const files: Record<string, string | Buffer> = { 'clean.txt': encodeWide('plain notes\n', encoding) };
    for (const ext of [...NEW_EXTS, ...KNOWN_EXTS]) files[`leak${ext}`] = encodeWide(`k=${fakeSk()}\n`, encoding);
    const root = buildRoot(files);
    const r = cli(root);
    expect(r.code, encoding).toBe(1);
    for (const ext of [...NEW_EXTS, ...KNOWN_EXTS]) expect(r.out, `${encoding} / ${ext}`).toContain(`- [secret] leak${ext}:`);
    expect(r.out, encoding).toContain('二进制残余 0 个文件'); // 全部按名文本：无残余
    expect(r.out).not.toContain('clean.txt');
  });

  it.each(WIDE_ENCODINGS)('%s：新增扩展名的干净宽字符文本 → 零命中 exit 0，二进制残余 0（已扫描，不因扩展名计残余）', (encoding) => {
    const files: Record<string, string | Buffer> = {};
    for (const ext of NEW_EXTS) files[`notes${ext}`] = encodeWide('plain notes\n', encoding);
    const root = buildRoot(files);
    const r = cli(root);
    expect(r.code, encoding).toBe(0);
    expect(r.out, encoding).toContain('零命中：通过');
    expect(r.out, encoding).toContain('二进制残余 0 个文件');
  });

  it('新增扩展名的 UTF-8 文本含密钥 → 命中；带 NUL 的真二进制改名伪装仍走解码扫描不计残余', () => {
    const files: Record<string, string | Buffer> = { 'real.c': Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.from(`k=${fakeSk()}\n`)]) };
    for (const ext of NEW_EXTS) files[`utf8${ext}`] = `k=${fakeSk()}\n`;
    const root = buildRoot(files);
    const r = cli(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] real.c');
    for (const ext of NEW_EXTS) expect(r.out, ext).toContain(`- [secret] utf8${ext}:`);
    expect(r.out).toContain('二进制残余 0 个文件');
  });

  it.each(['utf16le-nobom', 'utf32le-nobom'] as const)('%s：对照——白名单外扩展名仍走二进制探测（计残余、未扫描，行为不变）', (encoding) => {
    const files: Record<string, string | Buffer> = {};
    for (const ext of UNKNOWN_EXTS) files[`leak${ext}`] = encodeWide(`k=${fakeSk()}\n`, encoding);
    const root = buildRoot(files);
    const r = cli(root);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`二进制残余 ${UNKNOWN_EXTS.length} 个文件`);
    expect(r.out).not.toContain('- [secret]');
  });
});
