import { describe, it, expect } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../src/db.js';
import { ADMISSION_VERDICTS, zForKMax } from '../src/modules/admission.js';
import {
  EXPERIMENT_RUN_STATUSES,
  ExperimentRunError,
  failExperimentRun,
  judgeExperimentRun,
  startExperimentRun,
  transitionExperimentRun,
} from '../src/modules/experimentRun.js';
import { makeTempDir } from './helpers.js';

// 第九阶段批次 9-1a（TASK-459）：experiment_run 表与状态迁移（running → judged | failed）。
// 不写运行器：本批只提供「开跑（K 计数闸门）」与「收尾（裁决 / 失败）」两个落库入口，状态取值与迁移规则为纯函数。
// verdict 六标签只在 judged 时写入；库层 CHECK 兜底「非 judged 不得带 verdict、judged 必须带区间」。

interface Row extends Record<string, unknown> {
  runId: string;
  status: string;
  verdict: string | null;
  kUsed: number;
}

/** 每个用例独占一个临时库；连接在用例结束时由清理钩子关闭 */
function freshDb(): Database.Database {
  const state: { handle?: ReturnType<typeof openDatabase> } = {};
  const dir = makeTempDir('wp9-1a-run', () => state.handle?.db.close());
  state.handle = openDatabase(dir);
  return state.handle.db;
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

function startInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    baselineAgentVersionId: 'ver-base',
    proposedAgentVersionId: 'ver-prop',
    holdoutGenerationId: 'gen-1',
    kMax: 3,
    kUsed: 0,
    modelName: 'mock-model',
    baselineSpecSha256: 'a'.repeat(64),
    proposedSpecSha256: 'b'.repeat(64),
    holdoutSha256: 'c'.repeat(64),
    ...overrides,
  };
}

const judged = {
  sB: 320, nB: 400, sP: 360, nP: 400,
  lo: 0.03971269108044325, hi: 0.16023038607736365, z: zForKMax(3),
  verdict: 'upheld', durationMs: 123456, modelCalls: 1500,
};

const failed = { failureReason: 'model gateway timeout', durationMs: 10, modelCalls: 3 };

function rowOf(db: Database.Database, runId: string): Row {
  return db.prepare('SELECT * FROM experiment_run WHERE runId = ?').get(runId) as Row;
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
  });

  it('库层 CHECK：verdict 只接受六标签（补齐区间后逐个标签均被接受，标签之外的值被拒）', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    const setVerdict = (v: string | null): void => {
      db.prepare("UPDATE experiment_run SET status = 'judged', verdict = ?, sB = 1, nB = 1, sP = 1, nP = 1, lo = 0.1, hi = 0.2, z = 2.39 WHERE runId = ?").run(v, runId);
    };
    for (const v of ADMISSION_VERDICTS) expect(() => setVerdict(v)).not.toThrow();
    expect(() => setVerdict('invalid')).toThrow(/CHECK/);
  });

  it('库层 CHECK：judged 必须带 verdict 与区间，非 judged 不得带 verdict', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    const set = (sql: string): void => { db.exec(`UPDATE experiment_run SET ${sql} WHERE runId = '${runId}'`); };
    expect(() => set("verdict = 'upheld'")).toThrow(/CHECK/); // running 带 verdict
    expect(() => set("status = 'judged'")).toThrow(/CHECK/); // judged 无 verdict
    expect(() => set("status = 'judged', verdict = 'upheld'")).toThrow(/CHECK/); // judged 缺区间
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

describe('WP9-1A 开跑与收尾', () => {
  it('start 写入 running 行：K 计数、版本、三份制品 sha256、模型名落库；kUsed 记为含本次的累计数', () => {
    const db = freshDb();
    const r = startExperimentRun(db, startInput({ kUsed: 1 }));
    const row = rowOf(db, r.runId);
    expect(r.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.status).toBe('running');
    expect(row.verdict).toBeNull();
    expect(row.kMax).toBe(3);
    expect(row.kUsed).toBe(2);
    expect(row.baselineAgentVersionId).toBe('ver-base');
    expect(row.proposedAgentVersionId).toBe('ver-prop');
    expect(row.holdoutGenerationId).toBe('gen-1');
    expect(row.modelName).toBe('mock-model');
    expect(row.baselineSpecSha256).toBe('a'.repeat(64));
    expect(row.proposedSpecSha256).toBe('b'.repeat(64));
    expect(row.holdoutSha256).toBe('c'.repeat(64));
    expect(row.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(row.endedAt).toBeNull();
  });

  it('kMax / kUsed 缺省为 3 / 0', () => {
    const db = freshDb();
    const { kMax: _kMax, kUsed: _kUsed, ...rest } = startInput();
    void _kMax;
    void _kUsed;
    const r = startExperimentRun(db, rest);
    expect(r.kUsed).toBe(1);
    expect(rowOf(db, r.runId).kMax).toBe(3);
  });

  it('K 计数闸门：kUsed ≥ kMax 拒绝开跑（k_exhausted），不落库', () => {
    const db = freshDb();
    for (const kUsed of [3, 4]) {
      expect(codeOf(() => startExperimentRun(db, startInput({ kUsed })))).toBe('k_exhausted');
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM experiment_run').get() as { n: number }).n).toBe(0);
  });

  it('非法 kMax / kUsed 被拒', () => {
    const db = freshDb();
    for (const bad of [{ kUsed: -1 }, { kMax: 0 }, { kMax: 2.5 }]) {
      expect(() => startExperimentRun(db, startInput(bad))).toThrow();
    }
  });

  it('judge：running → judged，写入计数、区间、z、verdict、耗时、调用数与 endedAt', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    judgeExperimentRun(db, runId, judged);
    const row = rowOf(db, runId);
    expect(row.status).toBe('judged');
    expect(row.verdict).toBe('upheld');
    expect([row.sB, row.nB, row.sP, row.nP]).toEqual([320, 400, 360, 400]);
    expect([row.lo, row.hi, row.z]).toEqual([judged.lo, judged.hi, judged.z]);
    expect(row.durationMs).toBe(123456);
    expect(row.modelCalls).toBe(1500);
    expect(row.failureReason).toBeNull();
    expect(row.endedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('judge 拒绝六标签之外的 verdict（不落库）', () => {
    const db = freshDb();
    const runId = startExperimentRun(db, startInput()).runId;
    expect(codeOf(() => judgeExperimentRun(db, runId, { ...judged, verdict: 'invalid' as never }))).toBe('invalid_verdict');
    expect(rowOf(db, runId).status).toBe('running');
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
    const b = startExperimentRun(db, startInput({ kUsed: 1 })).runId;
    judgeExperimentRun(db, a, judged);
    expect(codeOf(() => judgeExperimentRun(db, a, judged))).toBe('invalid_transition');
    expect(codeOf(() => failExperimentRun(db, a, failed))).toBe('invalid_transition');
    failExperimentRun(db, b, failed);
    expect(codeOf(() => judgeExperimentRun(db, b, judged))).toBe('invalid_transition');
    expect(codeOf(() => failExperimentRun(db, b, failed))).toBe('invalid_transition');
  });
});
