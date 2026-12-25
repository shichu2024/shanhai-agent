import { describe, it, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ProviderResponse } from '../src/providers/types.js';
import { buildEvidencePackFor } from '../src/modules/rsi.js';
import { HoldoutError, readHoldout, sealHoldout } from '../src/modules/holdout.js';
import { makeHarness, registerAndRelease, sampleSpec, validInput, validOutput, type Harness } from './helpers.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；9-0 报告 §2.1；TASK-462）：证据包默认排除留出集。
//   - 有已封存的正式代 → 该代全部任务不进证据包，包内记录代与被排除的任务数；
//   - --exclude-task 仍可追加；没有已封存的正式代 → 行为不变（包内记 null，CLI 提示未排除留出集）。

const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2999-01-01T00:00:00.000Z' };
const text = (value: unknown): ProviderResponse => ({ kind: 'text', text: JSON.stringify(value), finishReason: 'end_turn', usage: null });

function subject(): Harness & { repo: string; runIds: string[] } {
  const h = makeHarness();
  registerAndRelease(h.rt, sampleSpec({ agentId: 'subject-agent' }));
  vi.spyOn(h.provider, 'chat').mockImplementation(async () => text(validOutput()));
  return Object.assign(h, { repo: path.join(h.dataDir, 'repo'), runIds: [] as string[] });
}

async function runTask(h: ReturnType<typeof subject>, input: unknown = validInput): Promise<string> {
  const taskId = h.rt.tasks.createTask('subject-agent', input, 'test');
  await h.rt.tasks.runTask(taskId);
  h.runIds.push(taskId);
  return taskId;
}

function seal(h: ReturnType<typeof subject>, taskIds: string[], generation: string, demo = false): void {
  const from = path.join(h.dataDir, `${generation}.json`);
  writeFileSync(from, JSON.stringify(taskIds.map((taskId) => ({ taskId, input: validInput }))));
  sealHoldout(h.repo, { from, by: 'test', generation, demo });
}

/** 调用方给了的输入项就用传的值（agentId、窗口有缺省值），没给用缺省值 */
const build = (h: ReturnType<typeof subject>, over: Partial<Parameters<typeof buildEvidencePackFor>[1]> = {}) =>
  buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: WINDOW, ...over });

describe('WP9-2b 证据包默认排除留出集', () => {
  it('没有已封存的正式代：行为不变，包内 holdoutGenerationId 记 null、排除数 0', async () => {
    const h = subject();
    const taskId = await runTask(h);
    const pack = build(h, { repoRoot: h.repo });
    expect(pack.sources.excluded).toEqual({ holdoutGenerationId: null, holdoutTasks: 0, experimentDirTraces: 0, badTraces: [] });
    expect(pack.sources.tasks.map((t) => t.taskId)).toEqual([taskId]);
    // 行为不变：除构造时刻（builtAt 进 contentHash）外与不带 repoRoot 的构造逐字段相同
    const stable = (p: { builtAt: string; contentHash: string }) => { const { builtAt, contentHash, ...rest } = p; return rest; };
    expect(stable(pack)).toEqual(stable(build(h)));
  });

  it('有已封存的正式代：该代全部任务不进证据包，记录代与被排除的任务数', async () => {
    const h = subject();
    const held = await runTask(h);
    const open = await runTask(h);
    seal(h, [held], 'gen-1');
    const pack = build(h, { repoRoot: h.repo });
    expect(pack.sources.excluded).toMatchObject({ holdoutGenerationId: 'gen-1', holdoutTasks: 1 });
    expect(pack.sources.tasks.map((t) => t.taskId)).toEqual([open]);
    expect(pack.aggregates.tasks).toBe(1);
  });

  it('--exclude-task 仍可追加：与留出集合并后一并排除', async () => {
    const h = subject();
    const held = await runTask(h);
    const extra = await runTask(h);
    seal(h, [held], 'gen-1');
    const pack = build(h, { repoRoot: h.repo, excludeTaskIds: new Set([extra]) });
    expect(pack.sources.excluded).toMatchObject({ holdoutGenerationId: 'gen-1', holdoutTasks: 2 });
    expect(pack.sources.tasks).toEqual([]);
    expect(pack.aggregates.tasks).toBe(0);
  });

  it('--holdout 显式选代（不取最新）；缺省取最新正式代', async () => {
    const h = subject();
    const first = await runTask(h);
    const second = await runTask(h);
    seal(h, [first], 'gen-old');
    seal(h, [second], 'gen-new');
    expect(build(h, { repoRoot: h.repo }).sources.excluded).toMatchObject({ holdoutGenerationId: 'gen-new', holdoutTasks: 1 });
    expect(build(h, { repoRoot: h.repo, holdoutGenerationId: 'gen-old' }).sources.excluded).toMatchObject({ holdoutGenerationId: 'gen-old', holdoutTasks: 1 });
  });

  it('只有演示代 → 缺省不排除（演示数据不作缺省留出集）；显式点名演示代则按其排除', async () => {
    const h = subject();
    const taskId = await runTask(h);
    seal(h, [taskId], 'demo-x', true);
    expect(build(h, { repoRoot: h.repo }).sources.excluded.holdoutGenerationId).toBeNull();
    expect(build(h, { repoRoot: h.repo, holdoutGenerationId: 'demo-x' }).sources.excluded).toMatchObject({ holdoutGenerationId: 'demo-x', holdoutTasks: 1 });
  });

  it('--holdout 指向不存在的代 / 含路径片段 → 拒绝（不落成空排除）', async () => {
    const h = subject();
    await runTask(h);
    expect(() => build(h, { repoRoot: h.repo, holdoutGenerationId: 'nope' })).toThrow(HoldoutError);
    expect(() => build(h, { repoRoot: h.repo, holdoutGenerationId: '../x' })).toThrow(HoldoutError);
  });

  it('封存后被改动的代 → tampered，拒绝构造', async () => {
    const h = subject();
    const taskId = await runTask(h);
    seal(h, [taskId], 'gen-1');
    const file = path.join(h.repo, 'experiments/rsi/holdout/gen-1/tasks.json');
    writeFileSync(file, JSON.stringify([{ taskId: 'x', input: validInput }]));
    expect(() => readHoldout(h.repo, 'gen-1')).toThrow(/封存后被改动/);
    expect(() => build(h, { repoRoot: h.repo })).toThrow(HoldoutError);
  });
});
