import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { TERMINAL_STATUSES, isTerminalStatus, type TaskStatus } from '../src/types.js';
import { makeHarness } from './helpers.js';

// TASK-327 每日优化第七十二批：终态判定同源化契约测试（沿用 wp320 风格；决策官裁决路径 A + C）。
// 口径：三处消费点（runtime/delegation.ts / modules/taskManager.ts / portal/ui/taskDetailPage.ts）
// 不再内联三元判定，统一改读唯一权威源 src/types.ts isTerminalStatus（string → TaskStatus 的全库唯一收口点，
// 内部委托 TERMINAL_STATUSES.has）；行为零变化。
//   ① 源扫描守卫 —— 三文件内联 `=== 'succeeded' ||` 判定为 0 处；taskDetailPage.ts 不再本地声明 TERMINAL_STATUSES；
//                      delegation.ts 保留 isTerminal(status: string) 包装、函数体委托 isTerminalStatus
//   ② 权威源内容  —— 集合恰为 {succeeded, failed, cancelled}，且与 src/db.ts task_record.status CHECK 子集一致；
//                      isTerminalStatus 七态逐一与 has() 一致，空串/未知串为 false
//   ③ ui 边界守卫 —— 替代路径 C（rootDir src/portal → src）移除的隐式边界：src/portal/ui/**/*.ts 跨出 src/portal 的
//                      相对导入仅允许 '../../types.js'
//   ④ 行为不回归 —— (a) 委托锚定重入：既有 wp320 用例覆盖（七态逐一）；
//                      (b) 父取消传播：终态子跳过、非终态子 superseded（本文件经 tasks.cancel 公开路径观测）；
//                      (c) 门户详情页终态轮询停止：既有 wp268 用例覆盖（GET 四读面仅首拉）。

const ROOT = path.resolve(process.cwd(), 'src');
const CONSUMER_FILES = [
  'runtime/delegation.ts',
  'modules/taskManager.ts',
  'portal/ui/taskDetailPage.ts',
];

/** 内联终态三元判定形态（任一终态字面量起始的 `===` 链） */
const INLINE_TERMINAL_CHECK = /===\s*'(?:succeeded|failed|cancelled)'\s*\|\|/;

/** ui 层唯一允许跨出 src/portal 的相对导入（决策官 R3 裁决白名单，仅此一条） */
const UI_CROSS_BOUNDARY_ALLOWED = new Set(['../../types.js']);

function readSource(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function listUiSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listUiSources(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function dbOf(rt: unknown): Database.Database {
  return (rt as { db: Database.Database }).db;
}

function insertTask(rt: unknown, taskId: string, status: TaskStatus, parentTaskId: string | null): void {
  dbOf(rt)
    .prepare(`INSERT INTO task_record (taskId, agentId, agentVersionId, specContentHash, input, status, createdAt, traceFile, delegationDepth, parentTaskId) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(taskId, 'wp326-agent', 'v1', 'h1', '{}', status, new Date().toISOString(), `traces/${taskId}.jsonl`, parentTaskId === null ? 0 : 1, parentTaskId);
}

describe('① 源扫描守卫：三处消费点不再内联终态判定', () => {
  it('delegation.ts / taskManager.ts / taskDetailPage.ts 内联 `=== \'succeeded\' ||` 形态命中为 0', () => {
    for (const rel of CONSUMER_FILES) {
      const src = readSource(rel);
      expect(src.match(new RegExp(INLINE_TERMINAL_CHECK.source, 'g')), rel).toBeNull();
    }
  });

  it('三文件均值导入权威源 isTerminalStatus', () => {
    expect(readSource('runtime/delegation.ts')).toMatch(/import \{ isTerminalStatus \} from '\.\.\/types\.js';/);
    expect(readSource('modules/taskManager.ts')).toMatch(/import \{[^}]*\bisTerminalStatus\b[^}]*\} from '\.\.\/types\.js';/);
    expect(readSource('portal/ui/taskDetailPage.ts')).toMatch(/import \{ isTerminalStatus \} from '\.\.\/\.\.\/types\.js';/);
  });

  it('taskDetailPage.ts 不再本地声明 TERMINAL_STATUSES（无遮蔽权威源）', () => {
    const src = readSource('portal/ui/taskDetailPage.ts');
    expect(src).not.toMatch(/(?:const|let|var)\s+TERMINAL_STATUSES\b/);
    expect(src).not.toMatch(/new Set\(\[\s*'succeeded'/);
  });

  it('delegation.ts 保留 isTerminal(status: string) 包装且函数体委托 isTerminalStatus（调用点签名不变）', () => {
    const src = readSource('runtime/delegation.ts');
    expect(src).toMatch(/function isTerminal\(status: string\): boolean \{\s*return isTerminalStatus\(status\);\s*\}/);
  });
});

describe('② 权威源内容：恰为 {succeeded, failed, cancelled}，isTerminalStatus 为唯一 string 收口点', () => {
  it('集合成员精确三项', () => {
    expect([...TERMINAL_STATUSES].sort()).toEqual(['cancelled', 'failed', 'succeeded']);
    expect(TERMINAL_STATUSES.size).toBe(3);
  });

  it('src/db.ts task_record.status CHECK 约束包含全部终态成员（权威源 ⊆ CHECK 集）', () => {
    const dbSrc = readSource('db.ts');
    // 定位 task_record 表段（CREATE TABLE task_record … 至下一 CREATE TABLE），再取其 status CHECK
    const table = dbSrc.match(/CREATE TABLE IF NOT EXISTS task_record \([\s\S]*?\n\s*\);/);
    expect(table).not.toBeNull();
    const check = table![0].match(/status\s+TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/);
    expect(check).not.toBeNull();
    const allowed = (check![1].match(/'([a-z]+)'/g) ?? []).map((s) => s.replace(/'/g, ''));
    for (const s of TERMINAL_STATUSES) expect(allowed).toContain(s);
  });

  it('isTerminalStatus：七态逐一与 TERMINAL_STATUSES.has() 一致；空串与未知串为 false', () => {
    const all: readonly TaskStatus[] = ['created', 'queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];
    for (const s of all) expect(isTerminalStatus(s), s).toBe(TERMINAL_STATUSES.has(s));
    expect(isTerminalStatus('')).toBe(false);
    expect(isTerminalStatus('Succeeded')).toBe(false);
    expect(isTerminalStatus('done')).toBe(false);
  });
});

describe('③ ui 边界守卫：src/portal/ui 跨出 src/portal 的相对导入仅允许 ../../types.js', () => {
  it('扫描 src/portal/ui/**/*.ts，越界相对导入全部在白名单内', () => {
    const uiDir = path.join(ROOT, 'portal', 'ui');
    const violations: string[] = [];
    let crossBoundary = 0;
    for (const file of listUiSources(uiDir)) {
      const src = readFileSync(file, 'utf8');
      const imports = src.matchAll(/from\s+'((?:\.\.?\/)[^']+)'/g);
      for (const m of imports) {
        const spec = m[1];
        // 相对 src/portal/ui 解析；落点仍在 src/portal 内 → 未越界
        const target = path.resolve(path.dirname(file), spec);
        const portalRoot = path.join(ROOT, 'portal');
        if (target.startsWith(portalRoot + path.sep)) continue;
        crossBoundary += 1;
        if (!UI_CROSS_BOUNDARY_ALLOWED.has(spec)) violations.push(`${path.relative(ROOT, file)} → ${spec}`);
      }
    }
    expect(violations).toEqual([]);
    expect(crossBoundary).toBeGreaterThanOrEqual(1); // 守卫本身须有观测对象（taskDetailPage → ../../types.js）
  });
});

describe('④ 行为不回归（经公开路径观测）', () => {
  it('(b) 父 Paused 被取消 → 终态子原样跳过、非终态子被 superseded 取消', () => {
    const h = makeHarness([]);
    const parentId = 'wp326-parent';
    insertTask(h.rt, parentId, 'paused', null);
    const children: Array<{ taskId: string; status: TaskStatus }> = [
      { taskId: 'wp326-c-succeeded', status: 'succeeded' },
      { taskId: 'wp326-c-failed', status: 'failed' },
      { taskId: 'wp326-c-cancelled', status: 'cancelled' },
      { taskId: 'wp326-c-created', status: 'created' },
      { taskId: 'wp326-c-queued', status: 'queued' },
      { taskId: 'wp326-c-paused', status: 'paused' },
    ];
    for (const c of children) insertTask(h.rt, c.taskId, c.status, parentId);

    const result = h.rt.tasks.cancel(parentId, 'tester');
    expect(result.note).toContain('Paused');

    for (const c of children) {
      const row = h.rt.tasks.getTask(c.taskId);
      if (TERMINAL_STATUSES.has(c.status)) {
        expect(row.status, c.taskId).toBe(c.status); // 终态子：不被改写
        expect(row.cancelReason, c.taskId).toBeNull();
      } else {
        expect(row.status, c.taskId).toBe('cancelled'); // 非终态子：取消传播
        expect(row.cancelReason, c.taskId).toBe('superseded');
      }
    }
    expect(h.rt.tasks.getTask(parentId).status).toBe('cancelled');
  });
});
