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
 * 测试树临时目录的唯一入口（TASK-350：`tests/**` 内直接调用 mkdtempSync 仅允许出现在本文件，由直建棘轮测试守卫）。
 * 路径 `<tmpdir>/shanhai-t-<文件名>-<用例名 ASCII 片段>[-<label>]-<mkdtemp 随机后缀>`；
 * 每次调用路径唯一（含用例名 + 随机后缀），并在当前用例 / 所在 suite 结束时清理（见 registerCleanupDir）。
 * `label` 保留原直建前缀的可读片段（如 srv / cfg / scan）；`release` 为删目录前须先执行的句柄释放
 * （rt.close / 等 detached 子进程退出）——目录先于句柄创建时，release 以闭包引用后续赋值的句柄变量。
 */
export function makeTempDir(label?: string, release?: () => unknown): string {
  const state = expect.getState() as { testPath?: string; currentTestName?: string };
  const fileBase = pathFragment(path.basename(state.testPath ?? 'unknown').replace(/\.test\.ts$/, ''), 40);
  const testBase = pathFragment(state.currentTestName ?? '', 40);
  const labelPart = label ? `-${pathFragment(label, 24)}` : '';
  const prefix = `shanhai-t-${fileBase}${testBase ? `-${testBase}` : ''}${labelPart}-`;
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  registerCleanupDir(dir, release);
  return dir;
}

/**
 * 临时目录清理挂载——创建点仅支持两种（TASK-348 P3-4 注记）：
 *  ① 用例体内创建（含用例体直接 awaited 的辅助函数）→ `onTestFinished`：在 afterEach 之后、按登记逆序执行
 *     （vitest 5 sequence.hooks=stack），故文件级 afterEach（如 servers.forEach(stopPortalServer)）必先于本清理；
 *  ② describe 作用域创建 → 所在 suite 的 `afterAll`（无「当前用例」可挂，退化挂载，清理粒度为 suite）；
 *  ③ `beforeEach` 内创建：未定义——onTestFinished 在 hook 内调用会抛错，禁止在此创建。
 * 清理顺序硬性：先 `release()`（释放被测句柄），再删目录——Windows 下被 SQLite / 子进程日志句柄占用的目录不可删。
 * 清理为尽力而为：目录仍被其他句柄占用（如同目录第二 Runtime 未关闭）时保留给 OS 临时目录回收，不反转用例结果。
 */
function registerCleanupDir(dataDir: string, release?: () => unknown): void {
  const cleanup = async (): Promise<void> => {
    try {
      await release?.();
    } catch {
      // 句柄已释放：无需重复关闭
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

/**
 * 等待 detached 子进程退出（最多 timeoutMs，超时放行——清理尽力而为）：
 * resume 子进程继承的日志句柄位于用例临时目录内，Windows 下进程退出前目录不可删。
 * 存活判定 process.kill(pid, 0)（signal 0 仅探测存在性，不发送信号）。
 */
export async function waitForProcessExit(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive || Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * harness 清理：先关 Runtime（释放 SQLite 句柄——Windows 下占用中的 .db 不可删），再删用例专属目录。
 * onTestFinished 在用例体（含其全部 awaited 异步）结束后执行，保证被测异步任务结束后再删；失败用例同样触发。
 * 创建点规则见 registerCleanupDir（用例体内 → onTestFinished；describe 作用域 → 所在 suite 的 afterAll；
 * beforeEach 内未定义）。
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
  const dataDir = makeTempDir();
  const provider = new MockProvider([...script]);
  const rt = Runtime.withProvider(provider, WHITELIST, dataDir, repoRoot, extra.redaction, extra.dispatchRoll, {
    mcpServers: extra.mcpServers,
    mcpTransportFactory: extra.mcpTransportFactory,
  });
  registerCleanup(rt, dataDir);
  rt.startup('test');
  return { rt, provider, dataDir, repoRoot };
}

/** 值是普通对象（非 null、非数组）时按 Record<string, unknown> 使用；sampleSpec() 的返回类型里各字段都是 unknown */
export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
