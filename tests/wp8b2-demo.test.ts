import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BUILTIN_TOOL_DEFS, createBuiltinImpls } from '../src/tools/builtin.js';
import { DemoChatProvider } from '../src/providers/demoChat.js';
import type { ChatRequest, ToolDeclaration } from '../src/providers/types.js';
import type { ToolImpl } from '../src/modules/toolExecutor.js';
import type { TraceEnvelope } from '../src/modules/traceRecorder.js';
import { Runtime } from '../src/runtime.js';
import { isPlainRecord, makeTempDir } from './helpers.js';

// 第八阶段批次 8B-2（设计 V0.3a §12.6 / §12.7 ③；TASK-455）：带审批的委托演示——
//   chat-assistant-demo 委托 chat-worker-demo，worker 含一次审批级工具（work-confirm，L3，无副作用），
//   演示流 = 对话内批准子任务 → 续跑子回合 → 续跑主回合 → 主助手回复。
//   现有内置工具里能触发 L3 审批的只有 task-delegate（worker 再委托被运行期按深度拒绝，不出审批），
//   故新增一个无副作用的内置 L3 工具承载「worker 含一次审批」。

type Json = Record<string, unknown>;
export const WORK_CONFIRM = 'work-confirm';

function loadSpec(name: string): Json {
  return JSON.parse(readFileSync(path.resolve('specs', name), 'utf8')) as Json;
}

describe('8B-2 内置审批级演示工具 work-confirm', () => {
  it('BUILTIN_TOOL_DEFS 含 work-confirm（L3，参数仅可选 note）；createBuiltinImpls 的实现无副作用，回显 note', () => {
    const def = BUILTIN_TOOL_DEFS.find((t) => t.toolId === WORK_CONFIRM);
    expect(def).toMatchObject({ toolId: WORK_CONFIRM, riskLevel: 'L3' });
    const schema = JSON.parse(def!.paramSchema) as Json;
    expect(schema.required).toEqual([]);
    const impls = createBuiltinImpls(process.cwd());
    const impl = impls.get(WORK_CONFIRM) as ToolImpl;
    expect(impl({ note: '请确认' })).toMatchObject({ confirmed: true, note: '请确认' });
    expect(impl({})).toMatchObject({ confirmed: true });
  });
});

describe('8B-2 演示提供方：worker 声明 work-confirm 时先调用它，工具结果返回后回复', () => {
  const p = new DemoChatProvider();
  const decl: ToolDeclaration[] = [
    { name: 'docs-list', description: '列出文档', inputSchema: { type: 'object' } },
    { name: WORK_CONFIRM, description: '确认', inputSchema: { type: 'object' } },
  ];
  const user = (message: string, tools: ToolDeclaration[]): ChatRequest => ({
    modelId: 'demo-chat', system: 's', temperature: 0, maxOutputTokens: 16, callTimeoutMs: 1000, tools,
    messages: [{ role: 'user', text: JSON.stringify({ message, conversationId: 'c', turnNo: 1, historyBlock: '' }) }],
  });

  it('未声明 work-confirm（主助手形态）→ 行为不变：含「委托」且未声明 task-delegate → 文本回复；列出文档 → 不调用 work-confirm', async () => {
    expect((await p.chat(user('请委托处理', [decl[0]]))).kind).toBe('text');
    const res = await p.chat(user('列出文档', [decl[0]]));
    expect(res.kind).toBe('tool_use');
    if (res.kind === 'tool_use') expect(res.calls[0].toolId).toBe('docs-list');
  });

  it('声明 work-confirm 的 Agent（worker）收到任何本轮消息 → tool_use work-confirm（参数空对象）', async () => {
    for (const message of ['请委托处理', '列出文档', '你好']) {
      const res = await p.chat(user(message, [decl[1]]));
      expect(res.kind, message).toBe('tool_use');
      if (res.kind === 'tool_use') expect(res.calls[0], message).toMatchObject({ toolId: WORK_CONFIRM, args: {} });
    }
  });
});

describe('8B-2 演示 Spec 与端到端演示流（chat-assistant-demo → chat-worker-demo）', () => {
  function makeRt(): { rt: Runtime; close: () => void } {
    const dir = makeTempDir('spec', () => rt.close());
    const rt = Runtime.withProvider(new DemoChatProvider(), ['demo-chat', 'glm-4.6'], dir, process.cwd());
    rt.startup('test');
    for (const name of ['chat-assistant-demo.json', 'chat-worker-demo.json']) {
      const spec = loadSpec(name);
      const versionId = rt.registry.registerSpec(spec, 'test', {
        getTool: (id) => {
          const t = rt.registry.getTool(id);
          return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
        },
        modelWhitelist: rt.gateway.modelWhitelist,
      });
      const agentId = isPlainRecord(spec.identity) ? spec.identity.agentId : undefined;
      if (typeof agentId !== 'string') throw new Error(`${name} 的 identity.agentId 应为字符串`);
      rt.registry.release(agentId, versionId, 'test');
    }
    return { rt, close: () => rt.close() };
  }

  it('chat-worker-demo.json 声明 work-confirm L3（唯一 L3 工具，仍无 task-delegate）；主助手白名单仍仅 chat-worker-demo', () => {
    const worker = loadSpec('chat-worker-demo.json');
    const tools = (worker.toolPolicy as Json).tools as Array<{ toolId: string; riskLevel: string }>;
    expect(tools).toEqual([{ toolId: 'docs-list', riskLevel: 'L0' }, { toolId: 'docs-read', riskLevel: 'L0' }, { toolId: WORK_CONFIRM, riskLevel: 'L3' }]);
    expect(tools.some((t) => t.toolId === 'task-delegate')).toBe(false);
    const main = ((loadSpec('chat-assistant-demo.json').toolPolicy as Json).tools as Json[]).find((t) => t.toolId === 'task-delegate');
    expect(main).toMatchObject({ controlledFields: { targetWhitelist: ['chat-worker-demo'] } });
  });

  it('演示流：主助手委托挂起审批 → 批准 → 子任务在 work-confirm 挂起 → 批准子任务并续跑子回合 → 续跑主回合 → 主助手回复含子任务摘要', async () => {
    const { rt, close } = makeRt();
    const rootId = rt.tasks.createTask('chat-assistant-demo', { message: '请委托处理', conversationId: 'c-demo', turnNo: 1, historyBlock: '' }, 'test');
    expect((await rt.tasks.runTask(rootId)).status).toBe('paused');
    rt.approvals.approve(rt.approvals.pendingForTask(rootId)!.requestId, 'human');

    expect((await rt.tasks.runTask(rootId, null, { resume: true })).status).toBe('paused');
    const delegated = rt.trace.readEvents(rootId).find((e) => e.eventType === 'task_delegated') as unknown as { childTaskId: string } | undefined;
    expect(delegated).toBeDefined();
    const childId = delegated!.childTaskId;
    expect(rt.tasks.getTask(childId)).toMatchObject({ status: 'paused', parentTaskId: rootId, agentId: 'chat-worker-demo' });
    expect(rt.approvals.pendingForTask(rootId)).toBeNull();

    rt.approvals.approve(rt.approvals.pendingForTask(childId)!.requestId, 'human');
    expect((await rt.tasks.runTask(childId, null, { resume: true })).status).toBe('succeeded');

    const root = await rt.tasks.runTask(rootId, null, { resume: true });
    expect(root.status).toBe('succeeded');
    // 主回合续跑走幂等重入：读到子任务终局（task_delegation_completed），回复带上子任务摘要（工具结果 = 子任务状态 + output 摘要）
    const rootEvents = rt.trace.readEvents(rootId);
    expect(rootEvents.some((e) => e.eventType === 'task_delegation_completed')).toBe(true);
    // 主回合的最终回复（task_succeeded 的 output.reply）里带着 task-delegate 调用成功的结果
    const replyHasDelegationResult = (e: TraceEnvelope): boolean => {
      if (e.eventType !== 'task_succeeded' || !isPlainRecord(e.output) || typeof e.output.reply !== 'string') return false;
      return /task-delegate → .*"status":"succeeded"/.test(e.output.reply);
    };
    expect(rootEvents.some(replyHasDelegationResult)).toBe(true);
    close();
  });
});
