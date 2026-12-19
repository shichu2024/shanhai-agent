// 第八阶段批次 8B-2（设计 V0.3a §12.3 / §12.5；TASK-455）：对话内「先子后父」编排的纯函数面——
//   ① 续跑目标解析：显式 target / 缺省按状态自动 / 判不出唯一目标 → resume_target_ambiguous（不猜）；
//   ② 路由 Agent 静态委托白名单读取：已发布 Spec 快照 task-delegate 的 controlledFields.targetWhitelist
//      （不随会话参与者变化——添加参与者不扩大可委托集合）。

export type ResumeTarget = 'root' | 'child';

export interface ResumeCandidate {
  taskId: string;
  status: string;
}

export interface ResumeTargetInput {
  rootStatus: string;
  children: ReadonlyArray<ResumeCandidate>;
}

export type ResumeTargetResult =
  | { ok: true; target: ResumeTarget; taskId: string }
  | { ok: false; code: 'resume_target_ambiguous'; message: string };

/** 「等待续跑」的子任务 = Paused（审批已处置、等待被拉起）；运行中 / 排队中 / 终态不算候选 */
export function pausedChildren(children: ReadonlyArray<ResumeCandidate>): ResumeCandidate[] {
  return children.filter((c) => c.status === 'paused');
}

export function resolveResumeTarget(input: ResumeTargetInput, requested: ResumeTarget | null, rootTaskId: string): ResumeTargetResult {
  if (requested === 'root') return { ok: true, target: 'root', taskId: rootTaskId };
  const waiting = pausedChildren(input.children);
  if (requested === 'child') {
    return waiting.length === 1
      ? { ok: true, target: 'child', taskId: waiting[0].taskId }
      : ambiguous(waiting, waiting.length === 0 ? '没有等待续跑的子任务' : '多个子任务同时等待续跑');
  }
  // 未委托回合：缺省一律回到根任务——可续跑与否交由既有的 turn_not_resumable / approval_pending 判定（无 body 行为与 8B-1 一致）
  if (input.children.length === 0) return { ok: true, target: 'root', taskId: rootTaskId };
  if (input.rootStatus === 'paused' && waiting.length === 0) return { ok: true, target: 'root', taskId: rootTaskId };
  return waiting.length === 1
    ? { ok: true, target: 'child', taskId: waiting[0].taskId }
    : ambiguous(waiting, waiting.length === 0 ? '根回合未处于可续跑状态，且没有等待续跑的子任务' : '多个子任务同时等待续跑');
}

function ambiguous(waiting: ReadonlyArray<ResumeCandidate>, why: string): ResumeTargetResult {
  return { ok: false, code: 'resume_target_ambiguous', message: `判不出唯一续跑目标：${waiting.map((c) => c.taskId).join('、') || '无'}（${why}）` };
}

/** 续跑请求体里的可选 target：缺省 → null（走自动选择）；非枚举值 / 非字符串 / null → 抛 ChatRequestError（400 bad_request），不静默回落 */
export function parseResumeTarget(body: unknown, badRequest: (message: string) => Error): ResumeTarget | null {
  if (body === null || typeof body !== 'object' || !('target' in body)) return null;
  const target = (body as { target?: unknown }).target;
  if (target === undefined) return null;
  if (target === 'root' || target === 'child') return target;
  throw badRequest('续跑请求体的 target 须为 "root" 或 "child"');
}

/** 已发布 Spec 快照中 task-delegate 的静态白名单（字符串项、保持声明顺序；坏形状 → 空数组 / 丢弃坏项，不抛） */
export function delegateTargetsOf(specSnapshot: string | null | undefined): string[] {
  if (typeof specSnapshot !== 'string') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(specSnapshot);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object') return [];
  const toolPolicy = (parsed as { toolPolicy?: { tools?: unknown } }).toolPolicy;
  if (toolPolicy === null || typeof toolPolicy !== 'object' || !Array.isArray(toolPolicy.tools)) return [];
  const delegate = toolPolicy.tools.find((t) => t !== null && typeof t === 'object' && (t as { toolId?: unknown }).toolId === 'task-delegate');
  const whitelist = delegate === undefined ? undefined : (delegate as { controlledFields?: { targetWhitelist?: unknown } }).controlledFields?.targetWhitelist;
  if (!Array.isArray(whitelist)) return [];
  return whitelist.filter((item): item is string => typeof item === 'string');
}
