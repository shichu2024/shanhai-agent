import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { makeTempDir } from './helpers.js';
import { DEFAULT_MCP_CONNECT_TIMEOUT_MS, type McpTransport } from '../src/mcp/client.js';
import { McpToolBridge } from '../src/mcp/bridge.js';
import { ToolExecutor } from '../src/modules/toolExecutor.js';

// TASK-401 每日优化第一百零四批 · F-02：initialize 挂死型 server 重复 spawn、孤儿进程不回收
// （P2，来源 TASK-396 安全审查 4E1）。缺陷形态：clientFor 无单飞——连接未完成不入 clients，
// 同一 server 的每次 attempt 各自 spawn 一个子进程，bridge.close() 对「未入 clients」的连接不回收。
// 裁定口径（本文件钉死）：
//   ① 单飞：同 server 的并发连接复用同一个进行中的连接 Promise（握手只进行一次）；
//   ② 连接失败（握手应答 error / 握手期连接级失败 / 已建立连接的连接级失败）→ 条目摘除，下次调用重建；
//   ③ close() 回收在途握手的 transport，等待方拿到结构化失败；close 后调用桥终局，不再建立连接；
//   ④ 挂死型 server：一次逻辑调用（maxAttempts=3）只 spawn 1 个子进程，bridge.close() 后存活 0。
// 子进程一律按 PID 核验与回收（不按映像名）。

interface FakePlan {
  /** initialize 应答前的闸门（放行前不应答——模拟慢启动 / 挂死） */
  gate?: Promise<void>;
  /** initialize 应答为 JSON-RPC error（模拟握手失败） */
  initError?: { code: number; message: string };
  /** close() 是否经连接级错误通道通知在途请求（stdio 形态 = 是；无视 close 的夹具 = 否） */
  errorOnClose?: boolean;
  /** close() 落定前的等待（模拟 stdio 关闭宽限——握手超时的拒绝时刻 = 握手超时 + 宽限） */
  closeGraceMs?: number;
  /** tools/call 应答前的闸门（放行前不应答——请求在途） */
  callGate?: Promise<void>;
  /** 前 N 次 tools/call 应答 JSON-RPC error（工具级失败，非连接级） */
  callErrors?: number;
}

interface RpcRequest {
  id: number;
  method?: string;
  params?: { name?: string };
}

/** 可编排的 MCP transport 替身：initialize / tools/call 应答形状由 plan 给定；close / 连接级失败可观测 */
class FakeTransport implements McpTransport {
  sent: RpcRequest[] = [];
  closeCount = 0;
  /** close() 已落定（关闭宽限结束）；与 closeCount（被调用次数）区分 */
  closed = false;
  private dead = false;
  private listener: ((msg: unknown) => void) | null = null;
  private errorListener: ((err: Error) => void) | null = null;

  constructor(private plan: FakePlan = {}) {}

  send(message: object): void {
    const req = message as RpcRequest;
    this.sent.push(req);
    void this.respond(req);
  }

  private async respond(req: RpcRequest): Promise<void> {
    if (req.method === 'tools/call') {
      await this.plan.callGate;
      if ((this.plan.callErrors ?? 0) > 0) {
        this.plan = { ...this.plan, callErrors: this.plan.callErrors! - 1 };
        this.deliver({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: '工具级错误' } });
        return;
      }
      this.deliver({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `ok:${req.params?.name}` }] } });
      return;
    }
    if (req.method !== 'initialize') return; // 通知（如握手后的 notifications/initialized）不应答
    await this.plan.gate;
    this.deliver(
      this.plan.initError
        ? { jsonrpc: '2.0', id: req.id, error: this.plan.initError }
        : { jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'fake', version: '1.0.0' } } },
    );
  }

  /** 已死连接不再应答（与真实 stdio 一致：进程退出后请求无人应答） */
  private deliver(message: unknown): void {
    if (!this.dead) this.listener?.(message);
  }

  onMessage(handler: (msg: unknown) => void): void {
    this.listener = handler;
  }

  onError(handler: (err: Error) => void): void {
    this.errorListener = handler;
  }

  /** 模拟连接级失败（spawn 失败 / 意外退出） */
  fail(err: Error): void {
    this.dead = true;
    this.errorListener?.(err);
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    if (this.plan.closeGraceMs) await new Promise<void>((resolve) => setTimeout(resolve, this.plan.closeGraceMs)); // 关闭宽限：期间在途请求尚未落定
    this.closed = true; // 关闭已落定（宽限结束）
    if (this.plan.errorOnClose === false) return; // 无视 close 的夹具：迟到的握手应答仍可送达
    this.dead = true;
    this.errorListener?.(new Error('fake transport 已关闭——请求不可达'));
  }
}

type TransportPlan = (index: number) => FakePlan;

/** 记录型工厂：每次建连追加到 transports，plan 按建连序号编排 */
function fakeFactory(plan: TransportPlan = () => ({})): { factory: () => FakeTransport; transports: FakeTransport[] } {
  const transports: FakeTransport[] = [];
  const factory = (): FakeTransport => {
    const transport = new FakeTransport(plan(transports.length));
    transports.push(transport);
    return transport;
  };
  return { factory, transports };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const HUNG = 'HUNG';
const GRACE_MS = 3000; // StdioMcpTransport.close() 的优雅退出宽限（既有常量，本文件只引用不改）
/** 生产口径的调用方超时：`src/runtime/executor.ts:161` 的 `toolTimeoutMs` 为硬编码 30000——改那里须同步此处（本批不改产品代码，故不引用） */
const PROD_TOOL_TIMEOUT_MS = 30_000;

/** 有界落定：超时窗内未落定返回 HUNG（防挂死逃过测试——先红） */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<string> {
  // 落定值为字符串时原样返回（成功路径断言文本面），其余落定返回 settled
  return Promise.race([p.then((v) => (typeof v === 'string' ? v : 'settled'), (e: Error) => `rejected:${e.message}`), sleep(ms).then(() => HUNG)]);
}

/** 调用桥调用的文本面（落定即取 content；拒绝原样透传，配合 settleWithin 观测） */
const contentOf = (p: Promise<unknown>): Promise<string> => p.then((r) => (r as { content: string }).content);

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('等待条件超时（前置状态未达成）');
    await sleep(10);
  }
}

const pidsOf = (pidFile: string): number[] =>
  existsSync(pidFile) ? [...new Set(readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number))] : [];

const aliveOf = (pidFile: string): number[] =>
  pidsOf(pidFile).filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });

/** 按 PID 回收探针子进程（清理用；不按映像名） */
function reclaim(pidFile: string): void {
  for (const pid of pidsOf(pidFile)) {
    try {
      process.kill(pid);
    } catch {
      /* 已退出 */
    }
  }
}

/** 登记查表替身：仅 fake-op 一条 external 登记（source=mcp:fake） */
const registryRow = (toolId: string): { kind: string; source: string } | undefined =>
  toolId === 'fake-op' ? { kind: 'external', source: 'mcp:fake' } : undefined;

function dbOf(): Database.Database {
  return { prepare: () => ({ get: registryRow }) } as unknown as Database.Database;
}

function bridgeOf(factory: () => McpTransport): McpToolBridge {
  return new McpToolBridge({ db: dbOf(), servers: { fake: { command: 'unused' } }, transportFactory: factory });
}

/** 挂死型 server 夹具：spawn 即登记 PID，永不应答 initialize（stdin 无读端，stdin end 亦不退出） */
function hungServer(pidFile: string): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n'); setInterval(() => {}, 1000);`],
  };
}

const pidFileOf = (label: string): string => path.join(makeTempDir('pids'), `${label}.txt`);

describe('TASK-401 F-02：调用桥连接单飞', () => {
  it('并发 5 路调用同一 server：握手只进行 1 次（同一进行中的连接被复用），全部调用拿到结果', async () => {
    const gate = sleep(80); // 慢启动：80ms 后才应答握手
    const { factory, transports } = fakeFactory(() => ({ gate }));
    const bridge = bridgeOf(factory);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => bridge.call('fake-op', { i })));
    expect(transports).toHaveLength(1); // 修前：5 路各建一条连接
    expect(transports[0].sent.filter((m) => m.method === 'initialize')).toHaveLength(1);
    expect(results.map((r) => (r as { content: string }).content)).toEqual(
      Array.from({ length: 5 }, () => '<tool-result source="mcp:fake">ok:op</tool-result>'),
    );
    await bridge.close();
  });

  it('握手失败（initialize 应答 error）：全部等待方结构化失败、在途条目摘除，下次调用重建并成功', async () => {
    const { factory, transports } = fakeFactory((index) => (index === 0 ? { initError: { code: -32603, message: '握手失败' } } : {}));
    const bridge = bridgeOf(factory);
    const settled = await Promise.allSettled([bridge.call('fake-op', {}), bridge.call('fake-op', {})]);
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    for (const s of settled) expect((s as PromiseRejectedResult).reason.message).toContain('握手失败');
    expect(transports).toHaveLength(1); // 修前：两路各建一条连接
    const retry = await bridge.call('fake-op', {});
    expect((retry as { content: string }).content).toBe('<tool-result source="mcp:fake">ok:op</tool-result>');
    expect(transports).toHaveLength(2); // 失败连接已摘除 → 重建
    await bridge.close();
  });

  it('握手期连接级失败（spawn 失败）：等待方结构化失败，下次调用重建', async () => {
    const { factory, transports } = fakeFactory((index) => (index === 0 ? { gate: new Promise<void>(() => undefined) } : {})); // 首条连接永不应答握手
    const bridge = bridgeOf(factory);
    const pending = bridge.call('fake-op', {});
    await until(() => transports[0]?.sent.length === 1);
    transports[0].fail(new Error('MCP server spawn 失败：ENOENT'));
    await expect(pending).rejects.toThrow(/spawn 失败/);
    const retry = await bridge.call('fake-op', {});
    expect((retry as { content: string }).content).toContain('ok:op');
    expect(transports).toHaveLength(2);
    await bridge.close();
  });

  it('已建立连接的连接级失败后摘除：下次调用重建，不再向已死连接写请求后干等', async () => {
    const { factory, transports } = fakeFactory();
    const bridge = bridgeOf(factory);
    expect(((await bridge.call('fake-op', {})) as { content: string }).content).toContain('ok:op');
    transports[0].fail(new Error('MCP server 意外退出（code=0 signal=null，未经 close()——请求不可达）'));
    const second = await settleWithin(contentOf(bridge.call('fake-op', {})), 2000);
    expect(second).toContain('ok:op'); // 修前：死连接留在 clients，调用恒走满超时
    expect(transports).toHaveLength(2);
    await bridge.close();
  });

  it('旧连接迟到的连接级失败不误摘同 server 的新连接', async () => {
    const { factory, transports } = fakeFactory();
    const bridge = bridgeOf(factory);
    await bridge.call('fake-op', {});
    transports[0].fail(new Error('MCP server 意外退出')); // 摘除第一条连接
    await bridge.call('fake-op', {}); // 重建第二条连接
    transports[0].fail(new Error('MCP server 意外退出')); // 旧 transport 的迟到失败
    const third = await settleWithin(contentOf(bridge.call('fake-op', {})), 2000);
    expect(third).toContain('ok:op');
    expect(transports).toHaveLength(2); // 新连接未被误摘
    await bridge.close();
  });

  it('工具级失败（tools/call 应答 JSON-RPC error）不摘连接：调用结构化失败，连接保留复用、不重建', async () => {
    const { factory, transports } = fakeFactory(() => ({ callErrors: 1 }));
    const bridge = bridgeOf(factory);
    await expect(bridge.call('fake-op', {})).rejects.toThrow(/-32603: 工具级错误/);
    expect((await bridge.call('fake-op', {})) as { content: string }).toMatchObject({ content: '<tool-result source="mcp:fake">ok:op</tool-result>' });
    expect(transports).toHaveLength(1); // 摘除只针对连接级失败
    await bridge.close();
  });

  it('同一连接上并发两路调用同时遭遇连接级失败：均结构化失败，下次调用只重建 1 条连接', async () => {
    let open!: () => void;
    const callGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { factory, transports } = fakeFactory(() => ({ callGate }));
    const bridge = bridgeOf(factory);
    const settled = Promise.allSettled([bridge.call('fake-op', {}), bridge.call('fake-op', {})]);
    await until(() => transports[0]?.sent.filter((m) => m.method === 'tools/call').length === 2); // 两路请求均在途
    transports[0].fail(new Error('MCP server 意外退出'));
    open();
    const outcomes = await settled;
    expect(outcomes.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    for (const s of outcomes) expect((s as PromiseRejectedResult).reason.message).toContain('意外退出');
    expect(await contentOf(bridge.call('fake-op', {}))).toContain('ok:op');
    expect(transports).toHaveLength(2); // 死连接只摘一次、只重建 1 条
    await bridge.close();
  });
});

describe('TASK-401 F-02：调用桥 close() 的回收面与终局性', () => {
  it('close() 后调用桥终局：后续调用结构化拒绝，不再建立连接', async () => {
    const { factory, transports } = fakeFactory();
    const bridge = bridgeOf(factory);
    await bridge.call('fake-op', {});
    await bridge.close();
    await expect(bridge.call('fake-op', {})).rejects.toThrow(/已关闭/);
    expect(transports).toHaveLength(1);
  });

  it('在途握手在 close() 之后才完成：该连接立即关闭、不遗留，等待方结构化失败', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { factory, transports } = fakeFactory(() => ({ gate, errorOnClose: false })); // 无视 close 的夹具
    const bridge = bridgeOf(factory);
    const pending = bridge.call('fake-op', {});
    await until(() => transports[0]?.sent.length === 1); // initialize 已发出，握手在途
    await bridge.close(); // close 先回收在途 transport（第 1 次 close）
    open(); // 迟到的握手应答
    await expect(pending).rejects.toThrow(/已关闭/);
    expect(transports[0].closeCount).toBe(2); // 迟到完成的连接被 client.close() 再关一次（第 2 次）
  });

  it('close() 回收在途握手的真实子进程：close 限时落定、子进程存活 0、等待方结构化失败', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('inflight');
    const bridge = new McpToolBridge({ db: dbOf(), servers: { fake: hungServer(pidFile) } });
    try {
      const pending = bridge.call('fake-op', {});
      await until(() => pidsOf(pidFile).length === 1); // 子进程已 spawn，握手挂死
      // 等待方的落定观测先于 close() 挂载：close 一开始就会让在途请求拒绝，事后才挂处理器 = 未处理拒绝
      const callerOutcome = settleWithin(pending, 10_000);
      const closeOutcome = await settleWithin(bridge.close(), 8000);
      expect(closeOutcome).toBe('settled'); // 修前：close 立即落定但不回收在途子进程
      expect(await callerOutcome).toContain('关闭'); // 修前：等待方 HUNG
      expect(aliveOf(pidFile)).toEqual([]); // 修前：子进程存活
    } finally {
      reclaim(pidFile);
      await settleWithin(bridge.close(), 8000);
    }
  });

  it('挂死型 server（toolTimeoutMs=300）：一次逻辑调用（maxAttempts=3）只 spawn 1 个子进程；bridge.close() 后子进程存活 0', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('logical');
    const bridge = new McpToolBridge({ db: dbOf(), servers: { fake: hungServer(pidFile) } });
    const executor = executorOf(bridge, 3, 300);
    try {
      await expect(executor.execute(1, 'fake-op', {})).rejects.toMatchObject({ subClass: 'timeout' });
      const spawned = pidsOf(pidFile).length;
      // 本用例的 3 × 300ms 远短于握手超时（60s）：调用结束时握手仍在途，子进程此刻仍存活，
      // 由握手超时（60s + 关闭宽限）或 bridge.close() 兜底回收——生产口径（30s × 3）下调用结束即存活 0，见下一用例
      expect(aliveOf(pidFile)).toHaveLength(1);
      const closeOutcome = await settleWithin(bridge.close(), 8000);
      expect(spawned).toBe(1); // 修前：3 次 attempt 各 spawn 一个
      expect(closeOutcome).toBe('settled');
      expect(aliveOf(pidFile)).toEqual([]); // 修前：bridge.close() 后 3 个仍存活
    } finally {
      reclaim(pidFile);
      await settleWithin(bridge.close(), 8000);
    }
  });

  it('生产缺省常量（toolTimeoutMs 30s × maxAttempts 3，握手超时 60s + 关闭宽限 3s）：一次逻辑调用只 spawn 1 个连接，63s 以「握手超时」终局', async () => {
    vi.useFakeTimers();
    const { factory, transports } = fakeFactory(() => ({ gate: new Promise<void>(() => undefined), closeGraceMs: GRACE_MS })); // 握手永不应答
    const bridge = bridgeOf(factory);
    const executor = executorOf(bridge, 3, PROD_TOOL_TIMEOUT_MS); // 生产口径：见 PROD_TOOL_TIMEOUT_MS 注释（runtime/executor.ts:161）
    try {
      const run = executor.execute(1, 'fake-op', {});
      const settled = run.then(() => 'fulfilled', (e: Error & { subClass?: string }) => e); // 先挂处理器：拒绝发生在推进假定时器期间
      await vi.advanceTimersByTimeAsync(PROD_TOOL_TIMEOUT_MS); // attempt 1 超时：握手仍在途
      expect(transports).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(PROD_TOOL_TIMEOUT_MS); // attempt 2 超时；同一刻握手超时触发，连接进入关闭宽限、尚未拒绝
      expect(transports).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(GRACE_MS); // 宽限结束：在途连接以「握手超时」拒绝，末次 attempt 随之终局
      const failure = (await settled) as Error & { subClass?: string };
      expect(failure.subClass).toBe('execution_failed');
      expect(failure.message).toContain('握手超时');
      // 成文关系：(maxAttempts − 1) × toolTimeoutMs < 握手超时 + 关闭宽限 → 一次逻辑调用只 spawn 1 个；超出部分会再 spawn（仍有界、仍回收）
      expect(2 * PROD_TOOL_TIMEOUT_MS).toBeLessThan(DEFAULT_MCP_CONNECT_TIMEOUT_MS + GRACE_MS);
      expect(transports).toHaveLength(1); // 改坏 60s / 30s 的关系即转红：握手早于第 3 次 attempt 拒绝 → 重新建连
    } finally {
      vi.useRealTimers();
      await settleWithin(bridge.close(), 8000);
    }
  });

  it('不调 close() 的有界回收：握手挂死的一次调用结束后，连接在握手超时 + 关闭宽限内自行关闭（孤儿有界自回收）', { timeout: 10_000 }, async () => {
    vi.useFakeTimers();
    const { factory, transports } = fakeFactory(() => ({ gate: new Promise<void>(() => undefined), closeGraceMs: GRACE_MS })); // 握手永不应答
    const bridge = bridgeOf(factory);
    const executor = executorOf(bridge, 3, PROD_TOOL_TIMEOUT_MS);
    try {
      const run = executor.execute(1, 'fake-op', {});
      const settled = run.then(() => 'fulfilled', (e: Error & { subClass?: string }) => e); // 先挂处理器：拒绝发生在推进假定时器期间
      await vi.advanceTimersByTimeAsync(2 * PROD_TOOL_TIMEOUT_MS - 1); // 前两次 attempt 超时后的前一瞬：握手超时未到，连接未被关闭
      expect(transports[0].closeCount).toBe(0);
      expect(transports[0].closed).toBe(false);
      await vi.advanceTimersByTimeAsync(GRACE_MS + 1); // 握手超时 + 关闭宽限；全程未调 bridge.close()
      const failure = (await settled) as Error & { subClass?: string };
      expect(failure.message).toContain('握手超时');
      expect(transports[0].closeCount).toBe(1); // 连接由握手超时自行关闭，不依赖调用方 close()
      expect(transports[0].closed).toBe(true); // 且关闭已落定（宽限走完）
      const again = bridge.call('fake-op', {}); // 在途条目已摘除：后续调用重新建连，不会挂在该死连接上
      void again.catch(() => undefined); // 新连接同样挂死，由 finally 的 bridge.close() 回收
      await vi.advanceTimersByTimeAsync(0);
      expect(transports).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await settleWithin(bridge.close(), 8000);
    }
  });
});

/** 调用桥之上的执行器：external 工具经 externalCall 走调用桥，attempt / 超时语义沿用 ToolExecutor */
function executorOf(bridge: McpToolBridge, maxAttempts: number, toolTimeoutMs: number): ToolExecutor {
  return new ToolExecutor({
    base: { taskId: 'wp401-f02', agentId: 'a', agentVersionId: 'v', specContentHash: 'h' },
    trace: { recordCallEvent: () => 'evt', recordTaskEvent() {} } as unknown as ConstructorParameters<typeof ToolExecutor>[0]['trace'],
    getTool: () => ({ riskLevel: 'L0', status: 'active', implVersion: 'p' }),
    impls: new Map(),
    declared: [{ toolId: 'fake-op', riskLevel: 'L0' }],
    maxConsecutiveDenials: 2, maxAttempts, toolTimeoutMs,
    getDenialCount: () => 0, setDenialCount() {},
    externalCall: (toolId, args) => bridge.call(toolId, args),
  });
}
