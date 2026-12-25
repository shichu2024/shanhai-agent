import { describe, expect, it } from 'vitest';
import { MockProvider, type MockScript } from '../src/providers/mock.js';
import { ProviderError, type ChatRequest } from '../src/providers/types.js';

// TASK-491：MockProvider 的公开入队方法 enqueue。
// 测试在运行过程中给脚本续排后续响应时用它，不再直接访问私有的构造参数 script（tests 类型检查清零第 1 批）。
// 契约：把若干步追加到脚本末尾，按传入顺序排队；chat() 仍按先进先出消费；入队本身不计入 receivedCalls。

const baseReq = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  modelId: 'mock-model',
  system: 's',
  messages: [{ role: 'user', text: 'x' }],
  temperature: 0,
  maxOutputTokens: 64,
  callTimeoutMs: 1000,
  ...over,
});

const text = (value: string): MockScript[number] => ({ kind: 'text', text: value });
const exhausted = { name: 'ProviderError', code: 'mock_exhausted', retryable: false };
const toolCall = { id: 'c1', toolId: 'docs-list', args: {} };
const boom = new ProviderError('模拟 500', 'http_500', false);

interface EnqueuedStepCase {
  kind: string;
  steps: MockScript;
  assertOutcome: (consume: Promise<unknown>) => Promise<void>;
}

/** 四种步骤各一条用例：只经 enqueue 入队，chat() 按这一类步骤的既定行为消费 */
const enqueuedStepCases: EnqueuedStepCase[] = [
  {
    kind: 'text',
    steps: [text('文本步')],
    assertOutcome: async (consume) => {
      await expect(consume).resolves.toMatchObject({ kind: 'text', text: '文本步', finishReason: 'end_turn', usage: null });
    },
  },
  {
    kind: 'tool_use',
    steps: [{ kind: 'tool_use', calls: [toolCall] }],
    assertOutcome: async (consume) => {
      await expect(consume).resolves.toMatchObject({ kind: 'tool_use', calls: [toolCall], finishReason: 'tool_use', usage: null });
    },
  },
  {
    kind: 'error',
    steps: [{ kind: 'error', error: boom }],
    assertOutcome: async (consume) => {
      await expect(consume).rejects.toBe(boom); // 原样抛出同一个错误对象
    },
  },
  {
    kind: 'timeout',
    steps: [{ kind: 'timeout' }],
    assertOutcome: async (consume) => {
      await expect(consume).rejects.toMatchObject({ name: 'ProviderError', code: 'call_timeout' });
    },
  },
];

describe('MockProvider.enqueue：往脚本末尾追加步骤', () => {
  it('追加到末尾：构造时排入的步骤先消费，入队的步骤排在其后', async () => {
    const p = new MockProvider([text('构造时排入')]);
    p.enqueue(text('入队 1'), text('入队 2'));
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '构造时排入' });
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '入队 1' });
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '入队 2' });
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
  });

  it('多次入队依次累加，先后顺序不变', async () => {
    const p = new MockProvider([]);
    p.enqueue(text('第 1 次'));
    p.enqueue(text('第 2 次 a'), text('第 2 次 b'));
    p.enqueue(text('第 3 次'));
    const consumed: string[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await p.chat(baseReq());
      if (response.kind === 'text') consumed.push(response.text);
    }
    expect(consumed).toEqual(['第 1 次', '第 2 次 a', '第 2 次 b', '第 3 次']);
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
  });

  it('脚本耗尽以后可以再次入队', async () => {
    const p = new MockProvider([text('仅一步')]);
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '仅一步' });
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
    p.enqueue(text('耗尽后续排'));
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '耗尽后续排' });
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
  });

  it('不入任何一步时脚本不变，不占位', async () => {
    const p = new MockProvider([text('原有的一步')]);
    p.enqueue();
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '原有的一步' });
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
  });

  it('可以把一组步骤一次入队', async () => {
    const p = new MockProvider([]);
    const batch: MockScript = Array.from({ length: 3 }, (_, index) => text(`批量第 ${index + 1} 步`));
    p.enqueue(...batch);
    await expect(p.chat(baseReq())).resolves.toMatchObject({ text: '批量第 1 步' });
    await expect(p.chat(baseReq())).resolves.toMatchObject({ text: '批量第 2 步' });
    await expect(p.chat(baseReq())).resolves.toMatchObject({ text: '批量第 3 步' });
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
  });

  it('入队本身不计入 receivedCalls；之后每次 chat() 照常留痕', async () => {
    const p = new MockProvider([]);
    p.enqueue(text('a'), text('b'));
    expect(p.receivedCalls).toHaveLength(0);
    const first = baseReq();
    const second = baseReq({ maxOutputTokens: 32 });
    await p.chat(first);
    await p.chat(second);
    expect(p.receivedCalls).toHaveLength(2);
    expect(p.receivedCalls[0]).toBe(first);
    expect(p.receivedCalls[1]).toBe(second);
  });

  it.each(enqueuedStepCases)('入队的 $kind 步：chat() 按这一类步骤的既定行为消费', async ({ steps, assertOutcome }) => {
    const p = new MockProvider([]);
    p.enqueue(...steps);
    await assertOutcome(p.chat(baseReq({ callTimeoutMs: 10 })));
  });

  // 这里不看墙钟：等待时长本身由 tests/wp144-4-mock-provider.test.ts 断言，本文件只关心入队的步骤被按顺序消费
  it('入队的 delay 步：chat() 越过它，接着消费排在后面的下一步', async () => {
    const p = new MockProvider([]);
    p.enqueue({ kind: 'delay', ms: 20 }, text('延迟之后'));
    await expect(p.chat(baseReq())).resolves.toMatchObject({ kind: 'text', text: '延迟之后' });
    await expect(p.chat(baseReq())).rejects.toMatchObject(exhausted);
  });

  it('一次调用还在进行时入队的步骤，同一次调用接着就能消费到', async () => {
    const p = new MockProvider([]);
    p.enqueue({ kind: 'delay', ms: 20 });
    const pending = p.chat(baseReq());
    p.enqueue(text('进行中入队'));
    await expect(pending).resolves.toMatchObject({ kind: 'text', text: '进行中入队' });
  });
});
