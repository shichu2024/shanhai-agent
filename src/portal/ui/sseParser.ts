// 第八阶段批次 8-2（设计 V0.3a §4.4.4；TASK-436）：SSE 解析器——纯函数、无 DOM / 网络依赖，可脱 HTTP 单测。
// 输入 = fetch ReadableStream 读出的字节块（Uint8Array）；输出 = 已完整到达的帧（空行分隔）。
// 处理面：event / data / id 三字段、注释行（`: ping`）忽略、多行 data 以 \n 拼接、\r\n 与 \n 两种行尾、
// 半帧缓冲（帧跨块不提前派发）、多字节 UTF-8 跨块（TextDecoder stream 模式）、流结束 flush 尾部残帧。
// 不解析 data 的 JSON（交由 chatData.decodeSseData 按帧类型解码）。

export interface SseEvent {
  /** event 字段；缺省 message */
  event: string;
  /** data 字段（多行以 \n 拼接）原文 */
  data: string;
  /** id 字段；缺省空串 */
  id: string;
}

export interface SseParser {
  /** 喂入一个字节块，返回其中已完整到达的帧（半帧留在缓冲） */
  push(chunk: Uint8Array): SseEvent[];
  /** 流结束：补派发尾部无空行终止的残帧（幂等） */
  flush(): SseEvent[];
}

/** 帧类型常量（§4.4.4）：trace = TraceEnvelope 原样；done = 回合收尾（taskStatus 可为非终态）；error = 流内错误 */
export const SSE_EVENT_TRACE = 'trace';
export const SSE_EVENT_DONE = 'done';
export const SSE_EVENT_ERROR = 'error';

export function createSseParser(): SseParser {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let event = 'message';
  let dataLines: string[] = [];
  let id = '';

  /** 空行 = 帧边界：派发已累积 data 的帧并复位；只有注释 / id / event 的空帧不派发 */
  function dispatch(): SseEvent | null {
    const frame = { event, data: dataLines.join('\n'), id };
    event = 'message';
    dataLines = [];
    id = '';
    return frame.data === '' ? null : frame;
  }

  function line(text: string): SseEvent | null {
    if (text === '') return dispatch();
    if (text.startsWith(':')) return null; // 注释行（心跳 `: ping`）
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id') id = value;
    return null;
  }

  return {
    push(chunk: Uint8Array): SseEvent[] {
      buffer += decoder.decode(chunk, { stream: true });
      const out: SseEvent[] = [];
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const frame = line(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
        if (frame !== null) out.push(frame);
        nl = buffer.indexOf('\n');
      }
      return out;
    },
    flush(): SseEvent[] {
      // 流结束：解码器残留字节（不完整的多字节序列）按 U+FFFD 收尾；尾部残行 / 残帧补派发
      buffer += decoder.decode();
      const out: SseEvent[] = [];
      if (buffer !== '') {
        const last = buffer;
        buffer = '';
        line(last.endsWith('\r') ? last.slice(0, -1) : last); // 残行按字段吞入（非空行不派发帧）
      }
      const tail = dispatch();
      if (tail !== null) out.push(tail);
      return out;
    },
  };
}
