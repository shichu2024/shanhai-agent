import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  PROPOSAL_OUTPUT_CONTRACT,
  PROPOSAL_STATUSES,
  PROPOSAL_TERMINAL_STATUSES,
  REVIEW_ITEMS,
  REVIEW_OUTPUT_CONTRACT,
  applyMergePatch,
  isProposalTerminal,
  isReviewFinding,
  nextProposalStatus,
  patchViolations,
  validateProposalOutput,
  validateReviewOutput,
} from '../src/modules/proposalContract.js';
import { ADMISSION_VERDICTS } from '../src/modules/admission.js';
import { checkOutputContract } from '../src/modules/specValidator.js';

// 第九阶段批次 9-2（9-0 报告 §5.2；TASK-461）：提案 / 评审契约纯函数层。
//   - 提案 = JSON Merge Patch（RFC 7396）+ 字段白名单；rationale / expectedEffect 仅供人读；
//   - 状态机：drafted → validated → reviewed(approved|rejected) → experimented(六标签) → submitted → released | withdrawn；
//     终态 = invalid / rejected / refuted / 四个 inconclusive:*；
//   - 评审契约 { proposalId, verdict, findings[{item,severity,note}] }，item ∈ 五项封闭集。

describe('WP9-2 JSON Merge Patch（RFC 7396）', () => {
  const base = { a: 1, b: { c: 2, d: 3 }, e: [1, 2], identity: { description: 'x', agentId: 'keep' } };

  it('嵌套合并、数组整体替换、空对象补丁无变化', () => {
    expect(applyMergePatch(base, { b: { c: 9 } })).toEqual({ ...base, b: { c: 9, d: 3 } });
    expect(applyMergePatch(base, { e: [9] }).e).toEqual([9]);
    expect(applyMergePatch(base, {})).toEqual(base);
  });

  it('null 删除成员；被删成员再以对象形式补回只含新键', () => {
    expect(applyMergePatch(base, { b: null, e: null })).toEqual({ a: 1, identity: base.identity });
    const out = applyMergePatch(base, { b: null });
    expect(out).not.toHaveProperty('b');
    expect(applyMergePatch(out, { b: { c: 7 } }).b).toEqual({ c: 7 });
  });

  it('不修改入参（不可变）；identity.agentId 原样保留', () => {
    const snapshot = JSON.stringify(base);
    const out = applyMergePatch(base, { identity: { description: 'y' } });
    expect(JSON.stringify(base)).toBe(snapshot);
    expect(out.identity).toEqual({ description: 'y', agentId: 'keep' });
  });
});

describe('WP9-2 patch 白名单', () => {
  it('白名单内：identity.description / mission.* / modelPolicy.*', () => {
    expect(patchViolations({ identity: { description: '更清晰' } })).toEqual([]);
    expect(patchViolations({ mission: { responsibilities: ['a'], nonResponsibilities: ['b'] } })).toEqual([]);
    expect(patchViolations({ modelPolicy: { maxModelCalls: 20, allowedModels: ['m'] } })).toEqual([]);
    expect(patchViolations({ identity: { description: 'a' }, modelPolicy: { maxTokens: 1 } })).toEqual([]);
  });

  it.each([
    ['输入契约', { inputContract: { type: 'object' } }],
    ['输出契约', { outputContract: { type: 'object' } }],
    ['工具面', { toolPolicy: { tools: [{ toolId: 'x', riskLevel: 'L0' }] } }],
    ['审批策略', { approvalPolicy: { mode: 'never' } }],
    ['identity.agentId', { identity: { agentId: 'other' } }],
    ['identity.name', { identity: { name: '改名' } }],
    ['白名单路径下的 null（删除字段）', { modelPolicy: { maxTokens: null } }],
    ['未知顶层键', { rationale: 'x' }],
  ])('白名单外：%s → 指名违规路径', (_label, patch) => {
    expect(patchViolations(patch).length).toBeGreaterThan(0);
  });

  it('非对象补丁 → [ "$" ]；白名单路径嵌套 null 同样拒绝并列出路径', () => {
    expect(patchViolations('x')).toEqual(['$']);
    expect(patchViolations(null)).toEqual(['$']);
    expect(patchViolations({ modelPolicy: { maxTokens: null } })).toEqual(['/modelPolicy/maxTokens']);
    expect(patchViolations({ identity: { agentId: 'other' } })).toEqual(['/identity/agentId']);
  });
});

describe('WP9-2 提案状态机', () => {
  it('合法迁移逐条放行', () => {
    expect(nextProposalStatus('drafted', 'validated')).toBe('validated');
    expect(nextProposalStatus('drafted', 'invalid')).toBe('invalid');
    expect(nextProposalStatus('validated', 'approved')).toBe('approved');
    expect(nextProposalStatus('validated', 'rejected')).toBe('rejected');
    expect(nextProposalStatus('approved', 'experimented', 'refuted')).toBe('experimented');
    expect(nextProposalStatus('experimented', 'submitted', 'upheld')).toBe('submitted');
    expect(nextProposalStatus('submitted', 'released')).toBe('released');
    expect(nextProposalStatus('submitted', 'withdrawn')).toBe('withdrawn');
  });

  it('非终态均可 withdrawn；终态无出边', () => {
    for (const from of ['drafted', 'validated', 'approved', 'submitted'] as const) {
      expect(nextProposalStatus(from, 'withdrawn')).toBe('withdrawn');
    }
    expect(nextProposalStatus('experimented', 'withdrawn', 'upheld')).toBe('withdrawn');
    expect(() => nextProposalStatus('experimented', 'withdrawn', 'refuted')).toThrow(/终态|终局|非法/);
  });

  it('非法迁移一律拒绝（含终态出边、回退边、跳步）', () => {
    const bad: [string, string, string?][] = [
      ['drafted', 'approved'], ['drafted', 'released'], ['validated', 'validated'], ['validated', 'invalid'],
      ['approved', 'rejected'], ['approved', 'validated'], ['rejected', 'withdrawn'], ['invalid', 'validated'],
      ['rejected', 'approved'], ['submitted', 'experimented'], ['released', 'withdrawn'], ['withdrawn', 'validated'],
      ['experimented', 'submitted', 'refuted'], ['experimented', 'submitted', 'inconclusive:equivalent'],
      ['drafted', 'bogus'],
    ];
    for (const [from, to, verdict] of bad) {
      expect(() => nextProposalStatus(from as never, to, verdict)).toThrow(/非法迁移/);
    }
  });

  it('experimented 必须带六标签之一；submitted 只对 upheld 开放', () => {
    for (const verdict of ADMISSION_VERDICTS) {
      expect(nextProposalStatus('approved', 'experimented', verdict)).toBe('experimented');
    }
    expect(() => nextProposalStatus('approved', 'experimented', 'maybe')).toThrow(/裁决标签/);
    expect(() => nextProposalStatus('approved', 'experimented', null)).toThrow(/裁决标签/);
    expect(nextProposalStatus('experimented', 'submitted', 'upheld')).toBe('submitted');
  });

  it('终态集 = invalid / rejected；refuted 与四个 inconclusive 以 experimented+标签判终态', () => {
    expect([...PROPOSAL_TERMINAL_STATUSES].sort()).toEqual(['invalid', 'rejected']);
    expect(PROPOSAL_STATUSES).toEqual([
      'drafted', 'validated', 'approved', 'rejected', 'experimented', 'submitted', 'released', 'withdrawn', 'invalid',
    ]);
    expect(isProposalTerminal('experimented', 'refuted')).toBe(true);
    expect(isProposalTerminal('experimented', 'upheld')).toBe(false);
    for (const verdict of ADMISSION_VERDICTS.filter((v) => v !== 'upheld' && v !== 'refuted')) {
      expect(isProposalTerminal('experimented', verdict)).toBe(true);
    }
    expect(isProposalTerminal('invalid', null)).toBe(true);
    expect(isProposalTerminal('drafted', null)).toBe(false);
  });
});

describe('WP9-2 提案 / 评审输出契约', () => {
  const proposal = {
    targetAgentId: 'docs-analyst', targetVersionId: 'v-1', baseSpecHash: 'a'.repeat(64),
    patch: { identity: { description: '改' } }, rationale: '因为', expectedEffect: '更好', evidenceRefs: ['aggregates.successRate'],
  };
  const review = {
    proposalId: 'p-1', verdict: 'approve',
    findings: [{ item: 'independence', severity: 'info', note: '三方独立' }],
  };

  it('合法提案 / 评审文档通过；与执行器同一校验器（checkOutputContract）', () => {
    expect(validateProposalOutput(proposal)).toEqual([]);
    expect(validateReviewOutput(review)).toEqual([]);
    expect(checkOutputContract(proposal, PROPOSAL_OUTPUT_CONTRACT)).toEqual([]);
    expect(checkOutputContract(review, REVIEW_OUTPUT_CONTRACT)).toEqual([]);
  });

  it.each([
    ['缺 patch', { ...proposal, patch: undefined }],
    ['patch 不是对象', { ...proposal, patch: 'x' }],
    ['baseSpecHash 长度不符', { ...proposal, baseSpecHash: 'abc' }],
    ['evidenceRefs 为空', { ...proposal, evidenceRefs: [] }],
    ['多出未知键', { ...proposal, extra: 1 }],
  ])('提案文档：%s → 有违规项', (_label, doc) => {
    expect(validateProposalOutput(doc).length).toBeGreaterThan(0);
  });

  it.each([
    ['verdict 非法', { ...review, verdict: 'maybe' }],
    ['item 不在五项封闭集', { ...review, findings: [{ item: 'vibes', severity: 'info', note: 'x' }] }],
    ['severity 非法', { ...review, findings: [{ item: 'patchScope', severity: 'critical', note: 'x' }] }],
    ['缺 proposalId', { verdict: 'approve', findings: [] }],
  ])('评审文档：%s → 有违规项', (_label, doc) => {
    expect(validateReviewOutput(doc).length).toBeGreaterThan(0);
  });

  it('findings 可为空数组；REVIEW_ITEMS 封闭集五项', () => {
    expect(validateReviewOutput({ proposalId: 'p', verdict: 'reject', findings: [] })).toEqual([]);
    expect([...REVIEW_ITEMS]).toEqual(['independence', 'noExternalTools', 'patchScope', 'evidenceSupport', 'contractPreserved']);
  });

  it('样例 Spec 的输出契约与代码常量逐字同源', () => {
    for (const [file, contract] of [
      ['rsi-proposer-demo.json', PROPOSAL_OUTPUT_CONTRACT],
      ['rsi-reviewer-demo.json', REVIEW_OUTPUT_CONTRACT],
    ] as const) {
      const spec = JSON.parse(readFileSync(path.resolve(__dirname, '..', 'specs', file), 'utf8')) as { outputContract: unknown };
      expect(spec.outputContract).toEqual(contract);
    }
  });
});

describe('WP9-2 纯函数边界（补覆盖）', () => {
  it('白名单键下的值不是对象 → 该键整体越界', () => {
    expect(patchViolations({ identity: 'x', modelPolicy: 7 })).toEqual(['/identity', '/modelPolicy']);
  });

  it('起点不是已知状态 → 按无出边拒绝；experimented 无标签时不能进 submitted', () => {
    expect(() => nextProposalStatus('nonexistent', 'validated')).toThrow(/非法迁移：nonexistent → validated/);
    expect(() => nextProposalStatus('experimented', 'submitted')).toThrow(/只对 upheld 开放，收到 null/);
  });

  it('isReviewFinding：五项封闭集 × 三级严重度 × 字符串备注，缺一即否', () => {
    expect(isReviewFinding({ item: 'independence', severity: 'info', note: 'x' })).toBe(true);
    expect(isReviewFinding('x')).toBe(false);
    expect(isReviewFinding({ item: 'vibes', severity: 'info', note: 'x' })).toBe(false);
    expect(isReviewFinding({ item: 'patchScope', severity: 'critical', note: 'x' })).toBe(false);
    expect(isReviewFinding({ item: 'patchScope', severity: 'info', note: 1 })).toBe(false);
  });
});
