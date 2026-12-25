import { describe, it, expect } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../src/db.js';
import { ADMISSION_VERDICTS, decideAdmission, zForKMax, type AdmissionInput } from '../src/modules/admission.js';
import {
  EXPERIMENT_RUN_STATUSES,
  ExperimentRunError,
  failExperimentRun,
  judgeExperimentRun,
  startExperimentRun,
  transitionExperimentRun,
  type ExperimentRunStart,
} from '../src/modules/experimentRun.js';
import { makeTempDir } from './helpers.js';

// 第九阶段批次 9-1a（TASK-459）：experiment_run 表与状态迁移（running → judged | failed）。
// 不写运行器：本批只提供「开跑（K 计数闸门）」与「收尾（裁决 / 失败）」两个落库入口，状态取值与迁移规则为纯函数。
// R1 返修后的口径：
//   - experiment_run 表是每代 K 的唯一权威来源：开跑时在写事务内按 holdoutGenerationId 数出已占用次数，
//     每次成功开跑占一个名额（失败的实验也占），库层 UNIQUE(holdoutGenerationId, kUsed) 兜底并发；
//   - judge 不接收 lo / hi / z / verdict，改为接收完整准入输入，按该行开跑时记下的 kMax 重算后落库；
//   - 收尾是带 status = 'running' 条件的单条 UPDATE，两个终态不能互相覆盖。

interface Row extends Record<string, unknown> {
  runId: string;
  status: string;
  verdict: string | null;
  kMax: number;
  kUsed: number;
}

/** 每个用例独占一个临时库；连接在用例结束时由清理钩子关闭 */
function freshDb(): Database.Database {
  const state: { handle?: ReturnType<typeof openDatabase> } = {};
  const dir = makeTempDir('wp9-1a-run', () => state.handle?.db.close());
  state.handle = openDatabase(dir);
  return state.handle.db;
}

/** 同一个库文件上的两个连接（模拟两个进程 / 两次收尾并发） */
function twoConnections(): { a: Database.Database; b: Database.Database } {
  const state: { a?: ReturnType<typeof openDatabase>; b?: ReturnType<typeof openDatabase> } = {};
  const dir = makeTempDir('wp9-1a-two', () => {
    state.b?.db.close();
    state.a?.db.close();
  });
  state.a = openDatabase(dir);
  state.b = openDatabase(dir);
  return { a: state.a.db, b: state.b.db };
}

function codeOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof ExperimentRunError) return e.code;
    throw e;
  }
  return 'no-throw';
}

function startInput(overrides: Partial<ExperimentRunStart> = {}): ExperimentRunStart {
  return {
    baselineAgentVersionId: 'ver-base',
    proposedAgentVersionId: 'ver-prop',
    holdoutGenerationId: 'gen-1',
    kMax: 3,
    modelName: 'mock-model',
    baselineSpecSha256: 'a'.repeat(64),
    proposedSpecSha256: 'b'.repeat(64),
    holdoutSha256: 'c'.repeat(64),
    ...overrides,
  };
}

/** 准入输入（320/400 → 360/400，守卫全过 → upheld）；kMax 不在其中，由行内记录决定 */
const admission = { sB: 320, nB: 400, sP: 360, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2 };
const judged = { ...admission, durationMs: 123456, modelCalls: 1500 };

const failed = { failureReason: 'model gateway timeout', durationMs: 10, modelCalls: 3 };

function rowOf(db: Database.Database, runId: string): Row {
  return db.prepare('SELECT * FROM experiment_run WHERE runId = ?').get(runId) as Row;
}

/** 仅凭落库行重建准入输入（审计口径：守卫输入与 kMax 都在行内） */
function admissionOf(row: Row): AdmissionInput {
  return {
    sB: row.sB as number,
    nB: row.nB as number,
    sP: row.sP as number,
    nP: row.nP as number,
    contractB: row.contractB as number,
    contractP: row.contractP as number,
    meanCallsB: row.meanCallsB as number,
    meanCallsP: row.meanCallsP as number,
    maxMeanCalls: row.maxMeanCalls === null ? undefined : (row.maxMeanCalls as number),
    exhausted: row.exhausted === 1,
    kMax: row.kMax,
  };
}

/**
 * 包装连接：命中指定 SQL 前缀的 prepare 改用替身语句，其余原样委托。
 * 用于确定性地重放「读 → 交错 → 写」时序，不修改生产代码。
 */
function interceptPrepare(db: Database.Database, prefix: string, fakeGet: (...args: unknown[]) => unknown): Database.Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string): unknown => (sql.startsWith(prefix) ? { get: fakeGet } : target.prepare(sql));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** 包装连接：命中指定 SQL 前缀的语句在 run 之前先执行 hook，再原样执行 */
function interceptRun(db: Database.Database, prefix: string, hook: () => void): Database.Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string): unknown => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith(prefix)) return stmt;
          return {
            run: (...args: unknown[]) => {
              hook();
              return (stmt.run as (...a: unknown[]) => unknown)(...args);
            },
          };
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe('WP9-1A experiment_run 表契约', () => {
  it('状态取值与 verdict 标签各自单一来源', () => {
    expect([...EXPERIMENT_RUN_STATUSES]).toEqual(['running', 'judged', 'failed']);
    expect([...ADMISSION_VERDICTS]).toEqual(['upheld', 'refuted', 'inconclusive:guard', 'inconclusive:equivalent', 'inconclusive:underpowered', 'inconclusive:budget_exhausted']);
  });

  it('建表幂等：存量库摘掉 experiment_run 后再打开即补建，重复迁移表定义不变', () => {
    let handle: ReturnType<typeof openDatabase> | undefined;
    const dir = makeTempDir('wp9-1a-mig');
    handle = openDatabase(dir);
    handle.db.exec('DROP TABLE experiment_run');
    handle = openDatabase(dir);
    const ddl = (handle.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql;
    handle = openDatabase(dir);
    const ddlAgain = (handle.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'experiment_run'").get() as { sql: string }).sql;
    expect(ddlAgain).toBe(ddl);
    expect(ddl).toMatch(/^CREATE TABLE experiment_run \(/); // SQLite 落盘时省略 IF NOT EXISTS
    expect(ddl).toMatch(/UNIQUE \(holdoutGenerationId, kUsed\)/);
  });

  it('库层 CHECK：六个标签经 judge 落库均被接受，标签之外的值被拒', () => {
    const db = freshDb();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['upheld', { sB: 320, nB: 400, sP: 360, nP: 400 }],
      ['refuted', { sB: 320, nB: 400, sP: 280, nP: 400 }],
      ['inconclusive:guard', { sB: 320, nB: 400, sP: 360, nP: 400, contractP: 0.94 }],
      ['inconclusive:equivalent', { sB: 320, nB: 400, sP: 320, nP: 400 }],
      ['inconclusive:underpowered', { sB: 16, nB: 20, sP: 16, nP: 20 }],
      ['inconclusive:budget_exhausted', { sB: 320, nB: 400, sP: 360, nP: 400, exhausted: true }],
    ];
    for (const [verdict, input] of cases) {
      const runId = startExperimentRun(db, startInput({ holdoutGenerationId: `gen-${verdict}` })).runId;
      judgeExperimentRun(db, runId, { ...admission, ...input, durationMs: 1, modelCalls: 1 } as never);
      expect(rowOf(db, runId).verdict).toBe(verdict);
    }
    const extra = startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-raw' })).runId;
    expect(() =>
      db.prepare("UPDATE experiment_run SET status = 'judged', verdict = 'invalid', sB = 1, nB = 1, sP = 1, nP = 1, lo = 0.1, hi = 0.2, z = 2.39, contractB = 1, contractP = 1, meanCallsB = 1, meanCallsP = 1 WHERE runId = ?").run(extra),
    ).toThrow(/CHECK/);
  });

  it('库层 CHECK：judged 必须带 verdict、区间与守卫输入，非 judged 不得带 verdict', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    const guards = 'contractB = 1, contractP = 1, meanCallsB = 1, meanCallsP = 1';
    const interval = 'sB = 1, nB = 1, sP = 1, nP = 1, lo = 0.1, hi = 0.2, z = 2.39';
    const set = (sql: string): void => { db.exec(`UPDATE experiment_run SET ${sql} WHERE runId = '${runId}'`); };
    expect(() => set("verdict = 'upheld'")).toThrow(/CHECK/); // running 带 verdict
    expect(() => set("status = 'judged'")).toThrow(/CHECK/); // judged 无 verdict
    expect(() => set(`status = 'judged', verdict = 'upheld', ${guards}`)).toThrow(/CHECK/); // judged 缺区间
    expect(() => set(`status = 'judged', verdict = 'upheld', ${interval}`)).toThrow(/CHECK/); // judged 缺守卫输入
    expect(() => set("status = 'failed', verdict = 'upheld'")).toThrow(/CHECK/); // failed 带 verdict
  });
});

describe('WP9-1A 状态迁移纯函数', () => {
  it('合法迁移：running → judged / running → failed', () => {
    expect(transitionExperimentRun('running', 'judged')).toBe('judged');
    expect(transitionExperimentRun('running', 'failed')).toBe('failed');
  });

  it('非法迁移一律拒绝：judged / failed 为终态，不得重开或互转', () => {
    const pairs = [['judged', 'running'], ['judged', 'failed'], ['failed', 'running'], ['failed', 'judged'], ['running', 'running']] as const;
    for (const [from, to] of pairs) {
      expect(() => transitionExperimentRun(from, to)).toThrow(ExperimentRunError);
    }
  });

  it('非法迁移抛 ExperimentRunError（code = invalid_transition）', () => {
    const code = codeOf(() => transitionExperimentRun('running', 'running'));
    expect(code).toBe('invalid_transition');
    expect(() => transitionExperimentRun('running', 'running')).toThrow(/running → running/);
  });

  it('未知状态值被拒', () => {
    expect(codeOf(() => transitionExperimentRun('done' as never, 'judged'))).toBe('invalid_status');
    expect(codeOf(() => transitionExperimentRun('running', 'done' as never))).toBe('invalid_status');
  });
});

describe('WP9-1A 开跑：每代 K 的权威计数', () => {
  it('start 写入 running 行：版本、三份制品 sha256、模型名落库；首次开跑 kUsed = 1，守卫输入与结论留空', () => {
    const db = freshDb();
    const r = startExperimentRun(db, startInput());
    const row = rowOf(db, r.runId);
    expect(r.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.kUsed).toBe(1);
    expect(row.status).toBe('running');
    expect(row.verdict).toBeNull();
    expect(row.kMax).toBe(3);
    expect(row.kUsed).toBe(1);
    expect(row.baselineAgentVersionId).toBe('ver-base');
    expect(row.proposedAgentVersionId).toBe('ver-prop');
    expect(row.holdoutGenerationId).toBe('gen-1');
    expect(row.modelName).toBe('mock-model');
    expect(row.baselineSpecSha256).toBe('a'.repeat(64));
    expect(row.proposedSpecSha256).toBe('b'.repeat(64));
    expect(row.holdoutSha256).toBe('c'.repeat(64));
    expect([row.sB, row.nB, row.sP, row.nP, row.lo, row.hi, row.z, row.contractB, row.contractP, row.meanCallsB, row.meanCallsP, row.maxMeanCalls]).toEqual(Array(12).fill(null));
    expect(row.exhausted).toBe(0);
    expect(row.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(row.endedAt).toBeNull();
  });

  it('kMax 缺省 3', () => {
    const db = freshDb();
    const { kMax: _kMax, ...rest } = startInput();
    void _kMax;
    expect(rowOf(db, startExperimentRun(db, rest).runId).kMax).toBe(3);
  });

  it('同一代连续开跑，kUsed 依次为 1、2、3，第四次必拒（k_exhausted）且不落库', () => {
    const db = freshDb();
    const used = [1, 2, 3].map(() => startExperimentRun(db, startInput()).kUsed);
    expect(used).toEqual([1, 2, 3]);
    expect(codeOf(() => startExperimentRun(db, startInput()))).toBe('k_exhausted');
    expect(codeOf(() => startExperimentRun(db, startInput()))).toBe('k_exhausted');
    expect((db.prepare('SELECT COUNT(*) AS n FROM experiment_run').get() as { n: number }).n).toBe(3);
  });

  it('不同代各自计数，互不占用名额', () => {
    const db = freshDb();
    for (let i = 0; i < 3; i += 1) startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-a' }));
    expect(startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-b' })).kUsed).toBe(1);
    expect(codeOf(() => startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-a' })))).toBe('k_exhausted');
  });

  it('失败的实验也占名额：fail 之后同代最多再开跑两次', () => {
    const db = freshDb();
    const first = startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-f' })).runId;
    failExperimentRun(db, first, failed);
    expect([1, 1].map(() => startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-f' })).kUsed)).toEqual([2, 3]);
    expect(codeOf(() => startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-f' })))).toBe('k_exhausted');
  });

  it('kMax 由本代首次开跑固定：之后传入不同的 kMax 被拒（k_max_mismatch），省略或相同则沿用', () => {
    const db = freshDb();
    const gen = { holdoutGenerationId: 'gen-k2' };
    startExperimentRun(db, startInput({ ...gen, kMax: 2 }));
    expect(codeOf(() => startExperimentRun(db, startInput({ ...gen, kMax: 3 })))).toBe('k_max_mismatch');
    expect(codeOf(() => startExperimentRun(db, startInput({ ...gen, kMax: 1 })))).toBe('k_max_mismatch');
    // 省略 kMax 或传入相同 kMax 的后到者沿用首次开跑固定的值
    expect(rowOf(db, startExperimentRun(db, startInput({ ...gen, kMax: undefined })).runId).kMax).toBe(2);
    expect(codeOf(() => startExperimentRun(db, startInput({ ...gen, kMax: 2 })))).toBe('k_exhausted'); // 两个名额已占满
  });

  it('非法 kMax 被拒：0 / 负数 / 非整数 / NaN', () => {
    const db = freshDb();
    for (const bad of [0, -1, 2.5, Number.NaN]) {
      expect(() => startExperimentRun(db, startInput({ holdoutGenerationId: `gen-bad-${bad}`, kMax: bad }))).toThrow();
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM experiment_run').get() as { n: number }).n).toBe(0);
  });

  it('两连接争抢本代最后一个名额：恰一个成功，另一个 k_exhausted', () => {
    const { a, b } = twoConnections();
    const input = { holdoutGenerationId: 'gen-race' };
    startExperimentRun(a, startInput(input));
    startExperimentRun(b, startInput(input));
    const outcomes = [a, b].map((db) => codeOf(() => startExperimentRun(db, startInput(input))));
    expect([...outcomes].sort()).toEqual(['k_exhausted', 'no-throw']);
    const used = a.prepare('SELECT kUsed FROM experiment_run ORDER BY kUsed').all().map((r) => (r as { kUsed: number }).kUsed);
    expect(used).toEqual([1, 2, 3]);
  });

  it('计数读到陈旧值时由库层 UNIQUE 约束兜底：后到者被拒并映射为 k_exhausted', () => {
    const db = freshDb();
    for (let i = 0; i < 3; i += 1) startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-stale' }));
    const stale = [
      { kMax: null, lastK: null }, // 陈旧读数：本代尚无记录
      { kMax: 3, lastK: 1 }, // 陈旧读数：只看到第 1 次
    ];
    for (const seen of stale) {
      const injected = interceptPrepare(db, 'SELECT kMax, MAX(kUsed)', () => seen);
      expect(codeOf(() => startExperimentRun(injected, startInput({ holdoutGenerationId: 'gen-stale' })))).toBe('k_exhausted');
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM experiment_run').get() as { n: number }).n).toBe(3);
  });
});

describe('WP9-1A 收尾：条件 UPDATE 与裁决重算', () => {
  it('judge：running → judged，区间、z 与 verdict 由准入输入重算落库，守卫输入一并入行；返回重算结果', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    const result = judgeExperimentRun(db, runId, { ...judged, maxMeanCalls: 5 });
    const row = rowOf(db, runId);
    expect(result).toEqual(decideAdmission({ ...admission, maxMeanCalls: 5, kMax: 3 }));
    expect(row.status).toBe('judged');
    expect(row.verdict).toBe('upheld');
    expect([row.sB, row.nB, row.sP, row.nP]).toEqual([320, 400, 360, 400]);
    expect([row.lo, row.hi, row.z]).toEqual([result.lo, result.hi, result.z]);
    expect([row.contractB, row.contractP, row.meanCallsB, row.meanCallsP, row.maxMeanCalls, row.exhausted]).toEqual([1, 1, 2, 2, 5, 0]);
    expect(row.durationMs).toBe(123456);
    expect(row.modelCalls).toBe(1500);
    expect(row.failureReason).toBeNull();
    expect(row.endedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('judge 不再接收调用方给出的区间与标签：自相矛盾的 lo / hi / z / verdict 被忽略，落库值以重算为准', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    judgeExperimentRun(db, runId, { sB: 400, nB: 400, sP: 0, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2, durationMs: 1, modelCalls: 1, lo: -1, hi: -0.5, z: 999, verdict: 'upheld' } as never);
    const row = rowOf(db, runId);
    expect(row.verdict).toBe('refuted');
    const recomputed = decideAdmission({ sB: 400, nB: 400, sP: 0, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2, kMax: 3 });
    expect([row.lo, row.hi, row.z]).toEqual([recomputed.lo, recomputed.hi, recomputed.z]);
    expect([row.lo, row.hi, row.z]).not.toEqual([-1, -0.5, 999]);
  });

  it('judge 用该行开跑时记下的 kMax 重算：kMax = 1 的代得到更窄的区间，verdict 随之翻转', () => {
    const db = freshDb();
    const small = { sB: 350, nB: 400, sP: 370, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2 };
    const k1 = startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-k1', kMax: 1 })).runId;
    const k3 = startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-k3', kMax: 3 })).runId;
    expect(judgeExperimentRun(db, k1, { ...small, durationMs: 1, modelCalls: 1 })).toEqual(decideAdmission({ ...small, kMax: 1 }));
    expect(judgeExperimentRun(db, k3, { ...small, durationMs: 1, modelCalls: 1 })).toEqual(decideAdmission({ ...small, kMax: 3 }));
    expect(rowOf(db, k1).verdict).toBe('upheld');
    expect(rowOf(db, k3).verdict).toBe('inconclusive:underpowered');
  });

  it('仅凭落库行重算：区间、z 与 verdict 与行内记录逐位一致（含守卫出口与预算耗尽出口）', () => {
    const db = freshDb();
    const cases = [
      { ...admission, maxMeanCalls: 3 },
      { ...admission, contractP: 0.94 },
      { ...admission, meanCallsP: 4.5 },
      { sB: 320, nB: 400, sP: 320, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2 },
      { ...admission, exhausted: true },
      { sB: 16, nB: 20, sP: 16, nP: 20, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2 },
    ];
    for (const [i, input] of cases.entries()) {
      const runId = startExperimentRun(db, startInput({ holdoutGenerationId: `gen-recompute-${i}`, kMax: (i % 3) + 1 })).runId;
      judgeExperimentRun(db, runId, { ...input, durationMs: 1, modelCalls: 1 });
      const row = rowOf(db, runId);
      expect(decideAdmission(admissionOf(row))).toEqual({ verdict: row.verdict, lo: row.lo, hi: row.hi, z: row.z });
    }
  });

  it('R2 库层 CHECK：judged 且裁决为 budget_exhausted 时允许区间与守卫字段为空；计数与 z 仍须非空；有样本的臂不得缺守卫', () => {
    const db = freshDb();
    const fresh = (gen: string): string => startExperimentRun(db, startInput({ holdoutGenerationId: gen })).runId;
    const set = (runId: string, sql: string): void => { db.exec(`UPDATE experiment_run SET ${sql} WHERE runId = '${runId}'`); };
    const counts = 'sB = 0, nB = 0, sP = 0, nP = 0';
    const exhaustedJudged = "status = 'judged', verdict = 'inconclusive:budget_exhausted', exhausted = 1";
    set(fresh('gen-r2-ok'), `${exhaustedJudged}, ${counts}, z = 2.39`); // 两臂都零样本：区间与守卫字段全空，接受
    expect(() => set(fresh('gen-r2-no-count'), `${exhaustedJudged}, z = 2.39`)).toThrow(/CHECK/);
    expect(() => set(fresh('gen-r2-no-z'), `${exhaustedJudged}, ${counts}`)).toThrow(/CHECK/);
    // 一臂零样本、另一臂有样本：有样本的臂必须带守卫输入
    expect(() => set(fresh('gen-r2-guard'), `${exhaustedJudged}, sB = 0, nB = 3, sP = 0, nP = 0, z = 2.39`)).toThrow(/CHECK/);
    // 两臂都有样本的预算耗尽行：区间与守卫输入必须齐全
    const guards = 'contractB = 1, contractP = 1, meanCallsB = 1, meanCallsP = 1';
    expect(() => set(fresh('gen-r2-interval'), `${exhaustedJudged}, sB = 1, nB = 1, sP = 1, nP = 1, z = 2.39, ${guards}`)).toThrow(/CHECK/);
    set(fresh('gen-r2-partial'), `${exhaustedJudged}, sB = 1, nB = 1, sP = 1, nP = 1, z = 2.39, lo = -0.1, hi = 0.1, ${guards}`);
  });

  it('R2 judge：零样本臂的预算耗尽输入落库为 NULL（区间与零样本臂的契约率、平均调用数），计数与 z 照记', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    const r = judgeExperimentRun(db, runId, { ...admission, nB: 0, sB: 0, contractB: null, meanCallsB: null, exhausted: true, durationMs: 1, modelCalls: 0 });
    expect(r).toEqual({ verdict: 'inconclusive:budget_exhausted', lo: null, hi: null, z: zForKMax(3) });
    expect(rowOf(db, runId)).toMatchObject({ status: 'judged', verdict: 'inconclusive:budget_exhausted', sB: 0, nB: 0, sP: 360, nP: 400, lo: null, hi: null, contractB: null, meanCallsB: null, contractP: 1, meanCallsP: 2, exhausted: 1, modelCalls: 0 });
    // n = 0 且未耗尽：拒绝且不落库（行保持 running）
    const other = startExperimentRun(db, startInput()).runId;
    expect(() => judgeExperimentRun(db, other, { ...judged, nB: 0, sB: 0, exhausted: false })).toThrow(/nB/);
    expect(rowOf(db, other).status).toBe('running');
  });

  it('judge 的非法计数或守卫数值被拒且不落库（行保持 running）', () => {
    const db = freshDb();
    for (const [i, bad] of [{ sB: 401 }, { contractP: Number.NaN }, { meanCallsP: -1 }].entries()) {
      const runId = startExperimentRun(db, startInput({ holdoutGenerationId: `gen-badjudge-${i}` })).runId;
      expect(() => judgeExperimentRun(db, runId, { ...judged, ...bad })).toThrow();
      expect(rowOf(db, runId).status).toBe('running');
    }
  });

  it('judge / fail 要求耗时与调用数为非负有限数（否则 invalid_input，不落库）；0 合法', () => {
    const db = freshDb();
    for (const [i, bad] of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1].entries()) {
      const j = startExperimentRun(db, startInput({ holdoutGenerationId: `gen-fin-j-${i}` })).runId;
      const f = startExperimentRun(db, startInput({ holdoutGenerationId: `gen-fin-f-${i}` })).runId;
      expect(codeOf(() => judgeExperimentRun(db, j, { ...judged, durationMs: bad }))).toBe('invalid_input');
      expect(codeOf(() => judgeExperimentRun(db, j, { ...judged, modelCalls: bad }))).toBe('invalid_input');
      expect(codeOf(() => failExperimentRun(db, f, { ...failed, durationMs: bad }))).toBe('invalid_input');
      expect(codeOf(() => failExperimentRun(db, f, { ...failed, modelCalls: bad }))).toBe('invalid_input');
      expect(rowOf(db, j).status).toBe('running');
      expect(rowOf(db, f).status).toBe('running');
    }
    const zero = startExperimentRun(db, startInput({ holdoutGenerationId: 'gen-fin-zero' })).runId;
    expect(() => judgeExperimentRun(db, zero, { ...judged, durationMs: 0, modelCalls: 0 })).not.toThrow();
  });

  it('fail：running → failed，记录失败原因，不写 verdict', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    failExperimentRun(db, runId, failed);
    const row = rowOf(db, runId);
    expect(row.status).toBe('failed');
    expect(row.verdict).toBeNull();
    expect(row.failureReason).toBe('model gateway timeout');
    expect(row.durationMs).toBe(10);
    expect(row.modelCalls).toBe(3);
    expect(row.endedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('judge / fail 对不存在的 run 报 not_found', () => {
    const db = freshDb();
    expect(codeOf(() => judgeExperimentRun(db, 'nope', judged))).toBe('not_found');
    expect(codeOf(() => failExperimentRun(db, 'nope', failed))).toBe('not_found');
  });

  it('终态行不得再次收尾：judged 行不得再 judge / fail，failed 行不得 judge / fail', () => {
    const db = freshDb();
    const a = startExperimentRun(db, startInput()).runId;
    const b = startExperimentRun(db, startInput()).runId;
    judgeExperimentRun(db, a, judged);
    expect(codeOf(() => judgeExperimentRun(db, a, judged))).toBe('invalid_transition');
    expect(codeOf(() => failExperimentRun(db, a, failed))).toBe('invalid_transition');
    failExperimentRun(db, b, failed);
    expect(codeOf(() => judgeExperimentRun(db, b, judged))).toBe('invalid_transition');
    expect(codeOf(() => failExperimentRun(db, b, failed))).toBe('invalid_transition');
  });

  it('收尾交错（外层 judge 读到 running → 内层 fail 完成 → 外层 judge 写入）：外层被拒，终态只有一个且证据不混合', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    let innerFailureReturned = false;
    const interleaved = interceptPrepare(db, 'SELECT kMax FROM experiment_run', () => {
      const row = db.prepare('SELECT kMax FROM experiment_run WHERE runId = ?').get(runId);
      failExperimentRun(db, runId, { failureReason: 'inner terminal failure', durationMs: 10, modelCalls: 3 });
      innerFailureReturned = true;
      return row;
    });
    expect(codeOf(() => judgeExperimentRun(interleaved, runId, judged))).toBe('invalid_transition');
    expect(innerFailureReturned).toBe(true);
    const row = rowOf(db, runId);
    expect([row.status, row.verdict, row.failureReason, row.durationMs, row.modelCalls]).toEqual(['failed', null, 'inner terminal failure', 10, 3]);
    expect([row.sB, row.lo, row.contractB]).toEqual([null, null, null]);
  });

  it('收尾交错（外层 fail 读到 running → 内层 judge 完成 → 外层 fail 写入）：外层被拒，行保持 judged', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    let innerJudgementReturned = false;
    // fail 是单条条件 UPDATE、写前不读状态：在它的 UPDATE 语句执行前插入内层 judge，再让外层 UPDATE 照常执行
    const interleaved = interceptRun(db, "UPDATE experiment_run SET status = 'failed'", () => {
      judgeExperimentRun(db, runId, judged);
      innerJudgementReturned = true;
    });
    expect(codeOf(() => failExperimentRun(interleaved, runId, failed))).toBe('invalid_transition');
    expect(innerJudgementReturned).toBe(true);
    const row = rowOf(db, runId);
    expect([row.status, row.verdict, row.failureReason]).toEqual(['judged', 'upheld', null]);
    expect([row.durationMs, row.modelCalls]).toEqual([123456, 1500]);
  });

  it('两连接先后收尾同一行：恰一个成功', () => {
    const { a, b } = twoConnections();
    const runId = startExperimentRun(a, startInput()).runId;
    judgeExperimentRun(a, runId, judged);
    expect(codeOf(() => failExperimentRun(b, runId, failed))).toBe('invalid_transition');
    expect(rowOf(b, runId).status).toBe('judged');
  });
});

describe('WP9-1A 开跑的写库错误处理', () => {
  it('非唯一约束的写库错误原样抛出，不被误映射为 k_exhausted', () => {
    const db = freshDb();
    let caught: unknown;
    try {
      startExperimentRun(db, startInput({ modelName: undefined }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ExperimentRunError);
    expect(String(caught)).toMatch(/NOT NULL/);
  });
});
