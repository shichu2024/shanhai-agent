import { describe, it, expect, vi } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  CASE_MAX_CHARS,
  buildEvidencePack,
  evidencePackFileName,
  evidencePackRelativePath,
  verifyEvidencePack,
  writeEvidencePack,
  type EvidencePack,
} from '../src/modules/evidencePack.js';
import { makeHarness, registerAndRelease, sampleSpec, validInput, validOutput, type Harness } from './helpers.js';
import { ProviderError, type ProviderResponse } from '../src/providers/types.js';

// 第九阶段批次 9-2（9-0 报告 §5.1；TASK-461）：证据包构造器——只读（零写入运行时状态）。
//   - sources 只取被评 Agent 自身在非留出集任务上的 Trace；实验运行目录（隔离 dataDir）的 Trace 不得混入；
//   - cases 过既有脱敏管道后再截断，每个失败类别 ≤5 条；
//   - forbidden 字段显式声明不含留出集任务 / 实验目录 Trace。
// 留出集封存与空对照命令归后续实验编排批——本批以 excludeTaskIds（留出任务清单）为入口。

type Db = Database.Database;
const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2999-01-01T00:00:00.000Z' };

function dbOf(h: Harness): Db {
  return (h.rt as unknown as { db: Db }).db;
}

/** 被评 Agent 的当前版本：已登记则取其真实版本 id，否则（未登记的夹具）回落 v-x */
function versionOf(db: Db): string {
  const row = db.prepare("SELECT versionId FROM agent_version WHERE agentId = 'docs-analyst' ORDER BY rowid DESC LIMIT 1").get() as { versionId: string } | undefined;
  return row?.versionId ?? 'v-x';
}

function inputOf(h: Harness, packInput: Partial<Parameters<typeof buildEvidencePack>[0]> = {}): Parameters<typeof buildEvidencePack>[0] {
  return {
    agentId: 'docs-analyst', versionId: versionOf(dbOf(h)), window: WINDOW,
    db: dbOf(h), tracesDir: h.rt.tracesDir, readEvents: (id) => h.rt.trace.readEvents(id),
    ...packInput,
  };
}

/** 给 harness 的提供方换上可追加的响应队列（makeHarness 的脚本在构造时即被复制，事后不可追加） */
function queueOn(h: Harness): ProviderResponse[] {
  const queue: ProviderResponse[] = [];
  vi.spyOn(h.provider, 'chat').mockImplementation(async () => {
    const step = queue.shift();
    if (!step) throw new ProviderError('脚本耗尽', 'mock_exhausted', false);
    return step;
  });
  return queue;
}

/** 跑一条真实任务：succeeded（合法输出）或 Output(schema_violation)（非法输出） */
async function runReal(h: Harness, ok: boolean, topic = '证据样例'): Promise<string> {
  const taskId = h.rt.tasks.createTask('docs-analyst', { ...validInput, topic }, 'test');
  // 非法输出按 maxAttempts 重试三次均失败 → 任务落 failed（输出契约不满足记 Model/schema_violation）
  const step: ProviderResponse = { kind: 'text', text: JSON.stringify(ok ? validOutput() : { summary: 'x', filesCovered: -1, verdict: 'ok' }), finishReason: 'end_turn', usage: null };
  queueOn(h).push(...(ok ? [step] : [step, step, step]));
  await h.rt.tasks.runTask(taskId);
  return taskId;
}

/** 直插一行任务记录（构造 cancelled / 外来 Trace / 留出集等形态，不跑执行器） */
function insertRow(db: Db, taskId: string, over: Partial<Record<string, unknown>> = {}): void {
  db.prepare(
    `INSERT INTO task_record (taskId, agentId, agentVersionId, specContentHash, input, status, createdAt, traceFile, startedAt, endedAt, modelCallCount, attemptCount)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    taskId, over.agentId ?? 'docs-analyst', over.agentVersionId ?? versionOf(db), 'h'.repeat(64), JSON.stringify(over.input ?? { topic: '直插' }),
    over.status ?? 'cancelled', over.createdAt ?? '2026-01-02T00:00:00.000000Z', over.traceFile ?? 'traces/placeholder.jsonl',
    over.startedAt ?? null, over.endedAt ?? null, over.modelCallCount ?? 0, over.attemptCount ?? 1,
  );
}

describe('WP9-2 证据包：空输入与基本形态', () => {
  it('无任务 → 零任务包：比率为 null（无分母不假装）、cases 空、哈希可复核', () => {
    const h = makeHarness();
    const pack = buildEvidencePack(inputOf(h));
    expect(pack.schemaVersion).toBe('1');
    expect(pack.aggregates).toMatchObject({ tasks: 0, successRate: null, firstPassRate: null, contractPassRate: null, latencyMs: null });
    expect(pack.cases).toEqual([]);
    expect(pack.sources.tasks).toEqual([]);
    expect(pack.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyEvidencePack(pack)).toBe(true);
  });

  it('只读：构造前后 audit_events / task_record / failure_record 行数不变', () => {
    const h = makeHarness();
    const db = dbOf(h);
    const counts = () => (['audit_events', 'task_record', 'failure_record'] as const).map((t) => (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c);
    const before = counts();
    buildEvidencePack(inputOf(h));
    expect(counts()).toEqual(before);
  });

  it('窗口按 createdAt 过滤；他版本 / 他 Agent 的任务不入选', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const inWin = await runReal(h, true);
    const db = dbOf(h);
    insertRow(db, 't-old', { status: 'succeeded', createdAt: '1999-01-01T00:00:00.000Z' });
    insertRow(db, 't-other-version', { status: 'succeeded', agentVersionId: 'v-other' });
    insertRow(db, 't-other-agent', { status: 'succeeded', agentId: 'someone-else', agentVersionId: 'v-x' });
    const versionId = (db.prepare('SELECT agentVersionId FROM task_record WHERE taskId = ?').get(inWin) as { agentVersionId: string }).agentVersionId;
    const pack = buildEvidencePack(inputOf(h, { versionId }));
    expect(pack.sources.tasks.map((t) => t.taskId)).toEqual([inWin]);
    expect(pack.aggregates.tasks).toBe(1);
  });
});

describe('WP9-2 证据包：聚合与样例', () => {
  it('成功 / 契约失败 / 治理性取消 → 聚合口径与 report 同源（分母 = 任务 − cancelled）', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const ok = await runReal(h, true);
    const bad = await runReal(h, false);
    const db = dbOf(h);
    insertRow(db, 't-cancelled', { status: 'cancelled' });
    const pack = buildEvidencePack(inputOf(h));
    const a = pack.aggregates;
    expect(a.tasks).toBe(3);
    expect(a.cancelled).toBe(1);
    expect(a.succeeded).toBe(1);
    expect(a.denominator).toBe(2);
    expect(a.successRate).toBe(0.5);
    expect(a.firstPassRate).toBe(0.5);
    expect(a.contractFailures).toBe(1);
    expect(a.contractPassRate).toBe(0.5);
    expect(a.failureClassHistogram).toEqual({ Model: 1 });
    expect(a.modelCalls.max).toBeGreaterThan(0);
    expect(a.latencyMs).not.toBeNull();
    expect(pack.sources.tasks.map((t) => t.taskId).sort()).toEqual([ok, bad].sort());
  });

  it('cases 来自 failure_record，按失败类别分组、每类 ≤5 条，且只取包内任务', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const bad = await runReal(h, false);
    const db = dbOf(h);
    for (let i = 0; i < 7; i += 1) {
      db.prepare(
        `INSERT INTO failure_record (recordId, taskId, agentId, agentVersionId, attemptNo, failureClass, subClass, reasonCode, message, expectedVsActual, countedInContractRate, occurredAt, traceRef)
         VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL)`,
      ).run(`f-${i}`, bad, 'docs-analyst', 'v-x', 1, 'Runtime', 'internal_error', null, `超时 ${i}`, '{}', '2026-01-01T00:00:00Z');
    }
    // 包外任务（直插行，无 Trace）上的失败记录不得进入 cases
    insertRow(db, 't-outside', { status: 'failed' });
    db.prepare(
      `INSERT INTO failure_record (recordId, taskId, agentId, agentVersionId, attemptNo, failureClass, subClass, reasonCode, message, expectedVsActual, countedInContractRate, occurredAt, traceRef)
       VALUES ('f-out','t-outside','docs-analyst','v-x',1,'Tool','timeout',NULL,'外包',  '{}',1,'2026-01-01T00:00:00Z',NULL)`,
    ).run();
    const pack = buildEvidencePack(inputOf(h));
    const byClass = new Map(pack.cases.map((c) => [c.failureClass, pack.cases.filter((x) => x.failureClass === c.failureClass).length]));
    expect(byClass.get('Runtime')).toBe(5);
    expect(byClass.get('Model')).toBe(1);
    expect(pack.cases.every((c) => c.taskId !== 't-outside')).toBe(true);
    expect(pack.cases.find((c) => c.failureClass === 'Model')?.taskId).toBe(bad);
  });

  it('脱敏后再截断：样例字符串过管道（邮箱 / 密钥）且超长消息截到 CASE_MAX_CHARS', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const bad = await runReal(h, false);
    const db = dbOf(h);
    const long = `联系 someone@example.com 获取 ${'很长的原因。'.repeat(200)}`;
    db.prepare(
      `INSERT INTO failure_record (recordId, taskId, agentId, agentVersionId, attemptNo, failureClass, subClass, reasonCode, message, expectedVsActual, countedInContractRate, occurredAt, traceRef)
       VALUES ('f-long',?, 'docs-analyst','v-x',1,'Runtime','internal_error',NULL,?, '{}', 0, '2026-01-01T00:00:00Z',NULL)`,
    ).run(bad, long);
    const pack = buildEvidencePack(inputOf(h));
    const c = pack.cases.find((x) => x.failureClass === 'Runtime');
    expect(c).toBeDefined();
    expect(c!.message).not.toContain('someone@example.com');
    expect(c!.message).toContain('[REDACTED:email]');
    expect(c!.message.length).toBeLessThanOrEqual(CASE_MAX_CHARS);
    expect(c!.truncated).toBe(true);
    expect(pack.cases.find((x) => x.failureClass === 'Model')?.truncated).toBe(false);
  });

  it('脱敏抛错：该样例丢弃并计入 redactionFailures，不炸整包', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    await runReal(h, false);
    let calls = 0;
    const pack = buildEvidencePack(inputOf(h, {
      redact: (v: unknown) => {
        calls += 1;
        if (calls === 1) throw new Error('redaction exploded');
        return v;
      },
    }));
    expect(pack.sources.redactionFailures).toBe(1);
    expect(pack.cases).toEqual([]);
  });
});

describe('WP9-2 证据包：来源排除与坏 Trace', () => {
  it('留出集任务（excludeTaskIds）不进 sources / aggregates，计数可见，forbidden 显式声明', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const ok = await runReal(h, true);
    const hold = await runReal(h, true, '留出题');
    const pack = buildEvidencePack(inputOf(h, { excludeTaskIds: new Set([hold]) }));
    expect(pack.sources.tasks.map((t) => t.taskId)).toEqual([ok]);
    expect(pack.sources.excluded.holdoutTasks).toBe(1);
    expect(pack.forbidden).toEqual({ holdoutTasksIncluded: false, experimentDirTracesIncluded: false });
  });

  it('反例：不传排除清单时留出任务会被收入——调用方必须传清单', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    await runReal(h, true);
    await runReal(h, true, '留出题');
    expect(buildEvidencePack(inputOf(h)).aggregates.tasks).toBe(2);
  });

  it('实验目录 Trace（traceFile 不在本库 tracesDir 下）不读取、计数可见', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const ok = await runReal(h, true);
    const db = dbOf(h);
    const foreignDir = path.join(h.dataDir, 'experiment-runs', 'arm-a');
    mkdirSync(foreignDir, { recursive: true });
    const foreignFile = path.join(foreignDir, 'foreign.jsonl');
    writeFileSync(foreignFile, `${JSON.stringify({ eventType: 'task_succeeded', taskId: 't-foreign' })}\n`);
    insertRow(db, 't-foreign', { status: 'succeeded', traceFile: foreignFile });
    let read = 0;
    const pack = buildEvidencePack(inputOf(h, {
      readEvents: (id) => {
        read += 1;
        return h.rt.trace.readEvents(id);
      },
    }));
    expect(read).toBe(1);
    expect(pack.sources.tasks.map((t) => t.taskId)).toEqual([ok]);
    expect(pack.sources.excluded.experimentDirTraces).toBe(1);
  });

  it('坏 Trace（非 JSON 行 / 信封 taskId 不符）→ 该任务计入 badTraces 并跳过，其余照常', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    const ok = await runReal(h, true);
    const bad = await runReal(h, true, '将被破坏');
    appendFileSync(h.rt.trace.traceFile(bad), '{not json\n');
    const third = await runReal(h, true, '信封不符');
    appendFileSync(h.rt.trace.traceFile(third), `${JSON.stringify({ eventType: 'tool_call_executed', taskId: 'someone-else' })}\n`);
    const pack = buildEvidencePack(inputOf(h));
    expect(pack.sources.tasks.map((t) => t.taskId)).toEqual([ok]);
    expect(pack.sources.excluded.badTraces.map((b) => b.taskId).sort()).toEqual([bad, third].sort());
    expect(pack.sources.excluded.badTraces.find((b) => b.taskId === bad)?.reason).toMatch(/解析/);
    expect(pack.sources.excluded.badTraces.find((b) => b.taskId === third)?.reason).toMatch(/taskId/);
    expect(pack.aggregates.tasks).toBe(1);
  });

  it('readEvents 自身抛错同样按坏 Trace 处理', () => {
    const h = makeHarness();
    const db = dbOf(h);
    insertRow(db, 't-boom', { status: 'succeeded', traceFile: path.join(h.rt.tracesDir, 't-boom.jsonl') });
    const pack = buildEvidencePack(inputOf(h, { readEvents: () => { throw new Error('EACCES'); } }));
    expect(pack.sources.excluded.badTraces).toEqual([{ taskId: 't-boom', reason: 'EACCES' }]);
  });
});

describe('WP9-2 证据包：落盘与完整性', () => {
  it('路径 = experiments/rsi/evidence/<agentId>/<versionId>-<window>.json；写后读回哈希一致', async () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec());
    await runReal(h, true);
    const pack = buildEvidencePack(inputOf(h, { builtAt: '2026-12-20T00:00:00.000Z' }));
    const file = evidencePackFileName('docs-analyst', pack.versionId, WINDOW.from);
    expect(file).toBe(`docs-analyst/${pack.versionId}-2000-01-01T00-00-00.000Z.json`);
    expect(evidencePackRelativePath(pack)).toBe(`experiments/rsi/evidence/${file}`);
    const root = path.join(h.dataDir, 'repo');
    const written = writeEvidencePack(pack, root);
    expect(written).toBe(path.join(root, 'experiments', 'rsi', 'evidence', ...file.split('/')));
    const back = JSON.parse(readFileSync(written, 'utf8')) as EvidencePack;
    expect(verifyEvidencePack(back)).toBe(true);
    expect(back.contentHash).toBe(pack.contentHash);
  });

  it('内容被改 → verifyEvidencePack 为 false；同输入两次构造哈希相同（builtAt 固定）', () => {
    const h = makeHarness();
    const a = buildEvidencePack(inputOf(h, { builtAt: '2026-12-20T00:00:00.000Z' }));
    const b = buildEvidencePack(inputOf(h, { builtAt: '2026-12-20T00:00:00.000Z' }));
    expect(a.contentHash).toBe(b.contentHash);
    expect(verifyEvidencePack({ ...a, aggregates: { ...a.aggregates, tasks: 99 } })).toBe(false);
  });
});
