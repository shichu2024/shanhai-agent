import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import { ProviderError, type ChatRequest } from '../src/providers/types.js';
import { ConfigError, loadRuntimeConfig } from '../src/config.js';
import { makeTempDir } from './helpers.js';

// TASK-400 安全修复批 C · F-08：Provider 凭据头跨源重定向外泄 + 明文 http 端点不拒（P2，来源 TASK-396 安全审查）。
// 缺陷形态：`x-api-key` 在 302 / 307 / 308 跨源跳转时被原样转发（`authorization` 被运行时剥离，`x-api-key` 不剥），
// fetch 缺省跟随重定向；`baseUrl` 不校验协议，`http://` 端点照常启动。
// 裁定口径（本文件钉死）：
//   ① 重定向「不跟随」：配置端点不应重定向——3xx 一律显式拒绝（结构化、不可重试），凭据头不出本进程；
//   ② 正常无重定向路径不变（成功响应、HTTP 错误归类、网络错误归类、凭据头照常携带）；
//   ③ 协议闸：非 https: 的 baseUrl 在配置加载时 fail-fast（文案面向用户）；
//      回环主机名的 http:// 端点放行（本地推理端点与既有测试夹具的合法形态）。
// 取证面：本机两个回环服务模拟「配置端点 → 他源」（端口不同即跨源），假令牌，零联网。

const TOKEN = 'wp400-fake-token-not-a-secret';
const OK_BODY = JSON.stringify({ content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });

function request(callTimeoutMs = 4000): ChatRequest {
  return { modelId: 'wp400-model', system: 's', messages: [{ role: 'user', text: 'ping' }], temperature: 0, maxOutputTokens: 16, callTimeoutMs };
}

/** 端点侧可编程应答：缺省 200 成功响应；用例按需切换为重定向 / HTTP 错误 */
interface Reply {
  status: number;
  location?: string;
  body?: string;
}

describe('TASK-400 F-08：Provider 传输——重定向不跟随', () => {
  /** 配置端点（回环 A）与他源（回环 B，端口不同 = 跨源） */
  let endpoint: http.Server;
  let other: http.Server;
  let endpointPort = 0;
  let otherPort = 0;
  let reply: Reply = { status: 200, body: OK_BODY };
  const seen = { endpointHits: 0, otherHits: 0, endpointKey: null as string | null | undefined, endpointAuth: null as string | null | undefined };

  beforeAll(async () => {
    endpoint = http.createServer((req, res) => {
      seen.endpointHits += 1;
      seen.endpointKey = req.headers['x-api-key'] as string | undefined;
      seen.endpointAuth = req.headers.authorization;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (reply.location !== undefined) headers.location = reply.location;
      res.writeHead(reply.status, headers);
      res.end(reply.body ?? '');
    });
    other = http.createServer((_req, res) => {
      seen.otherHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(OK_BODY);
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    endpointPort = (endpoint.address() as { port: number }).port;
    otherPort = (other.address() as { port: number }).port;
  });

  afterAll(async () => {
    for (const server of [endpoint, other]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  function provider(): AnthropicProvider {
    return new AnthropicProvider({ baseUrl: `http://127.0.0.1:${endpointPort}`, authToken: TOKEN });
  }

  /** 一次调用前后重置探针，返回「他源是否收到请求」 */
  function arm(next: Reply): () => boolean {
    reply = next;
    seen.endpointHits = 0;
    seen.otherHits = 0;
    return () => seen.otherHits > 0;
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`跨源 ${status} 重定向 → 结构化拒绝（redirect_refused，不可重试），他源零请求、凭据头不出本进程`, async () => {
      const followed = arm({ status, location: `http://127.0.0.1:${otherPort}/v1/messages` });
      const err = await provider().chat(request()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ name: 'ProviderError', code: 'redirect_refused', retryable: false, schemaRejected: false });
      expect(followed()).toBe(false); // 他源零命中：请求与凭据头均未到达
      expect(seen.endpointHits).toBe(1); // 仅端点收到一次请求（provider 自身不重试）
    });
  }

  it('同源重定向同样拒绝（不做源比对：配置端点不应重定向）', async () => {
    const followed = arm({ status: 307, location: `http://127.0.0.1:${endpointPort}/elsewhere` });
    const err = await provider().chat(request()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'redirect_refused', retryable: false });
    expect(followed()).toBe(false);
    expect(seen.endpointHits).toBe(1);
  });

  it('无 Location 的 307 → 同样拒绝；拒绝文案不含令牌', async () => {
    arm({ status: 307 });
    const err = await provider().chat(request()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'redirect_refused' });
    const message = (err as Error).message;
    expect(message).toContain('307');
    expect(message).not.toContain(TOKEN);
    expect(seen.endpointHits).toBe(1);
  });

  it('非重定向 3xx（300）走既有 HTTP 错误路径（归类不变）', async () => {
    arm({ status: 300, body: 'multiple choices' });
    await expect(provider().chat(request())).rejects.toMatchObject({ code: 'http_300', retryable: false });
  });

  it('正常无重定向路径不变：200 → 文本响应，凭据头照常携带到配置端点', async () => {
    arm({ status: 200, body: OK_BODY });
    const res = await provider().chat(request());
    expect(res).toEqual({ kind: 'text', text: 'pong', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
    expect(seen.endpointKey).toBe(TOKEN);
    expect(seen.endpointAuth).toBe(`Bearer ${TOKEN}`);
    expect(seen.otherHits).toBe(0);
  });

  it('既有错误归类不变：429 / 5xx 可重试，4xx 不可重试，连接失败为 network_error', async () => {
    arm({ status: 429, body: 'slow down' });
    await expect(provider().chat(request())).rejects.toMatchObject({ code: 'http_429', retryable: true });
    arm({ status: 503, body: 'unavailable' });
    await expect(provider().chat(request())).rejects.toMatchObject({ code: 'http_503', retryable: true });
    arm({ status: 400, body: 'bad request' });
    await expect(provider().chat(request())).rejects.toMatchObject({ code: 'http_400', retryable: false });

    // 连接失败：占端口后即关（零残留），对该已关闭端口发起调用
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const closedPort = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const offline = new AnthropicProvider({ baseUrl: `http://127.0.0.1:${closedPort}`, authToken: TOKEN });
    await expect(offline.chat(request(2000))).rejects.toMatchObject({ code: 'network_error', retryable: true });
  });

  it('源文本机械断言：请求显式声明不跟随重定向', () => {
    const src = readFileSync(path.resolve('src/providers/anthropic.ts'), 'utf8');
    expect(src).toMatch(/redirect:\s*'manual'/);
    expect(src).not.toMatch(/redirect:\s*'follow'/);
  });
});

describe('TASK-400 F-08：baseUrl 协议闸（配置加载 fail-fast）', () => {
  const dir = makeTempDir('cfg'); // describe 作用域创建 → 所在 suite 的 afterAll 清理
  const file = path.join(dir, 'config.local.json');

  function loadWith(baseUrl: unknown) {
    writeFileSync(file, JSON.stringify({ providers: { anthropic: { baseUrl, authTokenEnv: 'WP400_TOK', models: ['mock-model'] } } }));
    return loadRuntimeConfig({ SHANHAI_CONFIG: file, WP400_TOK: 'tok' } as NodeJS.ProcessEnv);
  }

  it('https 端点照常加载，baseUrl 原样透传', () => {
    expect(loadWith('https://open.bigmodel.cn/api/anthropic').provider.baseUrl).toBe('https://open.bigmodel.cn/api/anthropic');
    expect(loadWith('HTTPS://API.EXAMPLE.COM/v1').provider.baseUrl).toBe('HTTPS://API.EXAMPLE.COM/v1');
  });

  it('回环主机名的 http 端点放行（localhost / 127.0.0.0/8 / [::1]），原样透传', () => {
    for (const baseUrl of ['http://localhost:9', 'http://localhost', 'http://127.0.0.1:9', 'http://127.12.34.56:8080/api', 'http://[::1]:9', 'http://localhost:11434/v1']) {
      expect(loadWith(baseUrl).provider.baseUrl, baseUrl).toBe(baseUrl);
    }
  });

  it('非回环 http 端点 → ConfigError fail-fast（含形似回环的主机名）', () => {
    for (const baseUrl of [
      'http://example.com', 'http://open.bigmodel.cn/api/anthropic', 'http://192.168.1.10:8000', 'http://10.0.0.1',
      'http://localhost.example.com', 'http://127.0.0.1.evil.test', 'http://0.0.0.0:8000', 'http://[::]:8000', 'http://[::ffff:127.0.0.1]:8000',
      'http://localhost.', // 尾点 FQDN 形态不按字面 localhost 放行（fail-closed 收窄）
    ]) {
      expect(() => loadWith(baseUrl), baseUrl).toThrow(ConfigError);
    }
  });

  it('https 之外的其余协议一律拒（ftp / file / ws——含回环主机）', () => {
    for (const baseUrl of ['ftp://example.com', 'file:///etc/passwd', 'ws://localhost:9', 'wss://example.com']) {
      expect(() => loadWith(baseUrl), baseUrl).toThrow(ConfigError);
    }
  });

  it('无法解析的 baseUrl → ConfigError fail-fast（非 URL 字符串 / 非字符串值）', () => {
    for (const baseUrl of ['example.com/api', '//example.com/api', 'http://', 123, {}, true, 'http://127.999.999.999']) {
      expect(() => loadWith(baseUrl), String(baseUrl)).toThrow(ConfigError);
    }
  });

  it('拒绝文案面向用户：指明字段、要求 https、写明回环 http 放行口径，且不回显完整 baseUrl', () => {
    let message = '';
    try {
      loadWith('http://example.com/some/long/path?query=1');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      message = (err as Error).message;
    }
    expect(message).toContain('providers.anthropic.baseUrl');
    expect(message).toContain('https://');
    expect(message).toContain('回环');
    expect(message).toContain('http://');
    expect(message).toContain('拒绝启动');
    expect(message).toContain('http://example.com');
    expect(message).not.toContain('/some/long/path'); // 仅回显 协议 + 主机，不回显路径与查询串
    expect(message).not.toContain('WP400_TOK');
  });

  it('baseUrl 缺失的既有 fail-fast 文案不变', () => {
    writeFileSync(file, JSON.stringify({ providers: { anthropic: { authTokenEnv: 'WP400_TOK', models: ['mock-model'] } } }));
    expect(() => loadRuntimeConfig({ SHANHAI_CONFIG: file, WP400_TOK: 'tok' } as NodeJS.ProcessEnv)).toThrow(/baseUrl 缺失/);
  });
});
