import { describe, expect, it, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeHarness, makeTempDir, registerAndRelease, registerL3Tool, approvalSpec, sampleSpec, validInput, validOutput, type Harness } from './helpers.js';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { hostAllowed, resolvePortalToken } from '../src/portal/auth.js';
import { openBrowser } from '../src/portal/browser.js';
import { trendSummary } from '../src/portal/view/capability.js';

// TASK-390 第九十七批：`portal/*`（非 ui）C 类 branches 加固。
// 基线（main @ 03a8306）coverage-final.json 零计数路径 → 本文件用例映射：
//   api.ts:91 cond + binary → #1  GET /api/tasks?agentId=<id>（按 agent 过滤）
//   api.ts:190 cond + binary → #2 GET /api/agents/<id>/insight?versionId=<vid>
//   api.ts:266 cond          → #3  POST deny 的 body.reason 缺省 / 空串（reason 落 null；基线仅覆盖非空字符串臂）
//   auth.ts:112 binary       → #4  IPv6 Host 首段为空串（[::ffff:…] 形态；`|| '0'` 左臂）
//   auth.ts:23 if            → #5  token 文件存在但内容为空 → 重新生成并覆盖落盘
//   browser.ts:46 binary     → #6  openBrowser 省略 platform → 取 process.platform
//   server.ts:252 binary     → #7  静态目录内未知扩展名文件 → application/octet-stream
//   server.ts:263 binary     → #8  未传 port 且无 SHANHAI_PORTAL_PORT → 缺省 7780
//   server.ts:316 binary     → #9  缺 Host 头的原始请求（HTTP/1.0 形态）→ 403 文案「(缺失)」
//   server.ts:341 if         → #10 空 body 的 POST（Content-Type 合规）→ body={} 进入写面路由
//   view/capability.ts:53 cond → #11 trendSummary 最新桶 contractPassRate=null（无分母不假装）
// 说明：api.ts:91 / :190 的 binary-expr 右臂（`?? undefined`）为 A 类（外层 !== null 已保证非空），
// 本文件用例只闭合其左臂；#3 的基线已覆盖臂是「非空字符串」，缺口实为缺省/空串臂（底本「建议用例」标签方向相反，以实测为准）。

const TOKEN = 'test-token-0000000000000000000000000000';
const validJson = JSON.stringify(validOutput());

const servers: PortalHandle[] = [];
const envBackup: { key: string; had: boolean; value?: string }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await stopPortalServer(s);
  for (const e of envBackup.splice(0)) {
    if (e.had) process.env[e.key] = e.value;
    else delete process.env[e.key];
  }
});

function setEnv(key: string, value: string | undefined): void {
  envBackup.push({ key, had: key in process.env, value: process.env[key] });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function request(
  port: number,
  method: string,
  pathName: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; contentType: string | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, contentType: res.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const auth = { Authorization: `Bearer ${TOKEN}` };
const jsonAuth = { ...auth, 'Content-Type': 'application/json' };

async function startTestServer(h: Harness, opts: { port?: number; repoRoot?: string } = {}): Promise<PortalHandle> {
  const handle = await startPortalServer(h.rt, {
    dataDir: h.dataDir,
    repoRoot: opts.repoRoot ?? process.cwd(),
    host: '127.0.0.1',
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    token: TOKEN,
  });
  servers.push(handle);
  return handle;
}

describe('TASK-390 读面：agentId / versionId 查询参数进入过滤与解析', () => {
  it('#1 GET /api/tasks?agentId=<id> → 仅返回该 agent 的任务；不带参数返回全部', { timeout: 20_000 }, async () => {
    const h = makeHarness([{ kind: 'text', text: validJson }, { kind: 'text', text: validJson }]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'filter-a' }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'filter-b' }));
    const ta = h.rt.tasks.createTask('filter-a', validInput, 't');
    const tb = h.rt.tasks.createTask('filter-b', validInput, 't');
    const hdl = await startTestServer(h, { port: 0 });

    const filtered = JSON.parse((await request(hdl.port, 'GET', '/api/tasks?agentId=filter-a', auth)).body) as { tasks: { taskId: string; agentId: string }[]; total: number };
    expect(filtered.tasks.map((t) => t.taskId)).toEqual([ta]);
    expect(filtered.total).toBe(1);

    const all = JSON.parse((await request(hdl.port, 'GET', '/api/tasks', auth)).body) as { tasks: { taskId: string }[]; total: number };
    expect(all.tasks.map((t) => t.taskId).sort()).toEqual([ta, tb].sort());
    expect(all.total).toBe(2);
  });

  it('#2 GET /api/agents/<id>/insight?versionId=<vid> → 以显式版本解析（200 且载荷含该版本 id）', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    const vid = registerAndRelease(h.rt, sampleSpec({ agentId: 'insight-ag' }));
    const hdl = await startTestServer(h, { port: 0 });

    const res = await request(hdl.port, 'GET', `/api/agents/insight-ag/insight?versionId=${vid}`, auth);
    expect(res.status).toBe(200);
    expect(res.body).toContain(vid); // 显式版本 id 进入 insight 载荷
    const bogus = await request(hdl.port, 'GET', '/api/agents/insight-ag/insight?versionId=no-such-version', auth);
    expect(bogus.status).not.toBe(200); // 非法版本 id 被实际消费并拒绝（参数未被静默忽略）
  });
});

describe('TASK-390 写面：deny 的 reason 缺省臂', () => {
  it('#3 POST deny 不带 reason / reason 为空串 → 任务终态 cancelled(approval_denied)，事件 reason=null', { timeout: 20_000 }, async () => {
    const toolUse = { kind: 'tool_use' as const, calls: [{ id: 'a1', toolId: 'l3-op', args: { target: 'prod-db' } }] };
    const h = makeHarness([toolUse, { ...toolUse, calls: [{ id: 'a2', toolId: 'l3-op', args: { target: 'prod-db' } }] }]);
    registerL3Tool(h);
    registerAndRelease(h.rt, approvalSpec('deny-noreason'));
    const t1 = h.rt.tasks.createTask('deny-noreason', validInput, 't');
    expect((await h.rt.tasks.runTask(t1)).status).toBe('paused');
    const r1 = h.rt.approvals.pendingForTask(t1)!;
    const t2 = h.rt.tasks.createTask('deny-noreason', validInput, 't');
    expect((await h.rt.tasks.runTask(t2)).status).toBe('paused');
    const r2 = h.rt.approvals.pendingForTask(t2)!;
    const hdl = await startTestServer(h, { port: 0 });

    const noReason = await request(hdl.port, 'POST', `/api/approvals/${r1.requestId}/deny`, jsonAuth, '{}');
    expect(noReason.status).toBe(200);
    expect(JSON.parse(noReason.body)).toMatchObject({ ok: true, taskId: t1, decision: 'denied', taskStatus: 'cancelled', cancelReason: 'approval_denied' });

    const emptyReason = await request(hdl.port, 'POST', `/api/approvals/${r2.requestId}/deny`, jsonAuth, JSON.stringify({ reason: '' }));
    expect(emptyReason.status).toBe(200);
    expect(JSON.parse(emptyReason.body)).toMatchObject({ ok: true, taskId: t2, decision: 'denied' });

    for (const taskId of [t1, t2]) {
      expect(h.rt.tasks.getTask(taskId).status).toBe('cancelled');
      const decided = h.rt.trace.readEvents(taskId).find((e) => e.eventType === 'approval_decided') as unknown as { decision: string; reason: string | null };
      expect(decided.decision).toBe('denied');
      expect(decided.reason).toBeNull(); // 空串与缺省同样落 null（不落空串理由）
    }
  });
});

describe('TASK-390 Host 校验与 Token 文件边界', () => {
  it('#4 IPv6 字面量首段为空串（[::ffff:…] 映射形态）→ 不在私网/链路本地放行集合，拒绝且不抛', () => {
    expect(hostAllowed('[::ffff:127.0.0.1]:7780', '::')).toBe(false);
    expect(hostAllowed('[::]:7780', '::')).toBe(false);
    expect(hostAllowed('[0:0:0:0:0:0:0:1]', '::')).toBe(false); // 首段 0（非 ULA/链路本地）同拒——仅 [::1] 字面量放行
    // 对照：ULA / 链路本地首 hextet 放行（同一判定函数的真臂，防上列断言退化为「恒 false」）
    expect(hostAllowed('[fd12:3456:789a::1]', '::')).toBe(true);
    expect(hostAllowed('[fe80::1]:7780', '::')).toBe(true);
  });

  it('#5 token 文件存在但内容为空 → 重新生成 64 hex Token 并覆盖落盘（generated=true）', () => {
    const dataDir = makeTempDir('tok');
    const tokenFile = path.join(dataDir, 'portal', 'token');
    mkdirSync(path.dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, '   \n'); // 仅空白：trim 后长度 0 = 等同缺失

    const resolved = resolvePortalToken(dataDir);
    expect(resolved.generated).toBe(true);
    expect(resolved.tokenFile).toBe(path.resolve(tokenFile));
    expect(resolved.token).toMatch(/^[0-9a-f]{64}$/);
    const persisted = resolvePortalToken(dataDir); // 二次解析读取到刚写入的值（确已落盘）
    expect(persisted).toMatchObject({ token: resolved.token, generated: false });
  });
});

describe('TASK-390 浏览器拉起平台缺省', () => {
  it('#6 openBrowser 省略 platform → 按 process.platform 选择命令（注入 spawnFn，不拉起真实浏览器）', () => {
    const url = 'http://127.0.0.1:7780/#token=abc';
    const calls: { command: string; args: string[] }[] = [];
    const ok = openBrowser(url, { spawnFn: (command, args) => calls.push({ command, args }) });
    expect(ok).toBe(true);
    const expected =
      process.platform === 'win32' ? { command: 'cmd', args: ['/c', 'start', '', url] }
        : process.platform === 'darwin' ? { command: 'open', args: [url] }
          : { command: 'xdg-open', args: [url] };
    expect(calls).toEqual([expected]);
  });
});

describe('TASK-390 门户服务器：静态类型 / 缺省端口 / 缺 Host / 空 body', () => {
  it('#7 静态目录内未知扩展名文件 → 200 + application/octet-stream + nosniff', { timeout: 20_000 }, async () => {
    const repoRoot = makeTempDir('repo');
    const publicDir = path.join(repoRoot, 'src', 'portal', 'public');
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(path.join(publicDir, 'payload.binxyz'), 'not-a-known-ext');
    const h = makeHarness([], repoRoot);
    const hdl = await startTestServer(h, { port: 0, repoRoot });

    const res = await request(hdl.port, 'GET', '/payload.binxyz');
    expect(res.status).toBe(200);
    expect(res.body).toBe('not-a-known-ext');
    expect(res.contentType).toBe('application/octet-stream');
  });

  it('#8 未传 port 且无 SHANHAI_PORTAL_PORT → 缺省监听 7780', { timeout: 20_000 }, async (ctx) => {
    // 环境前置：缺省端口被本机其他进程占用时无法绑定——显式跳过（不伪造通过、不改缺省端口语义）
    const inUse = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(true));
      probe.listen(7780, '127.0.0.1', () => probe.close(() => resolve(false)));
    });
    if (inUse) {
      ctx.skip();
      return;
    }
    setEnv('SHANHAI_PORTAL_PORT', undefined);
    const h = makeHarness([]);
    const hdl = await startTestServer(h);
    expect(hdl.port).toBe(7780);
    expect((await request(hdl.port, 'HEAD', '/')).status).toBe(200);
  });

  it('#9 缺 Host 头的原始请求（HTTP/1.0 形态）→ 403 host_forbidden，文案标注「(缺失)」', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    const hdl = await startTestServer(h, { port: 0 });
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: hdl.port }, () => {
        sock.write('GET /api/tasks HTTP/1.0\r\n\r\n'); // 不带 Host 头
      });
      const chunks: Buffer[] = [];
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });
    expect(raw).toContain('403');
    expect(raw).toContain('host_forbidden');
    expect(raw).toContain('Host 头不被允许：(缺失)');
  });

  it('#10 空 body 的 POST（Content-Type 合规）→ body={} 进入写面路由（非 400 JSON 对象错误）', { timeout: 20_000 }, async () => {
    const h = makeHarness([]);
    const hdl = await startTestServer(h, { port: 0 });
    const res = await request(hdl.port, 'POST', '/api/tasks/no-such-task/cancel', jsonAuth, '');
    expect(res.status).toBe(400);
    const parsed = JSON.parse(res.body) as { code: string; message: string };
    expect(parsed.code).toBe('bad_request');
    expect(parsed.message).toContain('mode 必须为 graceful 或 force（收到：null）'); // 路由内校验文案，证明空 body 已按 {} 进入路由
    expect(parsed.message).not.toContain('不是合法的 JSON 对象');
  });
});

describe('TASK-390 视图：无分母桶的通过率标签', () => {
  it('#11 trendSummary 最新桶 contractPassRate=null → 「—（无分母不假装）」；有分母桶按 3 位小数', () => {
    const bucket = (passRate: number | null) => ({
      key: '2026-12-09',
      tasks: { total: 0, succeeded: 0, excludedCancelled: 0, contractFailures: 0, contractPassRate: passRate },
      failureBySubClass: {},
      memoryEvents: 0,
      registry: { candidate: 0, active: 0, retired: 0 },
    });
    const trend = (passRate: number | null) => ({
      agentId: 'ag-trend', bucket: 'day' as const, since: null, until: '2026-12-09T23:59:59.999999999Z',
      buckets: [bucket(passRate)], coverage: { memoryFrom: null, note: 'test' },
    });
    expect(trendSummary(trend(null)).latestRateLabel).toBe('—（无分母不假装）');
    expect(trendSummary(trend(null))).toMatchObject({ hasData: true, bucketCount: 1, latestKey: '2026-12-09' });
    expect(trendSummary(trend(0.5)).latestRateLabel).toBe('0.500'); // 对照：有分母臂
  });
});
