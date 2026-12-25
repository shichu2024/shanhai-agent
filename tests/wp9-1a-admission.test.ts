import { describe, it, expect } from 'vitest';
import * as probe from '../docs/phase9/probes/lib/admission.mjs';
import {
  ADMISSION_VERDICTS,
  ADMISSION_ALPHA,
  BOUNDARY_TOLERANCE,
  CONTRACT_DROP_TOLERANCE,
  DEFAULT_K_MAX,
  EQUIVALENCE_DELTA,
  MEAN_CALLS_FACTOR,
  admissionSlot,
  decideAdmission,
  exceeds,
  modelCallBudget,
  newcombeDiffInterval,
  qnorm,
  wilsonInterval,
  zForKMax,
  type AdmissionInput,
} from '../src/modules/admission.js';

// 第九阶段批次 9-1a（TASK-459）：实验准入判据纯函数——与 docs/phase9/probes/lib/admission.mjs（9-0 定稿探针）对照。
// 六个终结出口、Newcombe 区间、Bonferroni z；全部为合成计数，不接真实模型。

const N = 400;
const Z3 = 2.3939798012415405; // qnorm(1 − 0.05/6)
const Z1 = 1.959963986120195; // qnorm(1 − 0.05/2)

function obs(overrides: Partial<AdmissionInput> = {}): AdmissionInput {
  return {
    sB: 320, nB: N, sP: 320, nP: N,
    contractB: 1, contractP: 1,
    meanCallsB: 2, meanCallsP: 2,
    kMax: DEFAULT_K_MAX,
    ...overrides,
  };
}

describe('WP9-1A 常量与标准正态分位数', () => {
  it('六个终结标签单一来源、顺序即状态机判定顺序之外的无序集合', () => {
    expect([...ADMISSION_VERDICTS]).toEqual(['upheld', 'refuted', 'inconclusive:guard', 'inconclusive:equivalent', 'inconclusive:underpowered', 'inconclusive:budget_exhausted']);
  });

  it('9-0 定稿口径常量：α=0.05、等效界 10pp、契约跌幅 5pp、K_max=3、平均调用上限系数 2', () => {
    expect(ADMISSION_ALPHA).toBe(0.05);
    expect(EQUIVALENCE_DELTA).toBe(0.1);
    expect(CONTRACT_DROP_TOLERANCE).toBe(0.05);
    expect(DEFAULT_K_MAX).toBe(3);
    expect(MEAN_CALLS_FACTOR).toBe(2);
  });

  it('qnorm 与探针逐位一致（Acklam 逼近）', () => {
    for (const p of [0.5, 0.8, 0.975, 1 - 0.05 / 6, 1 - 0.05 / 2, 0.001, 0.9999]) {
      expect(qnorm(p)).toBe(probe.qnorm(p));
    }
    expect(qnorm(1 - 0.05 / 6)).toBe(Z3);
  });

  it('qnorm 拒绝闭区间端点与越界输入', () => {
    for (const p of [0, 1, -0.1, 1.5, Number.NaN]) expect(() => qnorm(p)).toThrow(/qnorm/);
  });

  it('zForKMax：Bonferroni 双侧 z 随 kMax 增大；拒绝非正整数 kMax', () => {
    expect(zForKMax(1)).toBe(Z1);
    expect(zForKMax(3)).toBe(Z3);
    expect(zForKMax(5)).toBeGreaterThan(Z3);
    for (const k of [0, -1, 1.5, Number.NaN]) expect(() => zForKMax(k)).toThrow(/kMax/);
  });
});

describe('WP9-1A Wilson / Newcombe 区间与探针逐位一致', () => {
  it('Wilson 得分区间：9/10 → [59.6%, 98.2%]', () => {
    const [lo, hi] = wilsonInterval(9, 10, 1.96);
    expect(lo).toBeCloseTo(0.5959, 3);
    expect(hi).toBeCloseTo(0.9821, 3);
    expect(wilsonInterval(9, 10, 1.96)).toEqual(probe.wilsonCi(9, 10, 1.96));
  });

  it('Newcombe 已知值：340/400 对 300/400（z3）与 56/70 对 48/80（z=1.96）', () => {
    expect(newcombeDiffInterval(300, 400, 340, 400, Z3)).toEqual([0.032313408139757624, 0.1668222774124571]);
    expect(newcombeDiffInterval(48, 80, 56, 70, 1.959963984540054)).toEqual([0.05243147240236498, 0.333872654036906]);
  });

  it('随机合成计数下与探针 newcombeDiffCi 逐位一致', () => {
    let seed = 20261220;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let i = 0; i < 50; i++) {
      const nB = 20 + Math.floor(rand() * 400);
      const nP = 20 + Math.floor(rand() * 400);
      const sB = Math.floor(rand() * (nB + 1));
      const sP = Math.floor(rand() * (nP + 1));
      const z = rand() > 0.5 ? Z3 : Z1;
      expect(newcombeDiffInterval(sB, nB, sP, nP, z)).toEqual(probe.newcombeDiffCi(sP, nP, sB, nB, z));
    }
  });
});

describe('WP9-1A 六标签对照用例（N=400/臂，kMax=3）', () => {
  const cases: Array<[string, Partial<AdmissionInput>, string]> = [
    ['基线对基线 → equivalent', { sB: 320, sP: 320 }, 'inconclusive:equivalent'],
    ['基线对自身±1 → equivalent', { sB: 320, sP: 321 }, 'inconclusive:equivalent'],
    ['明显更差 → refuted', { sB: 320, sP: 280 }, 'refuted'],
    ['明显更好 → upheld', { sB: 320, sP: 360 }, 'upheld'],
    ['提升但契约跌幅超 5pp → guard（契约）', { sB: 320, sP: 360, contractB: 1, contractP: 0.94 }, 'inconclusive:guard'],
    ['提升但平均调用数超上限 → guard（调用数）', { sB: 320, sP: 360, meanCallsB: 2, meanCallsP: 4.5 }, 'inconclusive:guard'],
    ['小样本同比例 → underpowered', { nB: 20, nP: 20, sB: 16, sP: 16 }, 'inconclusive:underpowered'],
    ['预算耗尽 → budget_exhausted', { sB: 320, sP: 360, exhausted: true }, 'inconclusive:budget_exhausted'],
  ];
  for (const [name, overrides, verdict] of cases) {
    it(name, () => {
      const r = decideAdmission(obs(overrides));
      expect(r.verdict).toBe(verdict);
      const input = obs(overrides);
      if (input.meanCallsB === null) throw new Error('meanCallsB 不应为 null');
      expect(probe.decide({ ...input }, { z: Z3, maxMeanCalls: MEAN_CALLS_FACTOR * input.meanCallsB }).verdict).toBe(verdict);
    });
  }

  it('六个标签各至少一例', () => {
    const seen = new Set(cases.map(([, o]) => decideAdmission(obs(o)).verdict));
    expect([...seen].sort()).toEqual([...ADMISSION_VERDICTS].sort());
  });

  it('输出形态 {verdict, lo, hi, z}', () => {
    const r = decideAdmission(obs({ sB: 320, sP: 360 }));
    expect(Object.keys(r).sort()).toEqual(['hi', 'lo', 'verdict', 'z']);
    expect(r.z).toBe(Z3);
  });

  it('upheld / refuted / equivalent 的 lo、hi 与探针逐位一致', () => {
    for (const o of [{ sB: 320, sP: 360 }, { sB: 320, sP: 280 }, { sB: 320, sP: 320 }]) {
      const r = decideAdmission(obs(o));
      const p = probe.decide({ ...obs(o) }, { z: Z3 });
      expect([r.lo, r.hi]).toEqual([p.lo, p.hi]);
    }
  });

  it('equivalent 的已知区间：320/320 → [−0.06776, +0.06776]', () => {
    const r = decideAdmission(obs());
    expect(r.lo).toBe(-0.06776413325294743);
    expect(r.hi).toBe(0.06776413325294743);
  });
});

describe('WP9-1A 状态机次序与守卫', () => {
  it('预算耗尽优先于一切（区间再窄、本应 upheld 也记 budget_exhausted）', () => {
    const r = decideAdmission(obs({ sB: 320, sP: 360, exhausted: true }));
    expect(r.verdict).toBe('inconclusive:budget_exhausted');
    expect(r.lo).toBeCloseTo(0.039713, 5);
    expect(r.hi).toBeCloseTo(0.16023, 5);
  });

  it('exhausted 缺省为 false', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 360 })).verdict).toBe('upheld');
  });

  it('refuted 不看守卫（上界 < 0 即 refuted，即使守卫本会通过）', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 280, contractP: 0.5 })).verdict).toBe('refuted');
  });

  it('守卫与调用数同时未过 → 仍是 guard（守卫标签不细分）', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 360, contractP: 0.9, meanCallsP: 9 })).verdict).toBe('inconclusive:guard');
  });

  it('区间跨 0 且不落在等效界内 → underpowered；区间上端恰触等效界也不算 equivalent', () => {
    expect(decideAdmission(obs({ nB: 100, nP: 100, sB: 80, sP: 80 })).verdict).toBe('inconclusive:underpowered');
    // 350/370：lo = −0.0011（跨 0）且 hi = 0.1019（出等效界）
    expect(decideAdmission(obs({ sB: 350, sP: 370 })).verdict).toBe('inconclusive:underpowered');
  });
});

describe('WP9-1A Bonferroni：kMax 改变 z 并翻转边界用例结论', () => {
  it('350/370：kMax=1 下界 > 0 → upheld；kMax=3 下界 < 0 → underpowered', () => {
    expect(decideAdmission(obs({ sB: 350, sP: 370, kMax: 1 })).verdict).toBe('upheld');
    expect(decideAdmission(obs({ sB: 350, sP: 370, kMax: 3 })).verdict).toBe('inconclusive:underpowered');
    expect(decideAdmission(obs({ sB: 350, sP: 370, kMax: 1 })).lo).toBeCloseTo(0.00832, 5);
    expect(decideAdmission(obs({ sB: 350, sP: 370, kMax: 3 })).lo).toBeCloseTo(-0.001143, 5);
  });

  it('镜像 370/350：kMax=1 → refuted；kMax=3 → underpowered', () => {
    expect(decideAdmission(obs({ sB: 370, sP: 350, kMax: 1 })).verdict).toBe('refuted');
    expect(decideAdmission(obs({ sB: 370, sP: 350, kMax: 3 })).verdict).toBe('inconclusive:underpowered');
  });

  it('kMax 缺省为 3（z = 2.394）', () => {
    const { kMax: _omit, ...rest } = obs({ sB: 350, sP: 370 });
    expect(decideAdmission(rest).z).toBe(Z3);
  });
});

describe('WP9-1A 边界：契约跌幅 5pp 与区间端点恰为 0（显式容差，不直接比较浮点）', () => {
  it('契约跌幅恰为 5pp → 通过守卫（upheld）', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 360, contractB: 1, contractP: 0.95 })).verdict).toBe('upheld');
    // 浮点陷阱：0.58 − 0.53 = 0.050000000000000044
    expect(decideAdmission(obs({ sB: 320, sP: 360, contractB: 0.58, contractP: 0.53 })).verdict).toBe('upheld');
  });

  it('契约跌幅超过 5pp → guard', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 360, contractB: 1, contractP: 0.949 })).verdict).toBe('inconclusive:guard');
  });

  it('容差内视为相等：BOUNDARY_TOLERANCE 小于 1e-9 且大于双精度舍入误差', () => {
    expect(BOUNDARY_TOLERANCE).toBeLessThan(1e-9);
    expect(BOUNDARY_TOLERANCE).toBeGreaterThan(1e-14);
  });

  it('区间端点与 0 / 等效界的比较走显式容差（exceeds = a 大于 b 且超出容差）', () => {
    expect(exceeds(0, 0)).toBe(false);
    expect(exceeds(BOUNDARY_TOLERANCE / 2, 0)).toBe(false);
    expect(exceeds(BOUNDARY_TOLERANCE * 2, 0)).toBe(true);
    expect(exceeds(-BOUNDARY_TOLERANCE / 2, 0)).toBe(false);
    expect(exceeds(EQUIVALENCE_DELTA + 1e-13, EQUIVALENCE_DELTA)).toBe(false);
    expect(exceeds(EQUIVALENCE_DELTA + 1e-9, EQUIVALENCE_DELTA)).toBe(true);
  });

  it('真实计数落不到恰为 0 / ±10pp 的端点（容差不改变任何合成计数的结论）', () => {
    // n ≤ 120 全量搜索（归档 find-zero.mjs）：端点距 0 / ±0.1 最近 1.4e-8，远大于容差——
    // 容差只吸收守卫比较中的双精度舍入，端点判定与探针的严格比较结论一致。
    for (const o of [
      { sB: 320, sP: 320 }, { sB: 320, sP: 360 }, { sB: 320, sP: 280 }, { nB: 20, nP: 20, sB: 16, sP: 16 },
      { sB: 350, sP: 370 }, { sB: 370, sP: 350 }, { nB: 1, nP: 1, sB: 1, sP: 0 }, { nB: 1, nP: 1, sB: 0, sP: 1 },
    ]) {
      for (const kMax of [1, 3]) {
        expect(decideAdmission(obs({ ...o, kMax })).verdict).toBe(probe.decide({ ...obs({ ...o, kMax }) }, { z: zForKMax(kMax), maxMeanCalls: 4 }).verdict);
      }
    }
  });

  it('等效界：区间须严格落在 (−10pp, +10pp) 内才算 equivalent', () => {
    expect(decideAdmission(obs({ nB: 50, nP: 50, sB: 40, sP: 40 })).verdict).toBe('inconclusive:underpowered'); // ±0.19
    expect(decideAdmission(obs({ nB: 100, nP: 100, sB: 80, sP: 80 })).verdict).toBe('inconclusive:underpowered'); // ±0.136
    expect(decideAdmission(obs({ nB: 300, nP: 300, sB: 240, sP: 240 })).verdict).toBe('inconclusive:equivalent'); // ±0.079
  });
});

describe('WP9-1A 平均模型调用数上限', () => {
  it('缺省上限 = 2 × 基线臂平均调用数；恰等于上限通过', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 360, meanCallsB: 2, meanCallsP: 4 })).verdict).toBe('upheld');
    expect(decideAdmission(obs({ sB: 320, sP: 360, meanCallsB: 2, meanCallsP: 4.5 })).verdict).toBe('inconclusive:guard');
  });

  it('显式 maxMeanCalls 覆盖缺省上限', () => {
    expect(decideAdmission(obs({ sB: 320, sP: 360, meanCallsB: 2, meanCallsP: 4.5, maxMeanCalls: 5 })).verdict).toBe('upheld');
  });

  it('模型调用预算硬上限 = N ×（基线臂上限 + 提案臂上限）', () => {
    expect(modelCallBudget(400, 9, 9)).toBe(7200);
    expect(modelCallBudget(400, 6, 9)).toBe(6000);
  });
});

describe('WP9-1B R2 零样本臂：仅预算耗尽时允许 n = 0', () => {
  it('n = 0 且未耗尽的输入仍被拒绝（缺省与显式 exhausted = false 均拒；不给守卫值也拒）', () => {
    for (const bad of [
      { nB: 0, sB: 0 },
      { nP: 0, sP: 0 },
      { nB: 0, sB: 0, exhausted: false },
      { nB: 0, sB: 0, contractB: null, meanCallsB: null },
    ]) {
      expect(() => decideAdmission(obs(bad))).toThrow(/nB|nP/);
    }
  });

  it('耗尽且某臂 n = 0 → 直接给出预算耗尽出口，区间为空，z 照记（只依赖 kMax）', () => {
    const empty = { verdict: 'inconclusive:budget_exhausted', lo: null, hi: null, z: Z3 };
    expect(decideAdmission(obs({ nB: 0, sB: 0, contractB: null, meanCallsB: null, exhausted: true }))).toEqual(empty);
    expect(decideAdmission(obs({ nP: 0, sP: 0, contractP: null, meanCallsP: null, exhausted: true }))).toEqual(empty);
    expect(decideAdmission(obs({ nB: 0, sB: 0, nP: 0, sP: 0, contractB: null, contractP: null, meanCallsB: null, meanCallsP: null, exhausted: true }))).toEqual(empty);
    expect(decideAdmission(obs({ nB: 0, sB: 0, contractB: null, meanCallsB: null, exhausted: true, kMax: 1 }))).toEqual({ ...empty, z: Z1 });
  });

  it('零样本臂的守卫字段必须是 null：不填 0、不填假值', () => {
    expect(() => decideAdmission(obs({ nB: 0, sB: 0, exhausted: true }))).toThrow(/null/);
    expect(() => decideAdmission(obs({ nB: 0, sB: 0, contractB: 0, meanCallsB: 0, exhausted: true }))).toThrow(/null/);
    // 有样本的臂守卫字段照常校验，即使是预算耗尽出口
    expect(() => decideAdmission(obs({ nP: 0, sP: 0, contractP: null, meanCallsP: null, contractB: Number.NaN, exhausted: true }))).toThrow(/contractB/);
  });

  it('部分耗尽（两臂 n ≥ 1）不变：区间照算、守卫输入照存，裁决仍为预算耗尽', () => {
    const r = decideAdmission(obs({ exhausted: true }));
    expect(r).toEqual({ verdict: 'inconclusive:budget_exhausted', lo: probe.newcombeDiffCi(320, N, 320, N, Z3)[0], hi: probe.newcombeDiffCi(320, N, 320, N, Z3)[1], z: Z3 });
  });
});

describe('WP9-1A 输入校验与 K 计数', () => {
  it('拒绝负数 / 非整数 / 超过 n 的计数与 n ≤ 0', () => {
    for (const bad of [
      { sB: -1 }, { sB: 1.5 }, { sB: 401 }, { sP: 401 }, { nB: 0 }, { nP: -5 }, { sP: Number.NaN },
    ]) {
      expect(() => decideAdmission(obs(bad))).toThrow();
    }
  });

  it('admissionSlot：kUsed < kMax 可开跑并给出 z；kUsed ≥ kMax 拒绝', () => {
    expect(admissionSlot({ kUsed: 0, kMax: 3 })).toEqual({ ok: true, z: Z3 });
    expect(admissionSlot({ kUsed: 2, kMax: 3 })).toEqual({ ok: true, z: Z3 });
    expect(admissionSlot({ kUsed: 3, kMax: 3 })).toEqual({ ok: false, reason: 'k_exhausted' });
    expect(admissionSlot({ kUsed: 5, kMax: 3 })).toEqual({ ok: false, reason: 'k_exhausted' });
  });

  it('admissionSlot：kMax 缺省 3；拒绝负 kUsed 与非法 kMax', () => {
    expect(admissionSlot({ kUsed: 0 })).toEqual({ ok: true, z: Z3 });
    expect(() => admissionSlot({ kUsed: -1, kMax: 3 })).toThrow(/kUsed/);
    expect(() => admissionSlot({ kUsed: 0, kMax: 0 })).toThrow(/kMax/);
  });
});

// ── R1 返修（P1-①）：守卫数值与预算入参的有限性 / 范围校验 ──────────────────────────────
// exceeds 遇 NaN 恒为 false，未校验时 NaN 守卫会被静默视为通过并判 upheld。

describe('WP9-1A R1 守卫数值校验', () => {
  const improved = { sB: 320, nB: N, sP: 360, nP: N };
  const nonFinite = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  it('未校验时会被静默放行的显著改进，在合法输入下确为 upheld（对照）', () => {
    expect(decideAdmission(obs(improved)).verdict).toBe('upheld');
  });

  it('契约率必须是 [0, 1] 内的有限数：NaN / ±Infinity / 负数 / 大于 1 一律抛错，不给裁决', () => {
    for (const field of ['contractB', 'contractP'] as const) {
      for (const bad of [...nonFinite, -0.01, -1, 1.01, 2]) {
        expect(() => decideAdmission(obs({ ...improved, [field]: bad }))).toThrow(new RegExp(`admission: ${field}`));
      }
    }
  });

  it('平均调用数与显式上限必须是非负有限数：NaN / ±Infinity / 负数一律抛错', () => {
    for (const field of ['meanCallsB', 'meanCallsP', 'maxMeanCalls'] as const) {
      for (const bad of [...nonFinite, -0.5, -1]) {
        expect(() => decideAdmission(obs({ ...improved, [field]: bad }))).toThrow(new RegExp(`admission: ${field}`));
      }
    }
  });

  it('边界值 0 与 1 合法：契约率取端点、调用数为 0、显式上限为 0 均可给出裁决', () => {
    expect(decideAdmission(obs({ ...improved, contractB: 0, contractP: 1 })).verdict).toBe('upheld');
    expect(decideAdmission(obs({ ...improved, contractB: 1, contractP: 0 })).verdict).toBe('inconclusive:guard');
    expect(decideAdmission(obs({ ...improved, meanCallsB: 0, meanCallsP: 0 })).verdict).toBe('upheld');
    expect(decideAdmission(obs({ ...improved, maxMeanCalls: 0 })).verdict).toBe('inconclusive:guard');
  });

  it('校验先于状态机：预算耗尽出口同样不给非法输入裁决', () => {
    expect(() => decideAdmission(obs({ ...improved, contractP: Number.NaN, exhausted: true }))).toThrow(/admission: contractP/);
    expect(() => decideAdmission(obs({ ...improved, meanCallsB: Number.NaN, sB: 401 }))).toThrow(/admission: sB/);
  });

  it('反方审查探针的六类畸形输入不再产生 upheld（全部抛错）', () => {
    const probes = [
      { contractB: Number.NaN },
      { contractP: Number.NaN },
      { meanCallsP: Number.NaN },
      { maxMeanCalls: Number.NaN },
      { meanCallsP: -1 },
      { contractP: 2 },
    ];
    for (const bad of probes) {
      expect(() => decideAdmission(obs({ ...improved, ...bad }))).toThrow(/admission: /);
    }
  });
});

describe('WP9-1A R1 模型调用预算校验', () => {
  it('任务数须为正整数：0 / 负数 / 非整数 / NaN / Infinity 抛错', () => {
    for (const bad of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => modelCallBudget(bad, 9, 9)).toThrow(/modelCallBudget: nPerArm/);
    }
  });

  it('单任务调用上限须为非负有限数：NaN / ±Infinity / 负数抛错', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      expect(() => modelCallBudget(400, bad, 9)).toThrow(/modelCallBudget: callsCapB/);
      expect(() => modelCallBudget(400, 9, bad)).toThrow(/modelCallBudget: callsCapP/);
    }
    expect(modelCallBudget(1, 0, 0)).toBe(0);
  });
});
