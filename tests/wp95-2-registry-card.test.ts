import { describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { type AgentCard } from '../src/modules/agentCard.js';
import { RegistrationError, REVIEW_ITEMS } from '../src/modules/registry.js';
import { makeHarness, sampleSpec, registerAndRelease, validInput, validationDepsOf, type Harness } from './helpers.js';

// TASK-385 第九十五批：`modules/registry.ts` + `modules/agentCard.ts` C 类 branches 加固。
// 基线（main @ fd4efc1）coverage-final.json 零计数路径 → 本文件用例映射：
//   registry.ts:84 cond     → #1  external 工具 paramSchema 为 JSON 数组（拒绝文案「数组」臂）
//   registry.ts:166 cond    → #2  retire 无 source 的内置工具（审计载荷省略 source）
//   registry.ts:193 binary  → #3  注册校验失败且 spec 缺 identity（RejectedRequest target=unparseable）
//   registry.ts:320 cond    → #4  版本 diff：预算下调（负增幅文案）
//   registry.ts:340 cond    → #5  版本 diff：mission 职责变化
//   registry.ts:345 binary  → #6  版本 diff：旧版有 approvalPolicy、新版无（变化文案 null 侧）
//   registry.ts:350 cond ×2 → #7  版本 diff：inputContract / outputContract 变化
//   agentCard.ts:71 binary  → #8  受控字段缺 targetWhitelist（白名单计数回退 0）
//   agentCard.ts:42 binary  → #9  未闭合（注册校验保证契约顶层 type:"object"，右臂经公开 API 不可达；
//                                #9 为不可达证据用例：缺 type / 省略契约注册即拒 + 真实快照摘要恒 object）
// 未闭合（本文件不含闭合用例）：
//   registry.ts:300 binary —— 版本 diff 两端均为注册校验后的快照，toolPolicy.tools 为 zod 必填 min(1)，`?? []` 右臂须直改库。
//   agentCard.ts:42 binary —— 见 #9。

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function auditPayloads(h: Harness, eventType: string): Record<string, unknown>[] {
  return (dbOf(h.rt).prepare('SELECT payload FROM audit_events WHERE eventType = ? ORDER BY rowid').all(eventType) as { payload: string }[])
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);
}

const allPass = REVIEW_ITEMS.map((item) => ({ item, verdict: true }));

describe('TASK-385 registry：工具登记拒绝文案 / retire 审计 / spec 拒绝审计 target', () => {
  it('#1 external 工具 paramSchema 为 JSON 数组 → 结构化拒绝，文案标注「数组」', () => {
    const h = makeHarness([]);
    const def = { toolId: 'ext-arr', name: 'ext-arr', kind: 'external' as const, riskLevel: 'L1' as const, implVersion: '0.1.0', controlledFieldsSchema: null, status: 'active' as const };
    let caught: unknown;
    try {
      h.rt.registry.registerTool({ ...def, paramSchema: '[]' }, 'lib');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RegistrationError);
    expect((caught as Error).message).toMatch(/paramSchema 必须为 JSON 对象（收到 数组，§4.3-2）/);
    expect(() => h.rt.registry.registerTool({ ...def, paramSchema: '"text"' }, 'lib')).toThrowError(/收到 string，§4.3-2/);
    expect(h.rt.registry.getTool('ext-arr')).toBeNull();
    const rejects = dbOf(h.rt).prepare(`SELECT kind, target, rejectReason FROM audit_events WHERE eventType = 'rejected_request'`).all() as { kind: string; target: string; rejectReason: string }[];
    expect(rejects).toHaveLength(2);
    expect(rejects.every((r) => r.kind === 'tool_registration' && r.target === 'ext-arr')).toBe(true);
    expect(JSON.parse(rejects[0].rejectReason)).toEqual([{ path: '$', message: 'external 工具 ext-arr paramSchema 必须为 JSON 对象（收到 数组，§4.3-2）' }]);
  });

  it('#2 retire 无 source 的内置工具 → 审计载荷不含 source 键', () => {
    const h = makeHarness([]);
    // startup 登记的内置工具均无 source（元数据三列缺省 NULL）
    const before = h.rt.registry.getTool('docs-list')!;
    expect(before.source).toBeNull();
    h.rt.registry.retireTool('docs-list', 'lib');
    expect(h.rt.registry.getTool('docs-list')!.status).toBe('retired');
    const events = auditPayloads(h, 'tool_reregistered');
    const retire = events.find((p) => p.action === 'retire')!;
    expect(retire).toMatchObject({ toolId: 'docs-list', riskLevel: before.riskLevel });
    expect('source' in retire).toBe(false); // existing.source 为 null → 展开空对象
  });

  it('#3 注册校验失败且 spec 缺 identity → RejectedRequest target=「(unparseable)」', () => {
    const h = makeHarness([]);
    const deps = validationDepsOf(h.rt);
    expect(() => h.rt.registry.registerSpec({ specVersion: '1' }, 'author', deps)).toThrow(RegistrationError);
    expect(() => h.rt.registry.registerSpec({ ...sampleSpec({ agentId: 'x' }), identity: undefined }, 'author', deps)).toThrow(RegistrationError);
    const rejects = dbOf(h.rt).prepare(`SELECT kind, target, rejectReason FROM audit_events WHERE eventType = 'rejected_request' AND kind = 'spec_registration'`).all() as { target: string }[];
    expect(rejects).toHaveLength(2);
    expect(rejects.every((r) => r.target === '(unparseable)')).toBe(true);
  });
});

describe('TASK-385 registry：buildReviewDiff 变化文案臂', () => {
  /** 注册 v1（Released，移指针）后注册 v2（Draft）并返回 diff */
  function diffOf(h: Harness, agentId: string, v2Spec: Record<string, unknown>) {
    registerAndRelease(h.rt, sampleSpec({ agentId, modelPolicy: { maxModelCalls: 20, maxTokens: 100000 } }));
    const v2 = h.rt.registry.registerSpec(v2Spec, 'author', validationDepsOf(h.rt));
    const diff = h.rt.registry.buildReviewDiff(agentId, v2);
    expect(diff.diffAgainst).not.toBeNull();
    const byItem = new Map(diff.items.map((i) => [i.item, i]));
    return { diff, byItem, v2 };
  }

  it('#4 预算下调 → 负增幅文案（带负号）；flag 不标黄', () => {
    const h = makeHarness([]);
    const { byItem } = diffOf(h, 'rv-dn', sampleSpec({ agentId: 'rv-dn', modelPolicy: { maxModelCalls: 10, maxTokens: 50000 } }));
    const budgets = byItem.get('budgets')!;
    expect(budgets.changed).toBe(true);
    expect(budgets.flag).toBeNull();
    expect(budgets.detail).toBe('maxModelCalls: 20→10（-50%）；maxTokens: 100000→50000（-50%）');
  });

  it('#5 mission 职责变化 → changed=true，detail 为「职责/非职责边界发生变化」', () => {
    const h = makeHarness([]);
    const { byItem } = diffOf(h, 'rv-mission', sampleSpec({
      agentId: 'rv-mission',
      extraTop: { mission: { responsibilities: ['对指定文档集产出结构化摘要并给出风险提示'], nonResponsibilities: ['修改任何文件内容'] } },
    }));
    const mission = byItem.get('mission')!;
    expect(mission.changed).toBe(true);
    expect(mission.detail).toBe('mission 职责/非职责边界发生变化（对照旧版逐条核对）');
    expect(mission.flag).toBeNull();
  });

  it('#6 旧版有 approvalPolicy、新版未声明 → approvalPolicy 变化文案取 null 侧，标红', () => {
    const h = makeHarness([]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'rv-ap', modelPolicy: { maxModelCalls: 20, maxTokens: 100000 }, extraTop: { approvalPolicy: { mode: 'never' } } }));
    const v2 = h.rt.registry.registerSpec(sampleSpec({ agentId: 'rv-ap' }), 'author', validationDepsOf(h.rt));
    const diff = h.rt.registry.buildReviewDiff('rv-ap', v2);
    const approval = diff.items.find((i) => i.item === REVIEW_ITEMS[3])!;
    expect(approval.changed).toBe(true);
    expect(approval.flag).toBe('red');
    expect(approval.detail).toBe('approvalPolicy 变化：{"mode":"never"} → null（新高风险工具准入须复核）');
  });

  it('#7 inputContract 与 outputContract 同时变化 → contracts changed=true，detail 双「变化」', () => {
    const h = makeHarness([]);
    const inputContract = { type: 'object', properties: { topic: { type: 'string', minLength: 1, maxLength: 100 }, lang: { type: 'string', minLength: 2, maxLength: 5 } }, required: ['topic', 'lang'], additionalProperties: false };
    const outputContract = { type: 'object', properties: { summary: { type: 'string', minLength: 1, maxLength: 500 }, filesCovered: { type: 'integer', minimum: 0, maximum: 1000 }, verdict: { type: 'string', enum: ['ok', 'needs-review'] }, confidence: { type: 'number' } }, required: ['summary', 'filesCovered', 'verdict', 'confidence'], additionalProperties: false };
    const { byItem, v2 } = diffOf(h, 'rv-ct', sampleSpec({ agentId: 'rv-ct', inputContract, outputContract }));
    const contracts = byItem.get('contracts')!;
    expect(contracts.changed).toBe(true);
    expect(contracts.detail).toBe('inputContract 变化；outputContract 变化');
    expect(contracts.flag).toBeNull();
    // diff 可作为检视门输入走完 review（变化项被人工确认）
    const result = h.rt.registry.review('rv-ct', v2, 'reviewer', allPass);
    expect(result.diffAgainst).not.toBeNull();
    expect(h.rt.registry.getVersion(v2)!.status).toBe('reviewed');
  });
});

describe('TASK-385 agentCard：派生面回退臂', () => {
  it('#8 受控字段仅含 paramRanges（缺 targetWhitelist）→ targetWhitelistCount 回退 0', () => {
    const h = makeHarness([]);
    const versionId = h.rt.registry.registerSpec(sampleSpec({
      agentId: 'card-cf',
      tools: [
        { toolId: 'docs-list', riskLevel: 'L0' },
        { toolId: 'docs-read', riskLevel: 'L0', controlledFields: { paramRanges: { lines: { min: 1, max: 200 } } } },
      ],
    }), 'author', validationDepsOf(h.rt));
    h.rt.registry.release('card-cf', versionId, 'author');
    const card = h.rt.registry.agentCard('card-cf') as AgentCard;
    expect(card.tools).toHaveLength(2);
    expect(card.tools[0].controlledFields).toBeUndefined();
    expect(card.tools[1]).toEqual({
      toolId: 'docs-read', riskLevel: 'L0',
      controlledFields: { paramRangeKeys: ['lines'], targetWhitelistCount: 0 },
    });
  });

  it('#9 contractSummary：经注册校验的快照契约顶层恒 type:"object"（缺 type / 省略契约均注册即拒 → 「unknown」臂不可达）', () => {
    // agentCard.ts:42 `contract.type ?? 'unknown'` 右臂须快照契约缺 type；specValidator 注册校验要求
    // inputContract / outputContract 顶层 type:"object" 且两者必填，故经公开 API 不可达（不以合成 SpecRow 直调闭合）。
    const h = makeHarness([]);
    const deps = validationDepsOf(h.rt);
    const noType = sampleSpec({ agentId: 'card-real', inputContract: { type: undefined, properties: { topic: { type: 'string', minLength: 1, maxLength: 5 } }, required: ['topic'], additionalProperties: false } });
    let caught: unknown;
    try {
      h.rt.registry.registerSpec(noType, 'author', deps);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RegistrationError);
    expect((caught as RegistrationError).issues.map((i) => i.path)).toContain('inputContract.type'); // 顶层必须 type:"object"
    const omitted = sampleSpec({ agentId: 'card-real', extraTop: { outputContract: undefined } });
    expect(() => h.rt.registry.registerSpec(omitted, 'author', deps)).toThrow(RegistrationError);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'card-real' }));
    const card = h.rt.registry.agentCard('card-real') as AgentCard;
    expect(card.inputContract.type).toBe('object');
    expect(card.outputContract.type).toBe('object');
    expect(card.inputContract.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(card.inputContract.digest).not.toBe(card.outputContract.digest);
    expect(card.tools[0].controlledFields).toBeUndefined();
    expect(h.rt.tasks.createTask('card-real', validInput, 't')).toBeTruthy();
  });
});
