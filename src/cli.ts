#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Runtime, defaultDataDir } from './runtime.js';
import { queryT1, queryT2, queryT2Prime } from './evidence.js';
import { RegistrationError, REVIEW_ITEMS } from './modules/registry.js';
import { TaskCreationRejected } from './modules/taskManager.js';
import { ApprovalError } from './modules/approval.js';
import { buildAgentReport } from './modules/report.js';
import { EvidenceRefError } from './modules/evidenceStore.js';
import { CapabilityError, CAPABILITY_KINDS } from './modules/capabilityRegistry.js';
import { buildCapabilityTrend, TREND_BUCKET_UNITS, TrendError } from './modules/trend.js';
import { buildAgentInsight, parseEvidenceRefs } from './modules/insight.js';
import { connectMcpServer, type ToolCandidate } from './mcp/connect.js';
import { chatProviderOf, loadRuntimeConfig } from './config.js';
import { bootPortal, startPortalServer, parsePortalArgs, resolvePortalDataDir, printablePortalUrl } from './portal/server.js';
import { assertNoUnknownCommandFlags, CLI_COMMAND_FLAGS } from './cliFlags.js';
import { ProposalError, RsiError, buildEvidencePackFor, listRsiProposals, propose, registerFromProposal, reviewProposal, rsiMetrics, showRsiProposal, validateProposal } from './modules/rsi.js';
import { EvidencePackError, writeEvidencePack } from './modules/evidencePack.js';
import { HOLDOUT_DIR, HoldoutError, sealHoldout } from './modules/holdout.js';
import { ExperimentRunnerError } from './modules/experimentRunner.js';
import { retryWriteback, runNullControl, runProposalExperiment, runRsiChain, type IsolatedRuntime, type RsiRunOutcome } from './modules/rsiRun.js';
import { ResumeService, buildResumeSpawnArgs } from './portal/resume.js';
import { ChatService } from './portal/chatService.js';
import { shouldAutoOpenBrowser, buildPortalUrl, openBrowser } from './portal/browser.js';

// A5 §2 CLI 命令表（v1 + v1.1 增补命令族：review / approval / --resume / --force / --no-pointer）

const repoRoot = process.cwd();
const dataDir = process.env.SHANHAI_DATA_DIR ?? defaultDataDir(repoRoot);

function usage(): never {
  console.log(`shanhai — 山海司 Runtime CLI（规格驱动 Agent Runtime + 山海门户操作台 + 演进治理）

用法（未知旗标均 fail-fast 报错退出：顶层命令与 portal 同守；portal 另拒绝多余位置参数）：
  shanhai agent register [<spec.json>] [--by <who>] [--from-proposal <proposalId>] [--from-candidate <candidateId>]   （--from-proposal=实验 upheld 的提案机械合并注册为 Draft 版本，不需 spec.json；--from-candidate=候选↔版本关联显式回填）
  shanhai agent release <agentId> <versionId> [--no-pointer] [--by <who>]
  shanhai agent review <agentId> <versionId> [--by <who>] [--eval-id <runId>]（Draft→Reviewed，diff 检视清单逐项确认；提案来源版本须附 upheld 的准入实验）
  shanhai agent deprecate <agentId> <versionId> [--by <who>]
  shanhai agent rollback <agentId> <versionId> [--by <who>]
  shanhai agent canary set <agentId> <versionId> --weight N   （灰度目标须 Released 且 ≠ current）
  shanhai agent canary clear <agentId>
  shanhai agent promote <agentId>                              （canary→current + 清零；判据为建议，决定权留人）
  shanhai agent report <agentId> [--since <RFC3339>]          （分组通过率 + promote 判据 + 旁挂三单列）
  shanhai agent list <agentId>
  shanhai agent show <agentId> [<versionId>]
  shanhai agent card <agentId> [versionId]                            （Agent Card 只读派生导出；缺省当前指针版本，永不存储）
  shanhai agent insight <agentId> [versionId] [--since <RFC3339>] [--json]
                                                                     （自我认知报告：声明/断言/行为/限制四层拼合；只读制品永不存储）
  shanhai task create <agentId> <input.json> [--by <who>] [--draft|--reviewed]
  shanhai task run <taskId> [--strategy native|prompt] [--resume] [--resumed-by approve-spawn|manual-resume] [--no-recover]
                                                                     （--no-recover：本次启动只做内置工具登记、跳过崩溃恢复扫描——门户拉起的回合 / 续跑子进程专用，纵深豁免）
  shanhai task cancel <taskId> [--by <who>] [--force]              （--force = abort 立即中止/跨进程登记）
  shanhai task get <taskId>
  shanhai approval list [--pending]
  shanhai approval show <requestId>
  shanhai approval approve <requestId> [--by <who>] [--detach]     （只写 decision；默认前台 spawn resume）
  shanhai approval deny <requestId> [--by <who>] [--reason <text>]
  shanhai memory list [--agent <agentId>]                           （白泽记忆；顺带惰性全量校正）
  shanhai tool register --file <def.json> [--by <who>]              （登记/重登记工具；等级只升不降）
  shanhai tool list [--kind builtin|external] [--risk L0..L4]       （含来源/登记人/状态）
  shanhai tool show <toolId>
  shanhai tool retire <toolId> [--by <who>]                         （status=retired；调用点拦截）
  shanhai tool mcp connect <name> [--yes] [--by <who>]              （MCP 接入：发现→确认清单→批量登记；--yes 全按缺省 L3）
  shanhai evolution list                                            （女娲演进候选；顺带惰性聚合）
  shanhai evolution show <candidateId>
  shanhai evolution confirm <candidateId> [--proposed-change <text>]
  shanhai evolution dismiss <candidateId>
  shanhai evidence show <ref>                                        （证据单条解析；ref=<kind>:<id>，封闭枚举 task/trace_event/failure/memory/eval 预留位）
  shanhai evidence task <taskId>                                     （任务全链证据链：trace 对账 + failure/memory 关联 + 委托父子链；只读派生）
  shanhai capability list [--agent <id>] [--kind capability|limitation] [--status candidate|active|retired]
                                                                     （能力/限制断言清单；顺带 derived 惰性重算）
  shanhai capability add <agentId> --kind <capability|limitation> --statement <text|--statement-file <path>>
                                       [--evidence <ref,...>] [--by <who>]
                                                                     （登记 candidate；无证据=evidencePending 草稿，假证据整单拒）
  shanhai capability confirm <capabilityId> [--by <who>]             （candidate→active；强制证据 ≥1 且全可解析）
  shanhai capability retire <capabilityId> [--by <who>]              （→retired 无出边；candidate 退场即 dismiss 留痕）
  shanhai capability trend <agentId> [--since <RFC3339>] [--until <RFC3339>] [--bucket day|week]
                                                                     （能力趋势：时间桶只读现算；任务/失败面分母与 report 同落盘谓词）
  shanhai query t1 <taskId>
  shanhai query t2 <versionId>
  shanhai query t2p <versionId>                                    （T2′ 审批可举证）
  shanhai rsi evidence <agentId> [--version <versionId>] --from <RFC3339> --to <RFC3339> [--exclude-task <taskId>] [--holdout <generationId>]...
                                                                     （证据包：只读构造，写 experiments/rsi/evidence/；--exclude-task 可重复，传留出任务清单；--holdout 选留出集代，缺省排除最新已封存的正式代）
  shanhai rsi propose <agentId> --target <agentId> --evidence <path> --reviewer <agentId> [--version <versionId>] [--by <who>]
                                                                     （提案是数据不是指令：提案 Agent 任务产出补丁草案 → drafted；三方独立性准入）
  shanhai rsi validate <proposalId> [--by <who>]                    （闸 1：补丁白名单 + baseSpecHash 绑定 + 合并后注册校验；不过 → invalid）
  shanhai rsi review <proposalId> [--by <who>]                      （评审 Agent 任务：五项封闭清单 → approved | rejected）
  shanhai rsi list [--status <status>] [--agent <agentId>]
  shanhai rsi show <proposalId>                                    （提案行 + 证据包 + 合并后 Spec）
  shanhai rsi holdout seal --from <tasksFile> --by <who> [--generation <id>] [--demo]
                                                                     （封存一代留出集 → experiments/rsi/holdout/<id>/；已存在的代不得覆盖或追加；--demo=演示代，不作缺省留出集）
  shanhai rsi run --proposal <proposalId> [--n <N>] [--holdout <generationId>] [--budget <maxModelCalls>] [--max-wall-clock <ms>] [--by <who>]
                                                                     （准入实验：approved 提案 → 双臂对照 → 裁决回写提案行；报告 experiments/reports/rsi-<runId>.md）
  shanhai rsi run --null-control --agent <agentId> [--n <N>] [--version <versionId>] [--budget <maxModelCalls>] [--by <who>]
                                                                     （空对照：校准集、同 Spec 双臂、不占 K 名额、不回写；与 --proposal 互斥）
  shanhai rsi run --agent <agentId> --target <agentId> --reviewer <agentId> --from <RFC3339> --to <RFC3339> [--holdout <generationId>] [--n <N>] [--budget <maxModelCalls>] [--max-wall-clock <ms>] [--by <who>]
                                                                     （编排别名：取证 → 提案 → 闸 1 → 评审 → 准入实验，前台依次执行，不前进即停）
  shanhai rsi writeback <proposalId> --run <runId> [--by <who>]
                                                                     （回写重试：已裁决实验的结论回写失败后单独重试，不重跑实验、不占新名额；仍失败退出码 1）
  shanhai rsi metrics [--agent <agentId>]
                                                                     （§13.8 指标面板，只读：提案按状态计数 / 通过率与有效数、refuted 率并列 / 实验 uplift 与 Newcombe 区间 / 回滚率 / 每轮证据量 / 闸 1 与评审拒绝率；只聚合既有表与审计事件）
  shanhai portal [--port N] [--host H] [--dataDir <dir>] [--no-open] [--print-url] （山海门户：常驻本机操作台；缺省 127.0.0.1:7780；首启自动拉浏览器携 Token，--no-open 关闭；--print-url=打印带 Token 的访问 URL 后退出——浏览器新会话 Token 再取通道）

环境：SHANHAI_DATA_DIR（数据目录，默认 <repo>/data；门户可用 --dataDir 旗标覆盖，旗标优先于环境变量）；SHANHAI_CONFIG / config_local.json + 密钥环境变量（T3）`);
  process.exit(1);
}

/** 第六阶段批次一（§4.1 / §5.1 / D-42 / D-44）：shanhai portal——构造 Runtime + startup + 常驻 server
 * （D-42 修订，8-0：boot 无条件 startup；存活进程执行中的 Running 由 recover 活性判据跳过）
 * TASK-109：数据目录改为 resolvePortalDataDir（--dataDir 旗标 > SHANHAI_DATA_DIR > <repo>/data）——
 * 修复旗标被静默忽略的走查备案缺陷（原实现仅认环境变量）。 */
async function runPortal(rest: string[]): Promise<void> {
  const flags = parsePortalArgs(rest);
  const portalDataDir = resolvePortalDataDir(flags.dataDir, process.env, repoRoot);
  const config = loadRuntimeConfig();
  // TASK-113：--print-url=按需输出带 Token 的访问 URL 后直接退出——不启动服务、不写任何状态、
  // 不拉浏览器、不生成 Token（readPortalToken 只读）。缺省路径（不带旗标）绝不打印带 Token 的 URL。
  if (flags.printUrl) {
    console.log(`[portal] 门户访问 URL：${printablePortalUrl(flags, {
      dataDir: portalDataDir,
      configHost: config.portal?.host,
      configPort: config.portal?.port,
      configToken: config.portal?.token,
      env: process.env,
    })}`);
    console.log('[portal] Token 在 URL fragment 中：粘贴到浏览器打开即自动保存并从地址栏抹除；仅本地终端输出，请勿外传');
    return;
  }
  const rt = Runtime.fromConfig(portalDataDir, repoRoot);
  const boot = bootPortal(rt); // D-42 修订（8-0）：无条件 startup；存活任务跳过恢复的提示在 bootPortal 内打出
  // 第八阶段 8-1a（设计 V0.3 §4.3.4 / §5.7）：对话执行底座——门户只 spawn 独立 CLI 子进程，不在进程内执行任务主体。
  // 与门户写面共用同一 ResumeService（同一日志索引）；boot 之后做一次重启对账（写允许时刻，与 startup 同性质）；
  // HTTP / SSE 薄层（8-1b）接入同一实例；8-3：chat.* 配置键（historyTurns / agentId）与 bootstrap.provider（随 providers.* 配置）在此接线。回合 spawn 恒带 --no-recover（门户自身的 boot 已完成恢复扫描）。
  const resume = new ResumeService({ dataDir: portalDataDir, repoRoot });
  const chat = new ChatService({
    rt,
    by: config.portal?.operatorId ?? 'portal', // 写操作 who（与门户写面同源）
    spawnRun: (taskId, by, opts) => resume.spawnRun(taskId, by, opts),
    historyTurns: config.chat?.historyTurns,
  });
  chat.reconcileOnBoot();
  const handle = await startPortalServer(rt, {
    dataDir: portalDataDir,
    repoRoot,
    host: flags.host ?? config.portal?.host,
    port: flags.port ?? config.portal?.port,
    token: config.portal?.token,
    operatorId: config.portal?.operatorId, // 写操作 who 来源标记（缺省 'portal'，批次 6-3 §4.3）
    resume,
    chat, // 8-1b：HTTP / SSE 薄层接入同一 ChatService 实例（/api/chat 七端点 + 旧续跑入口收口）
    chatDefaultAgentId: config.chat?.agentId ?? undefined, // 8-3：bootstrap.defaultAgentId（用户仍显式选择，不自动分配）
    chatProvider: chatProviderOf(config), // 8-3：bootstrap.provider（name / demo）——演示横幅与首次使用指引分支依据
  });
  const bootNote = boot.liveOwnerCount > 0
    ? `${boot.liveOwnerCount} 个任务由存活进程执行中，已跳过恢复`
    : 'startup 完成';
  console.log(`[portal] 山海门户已启动：http://${handle.host}:${handle.port}/ （boot=${bootNote}）`);
  if (handle.tokenGenerated) {
    console.log(`[portal] 首次启动已自动生成门户 Token：${handle.token}`);
    console.log(`[portal] Token 已落 ${handle.tokenFile}（权限 0600；非 POSIX 平台权限位不适用）——API 请求需携带 Authorization: Bearer <token>`);
  }
  // TASK-96→TASK-128：每次启动自动拉起默认浏览器（Token 经 URL fragment 带外注入，前端读后即抹除）。
  // 文件托管形态恒拉起——会话随每次启动自动送达，用户无需理解或手动操作任何 Token；
  // 显式 config/env Token 不拉（配置方自持口令，护测试/CI）；--no-open 逃生口。
  if (flags.open !== false && shouldAutoOpenBrowser({ tokenGenerated: handle.tokenGenerated, tokenFile: handle.tokenFile })) {
    const opened = openBrowser(buildPortalUrl(handle.host, handle.port, handle.token));
    if (opened) {
      console.log(`[portal] 已自动打开默认浏览器：http://${handle.host}:${handle.port}/ （登录凭证自动送达，无需手动操作）`);
    } else {
      console.warn('[portal] 自动拉起浏览器失败（无 GUI 环境可加 --no-open 跳过）——可运行 shanhai portal --print-url 获取访问 URL');
    }
  }
  const shutdown = (): void => {
    console.log('[portal] 收到退出信号，关闭中……');
    void (async () => {
      try {
        await handle.close();
      } finally {
        chat.close(); // 8-1a：清除对话观察定时器（回合子进程 detached，继续执行）
        rt.close(); // SIGINT/SIGTERM → rt.close()（§5.1 步骤 4）
        process.exit(0);
      }
    })();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main(): Promise<void> {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  if (!cmd) usage();
  if (cmd === 'portal') return runPortal(process.argv.slice(3)); // sub 变体会吞掉首个旗标，这里取完整参数段
  // TASK-127：顶层命令族未知旗标 fail-fast（先于 Runtime 构造——不建库不写状态，零副作用）；
  // portal 子路径已由 parsePortalArgs 内建守卫覆盖（TASK-116），此处不重复。
  assertNoUnknownCommandFlags(cmd, sub, rest);
  // 第八阶段 8-1a（设计 V0.3 §4.3.4 步骤 3）：`task run --no-recover`——启动只做内置工具登记、跳过崩溃恢复扫描
  // （回合 / 续跑子进程专用；旗标合法性已由上方守卫裁决——其它命令带该旗标此前已 fail-fast 退出）。
  const noRecover = cmd === 'task' && sub === 'run' && rest.includes('--no-recover');
  const rt = Runtime.fromConfig(dataDir, repoRoot);
  rt.startup('cli', noRecover ? { recover: false } : {});
  const by = flagValue(rest, '--by') ?? 'cli';
  const pos = positional(rest);
  const maxWallClockMs = intFlag(rest, '--max-wall-clock', 1);

  switch (cmd) {
    case 'agent': {
      if (sub === 'register') {
        // 9-2（TASK-461）：--from-proposal = 实验 upheld 的提案机械合并注册（不需 spec.json；仅 upheld，读不到 rationale / expectedEffect）
        const proposalId = flagValue(rest, '--from-proposal');
        if (proposalId) {
          const out = registerFromProposal(rt, { proposalId, by });
          console.log(JSON.stringify({ ok: true, versionId: out.versionId, proposalId, source: 'proposal', diff: out.diff }, null, 2));
          break;
        }
        const file = pos[0];
        if (!file || !existsSync(file)) usage();
        const spec = JSON.parse(readFileSync(file, 'utf8'));
        const versionId = rt.registry.registerSpec(spec, by, validationDeps(rt));
        // §4.4-3（批次三，D-22）：--from-candidate 显式回填候选↔版本关联（不自动关联——决定留人）
        const fromCandidate = flagValue(rest, '--from-candidate');
        if (fromCandidate) {
          const row = rt.evolutions.attachDerivedVersion(fromCandidate, versionId);
          console.log(JSON.stringify({ ok: true, versionId, derivedFromCandidate: fromCandidate, derivedVersionIds: JSON.parse(row.derivedVersionIds) }, null, 2));
        } else {
          console.log(JSON.stringify({ ok: true, versionId }, null, 2));
        }
      } else if (sub === 'release') {
        const [agentId, versionId] = pos;
        if (!agentId || !versionId) usage();
        rt.registry.release(agentId, versionId, by, { noPointer: rest.includes('--no-pointer') });
        console.log(JSON.stringify({ ok: true, agentId, versionId, op: 'release', noPointer: rest.includes('--no-pointer') }, null, 2));
      } else if (sub === 'review') {
        const [agentId, versionId] = pos;
        if (!agentId || !versionId) usage();
        // A5 §1 v1.1：自动生成 diff 报告 → 人工按 5 项清单逐项确认
        const diff = rt.registry.buildReviewDiff(agentId, versionId);
        console.log(`\n=== review 检视清单（diff 基线：${diff.diffAgainst ?? '无上一 Released 版本'}）===`);
        for (const item of diff.items) {
          const mark = item.flag === 'red' ? ' [标红]' : item.flag === 'yellow' ? ' [标黄]' : '';
          console.log(`  ${item.item}${mark} ${item.changed ? '变化' : '无变化'}：${item.detail}`);
        }
        const checklist = await confirmChecklist(diff.items.map((i) => i.item));
        if (checklist === null) {
          console.error(JSON.stringify({ ok: false, error: '检视确认被中止——不迁移（Draft 保持）' }));
          process.exit(1);
        }
        const result = rt.registry.review(agentId, versionId, by, checklist, flagValue(rest, '--eval-id'));
        console.log(JSON.stringify({ ok: true, agentId, versionId, status: 'reviewed', diffAgainst: result.diffAgainst }, null, 2));
      } else if (sub === 'deprecate' || sub === 'rollback') {
        const [agentId, versionId] = pos;
        if (!agentId || !versionId) usage();
        rt.registry[sub](agentId, versionId, by);
        console.log(JSON.stringify({ ok: true, agentId, versionId, op: sub }, null, 2));
      } else if (sub === 'canary') {
        const op = pos[0];
        if (op === 'set') {
          const [agentId, versionId] = pos.slice(1);
          const weight = Number(flagValue(rest, '--weight'));
          if (!agentId || !versionId || !Number.isInteger(weight)) usage();
          rt.registry.canarySet(agentId, versionId, weight, by);
          console.log(JSON.stringify({ ok: true, agentId, versionId, weight, op: 'canary-set' }, null, 2));
        } else if (op === 'clear') {
          const [agentId] = pos.slice(1);
          if (!agentId) usage();
          rt.registry.canaryClear(agentId, by);
          console.log(JSON.stringify({ ok: true, agentId, op: 'canary-clear', canary: rt.registry.getCanary(agentId) }, null, 2));
        } else usage();
      } else if (sub === 'promote') {
        const [agentId] = pos;
        if (!agentId) usage();
        const versionId = rt.registry.promote(agentId, by);
        console.log(JSON.stringify({ ok: true, agentId, versionId, op: 'promote', canary: rt.registry.getCanary(agentId) }, null, 2));
      } else if (sub === 'report') {
        const [agentId] = pos;
        if (!agentId) usage();
        const report = buildAgentReport((rt as unknown as { db: import('better-sqlite3').Database }).db, agentId, {
          since: flagValue(rest, '--since') ?? undefined,
          t1: (taskId) => queryT1(rt, taskId), // 健康面板 T1 P95 实测采样（批次四 DoD-①，§4.8 条件触发监测）
        });
        console.log(JSON.stringify(report, null, 2));
      } else if (sub === 'list') {
        const [agentId] = pos;
        if (!agentId) usage();
        console.log(JSON.stringify(
          rt.registry.listVersions(agentId).map(({ versionId, version, contentHash, status, registeredAt }) => ({ versionId, version, contentHash, status, registeredAt })),
          null, 2,
        ));
      } else if (sub === 'show') {
        const [agentId, maybeVersion] = pos;
        if (!agentId) usage();
        const versionId = maybeVersion ?? rt.registry.getPointer(agentId);
        if (!versionId) usage();
        const row = rt.registry.getVersion(versionId);
        if (!row) {
          console.error(JSON.stringify({ ok: false, error: `版本不存在：${versionId}` }));
          process.exit(1);
        }
        console.log(JSON.stringify({ ...row, specSnapshot: JSON.parse(row.specSnapshot) }, null, 2));
      } else if (sub === 'card') {
        // 批次四（§4.5，D-33）：Agent Card 只读派生导出——缺省当前指针版本；派生制品永不存储
        const [agentId, maybeVersion] = pos;
        if (!agentId) usage();
        console.log(JSON.stringify(rt.registry.agentCard(agentId, maybeVersion), null, 2));
      } else if (sub === 'insight') {
        // 第五阶段批次三（§4.4，D-40/D-41）：自我认知报告——四层拼合只读制品，永不存储。
        // 缺省人类可读摘要；--json 导出完整结构（归档是人动作，非系统行为）。
        const [agentId, maybeVersion] = pos;
        if (!agentId) usage();
        const insight = buildAgentInsight(
          { db: (rt as unknown as { db: import('better-sqlite3').Database }).db, trace: rt.trace, registry: rt.registry, capabilities: rt.capabilities },
          agentId,
          { versionId: maybeVersion, since: flagValue(rest, '--since') ?? undefined },
        );
        if (rest.includes('--json')) {
          console.log(JSON.stringify(insight, null, 2));
        } else {
          const last = insight.behavior.buckets[insight.behavior.buckets.length - 1];
          console.log(`=== 自我认知报告 ${insight.agentId} @ ${insight.versionId}（生成于 ${insight.generatedAt}；只读现算，永不存储）===`);
          const declared = insight.declared;
          console.log(`[声明面] mission=${JSON.stringify((declared.mission as { responsibilities?: string[] }).responsibilities ?? [])} nonGoals=${JSON.stringify(declared.nonGoals ?? [])} tools=${(declared.tools as unknown[]).length} 项（specVersion=${String(declared.specVersion)} contentHash=${String(declared.contentHash).slice(0, 12)}…）`);
          console.log(`[断言面] active: capability ${insight.assertions.active.counts.capability} / limitation ${insight.assertions.active.counts.limitation}；open candidates ${insight.assertions.openCandidates.total}（evidencePending ${insight.assertions.openCandidates.evidencePending}）${insight.assertions.emptyHint ? `——${insight.assertions.emptyHint}` : ''}`);
          for (const e of insight.assertions.active.entries) {
            console.log(`  · [${e.kind}/${e.origin}] ${e.statement}（证据 ${e.evidenceCount} 条）`);
          }
          console.log(`[行为面] 缺省近 ${30} 天窗（since=${insight.behavior.since}，day 桶）：${insight.behavior.status === 'insufficient-sample' ? insight.behavior.insufficientNote : `${insight.behavior.buckets.length} 桶，最新桶 ${last ? last.key : '-'}：任务 ${last ? last.tasks.total : 0} / 通过率 ${last && last.tasks.contractPassRate !== null ? last.tasks.contractPassRate.toFixed(3) : 'null（无分母不假装）'}`}`);
          console.log(`[限制与证据摘要] limitation 条目 ${insight.limitations.entries.length}；各面证据引用计数 ${JSON.stringify(insight.limitations.evidenceSummary)}（不展开 payload）`);
        }
      } else usage();
      break;
    }
    case 'task': {
      if (sub === 'create') {
        const [agentId, inputFile] = pos;
        if (!agentId || !inputFile || !existsSync(inputFile)) usage();
        const input = JSON.parse(readFileSync(inputFile, 'utf8'));
        const taskId = rt.tasks.createTask(agentId, input, by, {
          allowDraft: rest.includes('--draft'),
          allowReviewed: rest.includes('--reviewed'),
        });
        console.log(JSON.stringify({ ok: true, taskId }, null, 2));
      } else if (sub === 'run') {
        const [taskId] = pos;
        if (!taskId) usage();
        const strategyFlag = flagValue(rest, '--strategy');
        const strategy = strategyFlag === 'native' || strategyFlag === 'prompt' ? strategyFlag : null;
        if (rest.includes('--resume')) {
          const resumedByFlag = flagValue(rest, '--resumed-by');
          const row = await rt.tasks.runTask(taskId, strategy, {
            resume: true,
            resumedBy: resumedByFlag === 'approve-spawn' ? 'approve-spawn' : 'manual-resume',
          });
          console.log(JSON.stringify({
            ok: true, taskId, status: row.status, terminalFailureClass: row.terminalFailureClass,
            modelCallCount: row.modelCallCount, tokensUsed: row.tokensUsed,
          }, null, 2));
          if (row.status === 'paused') {
            const pending = rt.approvals.pendingForTask(taskId);
            console.error(`任务挂起等待审批（requestId=${pending?.requestId ?? '?'}；approve 后由 resume 进程续跑）`);
            process.exitCode = 3; // exit code 提示「awaiting approval」（F-1 流）
          }
        } else {
          const row = await rt.tasks.runTask(taskId, strategy);
          console.log(JSON.stringify({
            ok: true, taskId, status: row.status, terminalFailureClass: row.terminalFailureClass,
            modelCallCount: row.modelCallCount, tokensUsed: row.tokensUsed,
          }, null, 2));
          if (row.status === 'paused') {
            const pending = rt.approvals.pendingForTask(taskId);
            console.error(`任务挂起等待审批（requestId=${pending?.requestId ?? '?'}；approve 后由 resume 进程续跑）`);
            process.exitCode = 3;
          }
        }
      } else if (sub === 'cancel') {
        const [taskId] = pos;
        if (!taskId) usage();
        const result = rt.tasks.cancel(taskId, by, { force: rest.includes('--force') });
        console.log(JSON.stringify({ ok: true, ...result }, null, 2));
      } else if (sub === 'get') {
        const [taskId] = pos;
        if (!taskId) usage();
        console.log(JSON.stringify(rt.tasks.getTask(taskId), null, 2));
      } else usage();
      break;
    }
    case 'approval': {
      if (sub === 'list') {
        console.log(JSON.stringify(rt.approvals.list({ pendingOnly: rest.includes('--pending') }), null, 2));
      } else if (sub === 'show') {
        const [requestId] = pos;
        if (!requestId) usage();
        console.log(JSON.stringify(rt.approvals.show(requestId), null, 2));
      } else if (sub === 'approve') {
        const [requestId] = pos;
        if (!requestId) usage();
        const { taskId } = rt.approvals.approve(requestId, by);
        // R-1：approve 只写 decision（任务保持 Paused）；默认前台 spawn resume，--detach 可选（manual-resume 兜底）
        if (rest.includes('--detach')) {
          console.log(JSON.stringify({ ok: true, requestId, taskId, decision: 'approved', spawned: false, note: '--detach：任务停留 Paused，由 task run --resume 手动续跑' }, null, 2));
        } else if (rt.conversations.turnOfTask(taskId) !== null) {
          // 8-1b（TASK-424 反方 P2-④ 收口）：对话回合的续跑入口统一为 ChatService（槽位 / executor / 前置校验）——
          // 前台 approve-spawn 旁路并发度 1，拒绝并指引用户到门户对话页续跑；decision 已写入，exit ≠ 0 表示请求的 spawn 未发生
          console.log(JSON.stringify({ ok: true, requestId, taskId, decision: 'approved', spawned: false, note: '回合任务请在门户对话页续跑（approval approve --detach 可只写裁决）' }, null, 2));
          process.exitCode = 2;
        } else {
          console.log(JSON.stringify({ ok: true, requestId, taskId, decision: 'approved', spawned: true, resumedBy: 'approve-spawn' }, null, 2));
          // 批次 6-4 P3-① 收口：spawn 参数经 buildResumeSpawnArgs 单一构造——透传 process.execArgv
          // （对齐 resume.ts 先例：开发态 tsx 直跑 argv[1]=.ts 须复现装载旗标；dist 态 execArgv=[] 行为不变）。
          const child = spawn(
            process.execPath,
            buildResumeSpawnArgs(taskId, 'approve-spawn', by, {
              cliEntry: path.resolve(process.argv[1] ?? 'dist/cli.js'),
              execArgv: process.execArgv,
            }),
            { stdio: 'inherit' },
          );
          const code: number = await new Promise((resolve) => {
            child.on('exit', (c) => resolve(c ?? 0));
            child.on('error', () => resolve(1));
          });
          if (code !== 0) {
            console.error(`resume 进程退出码 ${code}（spawn 失败不影响任务状态与 decision——task run --resume ${taskId} 手动续跑兜底）`);
            process.exitCode = code;
          }
        }
      } else if (sub === 'deny') {
        const [requestId] = pos;
        if (!requestId) usage();
        const { taskId } = rt.approvals.deny(requestId, by, flagValue(rest, '--reason') ?? undefined);
        console.log(JSON.stringify({ ok: true, requestId, taskId, decision: 'denied', taskStatus: 'cancelled', cancelReason: 'approval_denied' }, null, 2));
      } else usage();
      break;
    }
    case 'tool': {
      if (sub === 'register') {
        const file = flagValue(rest, '--file');
        if (!file || !existsSync(file)) usage();
        const def = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        rt.registry.registerTool(
          {
            toolId: String(def.toolId),
            name: String(def.name ?? def.toolId),
            kind: def.kind === 'external' ? 'external' : 'builtin',
            riskLevel: def.riskLevel as 'L0' | 'L1' | 'L2' | 'L3' | 'L4',
            implVersion: String(def.implVersion ?? '0.1.0'),
            paramSchema: typeof def.paramSchema === 'string' ? def.paramSchema : JSON.stringify(def.paramSchema ?? {}),
            controlledFieldsSchema: def.controlledFieldsSchema === undefined || def.controlledFieldsSchema === null
              ? null
              : (typeof def.controlledFieldsSchema === 'string' ? def.controlledFieldsSchema : JSON.stringify(def.controlledFieldsSchema)),
            status: def.status === 'retired' ? 'retired' : 'active',
            ...(def.source !== undefined ? { source: String(def.source) } : {}),
            ...(def.registeredBy !== undefined ? { registeredBy: String(def.registeredBy) } : {}),
            ...(def.description !== undefined ? { description: String(def.description) } : {}),
          },
          by,
        );
        console.log(JSON.stringify({ ok: true, toolId: def.toolId, op: rt.registry.getTool(String(def.toolId)) ? 'reregistered' : 'registered' }, null, 2));
      } else if (sub === 'list') {
        const kindFlag = flagValue(rest, '--kind');
        const riskFlag = flagValue(rest, '--risk');
        console.log(JSON.stringify(
          rt.registry.listTools({
            kind: kindFlag === 'builtin' || kindFlag === 'external' ? kindFlag : undefined,
            riskLevel: riskFlag && /^L[0-4]$/.test(riskFlag) ? (riskFlag as 'L0') : undefined,
          }).map(({ toolId, name, kind, riskLevel, status, source, registeredBy, registeredAt }) => ({ toolId, name, kind, riskLevel, status, source: source ?? null, registeredBy: registeredBy ?? null, registeredAt })),
          null, 2,
        ));
      } else if (sub === 'show') {
        const [toolId] = pos;
        if (!toolId) usage();
        const row = rt.registry.getTool(toolId);
        if (!row) {
          console.error(JSON.stringify({ ok: false, error: `工具不存在：${toolId}` }));
          process.exit(1);
        }
        console.log(JSON.stringify({ ...row, paramSchema: JSON.parse(row.paramSchema) }, null, 2));
      } else if (sub === 'retire') {
        const [toolId] = pos;
        if (!toolId) usage();
        rt.registry.retireTool(toolId, by);
        console.log(JSON.stringify({ ok: true, toolId, status: 'retired' }, null, 2));
      } else if (sub === 'mcp') {
        if (pos[0] !== 'connect') usage();
        const name = pos[1];
        if (!name) usage();
        const yes = rest.includes('--yes');
        const result = await connectMcpServer(
          { registry: rt.registry, servers: rt.mcpServers, who: by },
          name,
          { yes, confirm: yes ? undefined : confirmMcpLevels },
        );
        if (result.aborted) {
          console.error(JSON.stringify({ ok: false, error: '确认清单被中止——不登记（零副作用）' }));
          process.exit(1);
        }
        console.log(JSON.stringify({
          ok: true, serverName: result.serverName, serverInfo: result.serverInfo,
          spawnMs: result.spawnMs, listMs: result.listMs,
          registered: result.registrations.map((r) => ({ toolId: r.toolId, riskLevel: r.riskLevel })),
          specSnippet: JSON.parse(result.specSnippet),
        }, null, 2));
      } else usage();
      break;
    }
    case 'memory': {
      if (sub === 'list') {
        // 顺带执行惰性全量校正（§4.4-3-②，与审批超时惰性判定同一模式）
        const agentId = flagValue(rest, '--agent');
        console.log(JSON.stringify(rt.memories.list(agentId ?? undefined), null, 2));
      } else usage();
      break;
    }
    case 'evolution': {
      // §4.5-6（批次三，D-24）：policiesOf 消费 registry 单一实现（回溯全量倒序，已弃用版本声明仍统治）
      const policiesOf = (agentId: string) => rt.registry.evolutionPolicyOf(agentId);
      if (sub === 'list') {
        rt.evolutions.aggregateRepeatedFailures(policiesOf); // 惰性聚合（F-6）
        console.log(JSON.stringify(rt.evolutions.list(), null, 2));
      } else if (sub === 'show') {
        const [candidateId] = pos;
        if (!candidateId) usage();
        // 批次 6-4 P3 收口（批次二瑕疵）：候选不存在时不再打印 null/exit 0——
        // 与门户 GET /api/evolution/:id 404 语义对齐：stderr 结构化 not_found + exit 1（tool show 同款先例）
        const row = rt.evolutions.get(candidateId);
        if (!row) {
          console.error(JSON.stringify({ ok: false, code: 'not_found', message: `演进候选不存在（无候选可展示）：${candidateId}` }));
          process.exit(1);
        }
        console.log(JSON.stringify(row, null, 2));
      } else if (sub === 'confirm') {
        const [candidateId] = pos;
        if (!candidateId) usage();
        const row = rt.evolutions.confirm(candidateId, by, flagValue(rest, '--proposed-change') ?? undefined);
        console.log(JSON.stringify({ ok: true, candidateId: row.candidateId, status: row.status, note: '产物新版本由人工起草：register → review → release --no-pointer → canary set' }, null, 2));
      } else if (sub === 'dismiss') {
        const [candidateId] = pos;
        if (!candidateId) usage();
        const row = rt.evolutions.dismiss(candidateId, by);
        console.log(JSON.stringify({ ok: true, candidateId: row.candidateId, status: row.status }, null, 2));
      } else usage();
      break;
    }
    case 'evidence': {
      // 第五阶段批次一（§4.1，D-35）：Evidence Store 只读派生存取层——零写入；结构化错误不静默
      if (sub === 'show') {
        const [ref] = pos;
        if (!ref) usage();
        try {
          const result = rt.evidence.show(ref);
          if (!result.ok) {
            console.error(JSON.stringify({ ok: false, code: result.code, ref: result.ref, error: result.message }, null, 2));
            process.exit(1);
          }
          console.log(JSON.stringify(result, null, 2));
        } catch (err) {
          if (err instanceof EvidenceRefError) {
            console.error(JSON.stringify({ ok: false, code: err.code, ref: err.ref, error: err.message }, null, 2));
            process.exit(1);
          }
          throw err;
        }
      } else if (sub === 'task') {
        const [taskId] = pos;
        if (!taskId) usage();
        const result = rt.evidence.taskEvidence(taskId);
        if (!result.ok) {
          console.error(JSON.stringify({ ok: false, code: result.code, ref: result.ref, error: result.message }, null, 2));
          process.exit(1);
        }
        console.log(JSON.stringify(result, null, 2));
      } else usage();
      break;
    }
    case 'capability': {
      // 第五阶段批次二（§4.2，D-37/D-38）：Capability/Limitation Registry——结构化断言 + 人工确认制
      if (sub === 'list') {
        const kindFlag = flagValue(rest, '--kind');
        const statusFlag = flagValue(rest, '--status');
        const rows = rt.capabilities.list({
          agent: flagValue(rest, '--agent') ?? undefined,
          kind: (CAPABILITY_KINDS as readonly string[]).includes(kindFlag ?? '') ? (kindFlag as 'capability') : undefined,
          status: ['candidate', 'active', 'retired'].includes(statusFlag ?? '') ? (statusFlag as 'candidate') : undefined,
        });
        console.log(JSON.stringify(rows.map((r) => {
          const refs = parseEvidenceRefs(r.evidenceRefs);
          return {
            capabilityId: r.capabilityId,
            agentId: r.agentId,
            kind: r.kind,
            origin: r.origin,
            statement: r.statement,
            statementDigest: r.statementDigest,
            status: r.status,
            evidenceRefs: refs,
            evidencePending: refs.length === 0,
            createdAt: r.createdAt,
            decidedAt: r.decidedAt,
            decidedBy: r.decidedBy,
          };
        }), null, 2));
      } else if (sub === 'add') {
        const [agentId] = pos;
        const kind = flagValue(rest, '--kind');
        const statementFile = flagValue(rest, '--statement-file');
        const statementText = statementFile ? readFileSync(statementFile, 'utf8') : flagValue(rest, '--statement');
        if (!agentId || !kind || statementText === null || statementText === undefined) usage();
        const evidenceFlag = flagValue(rest, '--evidence');
        const row = rt.capabilities.add({
          agentId, kind, statement: statementText,
          evidence: evidenceFlag ? evidenceFlag.split(',').map((s) => s.trim()).filter((s) => s.length > 0) : [],
          by,
        });
        console.log(JSON.stringify({
          ok: true, capabilityId: row.capabilityId, status: row.status,
          evidencePending: parseEvidenceRefs(row.evidenceRefs).length === 0,
        }, null, 2));
      } else if (sub === 'confirm') {
        const [capabilityId] = pos;
        if (!capabilityId) usage();
        const row = rt.capabilities.confirm(capabilityId, by);
        console.log(JSON.stringify({ ok: true, capabilityId: row.capabilityId, status: row.status, decidedAt: row.decidedAt, decidedBy: row.decidedBy }, null, 2));
      } else if (sub === 'retire') {
        const [capabilityId] = pos;
        if (!capabilityId) usage();
        const row = rt.capabilities.retire(capabilityId, by);
        console.log(JSON.stringify({ ok: true, capabilityId: row.capabilityId, status: row.status, decidedAt: row.decidedAt, decidedBy: row.decidedBy }, null, 2));
      } else if (sub === 'trend') {
        // 第五阶段批次三（§4.3，D-39）：能力趋势——纯只读时间桶现算（零存储零迁移）
        const [agentId] = pos;
        if (!agentId) usage();
        const bucketFlag = flagValue(rest, '--bucket');
        const trend = buildCapabilityTrend(
          (rt as unknown as { db: import('better-sqlite3').Database }).db,
          rt.trace,
          agentId,
          {
            since: flagValue(rest, '--since') ?? undefined,
            until: flagValue(rest, '--until') ?? undefined,
            bucket: (TREND_BUCKET_UNITS as readonly string[]).includes(bucketFlag ?? '') ? (bucketFlag as 'day' | 'week') : undefined,
          },
        );
        console.log(JSON.stringify(trend, null, 2));
      } else usage();
      break;
    }
    case 'query': {
      if (sub === 't1') {
        const [taskId] = pos;
        if (!taskId) usage();
        console.log(JSON.stringify(queryT1(rt, taskId), null, 2));
      } else if (sub === 't2') {
        const [versionId] = pos;
        if (!versionId) usage();
        console.log(JSON.stringify(queryT2(rt, versionId), null, 2));
      } else if (sub === 't2p') {
        const [versionId] = pos;
        if (!versionId) usage();
        console.log(JSON.stringify(queryT2Prime(rt, versionId), null, 2));
      } else usage();
      break;
    }
    case 'rsi': {
      // 9-2（TASK-461）+ 9-2b（TASK-462）：提案链编排——证据包 / 提案 / 闸 1 / 评审 / 清单 / 详情；留出集封存与实验运行（准入实验 / 空对照 / 编排别名）；9-3（TASK-463）：已裁决实验回写失败的单独重试；release / canary / promote / rollback 仍走 agent 命令面（人工发布门）
      const p = positionalsOf(rest, ['--by', ...(CLI_COMMAND_FLAGS[`rsi ${sub ?? ''}`]?.valueFlags ?? [])]);
      if (sub === 'evidence') {
        const [agentId] = p;
        const from = flagValue(rest, '--from');
        const to = flagValue(rest, '--to');
        if (!agentId || !from || !to) usage();
        const pack = buildEvidencePackFor(rt, {
          agentId,
          versionId: flagValue(rest, '--version') ?? undefined,
          window: { from, to },
          excludeTaskIds: new Set(valuesOf(rest, '--exclude-task')),
          holdoutGenerationId: flagValue(rest, '--holdout') ?? undefined,
          repoRoot,
        });
        const file = writeEvidencePack(pack, repoRoot);
        const { holdoutGenerationId, holdoutTasks } = pack.sources.excluded;
        console.log(JSON.stringify({
          ok: true,
          file,
          agentId: pack.agentId,
          versionId: pack.versionId,
          contentHash: pack.contentHash,
          aggregates: pack.aggregates,
          holdoutGenerationId,
          holdoutTasks,
          ...(holdoutGenerationId === null ? { note: '未排除留出集：没有已封存的正式留出集代' } : {}),
        }, null, 2));
      } else if (sub === 'propose') {
        const [agent] = p;
        const target = flagValue(rest, '--target');
        const evidence = flagValue(rest, '--evidence');
        const reviewer = flagValue(rest, '--reviewer');
        if (!agent || !target || !evidence || !reviewer) usage();
        console.log(JSON.stringify({ ok: true, ...(await propose(rt, { agent, target, version: flagValue(rest, '--version') ?? undefined, reviewer, evidence, by })) }, null, 2));
      } else if (sub === 'validate') {
        if (!p[0]) usage();
        const out = await validateProposal(rt, { proposalId: p[0], by });
        console.log(JSON.stringify({ ...out }, null, 2));
      } else if (sub === 'review') {
        if (!p[0]) usage();
        console.log(JSON.stringify({ ok: true, proposal: await reviewProposal(rt, { proposalId: p[0], by }) }, null, 2));
      } else if (sub === 'list') {
        console.log(JSON.stringify({ ok: true, proposals: listRsiProposals(rt, { status: flagValue(rest, '--status') ?? undefined, targetAgentId: flagValue(rest, '--agent') ?? undefined }) }, null, 2));
      } else if (sub === 'show') {
        if (!p[0]) usage();
        console.log(JSON.stringify({ ok: true, ...showRsiProposal(rt, p[0]) }, null, 2));
      } else if (sub === 'holdout') {
        if (p[0] !== 'seal') usage();
        const from = flagValue(rest, '--from');
        if (!from) usage();
        const sealed = sealHoldout(repoRoot, { from, by, generation: flagValue(rest, '--generation') ?? undefined, demo: rest.includes('--demo') });
        console.log(JSON.stringify({
          ok: true,
          generationId: sealed.manifest.generationId,
          taskCount: sealed.manifest.taskCount,
          demo: sealed.manifest.demo,
          warnings: sealed.manifest.warnings,
          dir: path.join(HOLDOUT_DIR, sealed.manifest.generationId),
        }, null, 2));
      } else if (sub === 'run') {
        // 9-2b（TASK-462）：准入实验 / 空对照 / 编排别名——三者互斥，按旗标分流；前置拒绝由模块入口抛出（不落实验行）
        const proposalId = flagValue(rest, '--proposal');
        const nullControl = rest.includes('--null-control');
        const agent = flagValue(rest, '--agent');
        if (proposalId !== null && nullControl) usage();
        const budget = intFlag(rest, '--budget', 0);
        const runContext = {
          by,
          repoRoot,
          ...(budget === undefined ? {} : { budget: { maxModelCalls: budget } }),
          ...(maxWallClockMs === undefined ? {} : { maxWallClockMs }),
          // 隔离 Runtime 与控制 Runtime 出自同一份配置（同一模型白名单、同一工具面）；数据目录为仓库内 experiment-runs/ 下本轮专用目录，
          // 不得落在证据目录（控制库 dataDir）之内——运行器断言
          openIsolated: (): IsolatedRuntime => {
            const isolated = Runtime.fromConfig(path.join(repoRoot, 'experiment-runs', `rsi-${Date.now()}-${process.pid}`), repoRoot);
            isolated.startup('rsi');
            return { rt: isolated, close: () => isolated.close() };
          },
        };
        const n = intFlag(rest, '--n', 1);
        if (nullControl) {
          if (agent === null) usage();
          const outcome = await runNullControl(rt, { ...runContext, agentId: agent, ...(n === undefined ? {} : { n }), version: flagValue(rest, '--version') ?? undefined });
          // 出口与 --proposal 同一口径：ok = 已裁决；实验行 failed 或已裁决后的收尾失败都退出码 1
          console.log(JSON.stringify({ ok: outcome.status === 'judged', ...outcome }, null, 2));
          reportRunExit(outcome);
        } else if (proposalId !== null) {
          const outcome = await runProposalExperiment(rt, { ...runContext, proposalId, ...(n === undefined ? {} : { n }), holdoutGenerationId: flagValue(rest, '--holdout') ?? undefined });
          console.log(JSON.stringify({ ok: outcome.status === 'judged', ...outcome }, null, 2));
          reportRunExit(outcome);
        } else {
          const target = flagValue(rest, '--target');
          const reviewer = flagValue(rest, '--reviewer');
          const from = flagValue(rest, '--from');
          const to = flagValue(rest, '--to');
          if (agent === null || target === null || reviewer === null || from === null || to === null) usage();
          const chain = await runRsiChain(rt, { ...runContext, agentId: agent, target, reviewer, from, to, ...(n === undefined ? {} : { n }), holdoutGenerationId: flagValue(rest, '--holdout') ?? undefined });
          console.log(JSON.stringify({ ok: !chain.stopped, ...chain }, null, 2));
          if (chain.stopped) process.exitCode = 1;
        }
      } else if (sub === 'writeback') {
        // 9-3（TASK-463）：只重试提案行回写——不重跑实验、不占新名额；仍失败 → ok=false、退出码 1
        const runId = flagValue(rest, '--run');
        if (!p[0] || !runId) usage();
        const outcome = retryWriteback(rt, { proposalId: p[0], runId, by });
        console.log(JSON.stringify(outcome, null, 2));
        if (!outcome.ok) process.exitCode = 1;
      } else if (sub === 'metrics') {
        // 9-4（TASK-464）：§13.8 指标面板——只读聚合既有表与审计事件；--agent 只看该 Agent 的提案与发布/回滚事件
        const agentFilter = flagValue(rest, '--agent');
        console.log(JSON.stringify({ ok: true, ...rsiMetrics(rt, agentFilter === null ? {} : { agentId: agentFilter }) }, null, 2));
      } else usage();
      break;
    }
    default:
      usage();
  }
  // 批次 6-4（P3-① 收口实测发现）：命令结束时释放 Runtime——MCP bridge 按需 spawn 的子进程
  // 句柄若不释放，进程在命令完成后仍被事件循环持有不退出（task run 执行 external 工具后挂死；
  // approval approve 前台 spawn 等待子进程退出同受影响）。portal 路径不受影响（SIGINT/SIGTERM 释放）。
  rt.close();
}

/** MCP connect 确认清单（§4.2-1 manual 档）：逐工具评级确认（回车 = 缺省 L3；n = 中止）；返回 null = 中止 */
async function confirmMcpLevels(candidates: ToolCandidate[]): Promise<Record<string, 'L0' | 'L1' | 'L2' | 'L3'> | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string) => new Promise<string>((resolve) => rl.question(q, (a) => resolve(a.trim())));
  const levels: Record<string, 'L0' | 'L1' | 'L2' | 'L3'> = {};
  try {
    console.log(`\n=== MCP 确认清单（server=${candidates[0]?.toolId.split('__')[0] ?? '?'}；缺省勾选 L3；readOnlyHint 仅建议不自动降级）===`);
    for (const c of candidates) {
      console.log(`  ${c.toolId}——${c.description || c.name}${c.readOnlyHint ? ' [readOnlyHint→可考虑 L1/L2]' : ''}${Object.keys(c.paramRanges).length > 0 ? ` [受控字段候选 ${JSON.stringify(c.paramRanges)}]` : ''}`);
    }
    for (const c of candidates) {
      const answer = await ask(`工具 ${c.toolId} 评级（回车=L3 / L0-L3 / n 中止）: `);
      if (answer === 'n') return null;
      if (answer !== '' && !/^L[0-3]$/.test(answer)) {
        console.log('仅接受回车（缺省 L3）、L0-L3 或 n（中止）');
        return null;
      }
      levels[c.toolId] = answer === '' ? 'L3' : (answer as 'L0' | 'L1' | 'L2' | 'L3');
    }
    return levels;
  } finally {
    rl.close();
  }
}

/** 检视清单逐项交互确认（manual 档，A5 §1）；返回 null = 用户中止 */
async function confirmChecklist(items: readonly string[]): Promise<{ item: string; verdict: boolean; note?: string }[] | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string) => new Promise<string>((resolve) => rl.question(q, (a) => resolve(a.trim().toLowerCase())));
  const checklist: { item: string; verdict: boolean; note?: string }[] = [];
  try {
    for (const item of REVIEW_ITEMS) {
      void items;
      const answer = await ask(`检视项 [${item}] 是否通过？(y/n) `);
      if (answer !== 'y' && answer !== 'n') {
        console.log('仅接受 y/n（不通过即拒绝迁移）');
        return null;
      }
      checklist.push({ item, verdict: answer === 'y' });
    }
    return checklist;
  } finally {
    rl.close();
  }
}

function validationDeps(rt: Runtime) {
  return {
    getTool: (id: string) => {
      const t = rt.registry.getTool(id);
      return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
    },
    modelWhitelist: rt.gateway.modelWhitelist,
  };
}

function positional(args: string[]): string[] {
  return args.filter((a) => !a.startsWith('--'));
}

function flagValue(args: string[], flag: string): string | null {
  const i = args.indexOf(flag);
  return i >= 0 ? (args[i + 1] ?? null) : null;
}

/** rsi run 的退出码：实验行未裁决，或已裁决但收尾失败（提案回写 / 报告落盘）→ 1 */
function reportRunExit(outcome: RsiRunOutcome): void {
  if (outcome.status !== 'judged' || outcome.afterJudgeFailure !== null) process.exitCode = 1;
}

/** 整数旗标（缺省 undefined；非整数或小于 min → usage）：--n / --budget / --max-wall-clock */
function intFlag(args: string[], flag: string, min: number): number | undefined {
  const raw = flagValue(args, flag);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) usage();
  return value;
}

/** 同一值旗标的全部取值（可重复旗标，如 rsi evidence --exclude-task） */
function valuesOf(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1] !== undefined) out.push(args[++i]);
  return out;
}

/** 位置参数（剔除给定值旗标及其取值；未列入的旗标名照旧保留，由调用方按缺参处理） */
function positionalsOf(args: string[], valueFlags: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valueFlags.includes(args[i])) {
      i++;
      continue;
    }
    if (!args[i].startsWith('--')) out.push(args[i]);
  }
  return out;
}

main().catch((err) => {
  if (err instanceof RegistrationError || err instanceof TaskCreationRejected) {
    console.error(JSON.stringify({ ok: false, error: err.message, issues: err.issues }, null, 2));
  } else if (err instanceof ApprovalError) {
    console.error(JSON.stringify({ ok: false, error: err.message, code: err.code, detail: err.detail ?? null }, null, 2));
  } else if (err instanceof CapabilityError) {
    console.error(JSON.stringify({ ok: false, error: err.message, code: err.code, detail: err.detail }, null, 2));
  } else if (err instanceof TrendError) {
    console.error(JSON.stringify({ ok: false, error: err.message, code: err.code, detail: err.detail }, null, 2));
  } else if (err instanceof EvidencePackError || err instanceof HoldoutError || err instanceof ExperimentRunnerError) {
    console.error(JSON.stringify({ ok: false, error: err.message, code: err.code }, null, 2));
  } else if (err instanceof RsiError || err instanceof ProposalError) {
    console.error(JSON.stringify({ ok: false, error: err.message, code: err.code, issues: (err as RsiError).issues ?? null }, null, 2));
  } else {
    console.error(JSON.stringify({ ok: false, error: (err as Error).message ?? String(err) }, null, 2));
  }
  process.exit(1);
});
