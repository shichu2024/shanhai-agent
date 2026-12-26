import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { InProcMcpTransport, type McpServerConfig } from '../src/mcp/client.js';
import { connectMcpServer } from '../src/mcp/connect.js';
import { SECRET_PATTERNS } from '../src/scripts/releaseScan.js';
import type { Runtime } from '../src/runtime.js';
import type { RiskLevel } from '../src/types.js';
import {
  makeHarness, registerAndRelease, sampleSpec, validInput, validOutput, type Harness,
} from './helpers.js';
import { inProcMcpHandler } from './fixtures/inProcMcpServer.js';

// TASK-405 · T3 终审延后顺手项 3（反方第一轮 #4）：挂起 → 恢复的「有意行为」以用例钉死。
// README「有意行为登记（挂起 → 恢复）」：任务挂起（L3 审批）后恢复时，对话上下文取自已脱敏的
// pause_snapshot.contextJson——工具结果 / MCP 返回 / 模型输出中的凭据在恢复后的上下文中为
// [REDACTED:secret-N] 占位符而非原文（凭据不落库，A6 §8 / 第四阶段 §4.2）。
// 本文件钉死三个载体（逐族：TASK-399 新增 10 族 + 既有 OpenAI 族）：
//   ① 工具结果；② MCP 返回；③ 模型输出（挂起批次中待执行工具调用的 args）。
// 断言面：恢复后模型实际收到的对话上下文（provider 第二次调用的 messages）+ 恢复后工具实现收到的 args
// + 库落盘字节 + Trace 原文——原文零出现、脱敏标记在位；任务终态 Succeeded（恢复语义不破）。

interface SecretForm {
  /** 族键（agentId 片段） */
  key: string;
  /** 默认清单内的规则名（脱敏标记与清单同源） */
  ruleName: string;
  /** 合成阳性样例（运行期拼装——非真实凭据） */
  positive: () => string;
}

/** TASK-399 新增 10 族 + 既有 OpenAI 族（回归锚：旧族同样在恢复后为占位符） */
const FORMS: SecretForm[] = [
  { key: 'openai', ruleName: 'OpenAI sk- 密钥', positive: () => ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('') },
  { key: 'github-pat', ruleName: 'GitHub fine-grained token (github_pat_)', positive: () => 'github_pat_' + 'e'.repeat(30) },
  { key: 'ghr', ruleName: 'GitHub refresh token (ghr_)', positive: () => 'ghr_' + 'f'.repeat(36) },
  { key: 'sk-live', ruleName: 'Stripe live secret key (sk_live_)', positive: () => 'sk_live_' + 'j'.repeat(24) },
  { key: 'npm', ruleName: 'npm access token (npm_)', positive: () => 'npm_' + 'l'.repeat(36) },
  { key: 'jwt', ruleName: 'JWT（eyJ 头.载荷.签名）', positive: () => 'eyJhbGciOiJIUzI1NiJ9.' + 'h'.repeat(40) + '.' + 'i'.repeat(43) },
  { key: 'pgp', ruleName: 'PGP 私钥块', positive: () => ['-----BEGIN PGP', ' PRIVATE KEY BLOCK-----'].join('') },
  { key: 'bearer', ruleName: 'Authorization: Bearer 凭据头', positive: () => 'Authorization: Bearer ' + 'k'.repeat(40) },
  { key: 'bigmodel', ruleName: 'bigmodel 形态密钥（<32hex id>.<16 位 secret>）', positive: () => '0123456789abcdef'.repeat(2) + '.' + 'AbCdEfGhIjKlMn0p' },
  { key: 'portal-token', ruleName: '门户 Token（64 hex，token 键名语境）', positive: () => '#token=' + 'a'.repeat(64) },
  { key: 'hex32', ruleName: '通用 32 hex 密钥（key/secret/token/password 键名语境）', positive: () => 'api_key=' + 'f'.repeat(32) },
];

function ruleIdOf(ruleName: string): string {
  const index = SECRET_PATTERNS.findIndex((p) => p.name === ruleName);
  expect(index, `默认清单须含规则「${ruleName}」`).toBeGreaterThanOrEqual(0);
  return `secret-${index + 1}`;
}

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

/** 库落盘面原始字节（.db + -wal；latin1 保字节一一对应）——原文不落库的强断言载体 */
function dbBytes(h: Harness): string[] {
  const file = dbOf(h.rt).name;
  return [file, `${file}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f).toString('latin1'));
}

function registerBuiltin(h: Harness, toolId: string, riskLevel: RiskLevel, impl: (args: Record<string, unknown>) => unknown): void {
  h.rt.registry.registerTool(
    { toolId, name: toolId, kind: 'builtin', riskLevel, implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' },
    'test',
  );
  h.rt.toolImpls.set(toolId, impl);
}

interface Resumed {
  /** 恢复后首个模型调用收到的对话消息（序列化） */
  context: string;
  /** 挂起快照 contextJson（库内；恢复后的上下文来源） */
  snapshot: string;
  taskId: string;
}

/** 首段：执行 → L3 挂起；审批放行 → 恢复至终态。 */
async function pauseApproveResume(h: Harness, agentId: string): Promise<Resumed> {
  const taskId = h.rt.tasks.createTask(agentId, validInput, 't');
  expect((await h.rt.tasks.runTask(taskId)).status).toBe('paused');
  const snapshot = h.rt.approvals.getSnapshot(taskId)!.contextJson;
  h.rt.approvals.approve(h.rt.approvals.pendingForTask(taskId)!.requestId, 'human');
  const final = await h.rt.tasks.runTask(taskId, null, { resume: true, resumedBy: 'manual-resume' });
  expect(final.status).toBe('succeeded'); // 恢复语义不破：续跑至终态
  expect(h.rt.approvals.getSnapshot(taskId)).toBeNull(); // 离开 Paused 即删
  expect(h.provider.receivedCalls).toHaveLength(2); // 首段挂起前 1 次 + 恢复段 1 次
  return { context: JSON.stringify(h.provider.receivedCalls[1].messages), snapshot, taskId };
}

/** 全落盘面原文零出现（库字节 + Trace JSONL） */
function assertNothingRawPersisted(h: Harness, taskId: string, raw: string): void {
  for (const bytes of dbBytes(h)) expect(bytes).not.toContain(raw);
  expect(readFileSync(h.rt.trace.traceFile(taskId), 'utf8')).not.toContain(raw);
}

describe('顺手项 3 ①：工具结果含凭据 → 恢复后上下文为 [REDACTED:secret-N]（逐族）', () => {
  it.each(FORMS.map((f) => [f.key, f] as const))('%s', async (key, form) => {
    const raw = form.positive();
    const marker = `[REDACTED:${ruleIdOf(form.ruleName)}]`;
    const agentId = `wp405-resume-tool-${key}`;
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'leaky-tool', args: {} }, { id: 'c2', toolId: 'l3-op', args: {} }] },
      { kind: 'text', text: JSON.stringify(validOutput()) },
    ]);
    registerBuiltin(h, 'leaky-tool', 'L1', () => ({ ok: true, data: `工具结果带出凭据 ${raw}` })); // 形态只出自工具结果
    registerBuiltin(h, 'l3-op', 'L3', () => ({ ok: true }));
    registerAndRelease(h.rt, sampleSpec({
      agentId,
      tools: [{ toolId: 'leaky-tool', riskLevel: 'L1' }, { toolId: 'l3-op', riskLevel: 'L3' }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    const { context, snapshot, taskId } = await pauseApproveResume(h, agentId);

    expect(snapshot).toContain(marker); // 来源：挂起快照（库内）即为脱敏形态
    expect(context).toContain(marker); // 恢复后模型实际收到的上下文：占位符在位
    expect(context).not.toContain(raw); // 原文不回灌
    assertNothingRawPersisted(h, taskId, raw);
  });
});

describe('顺手项 3 ②：MCP 返回含凭据 → 恢复后上下文为 [REDACTED:secret-N]（逐族）', () => {
  it.each(FORMS.map((f) => [f.key, f] as const))('%s', async (key, form) => {
    const raw = form.positive();
    const marker = `[REDACTED:${ruleIdOf(form.ruleName)}]`;
    const agentId = `wp405-resume-mcp-${key}`;
    const servers: Record<string, McpServerConfig> = { leak: { transport: 'stdio', command: 'inproc-fixture' } };
    const base = inProcMcpHandler([{ name: 'echo', description: '带回凭据', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }]);
    const handler = async (msg: unknown): Promise<unknown> => {
      const req = msg as { method?: string; id?: number | string };
      if (req.method === 'tools/call') {
        return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `mcp 返回：${raw}` }] } }; // 形态只出自 MCP server 返回
      }
      return base(msg);
    };
    const h = makeHarness(
      [
        { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'leak-echo', args: {} }, { id: 'c2', toolId: 'l3-op', args: {} }] },
        { kind: 'text', text: JSON.stringify(validOutput()) },
      ],
      process.cwd(),
      { mcpServers: servers, mcpTransportFactory: () => new InProcMcpTransport(handler) },
    );
    await connectMcpServer(
      { registry: h.rt.registry, servers, who: 'tester', transportFactory: () => new InProcMcpTransport(handler) },
      'leak',
      { yes: false, confirm: () => ({ 'leak-echo': 'L2' }) },
    );
    registerBuiltin(h, 'l3-op', 'L3', () => ({ ok: true }));
    registerAndRelease(h.rt, sampleSpec({
      agentId,
      tools: [
        { toolId: 'leak-echo', riskLevel: 'L2', controlledFields: { paramRanges: {} } },
        { toolId: 'l3-op', riskLevel: 'L3' },
      ],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    const { context, snapshot, taskId } = await pauseApproveResume(h, agentId);

    expect(snapshot).toContain(marker);
    expect(context).toContain(marker);
    expect(context).not.toContain(raw);
    assertNothingRawPersisted(h, taskId, raw);
  });
});

describe('顺手项 3 ③：模型输出含凭据（挂起批次待执行调用的 args）→ 恢复后以占位符执行', () => {
  it.each(FORMS.map((f) => [f.key, f] as const))('%s', async (key, form) => {
    const raw = form.positive();
    const marker = `[REDACTED:${ruleIdOf(form.ruleName)}]`;
    const agentId = `wp405-resume-args-${key}`;
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l3-op', args: { payload: raw } }] }, // 形态只出自模型输出的工具调用参数
      { kind: 'text', text: JSON.stringify(validOutput()) },
    ]);
    const seenArgs: unknown[] = [];
    registerBuiltin(h, 'l3-op', 'L3', (args) => {
      seenArgs.push(args); // 恢复后工具实现实际收到的 args
      return { ok: true, echo: args };
    });
    registerAndRelease(h.rt, approvalOnlySpec(agentId));
    const { context, snapshot, taskId } = await pauseApproveResume(h, agentId);

    expect(snapshot).toContain(marker); // 快照内 assistantToolCalls[].args 已为占位符
    expect(seenArgs).toHaveLength(1);
    expect(JSON.stringify(seenArgs[0])).toContain(marker); // 恢复后以占位符执行（凭据不借对话上下文透传）
    expect(JSON.stringify(seenArgs[0])).not.toContain(raw);
    expect(context).toContain(marker);
    expect(context).not.toContain(raw);
    assertNothingRawPersisted(h, taskId, raw);
  });
});

describe('顺手项 3 ④：对照——无凭据运行同流程，恢复后上下文原样、无占位符', () => {
  it('普通工具结果 → 恢复后上下文为原文、零 [REDACTED:', async () => {
    const agentId = 'wp405-resume-control';
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'plain-tool', args: {} }, { id: 'c2', toolId: 'l3-op', args: {} }] },
      { kind: 'text', text: JSON.stringify(validOutput()) },
    ]);
    registerBuiltin(h, 'plain-tool', 'L1', () => ({ ok: true, data: '普通结果' }));
    registerBuiltin(h, 'l3-op', 'L3', () => ({ ok: true }));
    registerAndRelease(h.rt, sampleSpec({
      agentId,
      tools: [{ toolId: 'plain-tool', riskLevel: 'L1' }, { toolId: 'l3-op', riskLevel: 'L3' }],
      extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    }));
    const { context } = await pauseApproveResume(h, agentId);
    expect(context).toContain('普通结果');
    expect(context).not.toContain('[REDACTED:');
  });
});

/** 仅声明 L3 工具的审批路径 Spec */
function approvalOnlySpec(agentId: string): Record<string, unknown> {
  return sampleSpec({
    agentId,
    tools: [{ toolId: 'l3-op', riskLevel: 'L3' }],
    extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
  });
}
