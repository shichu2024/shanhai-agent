import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, onTestFinished } from 'vitest';
import { Runtime } from '../src/runtime.js';
import { MockProvider, type MockScript } from '../src/providers/mock.js';
import type { RedactionPolicy } from '../src/modules/redaction.js';

export const WHITELIST = ['mock-model'];

export interface Harness {
  rt: Runtime;
  provider: MockProvider;
  dataDir: string;
  repoRoot: string;
}

/** 路径安全片段：仅保留 ASCII 字母数字/-/_，其余（含中文用例名）折叠为 '-' */
function pathFragment(value: string, maxLen: number): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxLen);
}

/**
 * 用例专属临时目录（TASK-348 测试稳定性专项）：`<tmpdir>/shanhai-t-<文件名>-<用例名 ASCII 片段>-<mkdtemp 随机后缀>`。
 * 每次调用路径唯一（含用例名 + 随机后缀），并在当前用例结束时清理（见 registerCleanup）。
 */
function makeTestDataDir(): string {
  const state = expect.getState() as { testPath?: string; currentTestName?: string };
  const fileBase = pathFragment(path.basename(state.testPath ?? 'unknown').replace(/\.test\.ts$/, ''), 40);
  const testBase = pathFragment(state.currentTestName ?? '', 40);
  const prefix = `shanhai-t-${fileBase}${testBase ? `-${testBase}` : ''}-`;
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/**
 * 用例结束即清理：先关 Runtime（释放 SQLite 句柄——Windows 下占用中的 .db 不可删），再删用例专属目录。
 * onTestFinished 在用例体（含其全部 awaited 异步）结束后、afterEach 之前执行，保证被测异步任务结束后再删；
 * 失败用例同样触发。describe 作用域共享 harness（用例体外创建）无「当前用例」可挂，退化为所在 suite 的 afterAll。
 * 清理为尽力而为：目录仍被同目录第二 Runtime 句柄占用时保留给 OS 临时目录回收，不反转用例结果。
 */
function registerCleanup(rt: Runtime, dataDir: string): void {
  const cleanup = (): void => {
    try {
      rt.close();
    } catch {
      // 已显式关闭（如恢复用例 rt.close() 后再起 rt2）：无需重复关闭
    }
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 目录仍被占用：不阻断用例
    }
  };
  if (expect.getState().currentTestName) {
    onTestFinished(cleanup);
  } else {
    afterAll(cleanup);
  }
}

export function makeHarness(
  script: MockScript = [],
  repoRoot = process.cwd(),
  extra: {
    redaction?: RedactionPolicy;
    dispatchRoll?: () => number;
    mcpServers?: Record<string, import('../src/mcp/client.js').McpServerConfig>;
    mcpTransportFactory?: (name: string, cfg: import('../src/mcp/client.js').McpServerConfig) => import('../src/mcp/client.js').McpTransport;
  } = {},
): Harness {
  const dataDir = makeTestDataDir();
  const provider = new MockProvider([...script]);
  const rt = Runtime.withProvider(provider, WHITELIST, dataDir, repoRoot, extra.redaction, extra.dispatchRoll, {
    mcpServers: extra.mcpServers,
    mcpTransportFactory: extra.mcpTransportFactory,
  });
  registerCleanup(rt, dataDir);
  rt.startup('test');
  return { rt, provider, dataDir, repoRoot };
}

/** 符合 A1/A2 且通过两层校验的最小 Spec 模板（C1/C3 用例基座） */
export function sampleSpec(overrides: {
  agentId?: string;
  tools?: { toolId: string; riskLevel: string; controlledFields?: unknown }[];
  modelPolicy?: Record<string, unknown>;
  outputContract?: Record<string, unknown>;
  inputContract?: Record<string, unknown>;
  extraTop?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  return {
    specVersion: '1',
    identity: {
      agentId: overrides.agentId ?? 'docs-analyst',
      name: '文档分析员',
      description: '对 docs/ 目录做只读分析并产出结构化摘要（C1 真实业务只读任务）',
      author: 'WP-B',
    },
    mission: {
      responsibilities: ['对指定文档集产出结构化摘要'],
      nonResponsibilities: ['修改任何文件内容'],
    },
    inputContract: overrides.inputContract ?? {
      type: 'object',
      properties: {
        topic: { type: 'string', minLength: 1, maxLength: 200 },
      },
      required: ['topic'],
      additionalProperties: false,
    },
    outputContract: overrides.outputContract ?? {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 500 },
        filesCovered: { type: 'integer', minimum: 0, maximum: 1000 },
        verdict: { type: 'string', enum: ['ok', 'needs-review'] },
      },
      required: ['summary', 'filesCovered', 'verdict'],
      additionalProperties: false,
    },
    modelPolicy: {
      allowedModels: ['mock-model'],
      maxModelCalls: 10,
      maxTokens: 100000,
      ...overrides.modelPolicy,
    },
    toolPolicy: {
      tools: overrides.tools ?? [{ toolId: 'docs-list', riskLevel: 'L0' }],
    },
    ...overrides.extraTop,
  };
}

export function validOutput(): Record<string, unknown> {
  return { summary: '覆盖 3 份规格文档，全部含冻结约束章节。', filesCovered: 3, verdict: 'ok' };
}

export function registerAndRelease(rt: Runtime, spec: Record<string, unknown>): string {
  const versionId = rt.registry.registerSpec(spec, 'test', validationDepsOf(rt));
  const agentId = (spec.identity as { agentId: string }).agentId;
  rt.registry.release(agentId, versionId, 'test');
  return versionId;
}

export function validationDepsOf(rt: Runtime) {
  return {
    getTool: (id: string) => {
      const t = rt.registry.getTool(id);
      return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
    },
    modelWhitelist: rt.gateway.modelWhitelist,
  };
}

export const validInput = { topic: '第一阶段设计文档定稿' };

/** 批次一用例基座：登记 L3 工具 + 挂实现（approvalPolicy=onHighRisk 路径） */
export function registerL3Tool(h: Harness, toolId = 'l3-op'): void {
  h.rt.registry.registerTool(
    {
      toolId, name: toolId, kind: 'builtin', riskLevel: 'L3',
      implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active',
    },
    'test',
  );
  h.rt.toolImpls.set(toolId, (args) => ({ ok: true, echo: args }));
}

/** 声明 L3 审批路径的 Spec（A1 §2.2 approvalPolicy） */
export function approvalSpec(agentId: string, overrides: { approvalPolicy?: Record<string, unknown> } = {}): Record<string, unknown> {
  return sampleSpec({
    agentId,
    tools: [{ toolId: 'l3-op', riskLevel: 'L3' }],
    extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000, ...overrides.approvalPolicy } },
  });
}

/** 批次三用例基座：持久化记忆 Spec（A1 §2.1 memoryPolicy.persistent；injection 缺省 = off） */
export function memorySpec(agentId: string, memoryPolicy: Record<string, unknown> = {}): Record<string, unknown> {
  return sampleSpec({
    agentId,
    extraTop: { memoryPolicy: { type: 'persistent', ...memoryPolicy } },
  });
}

/** 拆分构造密钥样例（源码零完整模式命中——T3 扫描惯例） */
export function fakeSecret(): string {
  return ['sk-ant-api', '03-xxxxxxxxxx', 'xxxxxxxxxxxxxx'].join('');
}
