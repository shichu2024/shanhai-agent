// 第八阶段批次 8B-1b 返修（终审裁决 P2-①；TASK-454）：子任务回答的展示上限——服务端委托投影（chatDelegation.ts）
// 与前端子卡片合并（ui/chatData.ts）共用同一常量与同一截断实现：流内帧、收尾补读、投影三条路径口径一致。
// 本模块被打包进浏览器产物，不得引入 Node 内建模块。

/** 子任务回答展示上限（字符）：超出截断并标 replyTruncated（完整内容在子任务详情 / 证据链） */
export const CHAT_CHILD_REPLY_MAX_CHARS = 4000;

/** 按上限截断回答；未超限时原样返回且不标截断 */
export function clipChildReply(text: string): { reply: string; replyTruncated: boolean } {
  return text.length > CHAT_CHILD_REPLY_MAX_CHARS
    ? { reply: text.slice(0, CHAT_CHILD_REPLY_MAX_CHARS), replyTruncated: true }
    : { reply: text, replyTruncated: false };
}
