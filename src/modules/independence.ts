// 第九阶段批次 9-1b（设计 V0.3 §13.6；TASK-460）：RSI 独立性准入脚本（纯函数）。
//   - 提案者 / 评审者 / 被评者三者的 agentId 两两不等（任一相等即拒）；
//   - 三方 Spec 均不得引用 external 工具、不得声明 task-delegate（任一违反即拒）；
//   - 评审者与提案者、被评者模型同族均只告警、不拒绝（9-4 起被评者纳入告警，判据与文案见 modelFamily 警告）。
// 结果由运行器写入 experiment_run 行（independenceOk / independenceDetail）；空对照豁免本脚本。

export const INDEPENDENCE_ISSUE_CODES = ['agent_not_distinct', 'external_tool', 'task_delegate'] as const;

export type IndependenceIssueCode = (typeof INDEPENDENCE_ISSUE_CODES)[number];

export interface IndependenceIssue {
  code: IndependenceIssueCode;
  message: string;
}

export interface IndependenceResult {
  ok: boolean;
  issues: IndependenceIssue[];
  warnings: string[];
}

export type IndependenceRole = 'proposer' | 'reviewer' | 'subject';

const ROLES: readonly IndependenceRole[] = ['proposer', 'reviewer', 'subject'];

export interface IndependenceParty {
  agentId: string;
  spec: unknown;
}

const DELEGATE_TOOL_ID = 'task-delegate';

/** 模型族：首个 - / : / @ / / 之前的前缀（claude-sonnet-4-5 → claude；openai/gpt-4o → openai）；空串归一为空族 */
export function modelFamily(model: string): string {
  return model.split(/[-:@/]/, 1)[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function specTools(spec: unknown): { toolId: string }[] {
  if (!isRecord(spec) || !isRecord(spec.toolPolicy) || !Array.isArray(spec.toolPolicy.tools)) return [];
  return spec.toolPolicy.tools.filter(isRecord).filter((t) => typeof t.toolId === 'string') as { toolId: string }[];
}

function firstModel(spec: unknown): string {
  if (!isRecord(spec) || !isRecord(spec.modelPolicy) || !Array.isArray(spec.modelPolicy.allowedModels)) return '';
  const first: unknown = spec.modelPolicy.allowedModels[0];
  return typeof first === 'string' ? first : '';
}

function familyOf(party: IndependenceParty): string {
  return modelFamily(firstModel(party.spec));
}

/**
 * 独立性判定。deps.getTool 与 Spec 注册校验同源（tool_registry 的 kind）；注册表里查不到的工具按未声明 external 处理
 * （Spec 合法性由 dryRunSpec 把关，本脚本只做独立性判断）。
 */
export function checkIndependence(
  parties: Record<IndependenceRole, IndependenceParty>,
  deps: { getTool(toolId: string): { kind: string } | null },
): IndependenceResult {
  const issues: IndependenceIssue[] = [];
  const warnings: string[] = [];

  const equalPairs: [IndependenceRole, IndependenceRole][] = [
    ['proposer', 'reviewer'],
    ['proposer', 'subject'],
    ['reviewer', 'subject'],
  ];
  if (equalPairs.some(([a, b]) => parties[a].agentId === parties[b].agentId)) {
    issues.push({ code: 'agent_not_distinct', message: `提案者 / 评审者 / 被评者的 agentId 须两两不等（收到 ${ROLES.map((r) => `${r}=${parties[r].agentId}`).join('，')}）` });
  }

  for (const role of ROLES) {
    for (const { toolId } of specTools(parties[role].spec)) {
      if (deps.getTool(toolId)?.kind === 'external') {
        issues.push({ code: 'external_tool', message: `${role} 的 Spec 引用了 external 工具 ${toolId}（RSI 参与方只可使用内置工具）` });
      }
      if (toolId === DELEGATE_TOOL_ID) {
        issues.push({ code: 'task_delegate', message: `${role} 的 Spec 声明了 ${DELEGATE_TOOL_ID}（RSI 参与方不得再委托）` });
      }
    }
  }

  const proposerFamily = familyOf(parties.proposer);
  const reviewerFamily = familyOf(parties.reviewer);
  if (proposerFamily !== '' && proposerFamily === reviewerFamily) {
    warnings.push(`评审者与提案者模型同族（${proposerFamily}）：同族评审偏差风险，建议换用不同模型族`);
  }
  const subjectFamily = familyOf(parties.subject);
  // 9-4（TASK-464）：评审者与被评者同族同样只告警——共享模型族时，对「改进是否成立」的判断可能带同族偏差
  if (reviewerFamily !== '' && reviewerFamily === subjectFamily) {
    warnings.push(`评审者与被评者模型同族（${reviewerFamily}）：评审结论可能带同族偏差，建议换用不同模型族的评审者`);
  }

  return { ok: issues.length === 0, issues, warnings };
}
