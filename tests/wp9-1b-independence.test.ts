import { describe, it, expect } from 'vitest';
import { checkIndependence, modelFamily } from '../src/modules/independence.js';
import { sampleSpec } from './helpers.js';

// 第九阶段批次 9-1b（设计 V0.3 §13.6；TASK-460）：独立性准入脚本（纯函数）。
//   - 提案者 / 评审者 / 被评者三者 agentId 两两不等（任一相等即拒）；
//   - 三方 Spec 均不得引用 external 工具，不得声明 task-delegate（任一违反即拒）；
//   - 评审者与提案者模型同族只告警、不拒绝；
//   - 空对照豁免独立性检查（豁免发生在运行器入口，见 wp9-1b-experiment-runner）。

const BUILTIN = 'docs-list';
const EXTERNAL = 'ext-search';

const deps = {
  getTool: (id: string) => (id === EXTERNAL ? { toolId: id, kind: 'external' } : { toolId: id, kind: 'builtin' }),
};

function party(agentId: string, tools: { toolId: string; riskLevel: string }[] = [{ toolId: BUILTIN, riskLevel: 'L0' }], model = 'mock-model') {
  return { agentId, spec: sampleSpec({ agentId, tools, modelPolicy: { allowedModels: [model] } }) };
}

function parties(over: Partial<Record<'proposer' | 'reviewer' | 'subject', ReturnType<typeof party>>> = {}) {
  return {
    proposer: over.proposer ?? party('rsi-proposer'),
    reviewer: over.reviewer ?? party('rsi-reviewer', undefined, 'other-model'),
    subject: over.subject ?? party('rsi-subject'),
  };
}

const codes = (r: { issues: { code: string }[] }): string[] => r.issues.map((i) => i.code);

describe('WP9-1B 模型族（告警判据的归一化）', () => {
  it('取首个 - / : / @ 之前的前缀作为模型族', () => {
    expect(modelFamily('claude-sonnet-4-5')).toBe('claude');
    expect(modelFamily('openai/gpt-4o')).toBe('openai');
    expect(modelFamily('glm-5.4:free')).toBe('glm');
    expect(modelFamily('team@qwen-max')).toBe('team');
    expect(modelFamily('plain')).toBe('plain');
  });

  it('空串归一为空族（不产生告警）', () => {
    expect(modelFamily('')).toBe('');
    expect(modelFamily('-leading')).toBe('');
  });
});

describe('WP9-1B 独立性准入脚本', () => {
  it('三方 agentId 两两不等、无 external、无 task-delegate、评审与提案不同族 → 通过，零问题零告警', () => {
    const r = checkIndependence(parties(), deps);
    expect(r).toEqual({ ok: true, issues: [], warnings: [] });
  });

  it('任两方 agentId 相等即拒（agent_not_distinct），三种两两相等组合各自命中', () => {
    const cases = [
      parties({ reviewer: party('rsi-proposer') }),
      parties({ subject: party('rsi-proposer') }),
      parties({ subject: party('rsi-reviewer') }),
    ];
    for (const input of cases) {
      const r = checkIndependence(input, deps);
      expect(r.ok).toBe(false);
      expect(codes(r)).toEqual(['agent_not_distinct']);
      expect(r.issues[0].message).toMatch(/agentId/);
    }
  });

  it('三方任一 Spec 引用 external 工具即拒（external_tool），并指明是哪一方', () => {
    for (const key of ['proposer', 'reviewer', 'subject'] as const) {
      const r = checkIndependence(parties({ [key]: party(`rsi-${key}`, [{ toolId: EXTERNAL, riskLevel: 'L2' }]) }), deps);
      expect(r.ok).toBe(false);
      expect(codes(r)).toContain('external_tool');
      expect(r.issues.find((i) => i.code === 'external_tool')?.message).toContain(key);
      expect(r.issues.find((i) => i.code === 'external_tool')?.message).toContain(EXTERNAL);
    }
  });

  it('三方任一 Spec 声明 task-delegate 即拒（task_delegate），即使该工具在注册表中是 builtin', () => {
    for (const key of ['proposer', 'reviewer', 'subject'] as const) {
      const r = checkIndependence(parties({ [key]: party(`rsi-${key}`, [{ toolId: 'task-delegate', riskLevel: 'L3' }]) }), deps);
      expect(r.ok).toBe(false);
      expect(codes(r)).toEqual(['task_delegate']);
      expect(r.issues[0].message).toContain(key);
    }
  });

  it('多种违反并存时逐条列出', () => {
    const r = checkIndependence(
      parties({ reviewer: party('rsi-proposer', [{ toolId: EXTERNAL, riskLevel: 'L2' }, { toolId: 'task-delegate', riskLevel: 'L3' }]) }),
      deps,
    );
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(['agent_not_distinct', 'external_tool', 'task_delegate']);
  });

  it('评审者与提案者模型同族 → 只告警不拒绝', () => {
    const r = checkIndependence(parties({ proposer: party('rsi-proposer', undefined, 'glm-4-plus'), reviewer: party('rsi-reviewer', undefined, 'glm-5') }), deps);
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/glm/);
  });

  // 9-4（TASK-464）：评审者与被评者同族同样只告警（原「判据只看评审与提案」的口径作废）
  it('评审者与提案者不同族、被评者与评审者同族 → 仅告警不拒绝（9-4 起被评者纳入同族告警）', () => {
    const r = checkIndependence(parties({ proposer: party('rsi-proposer', undefined, 'glm-4-plus'), reviewer: party('rsi-reviewer', undefined, 'claude-sonnet-4-5'), subject: party('rsi-subject', undefined, 'claude-haiku-4-5') }), deps);
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining('评审者与被评者模型同族（claude）')]);
  });

  it('评审者与提案者、被评者均不同族 → 无告警', () => {
    const r = checkIndependence(parties({ proposer: party('rsi-proposer', undefined, 'glm-4-plus'), reviewer: party('rsi-reviewer', undefined, 'claude-sonnet-4-5'), subject: party('rsi-subject', undefined, 'glm-4-plus') }), deps);
    expect(r).toEqual({ ok: true, issues: [], warnings: [] });
  });

  it('Spec 缺少可解析的模型或工具声明时不误报（Spec 合法性由 dryRunSpec 把关）', () => {
    const broken = { agentId: 'rsi-broken', spec: { specVersion: '1' } };
    const r = checkIndependence({ proposer: broken, reviewer: broken, subject: party('rsi-subject') }, deps);
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(['agent_not_distinct']); // 提案者与评审者同 id
    const r2 = checkIndependence({ proposer: { ...broken, agentId: 'rsi-broken-a' }, reviewer: { ...broken, agentId: 'rsi-broken-b' }, subject: party('rsi-subject') }, deps);
    expect(r2).toEqual({ ok: true, issues: [], warnings: [] });
  });

  it('allowedModels 首项不是字符串时按空模型处理（不告警、不误拒）', () => {
    const odd = { agentId: 'rsi-odd-a', spec: { modelPolicy: { allowedModels: [42] } } };
    const r = checkIndependence({ proposer: odd, reviewer: { ...odd, agentId: 'rsi-odd-b' }, subject: party('rsi-subject') }, deps);
    expect(r).toEqual({ ok: true, issues: [], warnings: [] });
  });
});
