import { defineConfig } from 'vitest/config';

// 覆盖率口径（TASK-44 批次一；第三阶段批次一口径微调）：核心运行时模块（modules/runtime/db/evidence/hash/types）。
// 排除项为两阶段一致的入口/适配层，非本批次实现面：
//   cli.ts（CLI 入口，阶段一即无单测）、experiment/*（实验 runner 脚本）、
//   providers/anthropic.ts + providers/types.ts（真实 Provider 适配，环境缺密钥不可执行——阶段一诚实声明沿用）、
//   config.ts（配置装载，走独立验证）。
// 第三阶段批次一（D-21）：releaseScan 扫描入口已函数化（runReleaseScanCli）并纳入覆盖率——
// scripts/* 自排除面移出（口径调整随批进 DoD 报告；既有排除面未放宽，只收紧）。
export default defineConfig({
  test: {
    // 测试文件的匹配规则（TASK-489 显式声明）：取值与 Vitest 的默认规则相同，写在这里是为了让
    // tests/typecheckGate.test.ts 的范围守卫读到同一份规则——门按它枚举 Vitest 将执行的测试文件，
    // 逐个确认都在 tsconfig.tests.json 的类型检查范围内。改动这里时，同步确认 tsconfig.tests.json 的 include 仍然覆盖。
    include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    // 测试临时目录收口（TASK-351）：TEMP/TMP 重定向到本次运行专属根 + 结束整根删除
    // （机制说明见 tests/globalSetup.ts 文件头）。
    globalSetup: ['./tests/globalSetup.ts'],
    coverage: {
      provider: 'v8',
      // 覆盖率门禁（TASK-238 每日优化第三十批）：`npm test` 即生效（enabled: true），
      // statements 阈值从 coverage 数据（json-summary）计算，免疫 v5 text 报表
      // 省略行显示缺陷（TASK-174 备案 P3-①）。
      // 起步锚 95.5% = 当前基线 95.59% 减 0.09pp 保守余量。
      // 设防维度（TASK-364 第九十批起）：statements + branches 两列全局门；lines / functions 不设防
      // （两维基线均 100%，但门值与余量未经评估，不随批扩科）。
      // branches 门来历：TASK-364 前仅 statements 一列（循环单调门锚），当时 branches 无基线可依、
      // 不设防以避免结构性不可达噪声；TASK-363 评估（基线 340df82 实测 91.66% = 3485/3802）后，
      // 317 条未覆盖分支路径按可达性口径分类：A（契约 / 类型 / 结构保证不可达）93 +
      // B（忽略提示关联）13 = 106 条，占缺口 33%，结构性缺口已量化有界且落在门值余量之下，
      // 故开 branches 全局门 91.5（不取实测 91.66：余量 6 条路径，为已记载的 ±1 条同族波动留保险）。
      // 逐文件 branches 门（TASK-393 落地）：TASK-364 立句时最低文件 69.23%，地板须 ≤69 才不红、
      // 约束力近零而延后；第九十一~九十八批 C 类加固后，最低含分支文件为 src/modules/agentCard.ts
      // 19/26 = 73.08%（基线 ba153c5 实测），地板取其截断显示值 73（vitest 逐文件执法比较的是
      // 两位小数截断后的 pct：地板设 73.08 即红），零例外、不设例外清单。
      // 新代码过门规则（TASK-364）：设新增 T 条分支、其中未覆盖 U 条，过门条件
      // U ≤ (1 − 门值) × T + 当前余量；不计余量时等价于「新增代码自身 branches 覆盖率 ≥ 当前门值」
      // （防御分支计入分母）；余量仅作波动保险，不供新代码消耗。
      // 门值随棘轮进档上浮，以本文件 thresholds 当值为准，文案不写死数字。
      // 忽略提示面守卫：忽略提示面（`v8 ignore` / `istanbul ignore` / `c8 ignore` / `node:coverage ignore`，
      // 即工具链认可的全部四族）会把分支移出分母，是让指标转绿的最省力路径——
      // tests/v8IgnoreRatchet.test.ts 钉死 src 内四族提示的行数与形态（形态仅 next；现存 24 行全为 `v8 ignore next`），
      // 并以归一化交叉核对兜住跨行写法；提高守卫常量即视为新增提示，须在 PR 内逐条说明理由。
      // 阈值随基线上浮由后续批次调整：TASK-241 收紧至 95.55（余量 0.04pp）；
      // TASK-251 第三十九批棘轮再进一档至 96.1（基线 fdfc06a 实测 96.22%，余量 0.12pp）；
      // TASK-252 第四十批棘轮再进一档至 96.2（基线 ae6b3f2 实测 96.24%，
      // 双方独立复现逐位一致，余量 0.04pp 沿 TASK-241 同等余量先例；
      // 若门禁跑出波动红允许回落至 96.15 并在交付中声明实测值与取舍）；
      // TASK-255 第四十三批棘轮再进一档至 96.6（基线 b2aaeb5 实测 96.69%
      // （交付）/96.71%（反方），余量约 0.09-0.11pp，吸收 ±1 条同族波动）；
      // TASK-258 第四十六批棘轮再进一档至 96.8（第四十五批覆盖加固 PR #75 后
      // 基线 7043753 实测 96.99%（4781/4929），余量 0.19pp 沿「先蓄量后进档」节奏）；
      // TASK-263 第四十九批棘轮再进一档至 97.0（commit dbbba9e，PR #79；
      // 补档记载：TASK-275 第五十七批注释轨迹与 README L156 对齐）；
      // TASK-265 第五十一批棘轮再进一档至 97.2（commit 2f75513；
      // 补档记载：TASK-275 第五十七批注释轨迹与 README L156 对齐）；
      // TASK-267 第五十三批棘轮再进一档至 97.4（commit dd4ea72；
      // 补档记载：TASK-275 第五十七批注释轨迹与 README L156 对齐）；
      // TASK-273 第五十五批棘轮再进一档至 98.6（第五十四批覆盖加固 PR #84 后
      // 基线 37df801 实测 98.80%（4870/4929），余量 0.2pp 沿「先蓄量后进档」节奏）；
      // TASK-277 第五十九批棘轮再进一档至 98.9（第五十八批覆盖蓄量 PR #88 后
      // 基线 e240783 实测 99.04%（4882/4929），余量 0.14pp 沿「先蓄量后进档」节奏）；
      // TASK-312 第六十三批棘轮再进一档至 99.1（第六十二批覆盖蓄量 PR #92 后
      // 基线 44f0e85 实测 99.39%（4899/4929），余量 0.29pp 沿「先蓄量后进档」节奏）；
      // TASK-321 第六十八批棘轮再进一档至 99.7（第六十五~六十七批 v8 ignore 结构性
      // 不可达注解铺开 PR #96/#97 后基线 54af776 实测 99.97%（4903/4904），
      // 余量 0.27pp 沿「先蓄量后进档」节奏）；
      // TASK-326 第七十一批棘轮再进一档至 99.95（第七十批 TERMINAL_STATUSES 契约测试
      // PR #100 后实测 100.00%（4904/4904），余量 0.05pp≈2 条；不取 100：满覆盖后
      // 任何净增 1 条未覆盖语句即红门，99.95 留保险）。
      // branches 维度轨迹：TASK-364 第九十批开 branches 全局门 91.5（基线 340df82 实测
      // 91.66%（3485/3802），余量 6 条路径；statements 门 99.95 与逐文件地板 80 不动）；
      // TASK-384 第九十四批棘轮再进一档至 94.4（第九十一~九十三批 portal/ui C 类 branches
      // 加固 PR #119/#120/#121 后基线 7bf16ba 实测 94.60%（3597/3802），余量 7 条路径（≈0.21pp），
      // 沿「先蓄量后进档」节奏）；
      // TASK-386 第九十六批棘轮再进一档至 95.7（第九十五批 modules C 类 branches
      // 加固 PR #123 后基线 bfd7449 实测 95.89%（3646/3802），余量 7 条路径（≈0.19pp，
      // 过门下限 covered 3639），沿「先蓄量后进档」节奏）；
      // TASK-391 第九十八批棘轮再进一档至 96.6（第九十七批 mcp/portal/runtime/scripts/根级
      // C 类 branches 加固 PR #125 后基线 60122ac 实测 96.84%（3682/3802），余量 9 条路径（≈0.24pp，
      // 过门下限 covered 3673），沿「先蓄量后进档」节奏）；
      // TASK-393 branches 收口配置批棘轮再进一档至 96.7（补 1 条用例闭合 `portal/ui/agentsView.ts:140`
      // 的 `?? '—'` 兜底臂后基线 ba153c5 实测 97.05%（3887/4005），余量 14 条路径（≈0.35pp，
      // 过门下限 covered 3873），沿「先蓄量后进档」节奏；再上一档 96.8 余量 10 条，本批不进）。
      // 逐文件地板门（TASK-243 每日优化第三十三批，TASK-174 备案 P3-① 落地）：
      // vitest v5 语义下根级 perFile: true 会使全局聚合阈值（99.95）逐文件执法，
      // 故逐文件门采用 glob 条目携带 perFile 对象形态（语义等价：匹配文件逐文件 statements 地板；
      // TASK-393 起同一 perFile 对象叠加 branches 地板，见上「逐文件 branches 门」）。
      // 主地板 80：基线 f7c5009 实测（json-summary），排除下述备案例外后，
      // 最低真文件为 portal/ui/observeEvidencePage.ts 81.70%，地板 80 留 1.7pp 余量。
      // 备案例外（逐个说明，不为过门改测试；例外文件不设主地板）：
      //   src/types.ts —— 纯封闭集类型定义文件，唯一可执行语句（TERMINAL_STATUSES
      //     模块级 Set 常量）立例时 v8 口径实测 0/1，覆盖率统计结构性失真，不设地板。
      //     【TASK-393 回收】该语句后经第七十批契约测试覆盖（见上方 statements 轨迹），
      //     基线 ba153c5 实测 1/1、branches 0/0，失真已消；例外随之回收并入主地板，不设例外地板。
      // TASK-244 棘轮第一档：contractSchema.ts 补齐低频拒绝分支用例后实测 100%
      // （124/124），专用例外条目（例外地板 74）回收删除，该文件并入主地板 glob。
      // TASK-245 目录兜底：modules glob 由单层 `src/modules/*.ts` 收敛为递归
      // `src/modules/**/*.ts`（** 匹配零或多层目录，对现行平铺文件集合语义等价）。
      // TASK-246 全树兜底收口（P2 备案转化）：逐文件地板 perFile glob 由
      // 「顶层 `src/!(types).ts` + 六目录递归」三条收敛为单条全树递归兜底
      // `src/**/!(types).ts`（** 匹配零或多层目录）——src 全树任意深度 .ts 文件
      // （含未来新建顶层目录）均落入主地板 80，消除「目录内递归、顶层新目录逃门」
      // 的最后执法空隙。语义等价实证：对现行 87 个执法文件（报告文件 88 减
      // src/types.ts）逐文件前后集合完全一致（tinyglobby 实测 + 全量跑门）。
      // 名义豁免面披露：`!(types)` 形态豁免任意目录下名为 types.ts 的文件——
      // 现行全树仅顶层 src/types.ts（既有例外，语义不变）与 src/providers/types.ts
      // （coverage exclude 既有排除面，本就不受地板执法）；嵌套 types.ts 现不存在，
      // 未来若新增将不受逐文件地板约束（仍受全局聚合门 99.95 约束）——结构性失真
      // 备案随 TASK-243 备案例外一并记录，不借本批扩大回收。
      // TASK-393 例外回收：逐文件 glob 由 `src/**/!(types).ts` 收敛为 `src/**/*.ts`——
      // src/types.ts 例外回收（理由见上「备案例外」）并入主地板；同时消除 `!(types)` 主名否定
      // 留下的逃门洞：该形态不单豁免 types.ts，还豁免主名以 types 为前缀的文件（picomatch 实测：
      // src/typesX.ts 收敛前不匹配、收敛后匹配）。收敛后受执法集合 = 全部报告文件（基线 ba153c5
      // 实测 88 个，收敛前 87 个，差恰为 src/types.ts）；src/providers/types.ts 仍在 coverage exclude
      // 既有排除面、不在报告文件内，不受本门执法（不变）。
      enabled: true,
      thresholds: {
        statements: 99.95,
        branches: 96.7,
        'src/**/*.ts': { perFile: { statements: 80, branches: 73 } },
      },
      include: ['src/**/*.ts'],
      exclude: [
        'src/cli.ts',
        'src/config.ts',
        'src/experiment/**',
        'src/providers/anthropic.ts',
        'src/providers/types.ts',
      ],
    },
  },
});
