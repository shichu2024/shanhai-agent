import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { Runtime } from '../src/runtime.js';
import {
  assertVersionBinding,
  ensureReleasedArmVersion,
  ExperimentRunnerError,
  pinArmSpec,
  runExperimentArm,
  runtimeDb,
  validationDepsOf,
} from '../src/modules/experimentArm.js';
import { makeHarness, sampleSpec, validOutput } from './helpers.js';

// 第九阶段批次 9-1b（TASK-460）：对照实验的「臂」——钉模型、登记发布、逐任务版本绑定断言、发射闸门。
// 通用运行器（experimentRunner.ts）与假设 #4 实验（src/experiment/run.ts）共用。

const AGENT = 'arm-subject';
const PASS = { kind: 'text' as const, text: JSON.stringify(validOutput()) };

function dbOf(rt: Runtime): Database.Database {
  return runtimeDb(rt);
}

describe('WP9-1B 臂：钉模型', () => {
  it('allowedModels 收敛为实验模型、异于实验模型的 fallbackModel 被移除、其余策略字段保留，且不改写入参', () => {
    const spec = sampleSpec({ agentId: AGENT, modelPolicy: { maxModelCalls: 5, fallbackModel: 'other-model', maxAttempts: 2 } });
    const { pinned, armSpec } = pinArmSpec(spec, 'arm-subject--baseline', 'mock-model');
    const { fallbackModel: _dropped, ...rest } = spec.modelPolicy as Record<string, unknown>;
    expect(pinned.modelPolicy).toEqual({ ...rest, allowedModels: ['mock-model'] });
    expect((pinned.modelPolicy as Record<string, unknown>).fallbackModel).toBeUndefined();
    expect(armSpec.modelPolicy).toEqual(pinned.modelPolicy);
    expect((armSpec.identity as { agentId: string }).agentId).toBe('arm-subject--baseline');
    expect((pinned.identity as { agentId: string }).agentId).toBe(AGENT);
    expect(spec.modelPolicy).toMatchObject({ maxModelCalls: 5, fallbackModel: 'other-model', maxAttempts: 2 });
    expect((spec.identity as { agentId: string }).agentId).toBe(AGENT);
  });

  it('fallbackModel 等于实验模型时保留；无 modelPolicy 的 Spec 得到仅含 allowedModels 的策略', () => {
    const same = sampleSpec({ agentId: AGENT, modelPolicy: { fallbackModel: 'mock-model' } });
    expect(pinArmSpec(same, AGENT, 'mock-model').pinned.modelPolicy).toMatchObject({ fallbackModel: 'mock-model', allowedModels: ['mock-model'] });
    const bare: Record<string, unknown> = { identity: { agentId: AGENT } };
    expect(pinArmSpec(bare, AGENT, 'mock-model').pinned.modelPolicy).toEqual({ allowedModels: ['mock-model'] });
  });
});

describe('WP9-1B 臂：版本登记发布', () => {
  it('首次登记并发布；再次调用复用同一已发布版本；已是 draft 的同一 Spec 顺手发布', () => {
    const h = makeHarness();
    const { armSpec } = pinArmSpec(sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), AGENT, 'mock-model');
    const first = ensureReleasedArmVersion(h.rt, armSpec, 'alice');
    expect(h.rt.registry.getVersion(first)).toMatchObject({ agentId: AGENT, status: 'released' });
    expect(ensureReleasedArmVersion(h.rt, armSpec, 'alice')).toBe(first);
    // 另一隔离 agentId 下的同一 Spec：先只登记为 draft，再由臂入口发布
    const other = pinArmSpec(sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), 'arm-subject--candidate-x', 'mock-model').armSpec;
    const draft = h.rt.registry.registerSpec(other, 'alice', validationDepsOf(h.rt));
    expect(ensureReleasedArmVersion(h.rt, other, 'alice')).toBe(draft);
    expect(h.rt.registry.getVersion(draft)).toMatchObject({ status: 'released' });
  });

  it('同一 Spec 的既有版本已 deprecated → invalid_input；Spec 通不过注册校验 → spec_rejected', () => {
    const h = makeHarness();
    const { armSpec } = pinArmSpec(sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), AGENT, 'mock-model');
    const versionId = ensureReleasedArmVersion(h.rt, armSpec, 'alice');
    // 当前指针目标版不可 deprecate：先发布一个后继版本
    const successor = ensureReleasedArmVersion(
      h.rt,
      pinArmSpec(sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 2 } }), AGENT, 'mock-model').armSpec,
      'alice',
    );
    expect(successor).not.toBe(versionId);
    h.rt.registry.deprecate(AGENT, versionId, 'alice');
    expect(() => ensureReleasedArmVersion(h.rt, armSpec, 'alice')).toThrowError(ExperimentRunnerError);
    try {
      ensureReleasedArmVersion(h.rt, armSpec, 'alice');
    } catch (e) {
      expect((e as ExperimentRunnerError).code).toBe('invalid_input');
    }
    const bad = sampleSpec({ agentId: AGENT, tools: [{ toolId: 'no-such-tool', riskLevel: 'L0' }] });
    try {
      ensureReleasedArmVersion(h.rt, bad as Record<string, unknown>, 'alice');
      expect.unreachable();
    } catch (e) {
      expect((e as ExperimentRunnerError).code).toBe('spec_rejected');
    }
  });

  it('validationDepsOf：注册表里查不到的工具返回 null', () => {
    const h = makeHarness();
    expect(validationDepsOf(h.rt).getTool('no-such-tool')).toBeNull();
    expect(validationDepsOf(h.rt).modelWhitelist.has('mock-model')).toBe(true);
  });
});

describe('WP9-1B 臂：版本绑定断言与执行', () => {
  it('任务行不存在 → version_binding', () => {
    const h = makeHarness();
    try {
      assertVersionBinding(dbOf(h.rt), 'no-such-task', AGENT, 'ver-1');
      expect.unreachable();
    } catch (e) {
      expect((e as ExperimentRunnerError).code).toBe('version_binding');
      expect((e as Error).message).toContain('(缺行)');
    }
  });

  it('发射闸门一开始即 false：不建任务、不调模型，结果全部 taskId = null', async () => {
    const h = makeHarness([PASS]);
    const gate = vi.fn(() => false);
    const r = await runExperimentArm({
      rt: h.rt, agentId: AGENT, spec: sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), model: 'mock-model',
      tasks: [{ id: 'a', input: { topic: 't' } }, { id: 'b', input: { topic: 't' } }], concurrency: 2,
      who: 'test', strategy: 'native', recordErrors: false, canLaunch: gate,
    });
    expect(r.results.map((x) => [x.id, x.taskId])).toEqual([['a', null], ['b', null]]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledWith([]);
    expect((dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record').get() as { c: number }).c).toBe(0);
    expect(h.provider.receivedCalls).toHaveLength(0);
  });

  it('闸门按已发射任务计数：第 2 个任务发射前变为 false → 只执行 1 个任务', async () => {
    const h = makeHarness([PASS]);
    const r = await runExperimentArm({
      rt: h.rt, agentId: AGENT, spec: sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), model: 'mock-model',
      tasks: [{ id: 'a', input: { topic: 't' } }, { id: 'b', input: { topic: 't' } }, { id: 'c', input: { topic: 't' } }], concurrency: 1,
      who: 'test', strategy: 'native', recordErrors: false, canLaunch: (launched) => launched.length < 1,
    });
    expect(r.results.map((x) => x.taskId === null)).toEqual([false, true, true]);
    expect(r.results[0]).toMatchObject({ id: 'a', status: 'succeeded', error: null });
    expect(h.provider.receivedCalls).toHaveLength(1);
  });

  it('recordErrors：单任务执行错误记入结果并继续；版本绑定断言失败仍中止整臂', async () => {
    const h = makeHarness([PASS, PASS]);
    const db = dbOf(h.rt);
    const real = h.rt.tasks.runTask.bind(h.rt.tasks);
    let tampered = false;
    vi.spyOn(h.rt.tasks, 'runTask').mockImplementation(async (taskId, strategy, opts) => {
      if (!tampered) {
        // 第一个任务：建任务成功、执行抛错（单任务执行错误）
        tampered = true;
        throw new Error('任务状态竞争');
      }
      const row = await real(taskId, strategy, opts);
      db.prepare("UPDATE task_record SET agentVersionId = 'ver-foreign' WHERE taskId = ?").run(taskId);
      return row;
    });
    const createTask = vi.spyOn(h.rt.tasks, 'createTask');
    const outcome = runExperimentArm({
      rt: h.rt, agentId: AGENT, spec: sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), model: 'mock-model',
      tasks: [{ id: 'a', input: { topic: 't' } }, { id: 'b', input: { topic: 't' } }, { id: 'c', input: { topic: 't' } }], concurrency: 1,
      who: 'test', strategy: 'native', recordErrors: true,
    });
    // 第一任务的执行错误被记下并继续（第二任务得以发射）；第二任务版本绑定被破坏 → 断言失败即中止，第三任务不发射
    await expect(outcome).rejects.toBeInstanceOf(ExperimentRunnerError);
    expect((dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record').get() as { c: number }).c).toBe(2);
    expect(createTask).toHaveBeenCalledTimes(2);
  });

  it('recordErrors = false：首个执行错误即中止本臂，错误原样抛出', async () => {
    const h = makeHarness([PASS]);
    vi.spyOn(h.rt.tasks, 'runTask').mockRejectedValue(new Error('任务状态竞争'));
    await expect(
      runExperimentArm({
        rt: h.rt, agentId: AGENT, spec: sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), model: 'mock-model',
        tasks: [{ id: 'a', input: { topic: 't' } }, { id: 'b', input: { topic: 't' } }], concurrency: 1,
        who: 'test', strategy: 'native', recordErrors: false,
      }),
    ).rejects.toThrow('任务状态竞争');
    expect((dbOf(h.rt).prepare('SELECT COUNT(*) AS c FROM task_record').get() as { c: number }).c).toBe(1);
  });

  it('recordErrors = true：单任务执行错误只记入结果，后续任务照常完成', async () => {
    const h = makeHarness([PASS]);
    const real = h.rt.tasks.runTask.bind(h.rt.tasks);
    let first = true;
    vi.spyOn(h.rt.tasks, 'runTask').mockImplementation(async (taskId, strategy, opts) => {
      if (first) {
        first = false;
        throw new Error('任务状态竞争');
      }
      return real(taskId, strategy, opts);
    });
    const r = await runExperimentArm({
      rt: h.rt, agentId: AGENT, spec: sampleSpec({ agentId: AGENT, modelPolicy: { maxAttempts: 1 } }), model: 'mock-model',
      tasks: [{ id: 'a', input: { topic: 't' } }, { id: 'b', input: { topic: 't' } }], concurrency: 1,
      who: 'test', strategy: 'native', recordErrors: true,
    });
    expect(r.results[0]).toMatchObject({ id: 'a', status: null, error: '任务状态竞争' });
    expect(r.results[1]).toMatchObject({ id: 'b', status: 'succeeded', error: null });
  });
});
