import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import { contentHash } from '../src/hash.js';
import { pinArmSpec } from '../src/modules/experimentArm.js';
import { assertNoUnknownCommandFlags, CLI_COMMAND_FLAGS } from '../src/cliFlags.js';
import { RegistrationError } from '../src/modules/registry.js';
import { judgeExperimentRun, startExperimentRun, type ExperimentRunKind } from '../src/modules/experimentRun.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec, validationDepsOf } from './helpers.js';

// 第九阶段批次 9-1b（设计 V0.3 §13.4 闸 3 / §13.6；TASK-460）：
//   - dryRunSpec：与注册同源的校验，零写入、零审计；
//   - agent review --eval-id：提案来源的版本（agent_version.source = 'proposal'）必须附一个「已裁决且 upheld 的准入实验」，
//     否则拒绝 Draft→Reviewed；非提案来源的版本不要求；source 列可空，存量库兼容；
//   - 本批只读 source 列，写入（--from-proposal）归 9-2，用例直接标记行。

const CHECKLIST = ['tools', 'budgets', 'mission', 'approvalPolicy', 'contracts'].map((item) => ({ item, verdict: true }));

function rejectOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof RegistrationError) return e.message;
    throw e;
  }
  return 'no-throw';
}

describe('WP9-1B dryRunSpec', () => {
  it('合法 Spec → ok；不写 agent_version、不写审计', () => {
    const h = makeHarness();
    const db = (h.rt as unknown as { db: import('better-sqlite3').Database }).db;
    const auditBefore = (db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c;
    const r = h.rt.registry.dryRunSpec(sampleSpec({ agentId: 'dry-agent' }), validationDepsOf(h.rt));
    expect(r).toEqual({ ok: true, issues: [], duplicateOf: null });
    expect(h.rt.registry.listVersions('dry-agent')).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c).toBe(auditBefore);
  });

  it('非法 Spec → ok=false 并指名字段路径；不抛错、不写审计', () => {
    const h = makeHarness();
    const db = (h.rt as unknown as { db: import('better-sqlite3').Database }).db;
    const auditBefore = (db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c;
    const r = h.rt.registry.dryRunSpec(sampleSpec({ agentId: 'dry-agent', tools: [{ toolId: 'no-such-tool', riskLevel: 'L0' }] }), validationDepsOf(h.rt));
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.path.includes('toolPolicy'))).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS c FROM audit_events').get() as { c: number }).c).toBe(auditBefore);
    const broken = h.rt.registry.dryRunSpec({ specVersion: '1' }, validationDepsOf(h.rt));
    expect(broken.ok).toBe(false);
    expect(broken.issues.length).toBeGreaterThan(0);
  });

  it('同 agentId 同 contentHash 已登记 → duplicateOf 指向既有版本（仍为 ok）', () => {
    const h = makeHarness();
    const spec = sampleSpec({ agentId: 'dry-dup' });
    const versionId = registerAndRelease(h.rt, spec);
    expect(h.rt.registry.dryRunSpec(spec, validationDepsOf(h.rt))).toEqual({ ok: true, issues: [], duplicateOf: versionId });
  });
});

describe('WP9-1B agent_version.source 与 agent review --eval-id', () => {
  function draft(agentId = 'src-agent') {
    const h = makeHarness();
    const versionId = h.rt.registry.registerSpec(sampleSpec({ agentId }), 'test', validationDepsOf(h.rt));
    const db = (h.rt as unknown as { db: import('better-sqlite3').Database }).db;
    return { h, versionId, db, mark: () => db.prepare("UPDATE agent_version SET source = 'proposal' WHERE versionId = ?").run(versionId) };
  }

  function judgedRun(
    db: import('better-sqlite3').Database,
    over: { status?: string; verdict?: string; kind?: ExperimentRunKind; proposedSpecSha256?: string } = {},
  ): string {
    const { runId } = startExperimentRun(db, {
      baselineAgentVersionId: 'vb', proposedAgentVersionId: 'vp', holdoutGenerationId: 'gen-src', kMax: 3,
      modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: over.proposedSpecSha256 ?? 'b'.repeat(64), holdoutSha256: 'c'.repeat(64),
      kind: over.kind,
    });
    if (over.status !== 'running') {
      judgeExperimentRun(db, runId, {
        sB: 320, nB: 400, sP: 360, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2,
        durationMs: 1, modelCalls: 1600, ...(over.verdict === 'refuted' ? { sB: 360, sP: 320 } : {}),
      });
    }
    return runId;
  }

  it('source 列存在、缺省 NULL；已发布版本的 SpecRow.source 为 null', () => {
    const h = makeHarness();
    const versionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'src-plain' }));
    expect(h.rt.registry.getVersion(versionId)?.source).toBeNull();
    expect(h.rt.registry.listVersions('src-plain')[0].source).toBeNull();
  });

  it('提案来源的版本不带 --eval-id → 拒绝（保持 draft）', () => {
    const t = draft();
    t.mark();
    expect(rejectOf(() => t.h.rt.registry.review('src-agent', t.versionId, 'reviewer', CHECKLIST))).toMatch(/eval-id/);
    expect(t.h.rt.registry.getVersion(t.versionId)?.status).toBe('draft');
  });

  it.each([
    ['不存在的 runId', 'no-such-run'],
    ['仍在 running', 'RUNNING'],
    ['裁决为 refuted', 'REFUTED'],
  ])('提案来源的版本附 %s 的 evalId → 拒绝', (_label, evalId) => {
    const t = draft();
    t.mark();
    const id = evalId === 'RUNNING' ? judgedRun(t.db, { status: 'running' }) : evalId === 'REFUTED' ? judgedRun(t.db, { verdict: 'refuted' }) : evalId;
    expect(rejectOf(() => t.h.rt.registry.review('src-agent', t.versionId, 'reviewer', CHECKLIST, id))).toMatch(/eval-id/);
    expect(t.h.rt.registry.getVersion(t.versionId)?.status).toBe('draft');
  });

  it('提案来源的版本附空对照的 upheld 行 → 拒绝（空对照不作准入裁决）', () => {
    const t = draft();
    t.mark();
    const id = judgedRun(t.db, { kind: 'null_control' });
    expect(rejectOf(() => t.h.rt.registry.review('src-agent', t.versionId, 'reviewer', CHECKLIST, id))).toMatch(/eval-id/);
  });

  // R1 P1-①：实验还必须与受审版本绑定——把受审版本的 Spec 快照按运行器同一规则钉到该行的模型上取哈希，须等于行内 proposedSpecSha256
  const artifactOf = (spec: Record<string, unknown>): string => contentHash(pinArmSpec(spec, 'src-agent', 'mock-model').pinned);

  it('提案来源的版本附已裁决且 upheld、且制品与本版本一致的准入实验 → reviewed，审计 payload 记 evalId', () => {
    const t = draft();
    t.mark();
    const id = judgedRun(t.db, { proposedSpecSha256: artifactOf(sampleSpec({ agentId: 'src-agent' })) });
    expect(t.h.rt.registry.review('src-agent', t.versionId, 'reviewer', CHECKLIST, id)).toEqual({ diffAgainst: null });
    expect(t.h.rt.registry.getVersion(t.versionId)?.status).toBe('reviewed');
    const audit = t.db.prepare("SELECT payload FROM audit_events WHERE agentVersionId = ? AND eventType = 'version_reviewed'").all(t.versionId) as { payload: string }[];
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].payload).evalId).toBe(id);
  });

  it.each([
    ['无关的 upheld 行（实验制品哈希与本版本无关）', artifactOf(sampleSpec({ agentId: 'other-agent' }))],
    ['同为 upheld 但受审版本 Spec 有任意一处差异（输入契约上限）', artifactOf(sampleSpec({ agentId: 'src-agent', inputContract: { type: 'object', properties: { topic: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['topic'], additionalProperties: false } }))],
  ])('提案来源的版本附 %s → 拒绝（实验制品与受审版本不符），保持 draft', (_label, sha) => {
    const t = draft();
    t.mark();
    const id = judgedRun(t.db, { proposedSpecSha256: sha });
    expect(rejectOf(() => t.h.rt.registry.review('src-agent', t.versionId, 'reviewer', CHECKLIST, id))).toMatch(/实验制品与受审版本不符/);
    expect(t.h.rt.registry.getVersion(t.versionId)?.status).toBe('draft');
  });

  it('非提案来源的版本：不要求 --eval-id；附带时不校验', () => {
    const a = draft('src-free-a');
    expect(() => a.h.rt.registry.review('src-free-a', a.versionId, 'reviewer', CHECKLIST)).not.toThrow();
    const b = draft('src-free-b');
    expect(() => b.h.rt.registry.review('src-free-b', b.versionId, 'reviewer', CHECKLIST, 'anything')).not.toThrow();
  });

  it('存量库（无 source 列）再次打开 → 原地补列，旧行 source 为 NULL', () => {
    const state: { handle?: ReturnType<typeof openDatabase> } = {};
    const dir = makeTempDir('src-migrate', () => state.handle?.db.close());
    const first = openDatabase(dir);
    first.db.prepare('ALTER TABLE agent_version DROP COLUMN source').run();
    expect((first.db.prepare('PRAGMA table_info(agent_version)').all() as { name: string }[]).some((c) => c.name === 'source')).toBe(false);
    first.db.close();
    state.handle = openDatabase(dir);
    const cols = (state.handle.db.prepare('PRAGMA table_info(agent_version)').all() as { name: string; type: string; notnull: number }[]);
    expect(cols.find((c) => c.name === 'source')).toMatchObject({ type: 'TEXT', notnull: 0 });
  });
});

describe('WP9-1B CLI 旗标登记', () => {
  it('agent review 的值旗标含 --eval-id；拼错仍 fail-fast', () => {
    expect(CLI_COMMAND_FLAGS['agent review'].valueFlags).toContain('--eval-id');
    expect(() => assertNoUnknownCommandFlags('agent', 'review', ['a-1', 'v-1', '--by', 'ops', '--eval-id', 'run-1'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('agent', 'review', ['a-1', 'v-1', '--eval-idx', 'run-1'])).toThrow(/--eval-idx/);
  });

  it('cli.ts：usage 列出 --eval-id，review 分支把旗标值传给 registry.review', () => {
    const src = readFileSync(path.resolve(__dirname, '..', 'src', 'cli.ts'), 'utf8');
    expect(src).toMatch(/shanhai agent review <agentId> <versionId> \[--by <who>\] \[--eval-id <runId>\]/);
    expect(src).toMatch(/rt\.registry\.review\(agentId, versionId, by, checklist, flagValue\(rest, '--eval-id'\)\)/);
  });
});
