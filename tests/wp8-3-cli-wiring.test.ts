import { describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { DemoChatProvider } from '../src/providers/demoChat.js';
import { Runtime } from '../src/runtime.js';
import { isPlainRecord, makeTempDir, waitForProcessExit } from './helpers.js';

// 第八阶段批次 8-3（TASK-438 终审遗留 L-7）：chat.* / providers.demo 的 CLI 接线行为级验证——
//   不做源码文本匹配：把真实 CLI 入口（src/cli.ts）打包后以 `portal` 子进程启动（经真实 argv 旗标解析），
//   经 HTTP 断言 bootstrap（provider=demo / defaultAgentId=chat.agentId）与 chat.historyTurns 的实际生效。

type Json = Record<string, unknown>;

const TOKEN = 'wp83-cli-wiring-token';

function specOf(name: string): Json {
  const file = path.resolve('specs', name);
  expect(existsSync(file), file).toBe(true);
  return JSON.parse(readFileSync(file, 'utf8')) as Json;
}

/** 把真实 CLI 入口打包为临时目录内的单文件 CJS（先例：tests/wp8-0-liveness.test.ts bundleCli） */
async function bundleCli(outFile: string): Promise<void> {
  await build({ entryPoints: [path.resolve('src/cli.ts')], outfile: outFile, bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', logLevel: 'silent' });
}

function post(port: number, route: string, body: unknown): Promise<Json> {
  return fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<Json>);
}

function get(port: number, route: string): Promise<Json> {
  return fetch(`http://127.0.0.1:${port}${route}`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.json() as Promise<Json>);
}

async function waitStatus(port: number, taskId: string, status: string): Promise<Json> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const row = await get(port, `/api/tasks/${taskId}`);
    if (row.status === status) return row;
    if (Date.now() > deadline) throw new Error(`任务 ${taskId} 未在 30s 内到达 ${status}（当前 ${String(row.status)}）`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe('8-3 CLI 接线行为级验证（L-7）：真实 `portal` 子进程读 providers.demo / chat.*', () => {
  it('bootstrap.provider=demo、defaultAgentId=chat.agentId；chat.historyTurns=1 使第三轮历史块只含上一轮；历史块内的触发词不引起工具调用', async () => {
    let child: ChildProcess | undefined;
    const dataDir = makeTempDir('cli83', async () => {
      child?.kill();
      if (child?.pid) await waitForProcessExit(child.pid);
    });
    // 预置：两份 demo Spec 已注册并发布（注册保持手动——与无密钥演示步骤一致）
    const rt = Runtime.withProvider(new DemoChatProvider(), ['demo-chat', 'glm-4.6'], dataDir, process.cwd());
    rt.startup('test');
    for (const name of ['chat-worker-demo.json', 'chat-assistant-demo.json']) {
      const spec = specOf(name);
      const versionId = rt.registry.registerSpec(spec, 'test', {
        getTool: (id: string) => {
          const t = rt.registry.getTool(id);
          return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
        },
        modelWhitelist: rt.gateway.modelWhitelist,
      });
      const agentId = isPlainRecord(spec.identity) ? spec.identity.agentId : undefined;
      if (typeof agentId !== 'string') throw new Error(`${name} 的 identity.agentId 应为字符串`);
      rt.registry.release(agentId, versionId, 'test');
    }
    rt.close();

    const configFile = path.join(dataDir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ providers: { demo: { models: ['demo-chat'] } }, chat: { agentId: 'chat-assistant-demo', historyTurns: 1 }, portal: { token: TOKEN } }));
    const cliBundle = path.join(dataDir, 'cli-bundle', 'cli.cjs');
    mkdirSync(path.dirname(cliBundle), { recursive: true });
    await bundleCli(cliBundle);

    // CLI 拒绝 --port 0（1-65535）：先向内核借一个空闲端口再交给子进程
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));

    child = spawn(process.execPath, [cliBundle, 'portal', '--port', String(port), '--no-open', '--dataDir', dataDir], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_PATH: path.resolve('node_modules'), SHANHAI_DATA_DIR: dataDir, SHANHAI_CONFIG: configFile },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = new Promise<number | null>((r) => child!.on('exit', (code) => r(code)));
    let output = '';
    child.stdout!.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr!.on('data', (d: Buffer) => { output += d.toString(); });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const m = /山海门户已启动：http:\/\/127\.0\.0\.1:(\d+)\//.exec(output);
      if (m) { expect(Number(m[1])).toBe(port); break; }
      if (Date.now() > deadline) throw new Error(`门户 30s 内未就绪；输出：${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const bootstrap = await get(port, '/api/chat/bootstrap');
    expect(bootstrap).toMatchObject({ ok: true, defaultAgentId: 'chat-assistant-demo', provider: { name: 'demo', demo: true } });

    const taskIds: string[] = [];
    let conversationId: string | undefined; // 首条不带 conversationId（服务端新建会话），其后沿用
    for (const text of ['你好甲', '你好乙', '你好丙']) {
      const accepted = await post(port, '/api/chat/messages', { text, ...(conversationId === undefined ? {} : { conversationId }) });
      expect(accepted, JSON.stringify(accepted)).toMatchObject({ ok: true, conversationId: expect.any(String) });
      conversationId = String(accepted.conversationId);
      const taskId = String(accepted.taskId);
      taskIds.push(taskId);
      await waitStatus(port, taskId, 'succeeded'); // 回合由门户 spawn 的真实 CLI 子进程执行（DemoChatProvider，零密钥）
    }
    for (const taskId of taskIds) {
      const events = (await get(port, `/api/tasks/${taskId}/events`)) as unknown as { eventType: string }[];
      expect(events.some((e) => e.eventType === 'tool_call_requested'), taskId).toBe(false); // 历史块含上一轮回复里的「列出 / 文档 / 委托」：仍不触发
    }
    const third = ((await get(port, `/api/tasks/${taskIds[2]}/events`)) as unknown as { eventType: string; input?: Json }[]).find((e) => e.eventType === 'task_created')!;
    const input = third.input as Json; // 事件信封为扁平结构（task_created.input = 回合输入）
    const historyBlock = String(input.historyBlock);
    expect(historyBlock).toContain('你好乙'); // chat.historyTurns=1：只含最近一轮
    expect(historyBlock).not.toContain('你好甲');
    expect(input.message).toBe('你好丙');

    child.kill();
    await exited;
  }, 120_000);
});
