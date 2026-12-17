import { describe, expect, it } from 'vitest';
import { createSseParser, type SseEvent } from '../src/portal/ui/sseParser.js';

// 第八阶段批次 8-2（设计 V0.3a §4.4.4；TASK-436）：SSE 解析器（纯函数、可脱 HTTP 单测）——
//   trace / done / error 三帧、注释行（: ping）、多行 data、半帧缓冲、多字节 UTF-8 跨块。

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function run(chunks: string[], flush = true): SseEvent[] {
  const p = createSseParser();
  const out: SseEvent[] = [];
  for (const c of chunks) out.push(...p.push(enc(c)));
  if (flush) out.push(...p.flush());
  return out;
}

describe('8-2 sseParser（帧解析）', () => {
  it('trace / done / error 三帧：event 名与 data 原文（不解析 JSON）', () => {
    const events = run([
      'event: trace\ndata: {"eventId":"e1","eventType":"task_created"}\n\n',
      'event: done\ndata: {"turnId":"t1","taskId":"task-1","taskStatus":"succeeded"}\n\n',
      'event: error\ndata: {"code":"internal_error","message":"boom"}\n\n',
    ]);
    expect(events.map((e) => e.event)).toEqual(['trace', 'done', 'error']);
    expect(JSON.parse(events[0].data)).toEqual({ eventId: 'e1', eventType: 'task_created' });
    expect(JSON.parse(events[1].data).taskStatus).toBe('succeeded');
    expect(JSON.parse(events[2].data).code).toBe('internal_error');
  });

  it('注释行（: ping）忽略；无 event 行的帧按 message；CRLF 行尾', () => {
    const events = run([': ping\r\n\r\ndata: hello\r\n\r\n']);
    expect(events).toEqual([{ event: 'message', data: 'hello', id: '' }]);
  });

  it('多行 data 以换行拼接；id 行保留', () => {
    const events = run(['event: trace\nid: 7\ndata: line1\ndata: line2\n\n']);
    expect(events).toEqual([{ event: 'trace', data: 'line1\nline2', id: '7' }]);
  });

  it('半帧缓冲：帧被切成多个块时不提前派发，补齐后恰派发一次', () => {
    const events = run(['event: trace\nda', 'ta: {"a":1}\n', '\n'], false);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ event: 'trace', data: '{"a":1}', id: '' });
    const partial = run(['event: trace\ndata: {"a":1}\n\nevent: done\ndata: {"taskSta'], false);
    expect(partial.map((e) => e.event)).toEqual(['trace']);
  });

  it('流结束 flush：尾部无空行的残帧补派发；已完整派发后 flush 不重复', () => {
    const p = createSseParser();
    const first = p.push(enc('event: done\ndata: {"taskStatus":"running"}\n\nevent: error\ndata: {"code":"x"}'));
    expect(first.map((e) => e.event)).toEqual(['done']);
    expect(p.flush().map((e) => e.event)).toEqual(['error']);
    expect(p.flush()).toEqual([]);
    const q = createSseParser();
    q.push(enc('event: trace\ndata: {}\n\n'));
    expect(q.flush()).toEqual([]);
  });

  it('多字节 UTF-8 跨块：中文与 emoji 被切在不同块时不产生乱码', () => {
    const text = 'event: trace\ndata: {"message":"麒麟·对话 🦂 你好"}\n\n';
    const bytes = enc(text);
    const cut = bytes.findIndex((b, i) => i > 14 && b >= 0x80); // 落在多字节字符内部
    const p = createSseParser();
    const events = [...p.push(bytes.slice(0, cut)), ...p.push(bytes.slice(cut, cut + 1)), ...p.push(bytes.slice(cut + 1)), ...p.flush()];
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0].data).message).toBe('麒麟·对话 🦂 你好');
  });
});
