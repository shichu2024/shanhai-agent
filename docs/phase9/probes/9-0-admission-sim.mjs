// 9-0 探针：准入判据统计仿真（纯计算、合成数据、确定性种子——同版本 node 下逐次运行结果一致）。
// 运行：node docs/phase9/probes/9-0-admission-sim.mjs            （默认每格 20000 次试验；耗时随机器负载变化，本机实测约 5 分钟）
//       TRIALS=50000 node docs/phase9/probes/9-0-admission-sim.mjs （提高精度）
// 数据来源声明：本脚本不调用任何模型，全部为二项抽样仿真；参数取值依据见评估报告 §2。
import { wilsonCi, decide, draftDecide, sampleSizeTwoProp, resolutionN, qnorm, mulberry32, binomial } from './lib/admission.mjs';

const TRIALS = Number(process.env.TRIALS ?? 20000);
const pct = (x, d = 1) => `${(100 * x).toFixed(d)}%`;
const out = {};

function tally(verdicts) {
  const m = {};
  for (const v of verdicts) m[v] = (m[v] ?? 0) + 1;
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v / verdicts.length]));
}

// ── S0 自检：与 report.ts:31-38 的 Wilson 实现同式 ──────────────────────────────
{
  const [lo, hi] = wilsonCi(9, 10);
  out.S0_selfCheck = { wilson_9_of_10: [pct(lo), pct(hi)], pass: Math.abs(lo - 0.5958) < 5e-4 && Math.abs(hi - 0.9821) < 5e-4 };
}

// ── S1 样本量（解析）与分辨率 ─────────────────────────────────────────────────
{
  const table = [];
  for (const p0 of [0.5, 0.7, 0.8, 0.9, 0.95]) {
    for (const delta of [0.03, 0.05, 0.1, 0.15, 0.2]) {
      if (p0 + delta > 1) {
        table.push({ p0, delta: `${delta * 100}pp`, n_per_arm_power80: null, note: '不可行：p0+δ>1' });
        continue;
      }
      const n80 = sampleSizeTwoProp(p0, delta, 0.05, 0.8);
      const n90 = sampleSizeTwoProp(p0, delta, 0.05, 0.9);
      // Bonferroni K=3：alpha 0.05 → 0.0167
      const n80k3 = sampleSizeTwoProp(p0, delta, 0.05 / 3, 0.8);
      table.push({ p0, delta: `${delta * 100}pp`, n_per_arm_power80: n80, n_per_arm_power90: n90, n_per_arm_power80_bonf3: n80k3, bonf3_inflation_pct: +(((n80k3 / n80 - 1) * 100).toFixed(1)) });
    }
  }
  out.S1_sampleSize = {
    note: '每臂任务数（未配对、双侧、未含多重比较校正）；bonf3_inflation_pct = K=3 Bonferroni 相对无校正的增幅',
    table,
    resolution: {
      'halfwidth_5pp_per_arm': resolutionN(0.05),
      'halfwidth_10pp_per_arm': resolutionN(0.10),
      'halfwidth_3pp_per_arm': resolutionN(0.03),
    },
  };
}

// ── S2 零效应下草案判据 vs 建议判据（回答「基线对基线落哪」） ──────────────────────
{
  const rows = [];
  for (const p0 of [0.8, 0.9]) {
    for (const n of [20, 50, 100, 293, 400, 1000]) {
      const rand = mulberry32(1000 + n + Math.round(p0 * 10));
      const draft = [];
      const proposed = [];
      const proposedK3 = [];
      for (let t = 0; t < TRIALS; t++) {
        const sB = binomial(n, p0, rand);
        const sP = binomial(n, p0, rand);
        draft.push(draftDecide({ sP, nP: n, sB, nB: n }).verdict);
        proposed.push(decide({ sP, nP: n, sB, nB: n }, { deltaEq: 0.1 }).verdict);
        proposedK3.push(decide({ sP, nP: n, sB, nB: n }, { deltaEq: 0.1, z: qnorm(1 - 0.05 / 6) }).verdict);
      }
      rows.push({ p0, n_per_arm: n, draft: tally(draft), proposed_alpha05: tally(proposed), proposed_bonferroni3: tally(proposedK3) });
    }
  }
  out.S2_nullBehaviour = { trials_per_cell: TRIALS, rows };
}

// ── S3 检验功效网格（p0=0.8，alpha 0.05） ───────────────────────────────────────
{
  const grid = [];
  for (const n of [20, 50, 100, 293, 1000]) {
    for (const delta of [0, 0.03, 0.05, 0.1, 0.15, 0.2]) {
      const rand = mulberry32(2000 + n);
      const v = [];
      for (let t = 0; t < TRIALS; t++) {
        const sB = binomial(n, 0.8, rand);
        const sP = binomial(n, 0.8 + delta, rand);
        v.push(decide({ sP, nP: n, sB, nB: n }).verdict);
      }
      grid.push({ n_per_arm: n, true_delta: `${delta * 100}pp`, ...tally(v) });
    }
  }
  out.S3_power = { trials_per_cell: TRIALS, p0: 0.8, grid };
}

// ── S4 多重比较：族错误率与「赢家诅咒」 ────────────────────────────────────────
{
  const n = 293;
  const fwer = [];
  for (const k of [1, 3, 5, 10]) {
    let anyUpheld = 0;
    const rand = mulberry32(3000 + k);
    for (let t = 0; t < TRIALS; t++) {
      let sB = binomial(n, 0.8, rand);
      let any = false;
      for (let c = 0; c < k; c++) {
        const sP = binomial(n, 0.8, rand);
        if (decide({ sP, nP: n, sB, nB: n }).verdict === 'upheld') any = true;
      }
      if (any) anyUpheld++;
    }
    fwer.push({ K: k, simulated_any_upheld_under_null: anyUpheld / TRIALS, analytic_1_minus_0975_to_K: 1 - Math.pow(0.975, k) });
  }
  // 赢家诅咒：K 个候选真实效应全部 = 5pp，取观测 Δ 最大者，比较其观测 Δ 与真实 5pp
  const curse = [];
  for (const k of [1, 3, 5, 10]) {
    const rand = mulberry32(3100 + k);
    let sumObs = 0;
    let upheldBest = 0;
    for (let t = 0; t < TRIALS; t++) {
      const sB = binomial(n, 0.8, rand);
      let best = -Infinity;
      let bestObs = null;
      for (let c = 0; c < k; c++) {
        const sP = binomial(n, 0.85, rand);
        const obs = { sP, nP: n, sB, nB: n };
        const d = sP / n - sB / n;
        if (d > best) {
          best = d;
          bestObs = obs;
        }
      }
      sumObs += best;
      if (decide(bestObs).verdict === 'upheld') upheldBest++;
    }
    curse.push({ K: k, true_delta_all: '5pp', mean_observed_delta_of_best: +(sumObs / TRIALS).toFixed(4), best_upheld_rate: upheldBest / TRIALS });
  }
  out.S4_multiplicity = { trials_per_cell: TRIALS, n_per_arm: n, familywise_error: fwer, winners_curse: curse, bonferroni_z: { K1: qnorm(0.975), K3: qnorm(1 - 0.05 / 6), K5: qnorm(1 - 0.05 / 10) } };
}

// ── S5 期中窥视：两次查看的 I 类错误膨胀 vs O'Brien-Fleming 界 ────────────────────
{
  const half = 147; // 每次查看每臂 147，合计 294
  const rows = [];
  for (const [label, zInt, zFin] of [['naive_two_looks_alpha05', 1.96, 1.96], ['obf_two_looks', 2.797, 1.977]]) {
    const rand = mulberry32(4000);
    let reject = 0;
    for (let t = 0; t < TRIALS; t++) {
      const zOf = (sB, sP, n) => {
        const pB = sB / n;
        const pP = sP / n;
        const se = Math.sqrt((pB * (1 - pB) + pP * (1 - pP)) / n);
        return se === 0 ? 0 : (pP - pB) / se;
      };
      const b1 = binomial(half, 0.8, rand);
      const p1 = binomial(half, 0.8, rand);
      if (zOf(b1, p1, half) > zInt) {
        reject++;
        continue;
      }
      const b2 = binomial(half, 0.8, rand);
      const p2 = binomial(half, 0.8, rand);
      if (zOf(b1 + b2, p1 + p2, half * 2) > zFin) reject++;
    }
    rows.push({ rule: label, type1_error: reject / TRIALS });
  }
  out.S5_peeking = { trials_per_cell: TRIALS, n_per_arm_per_look: half, rows };
}

// ── S6 固定留出集的「选择偏倚」：同一留出集上多选一，赢家的观测优势有多少不会带到新任务 ────────
//   任务类型 θ_i ~ N(0, 0.6²)；基线 p_b,i = sigmoid(logit(0.8) + θ_i)
//   候选 c 的效应随任务类型变化：a_c,i = β_c·θ_i，β_c ~ N(0, σ_β²)（σ_β=0 即候选与任务无交互）
//   三个候选总体真实效应均 ≈ 0（sigmoid 非线性带来 −1% 左右的微小漂移，对三者一致）
//   在同一留出集上比较三者、取观测 Δ 最大者；再用 20000 个新任务计算该赢家在新任务上的真实 Δ
{
  const K = 3;
  const rows = [];
  const logit = Math.log(0.8 / 0.2);
  for (const m of [50, 100, 300, 1000]) {
    for (const sigmaBeta of [0, 0.5, 1]) {
      const rand = mulberry32(5000 + m);
      const reps = Math.max(2000, Math.floor(TRIALS / 4));
      let sumObs = 0;
      let sumFresh = 0;
      let sumBaseFresh = 0;
      for (let t = 0; t < reps; t++) {
        const theta = Array.from({ length: m }, () => randn(rand) * 0.6);
        const b = theta.map((th) => sigmoid(logit + th));
        let base = 0;
        for (let i = 0; i < m; i++) if (rand() < b[i]) base++;
        let best = -Infinity;
        let bestObs = 0;
        let bestBeta = 0;
        for (let c = 0; c < K; c++) {
          const beta = randn(rand) * sigmaBeta;
          const pv = theta.map((th, i) => sigmoid(logit + th + beta * th));
          let obs = 0;
          for (let i = 0; i < m; i++) if (rand() < pv[i]) obs++;
          const d = (obs - base) / m;
          if (d > best) {
            best = d;
            bestObs = d;
            bestBeta = beta;
          }
        }
        // 新任务上的真实 Δ（解析期望，无抽样噪声）
        const freshTheta = Array.from({ length: 20000 }, () => randn(rand) * 0.6);
        let fresh = 0;
        for (const th of freshTheta) fresh += sigmoid(logit + th + bestBeta * th) - sigmoid(logit + th);
        sumObs += bestObs;
        sumFresh += fresh / 20000;
      }
      rows.push({
        M_holdout: m,
        sigma_beta_task_type_interaction: sigmaBeta,
        K_candidates: K,
        mean_observed_delta_of_selected: +(sumObs / reps).toFixed(4),
        mean_true_delta_of_selected_on_new_tasks: +(sumFresh / reps).toFixed(4),
        optimism_gap_pp: +(((sumObs - sumFresh) / reps) * 100).toFixed(2),
      });
    }
  }
  out.S6_fixedHoldoutSelection = { reps_per_cell: Math.max(2000, Math.floor(TRIALS / 4)), rows };
}

// ── S7 配对结构：同任务集上两臂高度一致时，未配对 Newcombe 与配对（McNemar）的功效对照 ────
//   每任务：基线通过 b_i ~ Bern(0.8)；b_i=1 时提案以 f 概率回归（n10），b_i=0 时提案以 g 概率改进（n01）
//   期望差 = g·0.2 − f·0.8 = delta → g = (delta + 0.8f)/0.2
//   f=0.015 取自真实锚点：hypothesis4 两轮同任务集重跑约 60 个配对仅 1 次翻转（≈1.7%）
{
  const rows = [];
  for (const f of [0.015, 0.05]) {
    for (const n of [100, 293]) {
      for (const delta of [0.03, 0.05, 0.1]) {
        const rand = mulberry32(6000 + n + Math.round(f * 1000));
        const g = (delta + 0.8 * f) / 0.2;
        let upNewcombe = 0;
        let upMcnemar = 0;
        let discordant = 0;
        for (let t = 0; t < TRIALS; t++) {
          let sB = 0;
          let sP = 0;
          let n01 = 0;
          let n10 = 0;
          for (let i = 0; i < n; i++) {
            const bi = rand() < 0.8 ? 1 : 0;
            sB += bi;
            if (bi === 1) {
              if (rand() < f) n10++;
              else sP++;
            } else if (rand() < g) {
              n01++;
              sP++;
            }
          }
          discordant += n01 + n10;
          if (decide({ sP, nP: n, sB, nB: n }).verdict === 'upheld') upNewcombe++;
          const z = n01 + n10 === 0 ? 0 : (n01 - n10) / Math.sqrt(n01 + n10);
          if (z > 1.96) upMcnemar++;
        }
        rows.push({ regression_rate_f: f, n_per_arm: n, true_delta: `${delta * 100}pp`, mean_discordant_pairs: +(discordant / TRIALS).toFixed(1), power_unpaired_newcombe: upNewcombe / TRIALS, power_paired_mcnemar: upMcnemar / TRIALS });
      }
    }
  }
  out.S7_pairedStructure = { trials_per_cell: TRIALS, rows };
}

// ── S8 重跑 ≠ 新任务：把同一任务的 R 次重跑计入 N 会缩窄区间并抬高 I 类错误 ────────────
//   任务级异质 θ_i ~ N(0, 0.6²)，重跑翻转率 1/60；比较 (N=50,R=1) (N=50,R=4) (N=200,R=1) 三种预算用法的区间宽度与零效应误判率
{
  const flip = 1 / 60;
  const logit = Math.log(0.8 / 0.2);
  const rows = [];
  for (const [n, r] of [[50, 1], [50, 4], [200, 1]]) {
    const rand = mulberry32(7000 + n * 10 + r);
    let verdicts = 0;
    let upheld = 0;
    let refuted = 0;
    let width = 0;
    for (let t = 0; t < TRIALS; t++) {
      const run = () => {
        let s = 0;
        for (let i = 0; i < n; i++) {
          const p = sigmoid(logit + randn(rand) * 0.6);
          for (let k = 0; k < r; k++) if (rand() < (rand() < flip ? 1 - p : p)) s++;
        }
        return s;
      };
      const sB = run();
      const sP = run();
      const total = n * r;
      const d = decide({ sP, nP: total, sB, nB: total });
      verdicts++;
      width += d.hi - d.lo;
      if (d.verdict === 'upheld') upheld++;
      if (d.verdict === 'refuted') refuted++;
    }
    rows.push({ distinct_tasks: n, reruns_per_task: r, counted_N: n * r, mean_ci_width: +(width / verdicts).toFixed(4), null_upheld_rate: upheld / verdicts, null_refuted_rate: refuted / verdicts });
  }
  out.S8_reruns_vs_distinct = { trials_per_cell: TRIALS, rows };
}

// ── S9 契约通过率守卫的误触发率（零效应、N=400=缺省 N、阈值 5pp）与守卫未过标签的占比 ─────────────
{
  const N = 400;
  const Z3 = qnorm(1 - 0.05 / 6);
  const rows = [];
  for (const p0 of [0.8, 0.9, 1.0]) {
    const rand = mulberry32(8000 + Math.round(p0 * 10));
    let trig = 0;
    const labels = [];
    for (let t = 0; t < TRIALS; t++) {
      const sB = binomial(N, p0, rand);
      const sP = binomial(N, p0, rand);
      if (sB / N - sP / N >= 0.05) trig++;
      labels.push(decide({ sP, nP: N, sB, nB: N, contractP: sP / N, contractB: sB / N }, { deltaEq: 0.1, z: Z3 }).verdict);
    }
    rows.push({ contract_pass_rate_both_arms: p0, n_per_arm: N, false_trigger_rate: trig / TRIALS, labels_bonferroni3: tally(labels) });
  }
  const cost = [];
  for (const p0 of [0.8, 0.9]) {
    const rand = mulberry32(8100 + Math.round(p0 * 10));
    let noGuard = 0;
    let withGuard = 0;
    const labels = [];
    for (let t = 0; t < TRIALS; t++) {
      const sB = binomial(N, p0, rand);
      const sP = binomial(N, p0 + 0.1, rand);
      const d = decide({ sP, nP: N, sB, nB: N }, { z: Z3 });
      const g = decide({ sP, nP: N, sB, nB: N, contractP: sP / N, contractB: sB / N }, { z: Z3 });
      if (d.verdict === 'upheld') noGuard++;
      if (g.verdict === 'upheld') withGuard++;
      labels.push(g.verdict);
    }
    cost.push({ contract_pass_rate_both_arms: p0, true_delta: '10pp', n_per_arm: N, upheld_without_guard: noGuard / TRIALS, upheld_with_5pp_guard: withGuard / TRIALS, guard_labelled: (labels.filter((v) => v === 'inconclusive:guard').length) / TRIALS });
  }
  out.S9_contractGuard = { trials_per_cell: TRIALS, z: 'Bonferroni K=3', rows, power_cost_of_guard: cost };
}

// ── S10 Bonferroni K=3 修正后的功效网格（仿真；与 S1 解析表对照，回答「缺省 N=400 的功效是多少」） ──────
{
  const Z3 = qnorm(1 - 0.05 / 6);
  const grid = [];
  for (const p0 of [0.5, 0.7, 0.8, 0.9]) {
    for (const n of [293, 392, 400, 800]) {
      for (const delta of [0, 0.05, 0.1]) {
        const rand = mulberry32(9000 + n + Math.round(p0 * 100) * 10 + Math.round(delta * 100));
        const plain = [];
        const bonf = [];
        for (let t = 0; t < TRIALS; t++) {
          const sB = binomial(n, p0, rand);
          const sP = binomial(n, p0 + delta, rand);
          const obs = { sP, nP: n, sB, nB: n };
          plain.push(decide(obs).verdict);
          bonf.push(decide(obs, { z: Z3 }).verdict);
        }
        grid.push({ p0, n_per_arm: n, true_delta: `${delta * 100}pp`, upheld_alpha05: (plain.filter((v) => v === 'upheld').length) / TRIALS, upheld_bonferroni3: (bonf.filter((v) => v === 'upheld').length) / TRIALS, labels_bonferroni3: tally(bonf) });
      }
    }
  }
  out.S10_powerBonferroni3 = { trials_per_cell: TRIALS, z: +Z3.toFixed(4), grid };
}

// ── S11 六个裁决标签的样例（合成计数；库内状态、探针标签、报告标签三处同口径的最小对照，边界用例归 9-1） ──
{
  const o = (obs) => decide(obs, { deltaEq: 0.1 }).verdict;
  out.S11_labels = {
    upheld: o({ sP: 360, nP: 400, sB: 320, nB: 400 }),
    refuted: o({ sP: 280, nP: 400, sB: 320, nB: 400 }),
    'inconclusive:guard': o({ sP: 360, nP: 400, sB: 320, nB: 400, contractB: 0.95, contractP: 0.85 }),
    'inconclusive:equivalent': o({ sP: 320, nP: 400, sB: 320, nB: 400 }),
    'inconclusive:underpowered': o({ sP: 10, nP: 20, sB: 8, nB: 20 }),
    'inconclusive:budget_exhausted': o({ sP: 360, nP: 400, sB: 320, nB: 400, exhausted: true }),
    'budget_exhausted_even_if_interval_narrow': o({ sP: 320, nP: 400, sB: 320, nB: 400, exhausted: true }),
  };
}

function randn(rand) {
  // Box-Muller
  const u1 = Math.max(rand(), 1e-12);
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

console.log(JSON.stringify(out, null, 2));
