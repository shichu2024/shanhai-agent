import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CANCELLABLE_STATUSES, SEVEN_STATUSES, SERVER_STATUSES } from '../src/portal/ui/taskFilters.js';
import { observeOverviewHtml, type OverviewModel } from '../src/portal/ui/observeOverviewView.js';
import { tasksPageHtml } from '../src/portal/ui/tasksView.js';
import { TERMINAL_STATUSES } from '../src/types.js';
import { makeHarness, registerAndRelease, sampleSpec, validInput } from './helpers.js';

// TASK-328 每日优化第七十三批：全状态集同源化契约测试（沿用 wp326 风格）。
//   权威单声明（src/portal/ui/taskFilters.ts）：SERVER_STATUSES（六态，服务端可筛选）/ SEVEN_STATUSES（七态）/
//   CANCELLABLE_STATUSES（可取消集）。本批把 observeOverviewView 本地 SEVEN、tasksView 内联七元组、
//   taskDetailView / tasksView 两处内联可取消集收敛至上述单声明——行为零变化。
//   ui 树受 tsconfig.portal-ui rootDir 门约束（TS6059），不能 import ../../types.js，故与 src/types.ts
//   TERMINAL_STATUSES 的同步只能在测试期守卫（vitest 走主 tsconfig，不受 rootDir 约束）。
//   ① 同步守卫（核心）—— 七态 / 六态 / 可取消集与写死字面量 oracle 逐项相等；终态集 ⊆ 七态
//   ② 服务端校验面同步 —— TASK-339 起 api.ts TASK_STATUSES 直接 import SERVER_STATUSES 构建（第三份字面量副本已删除）；
//      守卫改为同源断言：import 在位 + 声明形态在位 + 六态字面量元组不在位（行为级白名单 200/400 守卫见 tests/wp339-cancel-invalid-state.test.ts）
//   ③ 源扫描守卫 —— ui 树内七态 / 六态字面量元组只允许出现在 taskFilters.ts；三态连续字面量只允许出现在
//      CANCELLABLE_STATUSES 声明处；三个消费文件必须 import 单声明（把用点改回内联即红）。
//      绊线，非完备；精确保护来自消费文件 import / 用点断言
//      TASK-341 追加：taskFilters.ts 被服务端 api.ts 直接 import，源文本禁 document. / window. / localStorage / sessionStorage
//   ④ 行为不回归 —— 任务页统计卡顺序、状态筛选选项顺序与 created 本地过滤提示、总览页七态卡片顺序
//      （oracle 写死字面量，不以被测对象自身为 oracle）。个数 / 文案 / 滞留行不出取消等既有覆盖：
//      tests/wp7-2-tasks.test.ts、tests/wp7-3-observe-overview.test.ts、tests/wp7-2-task-detail.test.ts
//   ⑤ 服务端可取消集 ↔ cancel() 同步守卫（TASK-330，TASK-328 反方 P2-1）—— 两层并存：
//      源扫描层（绊线，非完备；精确保护来自行为守卫）：src/modules/taskManager.ts `cancel()` 方法体
//      （签名行 → 「不可取消」throw 行之间）内的状态字面量集恰等于 CANCELLABLE_STATUSES ∪ { cancelled }
//      （cancelled 是 transition 的合法目标态）；形态无关（switch / includes / 双引号等引入新字面量即红，
//      !== 等不引入新字面量的形态由行为层抓）。
//      行为层：created / failed / cancelled 三态调用 cancel() 必抛「不可取消」（succeeded 由 wp257 覆盖）。
//      oracle 均写死字面量，不以被测对象自身为 oracle。tests/** 不在 tsc 编译面内，源扫描只能是运行期

const UI_ROOT = path.resolve(process.cwd(), 'src/portal/ui');
const AUTHORITY_FILE = 'taskFilters.ts';

/** 行为 oracle：写死字面量（A3 §1 七态），与权威源解耦 */
const SEVEN_LITERAL: readonly string[] = ['created', 'queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];
const SIX_LITERAL: readonly string[] = ['queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'];
const CANCELLABLE_LITERAL: readonly string[] = ['queued', 'running', 'paused'];
const SEVEN_LABELS: readonly string[] = ['已创建', '排队中', '运行中', '已暂停', '已完成', '失败', '已取消'];

/** 七态字面量元组（`[` 紧邻 'created'，以 'cancelled' 收口） */
const SEVEN_TUPLE = /\[\s*'created'\s*,\s*'queued'\s*,\s*'running'\s*,\s*'paused'\s*,\s*'succeeded'\s*,\s*'failed'\s*,\s*'cancelled'\s*\]/;
/** 六态字面量元组（`[` 紧邻 'queued'，以 'cancelled' 收口；七态元组不命中——其 `[` 后是 'created'） */
const SIX_TUPLE = /\[\s*'queued'\s*,\s*'running'\s*,\s*'paused'\s*,\s*'succeeded'\s*,\s*'failed'\s*,\s*'cancelled'\s*\]/;
/** 三态连续字面量（`['queued', 'running', 'paused']`，以 `]` 收口；六 / 七态元组不命中） */
const CANCELLABLE_TUPLE = /\[\s*'queued'\s*,\s*'running'\s*,\s*'paused'\s*\]/;

const TASK_MANAGER_SRC = path.resolve(process.cwd(), 'src/modules/taskManager.ts');
/** `cancel()` 签名行 */
const CANCEL_SIGNATURE = /\bcancel\(taskId: string\b/;
/** `cancel()` 兜底 throw 行（方法体收口） */
const CANCEL_FALLBACK_THROW = /throw new Error\([^\n]*不可取消/;
/** 单 / 双引号字符串字面量（不处理模板串；源文件内状态字面量无此形态） */
const STRING_LITERAL = /'([^'\n]*)'|"([^"\n]*)"/g;
/** 写死七态词表（独立于 SEVEN_LITERAL，不以被测对象为 oracle） */
const STATUS_VOCAB: ReadonlySet<string> = new Set(['created', 'queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled']);
/** cancel() 方法体允许出现的状态字面量：可取消集 ∪ { cancelled }（transition 目标态） */
const CANCEL_BODY_STATUS_ORACLE: readonly string[] = ['cancelled', 'paused', 'queued', 'running'];
/** 方法体外的版本状态字面量（L182–184 version.status），用于自检边界不越界 */
const OUTSIDE_BODY_VERSION_STATUSES: readonly string[] = ['draft', 'released', 'reviewed'];
/** 行为层不可取消态 oracle（succeeded 由 tests/wp257-coverage-hardening.test.ts 覆盖） */
const NON_CANCELLABLE_BEHAVIOR: readonly string[] = ['created', 'failed', 'cancelled'];

function stringLiterals(text: string): string[] {
  return [...text.matchAll(STRING_LITERAL)].map((m) => (m[1] ?? m[2]) as string);
}

/** cancel() 方法体（签名行之后、throw 行之前）内的状态字面量集，以及全文件字面量集（边界自检用） */
function cancelBodyStatusLiterals(): { bodyStatuses: string[]; fullFileLiterals: Set<string> } {
  const text = readFileSync(TASK_MANAGER_SRC, 'utf8');
  const lines = text.split('\n');
  const signatureIdx = lines.findIndex((line) => CANCEL_SIGNATURE.test(line));
  const throwIdx = lines.findIndex((line) => CANCEL_FALLBACK_THROW.test(line));
  const body = lines.slice(signatureIdx + 1, throwIdx).join('\n');
  const bodyStatuses = sorted([...new Set(stringLiterals(body).filter((lit) => STATUS_VOCAB.has(lit)))]);
  return { bodyStatuses, fullFileLiterals: new Set(stringLiterals(text)) };
}

function dbOf(rt: unknown): Database.Database {
  return (rt as { db: Database.Database }).db;
}

/**
 * 造一条处于指定状态的任务：按既有模式 DB 直改（tests/approvalTerminal.test.ts / wp257），
 * task_record.status CHECK 允许全部七态。created 也走直改——createTask 内部 L217 以 'created' 落库后
 * 同步 transition 到 'queued'（L261），返回时已是 Queued，拿不到 created 行。
 */
function makeTaskInStatus(status: string, agentId: string): { cancel: () => unknown; statusOf: () => string } {
  const h = makeHarness();
  registerAndRelease(h.rt, sampleSpec({ agentId }));
  const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
  dbOf(h.rt).prepare(`UPDATE task_record SET status = ? WHERE taskId = ?`).run(status, taskId);
  expect(h.rt.tasks.getTask(taskId).status).toBe(status);
  return { cancel: () => h.rt.tasks.cancel(taskId, 'user'), statusOf: () => h.rt.tasks.getTask(taskId).status };
}

function listUiSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listUiSources(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** 返回 [相对路径, 命中行文本] 列表（逐行扫描，便于白名单精确到声明行） */
function scanUi(pattern: RegExp): Array<{ file: string; line: string }> {
  const hits: Array<{ file: string; line: string }> = [];
  for (const file of listUiSources(UI_ROOT)) {
    const rel = path.relative(UI_ROOT, file).split(path.sep).join('/');
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (pattern.test(line)) hits.push({ file: rel, line });
    }
  }
  return hits;
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

describe('① 同步守卫：ui 单声明与写死字面量 oracle 逐项相等', () => {
  it('[...SEVEN_STATUSES] 排序后恰等于七态字面量，且顺序与字面量一致（卡片顺序口径）', () => {
    expect(sorted(SEVEN_STATUSES)).toEqual(sorted(SEVEN_LITERAL));
    expect([...SEVEN_STATUSES]).toEqual([...SEVEN_LITERAL]);
  });

  it('[...SERVER_STATUSES] 恰为七态去掉 created（顺序与字面量一致）', () => {
    expect(sorted(SERVER_STATUSES)).toEqual(sorted(SIX_LITERAL));
    expect(sorted(SERVER_STATUSES)).toEqual(sorted(SEVEN_LITERAL.filter((s) => s !== 'created')));
    expect(SERVER_STATUSES).not.toContain('created');
    expect([...SERVER_STATUSES]).toEqual([...SIX_LITERAL]);
  });

  it('[...TERMINAL_STATUSES] ⊆ SEVEN_STATUSES（src/types.ts 权威源 ↔ ui 七态，测试期同步）', () => {
    expect(TERMINAL_STATUSES.size).toBeGreaterThan(0);
    for (const s of TERMINAL_STATUSES) expect(SEVEN_STATUSES).toContain(s);
  });

  it('CANCELLABLE_STATUSES 排序后恰等于可取消集字面量，不含 created、与终态集不相交', () => {
    expect(sorted(CANCELLABLE_STATUSES)).toEqual(sorted(CANCELLABLE_LITERAL));
    expect([...CANCELLABLE_STATUSES]).toEqual([...CANCELLABLE_LITERAL]);
    expect(CANCELLABLE_STATUSES).not.toContain('created');
    for (const s of CANCELLABLE_STATUSES) expect(TERMINAL_STATUSES.has(s)).toBe(false);
  });
});

describe('② 服务端校验面同步：src/portal/api.ts TASK_STATUSES 与 SERVER_STATUSES 同源（TASK-339 由绊线改为同源断言）', () => {
  it('api.ts TASK_STATUSES 由 [...SERVER_STATUSES] 构建（import 单声明），不再持有六态字面量副本', () => {
    const src = readFileSync(path.resolve(process.cwd(), 'src/portal/api.ts'), 'utf8');
    expect(src).toMatch(/import \{[^}]*\bSERVER_STATUSES\b[^}]*\} from '\.\/ui\/taskFilters\.js';/);
    expect(src).toMatch(/const TASK_STATUSES = new Set<string>\(SERVER_STATUSES\);/);
    expect(src).not.toMatch(/'queued'\s*,\s*'running'\s*,\s*'paused'\s*,\s*'succeeded'\s*,\s*'failed'\s*,\s*'cancelled'/);
  });
});

describe('③ 源扫描守卫：ui 树内状态集字面量只允许出现在 taskFilters.ts 单声明处', () => {
  it('七态字面量元组只出现在 taskFilters.ts（基线 0 处；出现即回退内联复写）', () => {
    expect(scanUi(SEVEN_TUPLE).map((h) => h.file)).toEqual([]);
  });

  it('六态字面量元组只出现在 taskFilters.ts 的 SERVER_STATUSES 声明处', () => {
    const hits = scanUi(SIX_TUPLE);
    expect(hits.map((h) => h.file)).toEqual([AUTHORITY_FILE]);
    expect(hits[0].line).toMatch(/^export const SERVER_STATUSES = \[/);
  });

  it("['queued', 'running', 'paused'] 三态连续字面量只出现在 taskFilters.ts 的 CANCELLABLE_STATUSES 声明处", () => {
    const hits = scanUi(CANCELLABLE_TUPLE);
    expect(hits.map((h) => h.file)).toEqual([AUTHORITY_FILE]);
    expect(hits[0].line).toMatch(/^export const CANCELLABLE_STATUSES = \[/);
  });

  it('三个消费文件均从 ./taskFilters.js 导入单声明，且不再持有本地 SEVEN', () => {
    const overview = readFileSync(path.join(UI_ROOT, 'observeOverviewView.ts'), 'utf8');
    expect(overview).toMatch(/import \{ SEVEN_STATUSES \} from '\.\/taskFilters\.js';/);
    expect(overview).not.toMatch(/\bSEVEN\b/);
    expect(overview).toMatch(/SEVEN_STATUSES\.map\(/);

    const tasksView = readFileSync(path.join(UI_ROOT, 'tasksView.ts'), 'utf8');
    expect(tasksView).toMatch(/import \{[^}]*\bCANCELLABLE_STATUSES\b[^}]*\bSEVEN_STATUSES\b[^}]*\} from '\.\/taskFilters\.js';/);
    expect(tasksView).toMatch(/const cards = SEVEN_STATUSES\.map\(/);

    const detail = readFileSync(path.join(UI_ROOT, 'taskDetailView.ts'), 'utf8');
    expect(detail).toMatch(/import \{[^}]*\bCANCELLABLE_STATUSES\b[^}]*\} from '\.\/taskFilters\.js';/);
    expect(detail).toMatch(/const cancel = \(CANCELLABLE_STATUSES as readonly string\[\]\)\.includes\(task\.status\)/);
    expect(tasksView).toMatch(/const cancel = \(CANCELLABLE_STATUSES as readonly string\[\]\)\.includes\(row\.status\)/);
    expect(detail).not.toMatch(/\['queued'/);
    expect(tasksView).not.toMatch(/\['queued'/);
  });

  // TASK-341（第七十九批 P3-③）：taskFilters.ts 被服务端 api.ts 直接 import（服务端 → ui 层向依赖），
  // 源文本禁 DOM / 浏览器存储引用——主 tsconfig 不禁 DOM 类型，此为唯一护栏。绊线，非完备（形变引用不保证命中）。
  const DOM_OR_STORAGE_REF = /\bdocument\.|\bwindow\.|\blocalStorage\b|\bsessionStorage\b/;

  it('[TASK-341] taskFilters.ts 服务端共享（api.ts import）：源文本不含 document. / window. / localStorage / sessionStorage', () => {
    const api = readFileSync(path.resolve(process.cwd(), 'src/portal/api.ts'), 'utf8');
    expect(api).toMatch(/import \{[^}]*\bSERVER_STATUSES\b[^}]*\} from '\.\/ui\/taskFilters\.js';/); // 依赖前提：服务端确在 import（前提消失即本绊线失去意义）
    const src = readFileSync(path.join(UI_ROOT, 'taskFilters.ts'), 'utf8');
    expect(src).not.toMatch(DOM_OR_STORAGE_REF);
  });
});

describe('④ 行为不回归：顺序与个数与改前逐项相同（oracle 写死字面量）', () => {
  it('任务页统计卡 data-status 顺序 = 七态字面量顺序', () => {
    const html = tasksPageHtml({
      stats: {},
      total: 0,
      rows: [],
      runningStaleIds: [],
      page: 0,
      pageCount: 1,
      filters: { status: null, agent: null, range: 'all' },
      agentOptions: [],
      search: '',
      feedback: null,
      now: 0,
    });
    const order = [...html.matchAll(/data-action="stat" data-status="([a-z]+)"/g)].map((m) => m[1]);
    expect(order).toEqual([...SEVEN_LITERAL]);
  });

  it('任务页状态筛选选项：全部 + 六态（服务端）+ created（本地过滤）末位，提示文案在位', () => {
    const html = tasksPageHtml({
      stats: {},
      total: 0,
      rows: [],
      runningStaleIds: [],
      page: 0,
      pageCount: 1,
      filters: { status: null, agent: null, range: 'all' },
      agentOptions: [],
      search: '',
      feedback: null,
      now: 0,
    });
    const select = html.slice(html.indexOf('<select data-filter="status">'), html.indexOf('</select>', html.indexOf('<select data-filter="status">')));
    const values = [...select.matchAll(/<option value="([a-z]*)"/g)].map((m) => m[1]);
    expect(values).toEqual(['', ...SIX_LITERAL, 'created']);
    expect(select).toMatch(/<option value="created">已创建（本地过滤·仅当前页 20 行）<\/option>/);
  });

  it('总览页任务统计卡：七态卡片标签顺序 = 七态字面量顺序，随后为合计 / 成功率', () => {
    const model: OverviewModel = {
      taskCounts: { created: 1, queued: 2, running: 3, paused: 4, succeeded: 5, failed: 6, cancelled: 7 },
      taskTotal: 28,
      taskTotalAll: 28,
      successRate: 0.5,
      pendingCount: 0,
      oldestPending: '',
      capabilityCounts: { candidate: 0, active: 0, retired: 0 },
      timeline: [],
      loading: false,
      now: 0,
    };
    const html = observeOverviewHtml(model);
    const start = html.indexOf('任务统计');
    const end = html.indexOf('待办审批');
    const labels = [...html.slice(start, end).matchAll(/stat-card__label">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(labels).toEqual([...SEVEN_LABELS, '合计', '成功率']);
    const values = [...html.slice(start, end).matchAll(/stat-card__value">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(values).toEqual(['1', '2', '3', '4', '5', '6', '7', '28', '50%']);
  });
});

describe('⑤ 服务端可取消集 ↔ cancel() 同步守卫（绊线 + 行为，TASK-330）', () => {
  it('[锚点] 签名行与「不可取消」throw 行各唯一命中，且 throw 在签名之后（锚点失效即红）', () => {
    const lines = readFileSync(TASK_MANAGER_SRC, 'utf8').split('\n');
    const signatures = lines.flatMap((line, i) => (CANCEL_SIGNATURE.test(line) ? [i + 1] : []));
    const throws = lines.flatMap((line, i) => (CANCEL_FALLBACK_THROW.test(line) ? [i + 1] : []));
    expect(signatures).toHaveLength(1);
    expect(throws).toHaveLength(1);
    expect(throws[0]).toBeGreaterThan(signatures[0]);
  });

  it('[绊线，非完备] 方法体内状态字面量集恰等于写死 oracle = [...CANCELLABLE_STATUSES] ∪ { cancelled }', () => {
    const { bodyStatuses } = cancelBodyStatusLiterals();
    expect(bodyStatuses).toEqual([...CANCEL_BODY_STATUS_ORACLE]);
    expect(bodyStatuses).toEqual(sorted([...CANCELLABLE_STATUSES, 'cancelled']));
    expect(bodyStatuses).toEqual(sorted([...CANCELLABLE_LITERAL, 'cancelled']));
  });

  it('[边界自检] 方法体外的 released / draft / reviewed 出现在全文件字面量集中、但不在方法体提取结果内', () => {
    const { bodyStatuses, fullFileLiterals } = cancelBodyStatusLiterals();
    for (const lit of OUTSIDE_BODY_VERSION_STATUSES) {
      expect(fullFileLiterals.has(lit)).toBe(true);
      expect(bodyStatuses).not.toContain(lit);
    }
  });

  it('[行为守卫] created / failed / cancelled 三态调用 cancel() 均抛「不可取消」，状态不变', () => {
    for (const status of NON_CANCELLABLE_BEHAVIOR) {
      const task = makeTaskInStatus(status, `wp328-cancel-${status}`);
      expect(task.cancel).toThrowError(/不可取消/);
      expect(task.statusOf()).toBe(status);
    }
  });
});
