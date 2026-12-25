// docs/phase9/probes/lib/admission.mjs 的类型声明（TASK-493）。只写类型，行为以 .mjs 源码为准。
// 它是第九阶段 9-0 评估探针的纯计算库，不是现行实现；现行实现在 src/modules/admission.ts，
// tests/wp9-1a-admission.test.ts 把两者逐位对照。可选参数的缺省值写在各自的说明里，取值见 .mjs 源码。

/** 两臂的计数，decide 与 draftDecide 的输入。带缺省值的字段不传或为 null 时，按说明里的缺省值计算（源码用 ?? 取值）。 */
export interface ProbeObservation {
  /** 提案臂（P）的成功数、任务数 */
  sP: number;
  nP: number;
  /** 基线臂（B）的成功数、任务数 */
  sB: number;
  nB: number;
  /** 基线臂、提案臂的契约通过率；缺省都按 1 计 */
  contractB?: number | null;
  contractP?: number | null;
  /** 提案臂的平均模型调用数；缺省按 0 计 */
  meanCallsP?: number | null;
  /** 调用或时间预算耗尽（计划的任务数没有跑完）；缺省为否 */
  exhausted?: boolean;
}

/** 三值裁决的阈值。不传或为 null 的字段按缺省值计。 */
export interface DecideOptions {
  /** z 值，缺省 1.96 */
  z?: number | null;
  /** 等效界，缺省 0.1 */
  deltaEq?: number | null;
  /** 契约跌幅上限，缺省 0.05 */
  maxContractDrop?: number | null;
  /** 平均模型调用数上限，缺省不限 */
  maxMeanCalls?: number | null;
}

/** 三值裁决的六个出口。四个 inconclusive 子标签都是终结态。 */
export type ProbeVerdict =
  | 'upheld'
  | 'refuted'
  | 'inconclusive:guard'
  | 'inconclusive:equivalent'
  | 'inconclusive:underpowered'
  | 'inconclusive:budget_exhausted';

/** 三值裁决的结果。lo、hi 是两臂比例之差（提案臂减基线臂）的区间上下界，drop 是契约跌幅（基线臂减提案臂）。 */
export interface DecideResult {
  verdict: ProbeVerdict;
  lo: number;
  hi: number;
  drop: number;
}

/** 草案二值判据的结果。lo 是提案臂 Wilson 区间的下界，pB 是基线臂的点估计。 */
export interface DraftDecideResult {
  verdict: 'upheld' | 'refuted';
  lo: number;
  pB: number;
}

/** 标准正态分位数（Acklam 逼近）。p 不在 (0, 1) 开区间内时抛错。 */
export function qnorm(p: number): number;

/** Wilson 得分区间。n 不大于 0 时返回 [NaN, NaN]。z 缺省 1.96。 */
export function wilsonCi(successes: number, n: number, z?: number): [number, number];

/** 两比例之差（提案臂减基线臂）的 Newcombe 方法 10 区间。z 缺省 1.96。 */
export function newcombeDiffCi(s1: number, n1: number, s0: number, n0: number, z?: number): [number, number];

/** 三值裁决：评估结论，不是现行实现。opts 缺省为空对象。 */
export function decide(obs: ProbeObservation, opts?: DecideOptions): DecideResult;

/** 草案二值判据：提案臂 Wilson 下界高于基线臂点估计，且两臂任务数都不少于 sampleMin 时为 upheld，否则为 refuted。sampleMin 缺省 20。 */
export function draftDecide(obs: ProbeObservation, sampleMin?: number): DraftDecideResult;

/** 两独立比例检验的每臂样本量（正态近似，未配对，双侧）。alpha 缺省 0.05，power 缺省 0.8。 */
export function sampleSizeTwoProp(p0: number, delta: number, alpha?: number, power?: number): number;

/** 使差值的 95% 区间半宽不超过 halfWidth 所需的每臂任务数。alpha 缺省 0.05。 */
export function resolutionN(halfWidth: number, alpha?: number): number;

/** 确定性伪随机（mulberry32）。返回一个产生 [0, 1) 内随机数的函数，同一种子产生同一串数。 */
export function mulberry32(seed: number): () => number;

/** n 次独立伯努利试验的成功次数：每次调用 rand()，返回值小于 p 记为成功。 */
export function binomial(n: number, p: number, rand: () => number): number;
