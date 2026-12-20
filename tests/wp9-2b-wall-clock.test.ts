import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { openDatabase } from '../src/db.js';
import type { ProviderResponse } from '../src/providers/types.js';
import { ExperimentRunnerError, runExperiment, type ExperimentHost, type ExperimentInput } from '../src/modules/experimentRunner.js';
import { makeHarness, makeTempDir, sampleSpec, validOutput } from './helpers.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.4；TASK-462）：实验运行器的墙钟上限。
//   - 未给出 → 不限，行为与 9-1b 相同；
//   - 给出 → 每次发射新任务前检查；超限即停止发射（已发射的照常跑完），实验行按预算耗尽收尾
//     （judged + inconclusive:budget_exhausted、exhausted = 1、计数记真实值、零样本臂记 null），不是失败；
//   - 非法值在落行之前拒绝。
// 时钟经 host.now 注入（调用方不传时取 Date.now）。

const SUBJECT = 'rsi-subject';
const GEN = 'gen-wall-clock';

interface Rig {
  host: ExperimentHost;
  ctl: Database.Database;
  now: { value: number };
}

function makeRig(): Rig {
  const h = makeHarness();
  const now = { value: 0 };
  const state: { ctl?: ReturnType<typeof openDatabase> } = {};
  const controlDir = makeTempDir('ctl-wall', () => state.ctl?.db.close());
  state.ctl = openDatabase(controlDir);
  vi.spyOn(h.provider, 'chat').mockImplementation(async () => {
    now.value = 60_000;
    return { kind: 'text', text: JSON.stringify(validOutput()), finishReason: 'end_turn', usage: null } as ProviderResponse;
  });
  return {
    host: { rt: h.rt, controlDb: state.ctl.db, evidenceDataDir: controlDir, now: () => now.value },
    ctl: state.ctl.db,
    now,
  };
}

function inputOf(over: Partial<ExperimentInput> = {}): ExperimentInput {
  const spec = sampleSpec({ agentId: SUBJECT });
  return {
    agentId: SUBJECT,
    baseline: { spec },
    proposed: { spec },
    taskSet: [0, 1].map((i) => ({ taskId: `t-${i}`, input: { topic: `wall-${i}` } })),
    holdoutGenerationId: GEN,
    nPerArm: 2,
    model: 'mock-model',
    concurrency: 1,
    ...over,
  };
}

const rowOf = (db: Database.Database) => db.prepare('SELECT status, verdict, exhausted FROM experiment_run').all() as { status: string; verdict: string | null; exhausted: number }[];

describe('WP9-2b 墙钟上限', () => {
  it('未给出 → 不限：两臂跑满，不算耗尽', async () => {
    const rig = makeRig();
    const r = await runExperiment(rig.host, inputOf());
    expect(r).toMatchObject({ status: 'judged', nB: 2, nP: 2, exhausted: false });
    expect(r.verdict).not.toBe('inconclusive:budget_exhausted');
  });

  it('超限后停止发射：行按预算耗尽收尾（judged + inconclusive:budget_exhausted、exhausted），计数记真实值、零样本臂记 null', async () => {
    const rig = makeRig();
    const r = await runExperiment(rig.host, inputOf({ maxWallClockMs: 30_000 }));
    // 第一个任务发射后时钟越限：基线臂余下一个任务、提案臂全部任务都不再发射
    expect(r).toMatchObject({
      status: 'judged',
      verdict: 'inconclusive:budget_exhausted',
      exhausted: true,
      nB: 1,
      nP: 0,
      sB: 1,
      sP: 0,
      lo: null,
      hi: null,
      contractB: 1,
      contractP: null,
      meanCallsP: null,
    });
    expect(r.arms.baseline.taskIds).toHaveLength(1);
    expect(r.arms.proposed.taskIds).toEqual([]);
    expect(rowOf(rig.ctl)).toEqual([{ status: 'judged', verdict: 'inconclusive:budget_exhausted', exhausted: 1 }]);
  });

  it('墙钟未到 → 照常跑完，不算耗尽', async () => {
    const rig = makeRig();
    const r = await runExperiment(rig.host, inputOf({ maxWallClockMs: 120_000 }));
    expect(r).toMatchObject({ status: 'judged', nB: 2, nP: 2, exhausted: false });
  });

  it.each([0, -1, 1.5, '1000'])('非法值 %s → invalid_input，不落实验行', async (maxWallClockMs) => {
    const rig = makeRig();
    await expect(runExperiment(rig.host, inputOf({ maxWallClockMs: maxWallClockMs as number }))).rejects.toMatchObject({ name: 'ExperimentRunnerError', code: 'invalid_input' });
    expect(rowOf(rig.ctl)).toEqual([]);
  });

  it('onStarted：开跑即回调实验行 runId（调用方据此在失败时也能定位到行）', async () => {
    const rig = makeRig();
    const seen: string[] = [];
    const r = await runExperiment({ ...rig.host, onStarted: (runId) => { seen.push(runId); } }, inputOf());
    expect(seen).toEqual([r.runId]);
  });

  it('开跑前被拒（Spec 未通过校验）→ 不回调 onStarted', async () => {
    const rig = makeRig();
    const seen: string[] = [];
    await expect(runExperiment({ ...rig.host, onStarted: (runId) => { seen.push(runId); } }, inputOf({ proposed: { spec: { agentId: 'x' } } }))).rejects.toBeInstanceOf(ExperimentRunnerError);
    expect(seen).toEqual([]);
  });
});
