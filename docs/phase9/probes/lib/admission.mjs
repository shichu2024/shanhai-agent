// 9-0 探针公共库：准入判据的纯计算实现（零依赖；不 import 任何 src/ 模块）。
// 用途：为评估报告「必答四问」提供可重复的数值依据。全部为合成数据/解析计算，
// 不是真实模型测量——真实模型的效应量与单次调用时延见报告「未验证项」。
//
// 与现行实现的对应关系：
//   - wilsonCi 与 src/experiment/report.ts:31-38 的 wilsonCi 同式（本库自检：9/10 → [59.6%, 98.2%]）。
//   - 现行晋升判据常量 PROMOTE_SAMPLE_MIN=20 / PROMOTE_DROP_TOLERANCE=0.05 见 src/modules/report.ts:107-108。

/**
 * 标准正态分位数（Acklam 逼近）。
 * 1.15e-9 是 Acklam 逼近常见的相对误差量级，不是本实现的绝对误差保证：与高精度参照相比，
 * qnorm(0.975) 的绝对差实测约 1.6e-9。与 src/modules/admission.ts 逐位一致，不加精炼步骤。
 */
export function qnorm(p) {
  if (p <= 0 || p >= 1) throw new Error(`qnorm: p 须在 (0,1)，收到 ${p}`);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  let q, r;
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

/** Wilson 得分区间（与 src/experiment/report.ts:31-38 同式） */
export function wilsonCi(successes, n, z = 1.96) {
  if (n <= 0) return [NaN, NaN];
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/**
 * 两比例之差 Δ = p1 − p0 的 Newcombe 方法 10（混合得分区间，无连续性校正）。
 * 与 report.ts 现有 Wilson 同属得分区间族，口径一致；未配对（两臂任务级结果视为独立）。
 */
export function newcombeDiffCi(s1, n1, s0, n0, z = 1.96) {
  const p1 = s1 / n1;
  const p0 = s0 / n0;
  const [l1, u1] = wilsonCi(s1, n1, z);
  const [l2, u2] = wilsonCi(s0, n0, z);
  const delta = p1 - p0;
  return [delta - Math.sqrt((p1 - l1) ** 2 + (u2 - p0) ** 2), delta + Math.sqrt((u1 - p1) ** 2 + (p0 - l2) ** 2)];
}

/**
 * 三值裁决（评估结论，非现行实现）——唯一状态机，六个出口：
 *   upheld                        : CI_low(Δ) > 0 ∧ 契约跌幅 ≤ maxContractDrop ∧ 平均模型调用数 ≤ maxMeanCalls
 *   refuted                       : CI_high(Δ) < 0
 *   inconclusive:guard            : CI_low(Δ) > 0 但守卫未过（契约跌幅或调用数超限）
 *   inconclusive:equivalent       : 其余，且 CI 整体落在 (−deltaEq, +deltaEq) 内
 *   inconclusive:underpowered     : 其余（区间仍跨 0 与等效界）——终结，不复测
 *   inconclusive:budget_exhausted : obs.exhausted（调用 / 时间预算耗尽，计划 N 未跑完）——不出结论、不复测
 * 所有 inconclusive 子标签均为终结态；z 取 Bonferroni 修正值时由调用方传入（K=3 → qnorm(1 − 0.05/6)）。
 */
export function decide(obs, opts = {}) {
  const z = opts.z ?? 1.96;
  const deltaEq = opts.deltaEq ?? 0.1;
  const maxContractDrop = opts.maxContractDrop ?? 0.05;
  const [lo, hi] = newcombeDiffCi(obs.sP, obs.nP, obs.sB, obs.nB, z);
  const drop = (obs.contractB ?? 1) - (obs.contractP ?? 1);
  const meanCalls = obs.meanCallsP ?? 0;
  let verdict;
  if (obs.exhausted) verdict = 'inconclusive:budget_exhausted';
  else if (lo > 0 && drop <= maxContractDrop && meanCalls <= (opts.maxMeanCalls ?? Infinity)) verdict = 'upheld';
  else if (hi < 0) verdict = 'refuted';
  else if (lo > 0) verdict = 'inconclusive:guard';
  else verdict = lo > -deltaEq && hi < deltaEq ? 'inconclusive:equivalent' : 'inconclusive:underpowered';
  return { verdict, lo, hi, drop };
}

/** 现行（草案）二值判据：提案 Wilson 下界 > 基线点估计 ∧ N ≥ 20 → upheld，否则 refuted */
export function draftDecide(obs, sampleMin = 20) {
  const [lo] = wilsonCi(obs.sP, obs.nP, 1.96);
  const pB = obs.sB / obs.nB;
  return { verdict: lo > pB && obs.nP >= sampleMin && obs.nB >= sampleMin ? 'upheld' : 'refuted', lo, pB };
}

/** 两独立比例检验的每臂样本量（正态近似，未配对，双侧 alpha） */
export function sampleSizeTwoProp(p0, delta, alpha = 0.05, power = 0.8) {
  const p1 = p0 + delta;
  const pbar = (p0 + p1) / 2;
  const za = qnorm(1 - alpha / 2);
  const zb = qnorm(power);
  const n = ((za * Math.sqrt(2 * pbar * (1 - pbar)) + zb * Math.sqrt(p0 * (1 - p0) + p1 * (1 - p1))) ** 2) / delta ** 2;
  return Math.ceil(n);
}

/** 使 Δ 的 95% 区间半宽 ≤ halfWidth 所需每臂任务数（Newcombe 半宽的正态近似上界，p 取 0.5 最保守） */
export function resolutionN(halfWidth, alpha = 0.05) {
  const za = qnorm(1 - alpha / 2);
  return Math.ceil((2 * za * za * 0.25) / halfWidth ** 2);
}

/** 确定性伪随机：mulberry32 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function binomial(n, p, rand) {
  let s = 0;
  for (let i = 0; i < n; i++) if (rand() < p) s++;
  return s;
}
