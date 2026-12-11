import { ProviderError, type ChatMessage, type ChatRequest, type ModelProvider, type ProviderResponse } from './types.js';

// Anthropic 兼容 /v1/messages 适配器。密钥与端点一律经配置注入（T3：仓库不留模型与密钥）。
// 端点协议闸（baseUrl 须 https、仅回环主机名放行 http）在配置加载层 fail-fast（config.ts，F-08）——
// 本适配器不做端点校验，直接构造方须自行保证端点来源可信。
// 策略 A（native structured output）以强制工具调用承载：output 契约 → emit_output 工具的 input_schema。

export interface AnthropicConfig {
  baseUrl: string;
  authToken: string;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

/** fetch 语义下的重定向状态码（与运行时 follow 逻辑认可的集合一致）；其余 3xx 走通用 HTTP 错误路径 */
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

export class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';

  constructor(private readonly config: AnthropicConfig) {}

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const body = this.buildBody(req);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.callTimeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.config.baseUrl}/v1/messages`, {
        method: 'POST',
        // TASK-400 F-08：配置端点不应重定向——不跟随（manual 取回 3xx 原响应后下方显式拒绝）。
        // fetch 缺省 follow 会把 x-api-key 原样带到跨源 Location（authorization 被运行时剥离，x-api-key 不剥）。
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.config.authToken,
          authorization: `Bearer ${this.config.authToken}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new ProviderError(`调用超时（${req.callTimeoutMs}ms）`, 'call_timeout', false);
      }
      throw new ProviderError(`网络错误：${(err as Error).message}`, 'network_error', true);
    } finally {
      clearTimeout(timer);
    }

    if (REDIRECT_STATUSES.includes(res.status)) {
      // TASK-400 F-08：重定向一律拒绝（同源 / 跨源不区分）——请求与凭据头不离开本进程；
      // 端点配置错误属确定性失败，不重试（重试只会把凭据重复发往同一端点）。
      // 丢弃重定向响应体（释放连接）；失败不影响拒绝结论
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderError(
        `Provider 端点返回重定向 ${res.status}——已拒绝跟随（配置端点不应重定向；凭据头不出本进程）`,
        'redirect_refused',
        false,
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      const schemaRejected =
        res.status === 400 && /schema|tool|input_schema|json/i.test(text.slice(0, 2000));
      throw new ProviderError(`Provider HTTP ${res.status}: ${text.slice(0, 500)}`, `http_${res.status}`, retryable, schemaRejected);
    }

    const data = (await res.json()) as {
      content: AnthropicContentBlock[];
      stop_reason: string | null;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const usage = data.usage
      ? { inputTokens: data.usage.input_tokens ?? 0, outputTokens: data.usage.output_tokens ?? 0 }
      : null;

    const toolCalls = data.content
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id ?? '', toolId: b.name ?? '', args: b.input ?? {} }));
    if (toolCalls.length > 0) {
      // 策略 A：强制输出工具的 tool_use 归一化为文本响应，交由网关 accept() 做契约判定与 attempt 重试
      if (req.forceTool && toolCalls.every((c) => c.toolId === req.forceTool)) {
        const forced = toolCalls.find((c) => c.toolId === req.forceTool)!;
        return { kind: 'text', text: JSON.stringify(forced.args), finishReason: data.stop_reason, usage };
      }
      return { kind: 'tool_use', calls: toolCalls, finishReason: data.stop_reason, usage };
    }
    const text = data.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('\n');
    return { kind: 'text', text, finishReason: data.stop_reason, usage };
  }

  private buildBody(req: ChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.modelId,
      max_tokens: req.maxOutputTokens,
      temperature: req.temperature,
      system: req.system,
      messages: req.messages.map((m) => this.convertMessage(m)),
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
      if (req.forceTool) {
        body.tool_choice = { type: 'tool', name: req.forceTool };
      }
    }
    return body;
  }

  private convertMessage(m: ChatMessage): Record<string, unknown> {
    if (m.role === 'user') {
      return { role: 'user', content: [{ type: 'text', text: m.text }] };
    }
    if (m.role === 'assistant') {
      const content: AnthropicContentBlock[] = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: c.id, name: c.toolId, input: c.args });
      }
      return { role: 'assistant', content };
    }
    return {
      role: 'user',
      content: m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.id,
        content: typeof r.content === 'string' ? r.content : JSON.stringify(r.content),
      })),
    };
  }
}
