// 第七阶段批次二（7-2/4）：API 请求层（15 GET + 5 POST 既有端点，零新增零修改）。
// 统一携带 Authorization: Bearer <sessionStorage Token>；结果归一为
// { ok:true, data } | { ok:false, kind:'network' } | { ok:false, kind:'http', status, code, message [, violations] }。
// 无 code 的错误体 code 兜底 'unknown'（不虚构码名）；网络层异常归 network（操作结果未知口径）。
// 第八阶段 8G D-2（TASK-483）：错误体 detail.violations（互谈准入被拒清单）只做透传——形状不对整项丢弃，不判定、不改码。

/** 互谈准入被拒条目（服务端 DiscussionError.detail.violations 的只读投影；reason 为服务端原值） */
export interface AdmissionViolation {
  agentId: string;
  toolId: string;
  reason: string;
}

export type ApiResult =
  | { ok: true; data: unknown }
  | { ok: false; kind: 'network' }
  | { ok: false; kind: 'http'; status: number; code: string; message: string; violations?: ReadonlyArray<AdmissionViolation> };

function asViolations(value: unknown): ReadonlyArray<AdmissionViolation> | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const rows: AdmissionViolation[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
    const row = item as Record<string, unknown>;
    if (typeof row.agentId !== 'string' || typeof row.toolId !== 'string' || typeof row.reason !== 'string') return undefined;
    rows.push({ agentId: row.agentId, toolId: row.toolId, reason: row.reason });
  }
  return rows;
}

export interface ClientDeps {
  fetchImpl: typeof fetch;
  token: () => string;
}

function headers(deps: ClientDeps, extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  const token = deps.token();
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function toResult(res: Response): Promise<ApiResult> {
  if (!res.ok) {
    let body: { code?: unknown; message?: unknown; detail?: unknown } = {};
    try {
      body = (await res.json()) as { code?: unknown; message?: unknown; detail?: unknown };
    } catch {
      /* 非 JSON 错误体：按 unknown 码如实展示 */
    }
    const violations = asViolations((typeof body.detail === 'object' && body.detail !== null && !Array.isArray(body.detail) ? (body.detail as Record<string, unknown>) : {}).violations);
    return {
      ok: false,
      kind: 'http',
      status: res.status,
      code: typeof body.code === 'string' ? body.code : 'unknown',
      message: typeof body.message === 'string' ? body.message : `HTTP ${res.status}`,
      ...(violations === undefined ? {} : { violations }),
    };
  }
  try {
    return { ok: true, data: await res.json() };
  } catch {
    return { ok: false, kind: 'network' };
  }
}

export async function apiGet(path: string, deps: ClientDeps): Promise<ApiResult> {
  try {
    const res = await deps.fetchImpl(path, { headers: headers(deps) });
    return await toResult(res);
  } catch {
    return { ok: false, kind: 'network' };
  }
}

export async function apiPost(path: string, body: Record<string, unknown>, deps: ClientDeps): Promise<ApiResult> {
  try {
    const res = await deps.fetchImpl(path, {
      method: 'POST',
      headers: headers(deps, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    return await toResult(res);
  } catch {
    return { ok: false, kind: 'network' };
  }
}

/**
 * 第八阶段 8-2（设计 V0.3a §4.4.4）：SSE 推流读面——Token 走请求头（沿 headers），返回原始 Response 交调用方读 body 流；
 * 不经 toResult（流式应答无 JSON 体），网络层异常原样上抛由调用方按「断流 → 退避重连」处理。signal 供页面销毁 / 路由切换中止。
 */
export async function apiOpenStream(path: string, deps: ClientDeps, signal: AbortSignal): Promise<Response> {
  return deps.fetchImpl(path, { headers: headers(deps), signal });
}
