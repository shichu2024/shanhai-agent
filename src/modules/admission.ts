// 第九阶段批次 9-1a（设计 V0.3 §13.4 闸 2；TASK-459）：实验准入判据的纯计算实现。
// 与 docs/phase9/probes/lib/admission.mjs（9-0 评估定稿探针）同式，tests 逐位对照；全部输入为合成计数，不接真实模型。
//   - Δ = 提案臂通过率 − 基线臂通过率，区间用 Newcombe 方法 10（两臂 Wilson 得分区间合成，未配对）；
//   - z 取 Bonferroni 修正值 qnorm(1 − α / (2·kMax))，kMax 在实验开始前固定（缺省 3）；
//   - 裁决是唯一状态机、六个终结出口，首个命中者生效：
//       1. 预算或时间耗尽            → inconclusive:budget_exhausted（一律记，不看区间宽窄）
//                                    （某臂零样本也走此出口：区间为空，z 照记）
//       2. 下界 > 0 且守卫全过        → upheld（契约跌幅 ≤ 5pp 且 平均模型调用数 ≤ 上限）
//       3. 上界 < 0                  → refuted
//       4. 下界 > 0（守卫未过）       → inconclusive:guard
//       5. 区间整体落在 (−10pp, +10pp) → inconclusive:equivalent
//       6. 其余                      → inconclusive:underpowered
//   - 边界比较一律走显式容差（exceeds），不直接比较浮点数（如 0.58 − 0.53 = 0.050000000000000044）。

export const ADMISSION_VERDICTS = [
  'upheld',
  'refuted',
  'inconclusive:guard',
  'inconclusive:equivalent',
  'inconclusive:underpowered',
  'inconclusive:budget_exhausted',
] as const;

export type AdmissionVerdict = (typeof ADMISSION_VERDICTS)[number];

/** 双侧显著性水平 */
export const ADMISSION_ALPHA = 0.05;
/** 等效界：区间整体落在 (−δ, +δ) 内判 equivalent */
export const EQUIVALENCE_DELTA = 0.1;
/** 契约守卫：提案臂契约通过率相对基线臂的容许跌幅 */
export const CONTRACT_DROP_TOLERANCE = 0.05;
/** 每个留出集代内累计检验次数上限（实验开始前固定） */
export const DEFAULT_K_MAX = 3;
/** 平均模型调用数缺省上限 = 本系数 × 基线臂平均调用数 */
export const MEAN_CALLS_FACTOR = 2;
/** 边界比较容差：只吸收双精度舍入，不改变任何真实计数的结论 */
export const BOUNDARY_TOLERANCE = 1e-12;

/** a 是否严格大于 b（差值须超出容差） */
export function exceeds(a: number, b: number): boolean {
  return a - b > BOUNDARY_TOLERANCE;
}

/**
 * 标准正态分位数（Acklam 逼近）。
 * 1.15e-9 是 Acklam 逼近常见的相对误差量级，不是本实现的绝对误差保证：与高精度参照相比，
 * qnorm(0.975) 的绝对差实测约 1.6e-9。本实现与 docs/phase9/probes/lib/admission.mjs 逐位一致，不加精炼步骤。
 */
export function qnorm(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error(`qnorm: p 须在 (0,1)，收到 ${p}`);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  let q: number;
  let r: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - plow) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Bonferroni 修正后的双侧 z 值（kMax 次检验、族错误率 α） */
export function zForKMax(kMax: number): number {
  if (!Number.isInteger(kMax) || kMax < 1) throw new Error(`zForKMax: kMax 须为正整数，收到 ${kMax}`);
  return qnorm(1 - ADMISSION_ALPHA / (2 * kMax));
}

/** Wilson 得分区间（n ≥ 1；端点钳位到 [0, 1]） */
export function wilsonInterval(successes: number, n: number, z: number): [number, number] {
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** Δ = p_proposed − p_baseline 的 Newcombe 方法 10 区间（未配对、无连续性校正） */
export function newcombeDiffInterval(sB: number, nB: number, sP: number, nP: number, z: number): [number, number] {
  const pP = sP / nP;
  const pB = sB / nB;
  const [lP, uP] = wilsonInterval(sP, nP, z);
  const [lB, uB] = wilsonInterval(sB, nB, z);
  const delta = pP - pB;
  return [
    delta - Math.sqrt((pP - lP) ** 2 + (uB - pB) ** 2),
    delta + Math.sqrt((uP - pP) ** 2 + (pB - lB) ** 2),
  ];
}

export interface AdmissionInput {
  /** 基线臂通过数 / 任务数 */
  /** 任务数；仅当 exhausted 为真时允许 0（预算闸门致该臂一个任务都没发射） */
  sB: number;
  nB: number;
  /** 提案臂通过数 / 任务数 */
  sP: number;
  nP: number;
  /** 两臂契约通过率（0–1）；零样本臂算不出，须为 null（不填 0 或假值） */
  contractB: number | null;
  contractP: number | null;
  /** 两臂平均模型调用数；零样本臂须为 null */
  meanCallsB: number | null;
  meanCallsP: number | null;
  /** 本代累计检验次数上限（实验开始前固定；缺省 DEFAULT_K_MAX） */
  kMax?: number;
  /** 预算或时间耗尽（计划 N 未跑完）；缺省 false */
  exhausted?: boolean;
  /** 平均模型调用数上限的显式覆盖；缺省 MEAN_CALLS_FACTOR × meanCallsB */
  maxMeanCalls?: number;
}

export interface AdmissionResult {
  verdict: AdmissionVerdict;
  /** Newcombe 区间；任一臂零样本时为空 */
  lo: number | null;
  hi: number | null;
  z: number;
}

function assertCount(value: number, name: string, min: number): void {
  if (!Number.isInteger(value) || value < min) throw new Error(`admission: ${name} 须为不小于 ${min} 的整数，收到 ${value}`);
}

/** 比率类入参（契约通过率等）：必须是 [0, 1] 内的有限数 */
function assertRate(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`admission: ${name} 须为 [0, 1] 内的有限数，收到 ${value}`);
}

function isNonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** 非负有限数（平均调用数等）。exceeds 遇 NaN 恒为 false，不校验会让守卫被静默视为通过 */
function assertNonNegative(value: number, name: string): void {
  if (!isNonNegativeFinite(value)) throw new Error(`admission: ${name} 须为非负有限数，收到 ${value}`);
}

/**
 * 守卫入参（契约通过率、平均调用数）：零样本臂只接受 null（不填 0 或假值，不伪造样本）；
 * 有样本的臂照常校验。返回通过校验的数值。
 */
function guardOf(n: number, value: number | null, name: string, assert: (v: number, name: string) => void): number | null {
  if (n === 0) {
    if (value !== null) throw new Error(`admission: ${name} 在 n = 0 时须为 null（零样本臂算不出该量），收到 ${value}`);
    return null;
  }
  assert(value as number, name);
  return value;
}

/**
 * 准入裁决：先做全部入参合法性检查，再按六出口状态机取首个命中者。
 * 仅当 exhausted 为真时允许某臂 n = 0：此时直接返回预算耗尽出口，区间为空（lo / hi 为 null），z 照记（只依赖 kMax）。
 */
export function decideAdmission(input: AdmissionInput): AdmissionResult {
  const { sB, nB, sP, nP } = input;
  const minN = input.exhausted ? 0 : 1;
  assertCount(nB, 'nB', minN);
  assertCount(nP, 'nP', minN);
  assertCount(sB, 'sB', 0);
  assertCount(sP, 'sP', 0);
  if (sB > nB) throw new Error(`admission: sB 不得超过 nB（${sB} > ${nB}）`);
  if (sP > nP) throw new Error(`admission: sP 不得超过 nP（${sP} > ${nP}）`);
  guardOf(nB, input.contractB, 'contractB', assertRate);
  guardOf(nP, input.contractP, 'contractP', assertRate);
  guardOf(nB, input.meanCallsB, 'meanCallsB', assertNonNegative);
  guardOf(nP, input.meanCallsP, 'meanCallsP', assertNonNegative);
  if (input.maxMeanCalls !== undefined) assertNonNegative(input.maxMeanCalls, 'maxMeanCalls');
  const kMax = input.kMax ?? DEFAULT_K_MAX;
  const z = zForKMax(kMax);
  if (nB === 0 || nP === 0) return { verdict: 'inconclusive:budget_exhausted', lo: null, hi: null, z };
  // 两臂都有样本：上面的守卫校验已保证四个守卫值非空
  const [lo, hi] = newcombeDiffInterval(sB, nB, sP, nP, z);
  const contractDrop = input.contractB! - input.contractP!;
  const meanCallsCap = input.maxMeanCalls ?? MEAN_CALLS_FACTOR * input.meanCallsB!;
  let verdict: AdmissionVerdict;
  if (input.exhausted) {
    verdict = 'inconclusive:budget_exhausted';
  } else if (exceeds(lo, 0) && !exceeds(contractDrop, CONTRACT_DROP_TOLERANCE) && !exceeds(input.meanCallsP!, meanCallsCap)) {
    verdict = 'upheld';
  } else if (exceeds(0, hi)) {
    verdict = 'refuted';
  } else if (exceeds(lo, 0)) {
    verdict = 'inconclusive:guard';
  } else {
    verdict = !exceeds(-EQUIVALENCE_DELTA, lo) && !exceeds(hi, EQUIVALENCE_DELTA) ? 'inconclusive:equivalent' : 'inconclusive:underpowered';
  }
  return { verdict, lo, hi, z };
}

export type AdmissionSlot = { ok: true; z: number } | { ok: false; reason: 'k_exhausted' };

/**
 * K 计数闸门：本留出集代已占用 kUsed 个名额，kUsed < kMax 才允许开跑。
 * kUsed 的权威来源是 experiment_run 表（见 experimentRun.startExperimentRun），本函数只做比较。
 */
export function admissionSlot(input: { kUsed: number; kMax?: number }): AdmissionSlot {
  const kMax = input.kMax ?? DEFAULT_K_MAX;
  const z = zForKMax(kMax);
  if (!Number.isInteger(input.kUsed) || input.kUsed < 0) throw new Error(`admissionSlot: kUsed 须为非负整数，收到 ${input.kUsed}`);
  if (input.kUsed >= kMax) return { ok: false, reason: 'k_exhausted' };
  return { ok: true, z };
}

/** 模型调用预算硬上限 = 每臂任务数 ×（基线臂单任务调用上限 + 提案臂单任务调用上限） */
export function modelCallBudget(nPerArm: number, callsCapB: number, callsCapP: number): number {
  if (!Number.isInteger(nPerArm) || nPerArm < 1) throw new Error(`modelCallBudget: nPerArm 须为正整数，收到 ${nPerArm}`);
  if (!isNonNegativeFinite(callsCapB)) throw new Error(`modelCallBudget: callsCapB 须为非负有限数，收到 ${callsCapB}`);
  if (!isNonNegativeFinite(callsCapP)) throw new Error(`modelCallBudget: callsCapP 须为非负有限数，收到 ${callsCapP}`);
  return nPerArm * (callsCapB + callsCapP);
}
