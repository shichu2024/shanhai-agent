import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { R2_STATEMENT_TEMPLATE } from '../src/modules/capabilityRegistry.js';
import type { Runtime } from '../src/runtime.js';
import { makeHarness, registerAndRelease, sampleSpec, validInput, type Harness } from './helpers.js';

// TASK-400 安全修复批 C · F-23（顺手，P3，零行为变更）：源码含字面 NUL 字节。
// 缺陷形态：`src/modules/capabilityRegistry.ts` 的 R2 统计键分隔符写作字面 NUL 字节
// （模板串 `${agentId}<NUL>${toolId}`），grep / ripgrep 把该文件判为二进制，内容检索被抑制。
// 裁定口径（本文件钉死）：
//   ① 字面 NUL 改 `\u0000` 转义——src 全树 .ts 源文件零字面 NUL 字节；
//   ② 键分隔行为不变：agentId 与 toolId 以 NUL 相接成键，无分隔符会碰撞的两对调用仍各自成组。

const SRC_ROOT = path.resolve('src');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('TASK-400 F-23：src 源码零字面 NUL 字节', () => {
  it('src 全树 .ts 源文件不含字面 NUL（0x00）——文本检索工具不再判二进制', () => {
    const files = listTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(50); // 被检面存在性自检
    const offenders = files.filter((f) => readFileSync(f).includes(0)).map((f) => path.relative(SRC_ROOT, f));
    expect(offenders).toEqual([]);
  });

  it('capabilityRegistry.ts：统计键分隔符以 \\u0000 转义书写（源文本可按字面检索）', () => {
    const src = readFileSync(path.join(SRC_ROOT, 'modules/capabilityRegistry.ts'), 'utf8');
    expect(src).toContain('const key = `${agentId}\\u0000${toolId}`;');
    expect(src.includes('\u0000')).toBe(false);
  });
});

describe('TASK-400 F-23：R2 统计键的分隔行为不变', () => {
  function dbOf(rt: Runtime): { prepare(sql: string): { get(...args: unknown[]): unknown } } {
    return (rt as unknown as { db: { prepare(sql: string): { get(...args: unknown[]): unknown } } }).db;
  }

  /** 向任务 trace 写一对 requested + 终局 attempt_failed（R2 失败样本） */
  function seedFailedCall(h: Harness, agentId: string, callNo: number, toolId: string): void {
    const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
    const hash = (dbOf(h.rt).prepare('SELECT specContentHash FROM task_record WHERE taskId = ?').get(taskId) as { specContentHash: string }).specContentHash;
    const base = { taskId, agentId, agentVersionId: 'v', specContentHash: hash };
    h.rt.trace.recordCallEvent(base, 'tool_call_requested', 'tool', callNo, 1, { toolId, argsDigest: 'd' });
    h.rt.trace.recordCallEvent(base, 'attempt_failed', 'tool', callNo, 1, {
      failureClass: 'Tool', subClass: 'execution_failed', message: '失败演示', willRetry: false,
    });
  }

  it('agentId 与 toolId 无分隔符拼接会碰撞的两对调用（ag-1+tt-2 / ag-1t+t-2）→ 仍各自成组、各出一条 derived', () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ag-1' }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'ag-1t' }));
    for (let i = 0; i < 3; i++) seedFailedCall(h, 'ag-1', i + 1, 'tt-2');
    for (let i = 0; i < 3; i++) seedFailedCall(h, 'ag-1t', i + 1, 't-2');
    const derived = h.rt.capabilities.list().filter((r) => r.origin === 'derived');
    expect(derived).toHaveLength(2); // 分隔符丢失（并组）时只剩 1 条
    expect(derived.map((d) => [d.agentId, d.statement])).toEqual(expect.arrayContaining([
      ['ag-1', R2_STATEMENT_TEMPLATE.split('{toolId}').join('tt-2')],
      ['ag-1t', R2_STATEMENT_TEMPLATE.split('{toolId}').join('t-2')],
    ]));
  });
});
