// 第七阶段批次二（7-2/4）：错误分类展示（设计 V0.3 §8 FR-WR-5——错误码面冻结）。
// 码面 = errormap.ts STATUS_BY_CODE 全部结构化码（含 TASK-398 的 invalid_path_encoding）+ internal_error（apiErrorPayload 末尾兜底 → 500，
// 不在 STATUS_BY_CODE 表内）+ 直发码（server.ts 401/403/405/413/415 与 bad_request、api.ts cancel 前置 409 两码
// cross_process_graceful_unsupported / invalid_state）；逐码一致、零遗漏、零虚构。
// 守卫（TASK-402 / R1）：结构化码由 tests/wp7-2-write-errors.test.ts 自 errormap.ts 源文本派生比对——新增结构化码而漏补文案即红门；
// 直发码在该测试侧保留显式清单。
// TASK-402（R1）：invalid_path_encoding（路径参数畸形编码 → 400）与 payload_too_large（请求体超限 → 413）补入码面——
// 两码此前缺失，未知码兜底会把服务端 code 直显给最终用户。
// TASK-341：invalid_state（TASK-339 引入）补入码面；UI 文案不复用 Manager 抛错原文（带 taskId 的服务端口径）。
// TASK-128：401 文案去技术化——最终用户不应需要理解 Token/Bearer/Authorization；
// 恢复路径指向自动送达（每次启动自动拉起浏览器），而非要求用户操作口令。
// TASK-343：internal_error（errormap 无 code 通用错误兜底 → 500）补入码面；读面 5xx 错误条去技术化——
// 服务端原文（可含 taskId / Trace 字样）仅经 API 响应与门户日志可溯，不在分区错误条露出。

import type { AdmissionViolation } from './client.js';
import { ownValue } from './lookup.js';

/** 读面 401 专属提示（各页面 content 区整屏态；与 UI_ERROR_TEXT.unauthorized 同口径） */
export const AUTH_EXPIRED_TEXT = '登录状态已失效——请从启动门户的终端重新打开（启动时会自动完成登录，无需手动操作）';

export const UI_ERROR_TEXT: Record<string, string> = {
  // server.ts 错误面
  unauthorized: AUTH_EXPIRED_TEXT,
  host_forbidden: '仅供本机访问',
  // TASK-402（R1）：请求体超过 1 MiB 上限（server.ts 直发 413，不经 errormap）
  payload_too_large: '提交的内容过大，请精简后重试',
  unsupported_media_type: '不应出现的 415（unsupported_media_type）——前端只用 GET/POST + JSON，出现即前端缺陷，已如实展示',
  method_not_allowed: '不应出现的 405（method_not_allowed）——前端只用 GET/POST，出现即前端缺陷，已如实展示',
  // api.ts 参数校验
  bad_request: '请求参数无效',
  invalid_task_id: '请求参数无效（taskId 白名单违规）',
  invalid_ref: '证据 ref 格式非法',
  invalid_bound: '趋势时间参数非法（invalid_bound）',
  invalid_bucket: '趋势 bucket 参数非法（invalid_bucket）',
  // TASK-402（R1）：/api/* 路径参数畸形编码（TASK-398 引入的结构化 400）
  invalid_path_encoding: '请求的地址格式有误，请从列表页重新进入',
  // errormap 结构化码
  not_found: '对象不存在（可能已终局），刷新查看',
  already_decided: '该审批已决议（approve/deny 竞态后到方），刷新查看',
  task_not_paused: '任务当前状态不可续跑（已续跑或已终局）',
  version_mismatch: '审批绑定版本与任务当前版本不一致，刷新核对',
  timeout_applied: '请求已被惰性超时终局（denied + 任务终局），刷新查看',
  cross_process_graceful_unsupported: '跨进程任务不支持优雅取消——请改用强制中止（force）',
  invalid_state: '任务当前状态不可取消（已终局或尚未进入队列），刷新查看',
  not_implemented: '该能力为预留位，暂未实现（not_implemented）',
  // 第八阶段 8-1b（设计 §4.4.3）：对话入口五码（文案按设计表逐字）+ 服务面 404 两码
  invalid_message: '这条消息无法发送：内容为空、过长，或当前对话助手无法处理',
  chat_not_configured: '对话助手尚未就绪——请按设置指引完成安装',
  turn_not_resumable: '该回合当前不可续跑（已续跑或已结束），刷新查看',
  approval_pending: '请先处理该回合的审批请求',
  portal_busy: '另一次对话仍在执行，稍后再续跑',
  conversation_not_found: '会话不存在（可能已被移除），请刷新后重新开始',
  turn_not_found: '该回合不存在，刷新查看',
  // 第八阶段 8B-2（设计 §12.5）：续跑目标判不出唯一（须显式 target，不猜）
  resume_target_ambiguous: '判不出唯一续跑目标',
  // 第八阶段 8C-1（设计 V0.4 §6.1）：Agent 互谈四码（呈现归 8C-2，此处只保证不落未知码兜底）
  invalid_discussion: '无法发起这次讨论：议题、参与者或轮数设置不合法，请调整后重试',
  discussion_running: '本会话已有一场讨论正在进行，请等它结束或先停止',
  discussion_not_found: '这场讨论不存在（可能已被移除），请刷新查看',
  discussion_not_running: '这场讨论当前不在进行中，请刷新查看',
  // errormap 无 code 通用错误兜底（500）
  internal_error: '服务内部错误，请稍后重试；若持续出现请查看门户启动日志',
};

export const NETWORK_ERROR_TEXT = '连接断开，操作结果未知——刷新核对后重试';

/** 第八阶段 8G D-2（TASK-483）：http 臂的 violations = 错误体 detail.violations 的透传（互谈准入被拒清单），仅在有效且非空时附带 */
export type ApiFailure =
  | { ok: false; kind: 'network' }
  | { ok: false; kind: 'http'; status: number; code: string; message: string; violations?: ReadonlyArray<AdmissionViolation> };

/** 分类文案：network → 断网口径；已知码 → 专属文案；未知码 → 如实展示 code 与服务端 message */
export function explainFailure(failure: ApiFailure): string {
  if (failure.kind === 'network') return NETWORK_ERROR_TEXT;
  const known = ownValue(UI_ERROR_TEXT, failure.code);
  if (known) return known;
  return `${failure.code}：${failure.message}`;
}
