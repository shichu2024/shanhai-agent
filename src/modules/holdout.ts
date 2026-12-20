import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex, uuid } from '../hash.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；9-0 报告 §2.1；TASK-462）：留出集封存与校准集。
//   - 留出集一旦被看过就不该再变：代目录独占创建（已存在的代不得覆盖或追加），任务文件的 sha256 写进 manifest，
//     读取时重算比对——封存后被改动的代拒绝使用（tampered）；
//   - 正式代每代 400 题；不足只告警（写进 manifest），演示代（demo）不告警；
//   - 校准集只用于冒烟与空对照（≥ 30 题，不足只告警），不是留出集，不占 K。
export const HOLDOUT_DIR = 'experiments/rsi/holdout';
export const CALIBRATION_FILE = 'experiments/rsi/calibration/tasks.json';
export const FORMAL_GENERATION_SIZE = 400;
export const CALIBRATION_MIN_SIZE = 30;

export interface HoldoutTask {
  taskId: string;
  input: unknown;
}

export interface HoldoutManifest {
  generationId: string;
  taskCount: number;
  /** tasks.json 文件原文的 sha256 */
  tasksSha256: string;
  sealedAt: string;
  sealedBy: string;
  /** 演示代：可少于 400 题、不作缺省留出集 */
  demo: boolean;
  warnings: string[];
}

export interface SealedGeneration {
  manifest: HoldoutManifest;
  tasks: HoldoutTask[];
}

export type HoldoutErrorCode = 'invalid_file' | 'invalid_tasks' | 'invalid_generation' | 'exists' | 'not_found' | 'tampered';

export class HoldoutError extends Error {
  readonly code: HoldoutErrorCode;
  constructor(code: HoldoutErrorCode, message: string) {
    super(message);
    this.name = 'HoldoutError';
    this.code = code;
  }
}

export interface SealInput {
  /** 任务清单文件（JSON 数组，每项 { taskId, input }） */
  from: string;
  by: string;
  /** 代号（缺省自动生成）；须为单段目录名 */
  generation?: string;
  demo?: boolean;
}

/** 代号只允许单段目录名：不含路径分隔符、空白，也不以点开头 */
const GENERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AUTO_ID_WORDS = ['seal', 'wave', 'coral', 'tide', 'pearl', 'reef', 'drift', 'shore'];
const TASKS_SHAPE = '须为非空数组，每项 { taskId, input }，taskId 唯一';

function assertGenerationId(generationId: string): void {
  if (!GENERATION_ID_PATTERN.test(generationId)) {
    throw new HoldoutError('invalid_generation', `留出集代号须为单段目录名（字母、数字、. _ -，且不以点开头），收到 ${generationId}`);
  }
}

/** 读取文件原文；读不到（不存在、无权限等）按调用方给定的错误码拒绝 */
function readText(file: string, code: HoldoutErrorCode, what: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    throw new HoldoutError(code, `${what}读取失败：${file}（${(e as Error).message}）`);
  }
}

function parseJson(raw: string, code: HoldoutErrorCode, what: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (e) {
    throw new HoldoutError(code, `${what}不是合法 JSON：${(e as Error).message}`);
  }
}

function rejectTasks(what: string, reason: string): never {
  throw new HoldoutError('invalid_tasks', `${what}不合规（${reason}）：${TASKS_SHAPE}`);
}

/** 任务清单校验：非空数组、每项为带 input 的对象、taskId 为非空字符串且唯一；返回规整后的 { taskId, input } */
function parseTasks(raw: string, code: HoldoutErrorCode, what: string): HoldoutTask[] {
  const parsed = parseJson(raw, code, what);
  if (!Array.isArray(parsed)) rejectTasks(what, '不是数组');
  if (parsed.length === 0) rejectTasks(what, '任务数为 0');
  const seen = new Set<string>();
  return parsed.map((item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) rejectTasks(what, '存在非对象项');
    const { taskId, input } = item as { taskId?: unknown; input?: unknown };
    if (typeof taskId !== 'string' || taskId === '') rejectTasks(what, '存在 taskId 为空或非字符串的项');
    if (seen.has(taskId)) rejectTasks(what, `taskId 重复：${taskId}`);
    if (!('input' in item)) rejectTasks(what, `任务 ${taskId} 缺少 input`);
    seen.add(taskId);
    return { taskId, input };
  });
}

/** 自动代号：gen-<词>-<8 位十六进制> */
function autoGenerationId(): string {
  const hex = uuid().replace(/-/g, '');
  return `gen-${AUTO_ID_WORDS[Number.parseInt(hex.slice(0, 2), 16) % AUTO_ID_WORDS.length]}-${hex.slice(0, 8)}`;
}

/**
 * 封存一代留出集：校验任务清单 → 建 experiments/rsi/holdout/<generationId>/（已存在即拒绝）→ 写 tasks.json 与 manifest.json。
 * 写入中途失败时撤回整代目录，不留半成品；底层写入错误原样抛出。
 */
export function sealHoldout(repoRoot: string, input: SealInput): SealedGeneration {
  const generation = input.generation ?? autoGenerationId();
  assertGenerationId(generation);
  const demo = input.demo === true;
  const tasks = parseTasks(readText(input.from, 'invalid_file', '任务清单'), 'invalid_file', '任务清单');
  const warnings: string[] = [];
  if (!demo && tasks.length < FORMAL_GENERATION_SIZE) {
    warnings.push(`正式代任务数 ${tasks.length} 少于 ${FORMAL_GENERATION_SIZE}：统计功效按每臂 400 题设计，本代结论可能 underpowered`);
  }
  const tasksText = `${JSON.stringify(tasks, null, 2)}\n`;
  const manifest: HoldoutManifest = {
    generationId: generation,
    taskCount: tasks.length,
    tasksSha256: sha256Hex(tasksText),
    sealedAt: new Date().toISOString(),
    sealedBy: input.by,
    demo,
    warnings,
  };
  const holdoutRoot = path.join(repoRoot, HOLDOUT_DIR);
  const generationDir = path.join(holdoutRoot, generation);
  mkdirSync(holdoutRoot, { recursive: true });
  if (existsSync(generationDir)) {
    throw new HoldoutError('exists', `留出集代 ${generation} 已存在：已封存的代不得覆盖或追加，请换一个 --generation 代号`);
  }
  mkdirSync(generationDir);
  try {
    writeFileSync(path.join(generationDir, 'tasks.json'), tasksText);
    writeFileSync(path.join(generationDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (e) {
    rmSync(generationDir, { recursive: true, force: true });
    throw e;
  }
  return { manifest, tasks };
}

/** 读取已封存的代：代号须为单段；manifest 缺失 → not_found；任务文件缺失或与 manifest 记录的 sha256 对不上 → tampered */
export function readHoldout(repoRoot: string, generationId: string): SealedGeneration {
  assertGenerationId(generationId);
  const generationDir = path.join(repoRoot, HOLDOUT_DIR, generationId);
  const manifest = parseJson(
    readText(path.join(generationDir, 'manifest.json'), 'not_found', `留出集代 ${generationId} 的 manifest`),
    'not_found',
    '留出集 manifest',
  ) as HoldoutManifest;
  const tasksText = readText(path.join(generationDir, 'tasks.json'), 'tampered', `留出集代 ${generationId} 的任务文件`);
  if (manifest.tasksSha256 !== sha256Hex(tasksText)) {
    throw new HoldoutError('tampered', `留出集代 ${generationId} 的任务文件与封存时不符（sha256 对不上）：封存后被改动的代不得使用`);
  }
  return { manifest, tasks: parseTasks(tasksText, 'tampered', '留出集任务文件') };
}

/**
 * 缺省留出集：最新的正式代（按 manifest 的 sealedAt）；没有正式代 → null。
 * 演示代与没有 manifest 的目录不作缺省——演示数据不得悄悄成为准入实验的题源。
 */
export function latestHoldout(repoRoot: string): string | null {
  const holdoutRoot = path.join(repoRoot, HOLDOUT_DIR);
  let names: string[];
  try {
    names = readdirSync(holdoutRoot);
  } catch (e) {
    return null;
  }
  const manifests = names
    .filter((name) => existsSync(path.join(holdoutRoot, name, 'manifest.json')))
    .map((name) => readHoldout(repoRoot, name).manifest)
    .filter((manifest) => !manifest.demo);
  let latest: HoldoutManifest | null = null;
  for (const manifest of manifests) {
    if (latest === null || Date.parse(manifest.sealedAt) >= Date.parse(latest.sealedAt)) latest = manifest;
  }
  return latest === null ? null : latest.generationId;
}

/** 校准集（冒烟与空对照用）：文件不存在 → not_found；任务数不足 30 只告警 */
export function readCalibration(repoRoot: string): { tasks: HoldoutTask[]; warnings: string[] } {
  const tasks = parseTasks(readText(path.join(repoRoot, CALIBRATION_FILE), 'not_found', '校准集'), 'not_found', '校准集');
  const warnings: string[] = [];
  if (tasks.length < CALIBRATION_MIN_SIZE) {
    warnings.push(`校准集任务数 ${tasks.length} 少于 ${CALIBRATION_MIN_SIZE}`);
  }
  return { tasks, warnings };
}
