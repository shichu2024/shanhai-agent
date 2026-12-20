import type Database from 'better-sqlite3';
import { contentHash } from '../hash.js';
import type { Runtime } from '../runtime.js';
import type { BudgetLedger } from './modelGateway.js';
import type { ValidationDeps } from './specValidator.js';

// 第九阶段批次 9-1b（设计 V0.3 §13.4 闸 2；TASK-460）：对照实验的「臂」——通用运行器与假设 #4 实验共用的最小执行单元。
// 一臂 = 一个 Agent 版本 × 一批任务：钉住模型与隔离 agentId → dryRunSpec → 登记（或复用已发布的同一 Spec）并发布 →
// 并发执行 → 逐任务断言 task_record.agentVersionId 等于本臂登记发布的版本（不符即中止，不出任何统计）。

export type ExperimentRunnerErrorCode =
  | 'invalid_input'
  | 'independence'
  | 'spec_rejected'
  | 'k_exhausted'
  | 'infrastructure'
  | 'version_binding'
  | 'failed';

export class ExperimentRunnerError extends Error {
  constructor(
    message: string,
    readonly code: ExperimentRunnerErrorCode,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ExperimentRunnerError';
  }
}

/** Runtime 的数据库句柄（组合根以不可枚举属性挂载；实验运行器只读 task_record / failure_record 做断言与统计） */
export function runtimeDb(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

/** 与 CLI 注册同源的 Spec 校验依赖（tool_registry 的工具视图 + 模型白名单） */
export function validationDepsOf(rt: Runtime): ValidationDeps {
  return {
    getTool: (id: string) => {
      const t = rt.registry.getTool(id);
      return t
        ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema }
        : null;
    },
    modelWhitelist: rt.gateway.modelWhitelist,
  };
}

export interface ArmTask {
  id: string;
  input: unknown;
}

export interface ArmRunOptions {
  rt: Runtime;
  /** 本臂的隔离 agentId（<agentId>--baseline / <agentId>--candidate-<hash8>；假设 #4 直接用 Spec 自带的 agentId） */
  agentId: string;
  spec: unknown;
  model: string;
  tasks: ArmTask[];
  concurrency: number;
  who: string;
  strategy: 'native' | 'prompt';
  /** true = 单任务执行错误记入结果并继续（假设 #4 的逐任务留痕）；false = 首个错误即中止本臂 */
  recordErrors: boolean;
  /** 发射下一个任务前的闸门（预算）；返回 false 即停止发射，未发射任务保持 taskId = null */
  canLaunch?: (launchedTaskIds: string[]) => boolean;
  /** 每次模型调用前的共享额度预约（调用级硬闸门）；额度不足时抛错，由任务自身的预算终局路径收尾 */
  reserveModelCall?: (ledger: BudgetLedger) => void;
  /** 任务已建（已发射）即回调：失败收尾须统计抛错臂已发射任务的调用数 */
  onLaunched?: (taskId: string) => void;
}

export interface ArmTaskResult {
  id: string;
  taskId: string | null;
  status: string | null;
  error: string | null;
}

export interface ArmRunResult {
  agentVersionId: string;
  /** 臂 Spec 制品哈希（模型已钉为本次实验模型；隔离 agentId 不属于制品） */
  specSha256: string;
  results: ArmTaskResult[];
}

/**
 * 钉住 Spec：模型白名单收敛为本次实验模型（模型不在制品中，与假设 #4 的占位替换同义），
 * 并把 identity.agentId 换成本臂的隔离 agentId。返回制品视图（pinned，用于哈希）与登记视图（armSpec）。
 */
export function pinArmSpec(spec: Record<string, unknown>, agentId: string, model: string): { pinned: Record<string, unknown>; armSpec: Record<string, unknown> } {
  const modelPolicy: Record<string, unknown> = { ...((spec.modelPolicy ?? {}) as Record<string, unknown>), allowedModels: [model] };
  if (modelPolicy.fallbackModel !== undefined && modelPolicy.fallbackModel !== model) delete modelPolicy.fallbackModel;
  const pinned: Record<string, unknown> = { ...spec, modelPolicy };
  const armSpec = { ...pinned, identity: { ...(pinned.identity as Record<string, unknown>), agentId } };
  return { pinned, armSpec };
}

/** 本臂版本：同 agentId 同 contentHash 已登记时复用（未发布的顺手发布），否则登记新版本并发布 */
export function ensureReleasedArmVersion(rt: Runtime, armSpec: Record<string, unknown>, who: string): string {
  const dry = rt.registry.dryRunSpec(armSpec, validationDepsOf(rt));
  if (!dry.ok) {
    throw new ExperimentRunnerError(`臂 Spec 未通过注册校验：${JSON.stringify(dry.issues)}`, 'spec_rejected');
  }
  const existing = dry.duplicateOf === null ? null : rt.registry.getVersion(dry.duplicateOf);
  if (existing?.status === 'released') return existing.versionId;
  if (existing !== null && existing.status !== 'draft' && existing.status !== 'reviewed') {
    throw new ExperimentRunnerError(`臂 Spec 对应的既有版本 ${existing.versionId} 状态为 ${existing.status}，无法复用`, 'invalid_input');
  }
  const versionId = existing === null ? rt.registry.registerSpec(armSpec, who, validationDepsOf(rt)) : existing.versionId;
  rt.registry.release(rt.registry.getVersion(versionId)!.agentId, versionId, who);
  return versionId;
}

/** 逐任务版本绑定断言：任务行记录的 agentId / agentVersionId 必须等于本臂登记发布的版本 */
export function assertVersionBinding(db: Database.Database, taskId: string, agentId: string, agentVersionId: string): void {
  const row = db.prepare('SELECT agentId, agentVersionId FROM task_record WHERE taskId = ?').get(taskId) as
    | { agentId: string; agentVersionId: string }
    | undefined;
  if (!row || row.agentId !== agentId || row.agentVersionId !== agentVersionId) {
    throw new ExperimentRunnerError(
      `任务 ${taskId} 的版本绑定断言失败：task_record 记录 agentId=${row?.agentId ?? '(缺行)'} / agentVersionId=${row?.agentVersionId ?? '(缺行)'}，`
        + `本臂登记发布的版本为 ${agentId} / ${agentVersionId}`,
      'version_binding',
    );
  }
}

/** 执行一臂：并发池逐任务「建任务 → 执行 → 版本绑定断言」，未发射的任务保持 taskId = null */
export async function runExperimentArm(opts: ArmRunOptions): Promise<ArmRunResult> {
  const { rt, agentId, model, tasks, concurrency, who, strategy } = opts;
  const { pinned, armSpec } = pinArmSpec(opts.spec as Record<string, unknown>, agentId, model);
  const agentVersionId = ensureReleasedArmVersion(rt, armSpec, who);
  const db = runtimeDb(rt);
  const results: ArmTaskResult[] = tasks.map((t) => ({ id: t.id, taskId: null, status: null, error: null }));
  let cursor = 0;
  let halted = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= tasks.length || halted) return;
      const launched = results.filter((r) => r.taskId !== null).map((r) => r.taskId as string);
      if (opts.canLaunch && !opts.canLaunch(launched)) {
        halted = true;
        return;
      }
      const result = results[i];
      try {
        const taskId = rt.tasks.createTask(agentId, tasks[i].input, who);
        result.taskId = taskId;
        opts.onLaunched?.(taskId);
        await rt.tasks.runTask(taskId, strategy, { reserveModelCall: opts.reserveModelCall });
        assertVersionBinding(db, taskId, agentId, agentVersionId);
        result.status = (db.prepare('SELECT status FROM task_record WHERE taskId = ?').get(taskId) as { status: string }).status;
      } catch (e) {
        if (opts.recordErrors && !(e instanceof ExperimentRunnerError)) {
          result.error = (e as Error).message;
          continue;
        }
        halted = true;
        throw e;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  const failure = settled.find((s) => s.status === 'rejected');
  if (failure) throw (failure as PromiseRejectedResult).reason;
  return { agentVersionId, specSha256: contentHash(pinned), results };
}
