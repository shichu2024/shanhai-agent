import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scanForRelease, type ScanConfig } from '../src/scripts/releaseScan.js';
import { assertNoUnknownCommandFlags } from '../src/cliFlags.js';
import { makeTempDir } from './helpers.js';

// TASK-390 第九十七批：`scripts/*` 与根级 C 类 branches 加固。
// 基线（main @ 03a8306）coverage-final.json 零计数路径 → 本文件用例映射：
//   scripts/releaseScan.ts:165 if → #1  scanForRelease 不传 stats 且未知扩展名探测为 unreadable
//   scripts/releaseScan.ts:181 if → #2  scanForRelease 不传 stats 且文本文件读取失败
//   scripts/releaseScan.ts:212 cond → #3  根级 envRefs 非法值位（路径前缀为空 → 文案无「.」前缀段）
//   cliFlags.ts:83 binary        → #5  assertNoUnknownCommandFlags 以 sub=undefined 调用（无子命令形态）
//   cliFlags.ts:86 cond          → #6  嵌套子命令的 rest 仅含 -- 旗标（op 未定义）
// 不可读构造沿 wp3b-batch4 先例：mock node:fs 的 readFileSync/openSync 对标记文件抛 EACCES（Windows 无 chmod，跨平台等价）。

const unreadable = vi.hoisted(() => new Set<string>());
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const eacces = (p: string): never => {
    const e = new Error(`EACCES: permission denied, open '${p}'`) as NodeJS.ErrnoException;
    e.code = 'EACCES';
    throw e;
  };
  const hit = (p: unknown): boolean => {
    const s = String(p);
    return [...unreadable].some((name) => s.endsWith(name));
  };
  return {
    ...actual,
    readFileSync: ((p: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
      if (hit(p)) eacces(String(p));
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof actual.readFileSync,
    openSync: ((p: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
      if (hit(p)) eacces(String(p));
      return (actual.openSync as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof actual.openSync,
  };
});

const minimalConfig = (): ScanConfig => ({
  secretPatterns: [{ name: 'OpenAI sk- 密钥', pattern: 'sk-[A-Za-z0-9_-]{20,}' }],
  weightExtensions: ['.gguf'],
  weightMagics: [[0x47, 0x47, 0x55, 0x46]],
  sniffSafetensors: true,
  exemptions: [],
});

function buildRoot(files: Record<string, string>): string {
  const root = makeTempDir('wp97-scan');
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

beforeEach(() => unreadable.clear());
afterEach(() => unreadable.clear());

describe('TASK-390 scanForRelease 调用方未注入 stats：不可读不中断扫描', () => {
  it('#1 未知扩展名文件探测为 unreadable 且未传 stats → 零命中返回、不抛（其余文件照常扫描）', () => {
    const root = buildRoot({ 'blob.datq': 'plain text', 'ok.ts': 'export const x = 1;\n' });
    unreadable.add('blob.datq');
    expect(() => scanForRelease(root, minimalConfig())).not.toThrow();
    expect(scanForRelease(root, minimalConfig())).toEqual([]); // 不可读文件本身不计入命中；ok.ts 零命中
  });

  it('#2 已知文本扩展名读取失败且未传 stats → 零命中返回、不抛；同目录真实密钥命中不受影响', () => {
    // 合成密钥串（拼装形态——不构成源码内完整模式命中，T3 惯例）
    const fakeSk = (): string => ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
    const root = buildRoot({ 'eacces.txt': 'plain', 'leak.ts': `const k = "${fakeSk()}";\n` });
    unreadable.add('eacces.txt');
    const findings = scanForRelease(root, minimalConfig());
    expect(findings).toHaveLength(1); // 读失败文件跳过，扫描不中断：同目录密钥照常命中
    expect(findings[0]).toMatchObject({ kind: 'secret', file: 'leak.ts' });
  });
});

describe('TASK-390 envRefs 值位规则：根级 envRefs', () => {
  it('#3 JSON 根级 envRefs 非法值位 → 命中 credential_ref，位置文案为「envRefs.<key>」（无路径前缀段）', () => {
    const root = buildRoot({
      'root-refs.json': JSON.stringify({ envRefs: { ROOT_TOKEN: 'literal-not-a-ref' } }),
      'nested-refs.json': JSON.stringify({ mcpServers: { a: { envRefs: { PORT: 8080 } } } }),
    });
    const findings = scanForRelease(root, minimalConfig());
    expect(findings.map((f) => f.file).sort()).toEqual(['nested-refs.json', 'root-refs.json']);
    const rootFinding = findings.find((f) => f.file === 'root-refs.json')!;
    expect(rootFinding.kind).toBe('credential_ref');
    expect(rootFinding.detail).toContain('envRefs.ROOT_TOKEN');
    expect(rootFinding.detail).toContain('位置 envRefs.ROOT_TOKEN）'); // 根级：path 为空串 → 不拼「.」前缀
    expect(rootFinding.detail).not.toContain('位置 .envRefs'); // 防退化：空路径不得产生悬空「.」
    const nestedFinding = findings.find((f) => f.file === 'nested-refs.json')!;
    expect(nestedFinding.detail).toContain('位置 mcpServers.a.envRefs.PORT'); // 对照：嵌套路径前缀照常
  });
});

describe('TASK-390 CLI 未知旗标守卫：未收录命令键', () => {
  it('#5 无子命令形态（sub=undefined）→ 命令键未收录，不守卫直接返回', () => {
    expect(() => assertNoUnknownCommandFlags('tool', undefined, ['--bogus-flag'])).not.toThrow();
    // 对照：同命令带已收录子命令时，同一未知旗标 fail-fast（证明上例的放行源于「键未收录」而非守卫失效）
    expect(() => assertNoUnknownCommandFlags('tool', 'list', ['--bogus-flag'])).toThrow(/未知旗标：--bogus-flag/);
  });

  it('#6 嵌套子命令 rest 仅含 -- 旗标（op 未定义）→ 第三段键未收录，不守卫直接返回', () => {
    expect(() => assertNoUnknownCommandFlags('tool', 'mcp', ['--yes'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('agent', 'canary', ['--weight', '50'])).not.toThrow();
    // 对照：rest 含操作名时按三段键守卫
    expect(() => assertNoUnknownCommandFlags('tool', 'mcp', ['connect', '--bogus'])).toThrow(/未知旗标：--bogus/);
  });
});
