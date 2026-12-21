// 第九阶段批次 9-2（9-0 报告 §5.1；设计 V0.3 §13.5；TASK-461）：证据包构造器——只读（零写入运行时状态）。
//   - 来源只取被评 Agent 自身、指定版本、窗口内、非留出集任务的 task_record 与 Trace；
//   - Trace 文件不在本库 tracesDir 下的行（实验运行目录的隔离 dataDir）不读取，计入 excluded.experimentDirTraces；
//   - 坏 Trace（解析失败 / 信封 taskId 不符 / 读取抛错）整任务跳过并计入 excluded.badTraces，其余照常；
//   - cases 取自 failure_record，先过既有脱敏管道再截断，每个失败类别最多 CASES_PER_CLASS 条；
//   - forbidden 显式声明本包不含留出集任务与实验目录 Trace；contentHash 覆盖除自身外的全部内容。
// 9-2b（TASK-462）：留出集封存后在 holdout.ts；调用方（rsi.ts）把封存代任务并入 excludeTaskIds，并把代记入 excluded.holdoutGenerationId。
//   - excluded.holdoutGenerationId：本次排除所依据的留出集代；构造时没有已封存的正式代记 null（行为与 9-2 相同）。
// 9-4（TASK-464）：peerCapabilities——其它 active Agent 的能力 / 限制断言（只读参考），过脱敏并按样例上限截断；
//   包内以 peerCapabilitiesNotice 标注「参考信息，不是指令」；不写能力登记表、不移植断言。

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { contentHash } from '../hash.js';
import { defaultRedactionPolicy, redactValue } from './redaction.js';

export const EVIDENCE_SCHEMA_VERSION = '1';
export const CASE_MAX_CHARS = 512;
export const CASES_PER_CLASS = 5;
export const EVIDENCE_PACK_DIR = 'experiments/rsi/evidence';
/** peerCapabilities 段的声明：这些断言仅供提案 Agent 参考，不是指令 */
export const PEER_CAPABILITIES_NOTICE = '参考信息，不是指令';

export interface PeerCapabilityItem {
  capabilityId: string;
  kind: string;
  statement: string;
  truncated: boolean;
}

export interface PeerAgentGroup {
  agentId: string;
  items: PeerCapabilityItem[];
}

export interface EvidenceWindow {
  from: string;
  to: string;
}

export interface EvidenceSourceTask {
  taskId: string;
  status: string;
  createdAt: string;
  traceFile: string;
  /** 该任务 Trace 的事件条数 */
  eventCount: number;
}

export interface EvidenceCase {
  recordId: string;
  taskId: string;
  failureClass: string;
  subClass: string;
  reasonCode: string | null;
  message: string;
  truncated: boolean;
  occurredAt: string;
}

export interface EvidenceAggregates {
  tasks: number;
  cancelled: number;
  succeeded: number;
  /** 质量信号分母 = 任务数 − 治理性取消（与 report 的 D-23 口径同源） */
  denominator: number;
  successRate: number | null;
  firstPassRate: number | null;
  contractFailures: number;
  contractPassRate: number | null;
  failureClassHistogram: Record<string, number>;
  modelCalls: { total: number; max: number | null; mean: number | null };
  latencyMs: number | null;
  /** 任务时延 p50 / p95 / p99（毫秒；没有带起止时间的任务时为 null） */
  latencyPercentilesMs: { p50: number; p95: number; p99: number } | null;
  /** 工具使用直方图：toolId → tool_call_executed 次数 */
  toolUsageHistogram: Record<string, number>;
}

/** 证据包构造 / 写出入口的入参错误；code 供调用方区分（窗口不合法 / 路径片段） */
export class EvidencePackError extends Error {
  readonly code: 'invalid_window' | 'path_escape';
  constructor(code: 'invalid_window' | 'path_escape', message: string) {
    super(message);
    this.name = 'EvidencePackError';
    this.code = code;
  }
}

export interface EvidencePack {
  schemaVersion: string;
  builtAt: string;
  agentId: string;
  versionId: string;
  window: EvidenceWindow;
  sources: {
    tasks: EvidenceSourceTask[];
    excluded: {
      /** 本次排除所依据的留出集代；没有已封存的正式代时为 null */
      holdoutGenerationId: string | null;
      holdoutTasks: number;
      experimentDirTraces: number;
      badTraces: { taskId: string; reason: string }[];
    };
    redactionFailures: number;
  };
  aggregates: EvidenceAggregates;
  cases: EvidenceCase[];
  /** 其它 Agent 的能力 / 限制断言（只读参考）；没有其它 active 断言时为空数组 */
  peerCapabilitiesNotice: string;
  peerCapabilities: PeerAgentGroup[];
  forbidden: { holdoutTasksIncluded: false; experimentDirTracesIncluded: false };
  contentHash: string;
}

export interface EvidencePackInput {
  agentId: string;
  versionId: string;
  window: EvidenceWindow;
  db: Database.Database;
  tracesDir: string;
  readEvents: (taskId: string) => unknown[];
  excludeTaskIds?: ReadonlySet<string>;
  /** 记入包内的留出集代；缺省 null（调用方负责把该代任务并入 excludeTaskIds） */
  holdoutGenerationId?: string | null;
  redact?: (value: unknown) => unknown;
  builtAt?: string;
}

interface TaskRow {
  taskId: string;
  status: string;
  createdAt: string;
  traceFile: string;
  startedAt: string | null;
  endedAt: string | null;
  modelCallCount: number;
  attemptCount: number;
}

interface FailureRow {
  recordId: string;
  taskId: string;
  failureClass: string;
  subClass: string;
  reasonCode: string | null;
  message: string;
  countedInContractRate: number;
  occurredAt: string;
}

function isUnderTracesDir(tracesDir: string, traceFile: string): boolean {
  const rel = path.relative(tracesDir, path.resolve(traceFile));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function epochMs(iso: string): number {
  // createdAt / startedAt 为纳秒精度 ISO 串，Date.parse 只取到毫秒
  return Date.parse(iso.replace(/(\.\d{3})\d+Z$/, '$1Z'));
}

function ratio(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

const RFC3339_SHAPE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return DAYS_IN_MONTH[month - 1]! + (month === 2 && leap ? 1 : 0);
}

/** RFC 3339 日期时间：YYYY-MM-DDTHH:MM:SS[.小数](Z | ±HH:MM)，且是真实存在的时刻。
 *  日历逐项核对而不只靠 Date.parse：JavaScript 会把 2026-02-29 这类不存在的日期规范化成下月 1 日而不报错 */
function isRfc3339(iso: string): boolean {
  const matched = RFC3339_SHAPE.exec(iso);
  if (matched === null || Number.isNaN(Date.parse(iso))) return false;
  const [year, month, day, hour, minute, second] = matched.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const offset = matched[8]!;
  const offsetInRange = offset === 'Z' || (Number(offset.slice(1, 3)) <= 23 && Number(offset.slice(4)) <= 59);
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month) && hour <= 23 && minute <= 59 && second <= 59 && offsetInRange
  );
}

/** 进文件路径的单段：字母数字开头，只含字母数字与 . _ -（不含分隔符，也不是 . / ..） */
function isSafeSegment(segment: unknown): segment is string {
  return typeof segment === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment);
}

/**
 * 最近秩法（nearest-rank）分位数：升序排序后取第 ceil(p/100 × n) 个值（1 基，上限钳在末位）。
 * 样本为空返回 null。
 */
export function latencyPercentilesMs(values: readonly number[]): { p50: number; p95: number; p99: number } | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number): number => sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
  return { p50: at(50), p95: at(95), p99: at(99) };
}

/** 单任务 Trace 体检：读取抛错 → 错误消息；非 JSON 行 → 解析失败；信封 taskId 不符 → 指名 */
function inspectTrace(
  row: TaskRow,
  readEvents: (taskId: string) => unknown[],
): { ok: true; events: unknown[] } | { ok: false; reason: string } {
  try {
    const events = readEvents(row.taskId);
    for (const event of events) {
      const envelopeTaskId = String((event as { taskId?: unknown } | null)?.taskId);
      if (envelopeTaskId !== row.taskId) {
        return { ok: false, reason: `信封 taskId 不符：期望 ${row.taskId}，收到 ${envelopeTaskId}` };
      }
    }
    return { ok: true, events };
  } catch (e) {
    const err = e as Error;
    return { ok: false, reason: err instanceof SyntaxError ? `Trace 解析失败：${err.message}` : err.message };
  }
}

function collectSources(input: EvidencePackInput): {
  sources: EvidenceSourceTask[];
  counted: TaskRow[];
  firstPass: Set<string>;
  toolUsage: Record<string, number>;
  excluded: EvidencePack['sources']['excluded'];
} {
  const rows = input.db
    .prepare(
      `SELECT taskId, status, createdAt, traceFile, startedAt, endedAt, modelCallCount, attemptCount
       FROM task_record
       WHERE agentId = ? AND agentVersionId = ? AND createdAt >= ? AND createdAt <= ?
       ORDER BY createdAt, rowid`,
    )
    .all(input.agentId, input.versionId, input.window.from, input.window.to) as TaskRow[];

  const sources: EvidenceSourceTask[] = [];
  const firstPass = new Set<string>();
  const counted: TaskRow[] = [];
  const excluded: EvidencePack['sources']['excluded'] = {
    holdoutGenerationId: input.holdoutGenerationId ?? null,
    holdoutTasks: 0,
    experimentDirTraces: 0,
    badTraces: [],
  };
  const toolUsage: Record<string, number> = {};
  for (const row of rows) {
    if (input.excludeTaskIds?.has(row.taskId)) {
      excluded.holdoutTasks += 1;
      continue;
    }
    // 治理性取消不携带质量信号（不进分母）：计入聚合，不读 Trace
    if (row.status === 'cancelled') {
      counted.push(row);
      continue;
    }
    if (!isUnderTracesDir(input.tracesDir, row.traceFile)) {
      excluded.experimentDirTraces += 1;
      continue;
    }
    const inspected = inspectTrace(row, input.readEvents);
    if (!inspected.ok) {
      excluded.badTraces.push({ taskId: row.taskId, reason: inspected.reason });
      continue;
    }
    sources.push({ taskId: row.taskId, status: row.status, createdAt: row.createdAt, traceFile: row.traceFile, eventCount: inspected.events.length });
    // 首次通过 = 成功且 Trace 内无 attempt_failed（与 src/experiment/report.ts 同口径）
    if (row.status === 'succeeded' && !inspected.events.some((e) => (e as { eventType?: unknown }).eventType === 'attempt_failed')) {
      firstPass.add(row.taskId);
    }
    for (const e of inspected.events) {
      const toolId = (e as { eventType?: unknown; toolId?: unknown }).eventType === 'tool_call_executed' ? (e as { toolId?: unknown }).toolId : undefined;
      if (typeof toolId === 'string') toolUsage[toolId] = (toolUsage[toolId] ?? 0) + 1;
    }
    counted.push(row);
  }
  return { sources, counted, firstPass, toolUsage, excluded };
}

function aggregate(db: Database.Database, counted: TaskRow[], firstPass: ReadonlySet<string>, toolUsage: Record<string, number>): EvidenceAggregates {
  const taskIds = counted.map((r) => r.taskId);
  const placeholders = taskIds.map(() => '?').join(', ');
  const failures = (
    taskIds.length > 0
      ? db
          .prepare(
            `SELECT recordId, taskId, failureClass, subClass, reasonCode, message, countedInContractRate, occurredAt
             FROM failure_record WHERE taskId IN (${placeholders}) ORDER BY failureClass, occurredAt, recordId`,
          )
          .all(...taskIds)
      : []
  ) as FailureRow[];
  const contractFailed = new Set(failures.filter((f) => f.countedInContractRate === 1).map((f) => f.taskId)).size;
  const tasks = counted.length;
  const cancelled = counted.filter((r) => r.status === 'cancelled').length;
  const succeeded = counted.filter((r) => r.status === 'succeeded').length;
  const firstPassed = counted.filter((r) => firstPass.has(r.taskId)).length;
  const denominator = tasks - cancelled;
  const histogram: Record<string, number> = {};
  for (const f of failures) histogram[f.failureClass] = (histogram[f.failureClass] ?? 0) + 1;
  const calls = counted.map((r) => r.modelCallCount);
  const latencies = counted
    .filter((r) => r.startedAt !== null && r.endedAt !== null)
    .map((r) => epochMs(r.endedAt as string) - epochMs(r.startedAt as string));
  const callTotal = calls.reduce((a, b) => a + b, 0);
  return {
    tasks,
    cancelled,
    succeeded,
    denominator,
    successRate: ratio(succeeded, denominator),
    firstPassRate: ratio(firstPassed, denominator),
    contractFailures: contractFailed,
    contractPassRate: ratio(denominator - contractFailed, denominator),
    failureClassHistogram: histogram,
    modelCalls: {
      total: callTotal,
      max: calls.length > 0 ? Math.max(...calls) : null,
      mean: calls.length > 0 ? callTotal / calls.length : null,
    },
    latencyMs: latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
    latencyPercentilesMs: latencyPercentilesMs(latencies),
    toolUsageHistogram: toolUsage,
  };
}

function buildCases(failures: FailureRow[], redact: (value: unknown) => unknown): { cases: EvidenceCase[]; redactionFailures: number } {
  const cases: EvidenceCase[] = [];
  let redactionFailures = 0;
  let perClass = 0;
  let currentClass: string | null = null;
  for (const f of failures) {
    if (f.failureClass !== currentClass) {
      currentClass = f.failureClass;
      perClass = 0;
    }
    perClass += 1;
    if (perClass > CASES_PER_CLASS) continue;
    try {
      const free = redact({ subClass: f.subClass, reasonCode: f.reasonCode, message: f.message }) as Pick<EvidenceCase, 'subClass' | 'reasonCode' | 'message'>;
      const message = String(free.message);
      cases.push({
        recordId: f.recordId,
        taskId: f.taskId,
        failureClass: f.failureClass,
        subClass: String(free.subClass),
        reasonCode: free.reasonCode ?? null,
        message: message.slice(0, CASE_MAX_CHARS),
        truncated: message.length > CASE_MAX_CHARS,
        occurredAt: f.occurredAt,
      });
    } catch {
      // 单条脱敏失败不炸整包：丢弃该样例并计数
      redactionFailures += 1;
    }
  }
  return { cases, redactionFailures };
}

interface CapabilityRow {
  capabilityId: string;
  agentId: string;
  kind: string;
  statement: string;
}

/**
 * 其它 Agent（agentId ≠ 被评 Agent）当前 active 的能力 / 限制断言，按 agentId 分组、组内按 capabilityId 排序；
 * 断言先过脱敏再按样例上限截断；单条脱敏失败丢弃该条并计入 redactionFailures（与 cases 同口径）。
 */
function buildPeerCapabilities(
  db: Database.Database,
  agentId: string,
  redact: (value: unknown) => unknown,
): { groups: PeerAgentGroup[]; redactionFailures: number } {
  const rows = db
    .prepare(
      `SELECT capabilityId, agentId, kind, statement FROM capability_registry
       WHERE status = 'active' AND agentId <> ? ORDER BY agentId, capabilityId`,
    )
    .all(agentId) as CapabilityRow[];
  const groups: PeerAgentGroup[] = [];
  let redactionFailures = 0;
  for (const row of rows) {
    try {
      const statement = String((redact({ statement: row.statement }) as { statement: unknown }).statement);
      const group = groups.find((g) => g.agentId === row.agentId);
      const item: PeerCapabilityItem = { capabilityId: row.capabilityId, kind: row.kind, statement: statement.slice(0, CASE_MAX_CHARS), truncated: statement.length > CASE_MAX_CHARS };
      if (group) group.items.push(item);
      else groups.push({ agentId: row.agentId, items: [item] });
    } catch {
      redactionFailures += 1;
    }
  }
  return { groups, redactionFailures };
}

export function buildEvidencePack(input: EvidencePackInput): EvidencePack {
  // 入口即验：窗口须为 RFC 3339 时刻（该格式不含任何路径分隔符，进文件名天然安全）；agentId / versionId 须为单段
  if (!isRfc3339(input.window.from) || !isRfc3339(input.window.to)) {
    throw new EvidencePackError('invalid_window', `证据窗口须为 RFC 3339 时刻：from=${JSON.stringify(input.window.from)}，to=${JSON.stringify(input.window.to)}`);
  }
  assertSafeSegments({ agentId: input.agentId, versionId: input.versionId });
  const redact = input.redact ?? ((value: unknown) => redactValue(value, defaultRedactionPolicy()));
  const { sources, counted, firstPass, toolUsage, excluded } = collectSources(input);
  const taskIds = counted.map((r) => r.taskId);
  const placeholders = taskIds.map(() => '?').join(', ');
  const failures = (
    taskIds.length > 0
      ? input.db
          .prepare(
            `SELECT recordId, taskId, failureClass, subClass, reasonCode, message, countedInContractRate, occurredAt
             FROM failure_record WHERE taskId IN (${placeholders}) ORDER BY failureClass, occurredAt, recordId`,
          )
          .all(...taskIds)
      : []
  ) as FailureRow[];
  const { cases, redactionFailures } = buildCases(failures, redact);
  const peers = buildPeerCapabilities(input.db, input.agentId, redact);
  const pack: Omit<EvidencePack, 'contentHash'> = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    builtAt: input.builtAt ?? new Date().toISOString(),
    agentId: input.agentId,
    versionId: input.versionId,
    window: { from: input.window.from, to: input.window.to },
    sources: { tasks: sources, excluded, redactionFailures: redactionFailures + peers.redactionFailures },
    aggregates: aggregate(input.db, counted, firstPass, toolUsage),
    cases,
    peerCapabilitiesNotice: PEER_CAPABILITIES_NOTICE,
    peerCapabilities: peers.groups,
    forbidden: { holdoutTasksIncluded: false, experimentDirTracesIncluded: false },
  };
  const contentHash = evidenceContentHash(pack);
  return { ...pack, contentHash };
}

/** 内容哈希：覆盖除 contentHash 自身外的全部字段（键排序正则化，与 Spec contentHash 同一算法） */
function evidenceContentHash(pack: Omit<EvidencePack, 'contentHash'>): string {
  return contentHash(pack);
}

export function verifyEvidencePack(pack: EvidencePack): boolean {
  const { contentHash: _declared, ...rest } = pack;
  return typeof pack.contentHash === 'string' && evidenceContentHash(rest) === pack.contentHash;
}

export function evidencePackFileName(agentId: string, versionId: string, windowFrom: string): string {
  return `${agentId}/${versionId}-${windowFrom.replace(/:/g, '-')}.json`;
}

export function evidencePackRelativePath(pack: Pick<EvidencePack, 'agentId' | 'versionId' | 'window'>): string {
  return `${EVIDENCE_PACK_DIR}/${evidencePackFileName(pack.agentId, pack.versionId, pack.window.from)}`;
}

/** 进文件名的 agentId / versionId 必须是单段（不含分隔符与 . / ..），否则文件名可把证据包写出证据根目录 */
function assertSafeSegments(segments: Record<string, unknown>): void {
  const bad = Object.entries(segments).filter(([, value]) => !isSafeSegment(value)).map(([name]) => name);
  if (bad.length > 0) throw new EvidencePackError('path_escape', `以下字段含路径片段，不能进文件名：${bad.join('、')}`);
}

/** 证据包落盘路径：对 path.resolve 的结果做证据根目录围栏（双保险——文件名片段已先行逐段校验） */
export function resolveEvidencePackFile(repoRoot: string, fileName: string): string {
  const evidenceRoot = path.resolve(repoRoot, EVIDENCE_PACK_DIR);
  const file = path.resolve(evidenceRoot, fileName);
  const rel = path.relative(evidenceRoot, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new EvidencePackError('path_escape', `证据包路径越出证据根目录：${file}`);
  }
  return file;
}

export function writeEvidencePack(pack: EvidencePack, repoRoot: string): string {
  assertSafeSegments({ agentId: pack.agentId, versionId: pack.versionId });
  // 写出入口收到的是整包对象（可能不是本构造器的产物）：进文件名的 window.from 须为 RFC 3339 时刻
  if (!isRfc3339(pack.window.from)) {
    throw new EvidencePackError('path_escape', `window.from 须为 RFC 3339 时刻才能进文件名：${JSON.stringify(pack.window.from)}`);
  }
  const file = resolveEvidencePackFile(repoRoot, evidencePackFileName(pack.agentId, pack.versionId, pack.window.from));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
  return file;
}
