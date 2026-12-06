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
    // 测试临时目录收口（TASK-351）：TEMP/TMP 重定向到本次运行专属根 + 结束整根删除
    // （机制说明见 tests/globalSetup.ts 文件头）。
    globalSetup: ['./tests/globalSetup.ts'],
    coverage: {
      provider: 'v8',
      // 覆盖率门禁（TASK-238 每日优化第三十批）：`npm test` 即生效（enabled: true），
      // statements 阈值从 coverage 数据（json-summary）计算，免疫 v5 text 报表
      // 省略行显示缺陷（TASK-174 备案 P3-①）。
      // 起步锚 95.5% = 当前基线 95.59% 减 0.09pp 保守余量；statements 一列
      // （循环单调门锚）。branches 自 TASK-369（第九十批）起设防，来历与配套规则
      // 见下方 branches 门段；lines 仍不设防（与 statements 同源重合，不另设重复门）。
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
      // branches 全局门（TASK-369 每日优化第九十批，TASK-363 评估裁决落地第一步）：
      // 先立全局门锁住地板，再按目录分梯队加固（加固梯队另批）。基线 340df82 实测
      // 91.66%（3485/3802，json-summary 口径），未覆盖 317 条按 TASK-363 评估 v2 口径
      // 分类：A 92（契约/类型/结构保证不可达）/ B 13（v8 ignore 关联）/
      // C 212（真实可测，占 2/3）。起步门 91.5 = 实测减 0.16pp 保守余量：
      // 门下允许未覆盖 323 条，现行余量 6 条。配套规则：
      //   ① 新代码过门条件 U ≤ 0.085T + 6（T=新增分支数、U=其中未覆盖数）——
      //      由「合并后全局 branches ≥ 91.5」推得，6 为现行余量取整保守；
      //   ② `v8 ignore` 注解行数上限 = 现行 24 行（全部 `/* v8 ignore next */` 形态）：
      //      新增注解须在 PR 内逐条说明结构性不可达依据并同步上调本上限，
      //      防以注解遮蔽缺口。
      // 棘轮轨迹：TASK-369 第九十批开门 91.5。
      // 逐文件地板门（TASK-243 每日优化第三十三批，TASK-174 备案 P3-① 落地）：
      // vitest v5 语义下根级 perFile: true 会使全局聚合阈值（99.95）逐文件执法，
      // 故逐文件门采用 glob 条目携带 perFile 对象形态（语义等价：匹配文件逐文件 statements 地板）。
      // 主地板 80：基线 f7c5009 实测（json-summary），排除下述备案例外后，
      // 最低真文件为 portal/ui/observeEvidencePage.ts 81.70%，地板 80 留 1.7pp 余量。
      // 备案例外（逐个说明，不为过门改测试；例外文件不设主地板）：
      //   src/types.ts —— 纯封闭集类型定义文件，唯一可执行语句（TERMINAL_STATUSES
      //     模块级 Set 常量）v8 口径实测 0/1，覆盖率统计结构性失真，不设地板。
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
      enabled: true,
      thresholds: {
        statements: 99.95,
        branches: 91.5,
        'src/**/!(types).ts': { perFile: { statements: 80 } },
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
