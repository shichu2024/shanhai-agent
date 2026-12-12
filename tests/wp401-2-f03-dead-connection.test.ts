import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { makeTempDir, waitForProcessExit } from './helpers.js';
import * as mcpClientModule from '../src/mcp/client.js';
import { InProcMcpTransport, McpClient, StdioMcpTransport, type McpServerConfig } from '../src/mcp/client.js';
import { McpToolBridge } from '../src/mcp/bridge.js';

// TASK-401 每日优化第一百零四批 · F-03：server 崩溃后连接不重建、close() 永久挂起、connect 无内建超时
// （P2，来源 TASK-396 安全审查 4E2 / 4E3）。缺陷形态：
//   client.ts exit 仅 reject 在途请求、不清理桥内 client → 后续调用恒走满 attempt 超时且不自愈；
//   StdioMcpTransport.close() 等待「已触发过」的 exit 事件（kill 定时器因 exitCode !== null 不触发）→ 永久挂起；
//   McpClient.connect 对挂死 server 无内建超时（`tool mcp connect` CLI 路径无界）。
// 裁定口径（本文件钉死）：
//   ① connect 内建超时 DEFAULT_MCP_CONNECT_TIMEOUT_MS（可经 opts.connectTimeoutMs 覆盖）——超时按连接失败处理，
//      先回收子进程再 reject；握手失败（spawn 失败 / 启动即退出）同走回收路径，不等待不会到来的 exit 事件；
//   ② close()：子进程已退出（exitCode / signalCode 已置，含 spawn 失败的负 errno）时直接落定；
//   ③ close() 时仍有在途请求 → 在途请求被结构化 reject，不静默挂起；
//   ④ server 崩溃后：在途请求被结构化 reject；下次调用重建连接（成功重连）；此后 bridge.close() 限时落定；
//   ⑤ 向已死管道写请求（stdin 写失败）同走连接级错误通道——结构化 reject，不是宿主进程未捕获异常（返修 P1-2）。
// 子进程一律按 PID 核验与回收（不按映像名）。

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000; // 成文缺省值（README「MCP 桥健壮性」条目同源）
const GRACE_MS = 3000; // StdioMcpTransport.close() 的优雅退出宽限（既有常量，本文件只引用不改）

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const HUNG = 'HUNG';

/** 有界落定：超时窗内未落定返回 HUNG（防挂死逃过测试——先红） */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<string> {
  // 落定值为字符串时原样返回（成功路径断言文本面），其余落定返回 settled
  return Promise.race([p.then((v) => (typeof v === 'string' ? v : 'settled'), (e: Error) => `rejected:${e.message}`), sleep(ms).then(() => HUNG)]);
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

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * 终止本用例持有的子进程，并同步忙等到它确已退出（探针 probe-dead-pipe-3.log：8/8）：忙等期间事件循环不往返，
 * 父侧 exit 回调不可能派发——由此确定性地制造「进程已死、父侧尚未观测」的窗口；此时读端已消失、写端仍开着，
 * 写入即 write EPIPE（有 error 监听 → 先于 exit 事件送达；无监听 → 宿主进程未捕获异常）。
 * 不能以「kill 返回」或「process.kill(pid, 0) 报不存活」为准：两者都早于进程回收完成，此时写入会被管道缓冲接受而不报错。
 */
function terminateAndAwaitDeath(pid: number, waitMs = 150): void {
  process.kill(pid);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    /* 同步忙等：刻意不让出事件循环 */
  }
  if (isAlive(pid)) throw new Error('子进程在忙等窗内未退出（前置状态未达成）');
}

const pidFileOf = (label: string): string => path.join(makeTempDir('pids'), `${label}.txt`);

const PID_LOG = (pidFile: string): string => `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');`;

/** 挂死型 server 夹具：spawn 即登记 PID，永不应答 initialize（stdin 无读端，stdin end 亦不退出） */
function hungServer(pidFile: string): McpServerConfig {
  return { command: process.execPath, args: ['-e', `${PID_LOG(pidFile)} setInterval(() => {}, 1000);`] };
}

/**
 * 崩溃型 server 夹具：应答 initialize；behavior 决定 tools/call——
 * 'respond' = 应答 ok-<n> 后 30ms 退出（调用成功后崩溃）；'crash' = 不应答直接退出（请求在途时崩溃）；
 * 'stay' = 应答后不退出（由用例自行终止，制造「进程已死、exit 回调未派发」的窗口）。
 */
function dieServer(pidFile: string, behavior: 'respond' | 'crash' | 'stay'): McpServerConfig {
  const onCall = behavior === 'respond'
    ? "calls += 1; result = { content: [{ type: 'text', text: 'ok-' + calls }] }; setTimeout(() => process.exit(0), 30);"
    : behavior === 'crash'
      ? 'setTimeout(() => process.exit(1), 20); return;' // 请求在途时崩溃：不应答
      : "calls += 1; result = { content: [{ type: 'text', text: 'ok-' + calls }] };";
  return {
    command: process.execPath,
    args: ['-e', [
      PID_LOG(pidFile),
      "let buf = ''; let calls = 0;",
      "process.stdin.on('data', (d) => {",
      '  buf += d; let i;',
      "  while ((i = buf.indexOf('\\n')) >= 0) {",
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1);',
      '    if (!line.trim()) continue;',
      '    const m = JSON.parse(line); let result = {};',
      "    if (m.method === 'initialize') result = { protocolVersion: '2024-11-05', serverInfo: { name: 'die', version: '1.0.0' } };",
      `    else if (m.method === 'tools/call') { ${onCall} }`,
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');",
      '  }',
      '});',
    ].join('\n')],
  };
}

const registryRow = (toolId: string): { kind: string; source: string } | undefined =>
  toolId === 'fake-op' ? { kind: 'external', source: 'mcp:fake' } : undefined;

function bridgeOf(servers: Record<string, McpServerConfig>): McpToolBridge {
  const db = { prepare: () => ({ get: registryRow }) } as unknown as Database.Database;
  return new McpToolBridge({ db, servers });
}

/** 调用桥调用的文本面（落定即取 content；拒绝原样透传） */
const contentOf = (p: Promise<unknown>): Promise<string> => p.then((r) => (r as { content: string }).content);

/**
 * 崩溃后调用的落定观测：单次 600ms 内不落定、或被结构化拒绝，则重试，总窗 deadlineMs。
 * 父侧 exit 回调的派发时机相对于「进程已不存活」不固定：撞上回调未派发的窗口时，这次调用写向已死管道——
 * 由 stdin 写失败经连接级错误通道结构化拒绝（返修 P1-2），下一次调用才重建。故只断言「总窗内出现成功」，
 * 不假设哪一次调用成功。修前死连接留在表内 → 每次均不落定 → HUNG。
 */
async function callSettlesSoon(bridge: McpToolBridge, deadlineMs: number): Promise<string> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const outcome = await settleWithin(contentOf(bridge.call('fake-op', {})), 600);
    if ((outcome !== HUNG && !outcome.startsWith('rejected:')) || Date.now() >= deadline) return outcome;
  }
}

describe('TASK-401 F-03：McpClient.connect 内建握手超时', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('对挂死 server：connect 在 connectTimeoutMs 内以「握手超时」reject，子进程已回收', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('connect-hung');
    try {
      const startedAt = Date.now();
      const outcome = await settleWithin(McpClient.connect(new StdioMcpTransport(process.execPath, hungServer(pidFile).args!), { connectTimeoutMs: 200 }), GRACE_MS + 4000);
      const elapsedMs = Date.now() - startedAt;
      const aliveAfterReject = aliveOf(pidFile).length;
      expect(outcome).toMatch(/^rejected:.*握手超时.*200ms/); // 修前：connect 无内建超时 → HUNG
      expect(elapsedMs).toBeGreaterThanOrEqual(200);
      expect(aliveAfterReject).toBe(0); // 超时按连接失败处理：先回收子进程再 reject
    } finally {
      reclaim(pidFile);
    }
  });

  it('connectTimeoutMs 缺省 = DEFAULT_MCP_CONNECT_TIMEOUT_MS（60000ms）：缺省超时同样生效', async () => {
    vi.useFakeTimers();
    const pending = McpClient.connect(new InProcMcpTransport(() => new Promise<never>(() => undefined))); // 永不应答握手
    let outcome: string | undefined;
    void pending.then(() => { outcome = 'fulfilled'; }, (e: Error) => { outcome = `rejected:${e.message}`; });
    await vi.advanceTimersByTimeAsync(DEFAULT_CONNECT_TIMEOUT_MS - 1);
    expect(outcome).toBeUndefined(); // 缺省值之前不落定
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toMatch(/^rejected:.*握手超时.*60000ms/); // 修前：无内建超时，永不落定
    expect((mcpClientModule as Record<string, unknown>).DEFAULT_MCP_CONNECT_TIMEOUT_MS).toBe(DEFAULT_CONNECT_TIMEOUT_MS); // 成文常量
  });

  it('握手失败（spawn 失败 / 启动即退出）：connect 快速结构化失败，失败后的子进程回收不等待不会到来的 exit 事件', async () => {
    const missing = await settleWithin(McpClient.connect(new StdioMcpTransport('definitely-not-exist-cmd-shanhai-wp401', [])), GRACE_MS - 500);
    expect(missing).toMatch(/^rejected:.*spawn/);
    const dying = await settleWithin(McpClient.connect(new StdioMcpTransport(process.execPath, ['-e', 'process.exit(3)'])), GRACE_MS - 500);
    expect(dying).toMatch(/^rejected:.*退出/);
  });
});

describe('TASK-401 F-03：StdioMcpTransport.close() 落定判据', () => {
  it('子进程已退出（exitCode 已置）→ close() 直接落定，不等待不会到来的 exit 事件', async () => {
    const transport = new StdioMcpTransport(process.execPath, ['-e', 'process.exit(3)']);
    const exited = new Promise<Error>((resolve) => transport.onError(resolve));
    await exited; // exit 事件已触发（此后不会再来）
    expect(await settleWithin(transport.close(), 2000)).toBe('settled'); // 修前：HUNG
  });

  it('子进程已被信号终止（signalCode 已置）→ close() 直接落定', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('signaled');
    const transport = new StdioMcpTransport(process.execPath, ['-e', `${PID_LOG(pidFile)} process.stdin.resume(); setInterval(() => {}, 1000);`]);
    try {
      await vi.waitFor(() => expect(pidsOf(pidFile)).toHaveLength(1));
      const exited = new Promise<Error>((resolve) => transport.onError(resolve));
      process.kill(pidsOf(pidFile)[0]); // 本用例持有的子进程 PID：外部终止 = 信号退出
      await exited;
      expect(await settleWithin(transport.close(), 2000)).toBe('settled'); // 修前：exitCode 仍为 null → HUNG
      expect(aliveOf(pidFile)).toEqual([]);
    } finally {
      reclaim(pidFile);
    }
  });

  it('close() 时仍有在途请求 → 在途请求被结构化 reject（不静默挂起）', { timeout: 20_000 }, async () => {
    const transport = new StdioMcpTransport(process.execPath, ['-e', 'setInterval(() => {}, 1000); process.stdin.resume();']);
    const client = new McpClient();
    client.attach(transport);
    const pending = client.request('tools/list');
    const closing = transport.close();
    expect(await settleWithin(pending, 2000)).toMatch(/^rejected:.*关闭/); // 修前：HUNG（请求永远无人应答）
    expect(await settleWithin(closing, GRACE_MS + 2000)).toBe('settled'); // 宽限超限强杀后落定
  });
});

describe('TASK-401 F-03：server 崩溃后的连接重建', () => {
  it('请求在途时 server 崩溃（不应答即退出）→ 该请求被结构化 reject，下次调用重建', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('crash-inflight');
    const bridge = bridgeOf({ fake: dieServer(pidFile, 'crash') });
    try {
      await expect(bridge.call('fake-op', {})).rejects.toThrow(/意外退出/);
      await expect(bridge.call('fake-op', {})).rejects.toThrow(/意外退出/);
      expect(pidsOf(pidFile)).toHaveLength(2); // 第 2 次调用重建 = 重新 spawn（修前：死连接留在 clients → 干等超时）
      expect(aliveOf(pidFile)).toEqual([]);
    } finally {
      await settleWithin(bridge.close(), GRACE_MS + 2000);
      reclaim(pidFile);
    }
  });

  it('首调成功后 server 退出 → 第 2 次调用重建连接并成功（不再走满 attempt 超时）', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('rebuild');
    const bridge = bridgeOf({ fake: dieServer(pidFile, 'respond') });
    try {
      expect(((await bridge.call('fake-op', {})) as { content: string }).content).toBe('<tool-result source="mcp:fake">ok-1</tool-result>');
      await waitForProcessExit(pidsOf(pidFile)[0], 5000);
      const startedAt = Date.now();
      const second = await callSettlesSoon(bridge, 2500);
      // 修前：死连接留在 clients → 每次 HUNG。修后总窗内成功：撞窗的那次调用被结构化拒绝、下一次调用重建（ok-1）；
      // 负载下首调进程若尚未退完就接了第 2 次调用（ok-2），属活连接复用，同样不挂死。「确实重建」由下方落入围时用例钉住
      expect(second).toMatch(/^<tool-result source="mcp:fake">ok-\d+<\/tool-result>$/);
      expect(Date.now() - startedAt).toBeLessThan(GRACE_MS);
    } finally {
      await settleWithin(bridge.close(), GRACE_MS + 2000);
      reclaim(pidFile);
    }
  });

  it('server 崩溃退出后 bridge.close() 限时落定', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('close-after-crash');
    const bridge = bridgeOf({ fake: dieServer(pidFile, 'respond') });
    try {
      await bridge.call('fake-op', {});
      await waitForProcessExit(pidsOf(pidFile)[0], 5000);
      // 此处不以固定 sleep 对齐 exit 回调的派发：回调未派发时 close() 只需等该事件（最长 3s 宽限），派发后直接落定
      expect(await settleWithin(bridge.close(), 2000)).toBe('settled'); // 修前：HUNG（close 等待已触发过的 exit 事件）
      expect(await settleWithin(bridge.close(), 2000)).toBe('settled'); // 幂等
    } finally {
      reclaim(pidFile);
      await settleWithin(bridge.close(), GRACE_MS + 2000);
    }
  });

  it('向已死管道写入不再抛未捕获异常：stdin 写失败经连接级错误通道转发；关闭中不转发', { timeout: 20_000 }, async () => {
    /** 常驻子进程 + 连接级错误观测（夹具 spawn 即登记 PID） */
    const spawnObserved = (label: string): { pidFile: string; transport: StdioMcpTransport; errors: ReturnType<typeof vi.fn<(err: Error) => void>> } => {
      const pidFile = pidFileOf(label);
      const transport = new StdioMcpTransport(process.execPath, ['-e', `${PID_LOG(pidFile)} process.stdin.resume(); setInterval(() => {}, 1000);`]);
      const errors = vi.fn<(err: Error) => void>();
      transport.onError(errors);
      return { pidFile, transport, errors };
    };
    const stdinFailures = (errors: { mock: { calls: [Error][] } }): number => errors.mock.calls.filter(([err]) => /stdin 写入失败/.test(err.message)).length;
    const open = spawnObserved('dead-pipe'); // 未关闭：写失败转发
    const closing = spawnObserved('dead-pipe-closing'); // 写入后同一拍 close()：关闭中的 stdin 错误不转发
    try {
      await vi.waitFor(() => expect(pidsOf(open.pidFile)).toHaveLength(1));
      await vi.waitFor(() => expect(pidsOf(closing.pidFile)).toHaveLength(1));
      terminateAndAwaitDeath(pidsOf(open.pidFile)[0]); // 本用例持有的子进程 PID：进程已退出，但 exit 回调尚未派发
      open.transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      terminateAndAwaitDeath(pidsOf(closing.pidFile)[0]);
      closing.transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const closingDone = closing.transport.close(); // 与上一行同一拍：closed 已置位，EPIPE 尚未送达
      // 修前：stdin 流上无 error 监听 → write EPIPE 成为宿主进程未捕获异常（vitest 记为 Unhandled Error）
      await vi.waitFor(() => expect(open.errors.mock.calls.some(([err]) => /连接已断.*stdin 写入失败：write EPIPE/.test(err.message))).toBe(true));
      await vi.waitFor(() => expect(open.errors.mock.calls.some(([err]) => /意外退出/.test(err.message))).toBe(true)); // exit 通道照常（与 EPIPE 先后不保证）
      expect(await settleWithin(closingDone, GRACE_MS + 2000)).toBe('settled');
      expect(stdinFailures(closing.errors)).toBe(0); // 关闭期间送达的 EPIPE 不转发（正常关停不误报）
      expect(await settleWithin(open.transport.close(), GRACE_MS + 2000)).toBe('settled');
    } finally {
      reclaim(open.pidFile);
      reclaim(closing.pidFile);
      await settleWithin(open.transport.close(), GRACE_MS + 2000);
      await settleWithin(closing.transport.close(), GRACE_MS + 2000);
    }
  });

  it('落入围时调用（进程已终止、父侧 exit 回调尚未派发）：无未捕获异常，该次调用结构化拒绝，下一次调用重建成功', { timeout: 20_000 }, async () => {
    const pidFile = pidFileOf('window');
    const bridge = bridgeOf({ fake: dieServer(pidFile, 'stay') });
    try {
      expect(((await bridge.call('fake-op', {})) as { content: string }).content).toContain('ok-1');
      terminateAndAwaitDeath(pidsOf(pidFile)[0]);
      const inWindow = settleWithin(contentOf(bridge.call('fake-op', {})), 3000); // 与上例同属一个事件循环往返之内
      // 修前：write EPIPE 在 stdin 流上无监听 → 宿主进程未捕获异常，且该次调用 HUNG
      expect(await inWindow).toMatch(/^rejected:.*(连接已断|意外退出)/); // 写失败与 exit 两条通道先后不保证，均为结构化拒绝
      expect(((await bridge.call('fake-op', {})) as { content: string }).content).toContain('ok-1'); // 死连接摘除后重建
      expect(pidsOf(pidFile)).toHaveLength(2);
    } finally {
      reclaim(pidFile);
      await settleWithin(bridge.close(), GRACE_MS + 2000);
    }
  });

  it('崩溃后重建 ×12 轮：每轮均成功重连，全程无未捕获异常（含「进程已死、exit 回调未派发」的窗口）', { timeout: 60_000 }, async () => {
    const pidFile = pidFileOf('rebuild-rounds');
    for (let round = 1; round <= 12; round += 1) {
      const bridge = bridgeOf({ fake: dieServer(pidFile, 'respond') });
      try {
        expect(((await bridge.call('fake-op', {})) as { content: string }).content).toContain('ok-1');
        const spawned = pidsOf(pidFile); // 此刻只有本轮首调的进程（重建尚未发生）
        await waitForProcessExit(spawned[spawned.length - 1], 5000); // 仅以「进程已不存活」为前置，不对齐 exit 回调
        expect(await callSettlesSoon(bridge, 2500)).toMatch(/ok-\d+/); // 撞窗时该次调用被结构化拒绝，下一次调用重建成功
        expect(await settleWithin(bridge.close(), GRACE_MS + 2000)).toBe('settled');
      } finally {
        reclaim(pidFile);
        await settleWithin(bridge.close(), GRACE_MS + 2000);
      }
    }
    expect(pidsOf(pidFile).length).toBeGreaterThanOrEqual(12); // 每轮至少 1 个进程；发生重建的轮次为 2 个
    expect(aliveOf(pidFile)).toEqual([]);
  });
});
