import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { TERMINAL_STATUSES, type TaskStatus } from '../src/types.js';
import { makeHarness } from './helpers.js';

// TASK-327 每日优化第七十二批：终态判定同源化契约测试（沿用 wp320 风格；决策官终审路径 B + D′）。
//   B ：runtime/delegation.ts / modules/taskManager.ts 两处真同源——值导入 src/types.ts TERMINAL_STATUSES，
//       内联三元判定归零；类型在消费点收紧（isTerminal(status: TaskStatus) / cancelDescendants 行类型），零 cast。
//   D′：portal/ui/taskDetailPage.ts 受 tsconfig.portal-ui rootDir 门约束（phase7 7-4 实现纪律：ui 树不越
//       src/portal），保留同口径复刻的本地集合 + 锚点注释；由本文件「portal 同步守卫」约束其字面量与权威源
//       逐项相等——权威源一变即红门，编译期不变、测试期同步。
//   ① 源扫描守卫（扩大面）—— src/**/*.ts（排除权威源 src/types.ts 本身）内联 `=== 'succeeded' ||` 命中为 0；
//      delegation.ts / taskManager.ts 均从 ../types.js 值导入 TERMINAL_STATUSES；isTerminal 签名收紧为 TaskStatus
//      TASK-328 扩形态（反方 P3）：switch-case / 纯终态字面量数组 .includes / `!== 终态 &&` 否定链三形态同样命中为 0
//   ② portal 同步守卫（D′ 核心）—— 解析 taskDetailPage.ts 的 new Set([...]) 字面量成员，与 [...TERMINAL_STATUSES]
//      排序后逐项相等；锚点注释在位
//   ③ 权威源内容 —— TERMINAL_STATUSES 恰为 {succeeded, failed, cancelled}，与 src/db.ts task_record.status CHECK 子集一致
//   ④ 行为不回归（oracle 写死字面量，不以 TERMINAL_STATUSES 为 oracle——反方 P2-7）
//      (a) 委托锚定重入：既有 tests/wp320-terminal-statuses.test.ts 覆盖（七态逐一）
//      (b) 父取消传播：终态子跳过、非终态子 superseded（本文件经 tasks.cancel 公开路径观测；
//          stateManager.transition 无 expectFrom 时为无条件 UPDATE，故 taskManager.ts 守卫行为承重件——删即红）
//      (c) 门户详情页终态轮询停止：既有 tests/wp268-coverage-hardening.test.ts 覆盖（GET 四读面仅首拉）

const ROOT = path.resolve(process.cwd(), 'src');
const AUTHORITY_FILE = 'types.ts';

/** 行为 oracle：写死字面量（A3 §1 七态中的终态三元），与权威源解耦 */
const TERMINAL_LITERAL: readonly string[] = ['succeeded', 'failed', 'cancelled'];
const ALL_STATUSES: readonly TaskStatus[] = ['created', 'queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];

/** 内联终态三元判定形态（任一终态字面量起始的 `===` 链） */
const INLINE_TERMINAL_CHECK = /===\s*'(?:succeeded|failed|cancelled)'\s*\|\|/;

/**
 * 内联终态判定扩形态（TASK-328 每日优化第七十三批 · 反方 TASK-327 P3）：同义换写不得绕过 ① 守卫。
 * 基线（21deca4 亲核）：三形态全树命中均为 0；命中即红门。
 */
const INLINE_TERMINAL_CHECK_FORMS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  // switch (status) { case 'succeeded': … }
  { name: "switch-case `case 'succeeded':`", pattern: /case\s+'(?:succeeded|failed|cancelled)'\s*:/ },
  // ['succeeded', 'failed', 'cancelled'].includes(x.status)（纯终态字面量数组，允许换行与尾逗号）
  { name: "array-literal `[…terminal…].includes(`", pattern: /\[(?:\s*'(?:succeeded|failed|cancelled)'\s*,?)+\s*\]\s*\.\s*includes\s*\(/ },
  // status !== 'succeeded' && …（否定链）
  { name: "negated chain `!== 'succeeded' &&`", pattern: /!==\s*'(?:succeeded|failed|cancelled)'\s*&&/ },
];

function readSource(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function listSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listSources(full, out);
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

describe('① 源扫描守卫：src 全树不再内联终态判定，两处消费点值导入权威源', () => {
  it('src/**/*.ts（排除 src/types.ts）内联 `=== \'succeeded\' ||` 形态命中为 0', () => {
    const hits: string[] = [];
    for (const file of listSources(ROOT)) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (rel === AUTHORITY_FILE) continue;
      if (new RegExp(INLINE_TERMINAL_CHECK.source).test(readFileSync(file, 'utf8'))) hits.push(rel);
    }
    expect(hits).toEqual([]);
  });

  it.each(INLINE_TERMINAL_CHECK_FORMS)('src/**/*.ts（排除 src/types.ts）内联终态判定形态「$name」命中为 0', ({ pattern }) => {
    const hits: string[] = [];
    for (const file of listSources(ROOT)) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (rel === AUTHORITY_FILE) continue;
      if (pattern.test(readFileSync(file, 'utf8'))) hits.push(rel);
    }
    expect(hits).toEqual([]);
  });

  it('扩形态正则自检：对三种内联写法样例各命中一次（防正则失效成恒绿）', () => {
    const samples = [
      "switch (status) {\n  case 'succeeded':\n    return true;",
      "if (['succeeded', 'failed', 'cancelled'].includes(x.status)) stop();",
      "if (status !== 'succeeded' && status !== 'failed') poll();",
    ];
    expect(INLINE_TERMINAL_CHECK_FORMS).toHaveLength(3);
    INLINE_TERMINAL_CHECK_FORMS.forEach(({ pattern }, i) => {
      expect(pattern.test(samples[i]!), `form #${i}`).toBe(true);
    });
  });

  it('delegation.ts / taskManager.ts 均从 ../types.js 值导入 TERMINAL_STATUSES', () => {
    expect(readSource('runtime/delegation.ts')).toMatch(/import \{[^}]*\bTERMINAL_STATUSES\b[^}]*\} from '\.\.\/types\.js';/);
    expect(readSource('modules/taskManager.ts')).toMatch(/import \{[^}]*\bTERMINAL_STATUSES\b[^}]*\} from '\.\.\/types\.js';/);
  });

  it('delegation.ts：isTerminal 签名收紧为 TaskStatus，函数体直接 has()（无 cast）', () => {
    const src = readSource('runtime/delegation.ts');
    expect(src).toMatch(/function isTerminal\(status: TaskStatus\): boolean \{\s*return TERMINAL_STATUSES\.has\(status\);\s*\}/);
    expect(src).not.toMatch(/isTerminal\(status: string\)/);
  });

  it('taskManager.ts：cancelDescendants 行类型收紧为 TaskStatus（无 cast），守卫读权威源', () => {
    const src = readSource('modules/taskManager.ts');
    expect(src).toMatch(/as \{ taskId: string; status: TaskStatus \}\[\]/);
    expect(src).toMatch(/if \(TERMINAL_STATUSES\.has\(c\.status\)\) continue;/);
  });
});

describe('② portal 同步守卫：taskDetailPage.ts 复刻集合与权威源逐项相等（D′）', () => {
  it('本地 new Set([...]) 字面量成员排序后恰等于 [...TERMINAL_STATUSES] 排序', () => {
    const src = readSource('portal/ui/taskDetailPage.ts');
    const decl = src.match(/const TERMINAL_STATUSES = new Set\(\[([^\]]*)\]\);/);
    expect(decl).not.toBeNull();
    const members = (decl![1].match(/'([^']+)'/g) ?? []).map((s) => s.replace(/'/g, '')).sort();
    expect(members).toEqual([...TERMINAL_STATUSES].sort());
    expect(members).toEqual([...TERMINAL_LITERAL].sort());
  });

  it('锚点注释在位：注明 rootDir 纪律 / 同口径复刻自 src/types.ts / 受 tests/wp326 同步守卫约束', () => {
    const src = readSource('portal/ui/taskDetailPage.ts');
    const declAt = src.indexOf('const TERMINAL_STATUSES = new Set(');
    expect(declAt).toBeGreaterThan(0);
    const above = src.slice(Math.max(0, declAt - 600), declAt);
    expect(above).toMatch(/rootDir/);
    expect(above).toMatch(/src\/types\.ts/);
    expect(above).toMatch(/tests\/wp326-/);
  });
});

describe('③ 权威源内容：恰为 {succeeded, failed, cancelled}，与 db CHECK 终态子集一致', () => {
  it('集合成员精确三项（与写死字面量 oracle 逐项相等）', () => {
    expect([...TERMINAL_STATUSES].sort()).toEqual([...TERMINAL_LITERAL].sort());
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
    for (const s of TERMINAL_LITERAL) expect(allowed).toContain(s);
  });
});

describe('④ 行为不回归（经公开路径观测，oracle 为写死字面量）', () => {
  it('(b) 父 Paused 被取消 → 终态子原样跳过、非终态子被 superseded 取消', () => {
    const h = makeHarness([]);
    const parentId = 'wp326-parent';
    insertTask(h.rt, parentId, 'paused', null);
    const children: Array<{ taskId: string; status: TaskStatus }> = ALL_STATUSES
      .filter((s) => s !== 'running') // 子 Running 在 cancelDescendants 路径不可达（§4.4 崩溃窗口矩阵），不构造
      .map((s) => ({ taskId: `wp326-c-${s}`, status: s }));
    for (const c of children) insertTask(h.rt, c.taskId, c.status, parentId);

    const result = h.rt.tasks.cancel(parentId, 'tester');
    expect(result.note).toContain('Paused');

    for (const c of children) {
      const row = h.rt.tasks.getTask(c.taskId);
      if (TERMINAL_LITERAL.includes(c.status)) {
        expect(row.status, c.taskId).toBe(c.status); // 终态子：不被改写（守卫行承重：transition 无 expectFrom 为无条件 UPDATE）
        expect(row.cancelReason, c.taskId).toBeNull();
      } else {
        expect(row.status, c.taskId).toBe('cancelled'); // 非终态子：取消传播
        expect(row.cancelReason, c.taskId).toBe('superseded');
      }
    }
    expect(h.rt.tasks.getTask(parentId).status).toBe('cancelled');
  });
});
