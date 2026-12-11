import { describe, expect, it } from 'vitest';
import { ToolExecutor, type SpecToolDeclaration } from '../src/modules/toolExecutor.js';
import { validateInstance } from '../src/modules/contractSchema.js';
import { makeHarness } from './helpers.js';

// TASK-400 安全修复批 C · F-04：L2 受控字段闸门类型混淆（P2，来源 TASK-396 安全审查）。
// 缺陷形态：paramRanges 仅在 `typeof v === 'number'` 时比较、目标白名单仅在参数存在时检查且经
// `String()` 强制转换——`"101"` / `"1e9"` / `" 101 "` / `[101]` / 对象全部放行且 impl 被调用，
// `target` 缺省 → 白名单跳过，`target=["acct-a"]` 放行。
// 裁定口径（本文件钉死）：
//   ① 受控字段严格类型校验，不做隐式转换——范围值非 number 即拒（含 NaN / ±Infinity 非有限数值），
//      目标值非字符串即拒，受控参数禁数组 / 对象形态；目标白名单参数缺省即拒；
//   ② 拒绝走既有结构化拒绝路径（policy_denied + 封闭集 reasonCode + 连续拦截计数），impl 不被调用；
//   ③ 合法 number 界内值照常放行；数值越界的既有文案不变；
//   ④ 严格化仅作用于 Spec 声明为 L2 的受控字段（paramRanges 维持 L2-only）；
//   ⑤ 同型一并修：contractSchema validateInstance 的 minimum / maximum 不再「非数值则跳过比较」。
// 实现面以 external（MCP）工具形态取证——外部工具无 paramSchema 运行期校验，范围来自 connect
// 自动转译的 minimum / maximum，是该缺陷的可达面。

const TOOL = 'ext-controlled';
const TASK = 'wp400-f04';

type DenialCode = 'param_out_of_range' | 'target_not_whitelisted';

interface ArgCase {
  label: string;
  args: Record<string, unknown>;
}

const RANGE_DECL: SpecToolDeclaration = {
  toolId: TOOL,
  riskLevel: 'L2',
  controlledFields: { paramRanges: { amount: { min: 0, max: 100 } } },
};

const TARGET_DECL: SpecToolDeclaration = {
  toolId: TOOL,
  riskLevel: 'L2',
  controlledFields: { targetWhitelist: ['acct-a', 'acct-b'] },
};

const BOTH_DECL: SpecToolDeclaration = {
  toolId: TOOL,
  riskLevel: 'L2',
  controlledFields: { paramRanges: { amount: { min: 0, max: 100 } }, targetWhitelist: ['acct-a', 'acct-b'] },
};

/** 非数值入参全谱（数字字符串 / 科学计数法 / 前后空白 / 数组 / 对象 / null / 布尔 × 越界值 / 界内值） */
const NON_NUMBER_CASES: ArgCase[] = [
  { label: '数字字符串·越界', args: { amount: '101' } },
  { label: '数字字符串·界内', args: { amount: '50' } },
  { label: '科学计数法·越界', args: { amount: '1e9' } },
  { label: '科学计数法·界内', args: { amount: '1e2' } },
  { label: '前后空白·越界', args: { amount: ' 101 ' } },
  { label: '前后空白·界内', args: { amount: ' 50 ' } },
  { label: '数组·越界', args: { amount: [101] } },
  { label: '数组·界内', args: { amount: [50] } },
  { label: '对象·界内值字段', args: { amount: { valueOf: 50 } } },
  { label: 'null', args: { amount: null } },
  { label: '布尔 true', args: { amount: true } },
  { label: '布尔 false', args: { amount: false } },
  { label: '非有限数值 NaN', args: { amount: NaN } },
  { label: '非有限数值 Infinity', args: { amount: Infinity } },
  { label: '非有限数值 -Infinity', args: { amount: -Infinity } },
];

/** 非字符串目标全谱（缺省 / 数组 / 对象 / null / 布尔 / 数值 / 形近字符串） */
const BAD_TARGET_CASES: ArgCase[] = [
  { label: '缺省（空参数）', args: {} },
  { label: '缺省（仅其他参数）', args: { note: '只读，不针对任何目标' } },
  { label: '显式 undefined', args: { target: undefined } },
  { label: '数组·白名单内元素', args: { target: ['acct-a'] } },
  { label: '数组·白名单外元素', args: { target: ['acct-z'] } },
  { label: '空数组', args: { target: [] } },
  { label: '对象', args: { target: { id: 'acct-a' } } },
  { label: 'null', args: { target: null } },
  { label: '布尔 true', args: { target: true } },
  { label: '布尔 false', args: { target: false } },
  { label: '数值', args: { target: 101 } },
  { label: '空字符串', args: { target: '' } },
  { label: '前后空白', args: { target: ' acct-a ' } },
  { label: '大小写变体', args: { target: 'ACCT-A' } },
];

describe('TASK-400 F-04：L2 受控字段闸门严格类型校验', () => {
  const h = makeHarness(); // describe 作用域创建 → 所在 suite 的 afterAll 清理
  h.rt.registry.registerTool(
    {
      toolId: TOOL, name: '受控外部工具', kind: 'external', riskLevel: 'L2',
      implVersion: 'mcp-1', paramSchema: '{}', controlledFieldsSchema: null, status: 'active', source: 'mcp:wp400',
    },
    't',
  );
  let nextCallNo = 1;

  /** 经 external 分派（impls Miss → externalCall，MCP 调用桥同构）执行一次调用，回传分派记录与留痕 */
  async function invoke(declared: SpecToolDeclaration, args: Record<string, unknown>) {
    const callNo = nextCallNo++;
    const dispatched: string[] = [];
    const exec = new ToolExecutor({
      base: { taskId: TASK, agentId: 'a', agentVersionId: 'v', specContentHash: 'h' },
      trace: h.rt.trace,
      getTool: (id) => h.rt.registry.getTool(id),
      impls: new Map(),
      declared: [declared],
      maxConsecutiveDenials: 1_000_000,
      maxAttempts: 1,
      toolTimeoutMs: 1000,
      getDenialCount: () => 0,
      setDenialCount: () => {},
      externalCall: async (id) => {
        dispatched.push(id);
        return { echo: true };
      },
    });
    const result = await exec.execute(callNo, TOOL, args);
    const events = h.rt.trace.readEvents(TASK).filter((e) => e.callNo === callNo);
    return { result, dispatched, events };
  }

  /** 结构化拒绝断言：policy_denied + 封闭集 reasonCode + 留痕 + impl 未被调用（无 attempt / executed） */
  async function expectDenied(declared: SpecToolDeclaration, args: Record<string, unknown>, reasonCode: DenialCode): Promise<string> {
    const { result, dispatched, events } = await invoke(declared, args);
    const denied = result.outcome === 'denied' ? result.denied : null;
    expect(denied, JSON.stringify(args)).toMatchObject({ result: 'policy_denied', toolId: TOOL, reasonCode });
    expect(dispatched, `impl 不得被调用：${JSON.stringify(args)}`).toEqual([]);
    expect(events.map((e) => e.eventType)).not.toContain('attempt_started');
    expect(events.map((e) => e.eventType)).not.toContain('tool_call_executed');
    const marks = events.filter((e) => e.eventType === 'policy_denied');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ toolId: TOOL, reasonCode });
    return denied?.message ?? '';
  }

  async function expectPassed(declared: SpecToolDeclaration, args: Record<string, unknown>): Promise<void> {
    const { result, dispatched, events } = await invoke(declared, args);
    expect(result.outcome, JSON.stringify(args)).toBe('ok');
    expect(dispatched).toEqual([TOOL]);
    expect(events.map((e) => e.eventType)).not.toContain('policy_denied');
    expect(events.map((e) => e.eventType)).toContain('tool_call_executed');
  }

  describe('paramRanges：类型混淆矩阵全拒', () => {
    for (const c of NON_NUMBER_CASES) {
      it(`范围值 ${c.label} → param_out_of_range，impl 未被调用`, async () => {
        await expectDenied(RANGE_DECL, c.args, 'param_out_of_range');
      });
    }

    it('拒绝文案沿既有风格（参数名 + 类型 + 范围），不回显入参原文', async () => {
      const expectPattern = (type: string) => new RegExp(`^参数 amount 须为数值（收到 ${type}），范围 \\[0, 100\\]$`);
      expect(await expectDenied(RANGE_DECL, { amount: '101' }, 'param_out_of_range')).toMatch(expectPattern('string'));
      expect(await expectDenied(RANGE_DECL, { amount: [101] }, 'param_out_of_range')).toMatch(expectPattern('array'));
      expect(await expectDenied(RANGE_DECL, { amount: { valueOf: 50 } }, 'param_out_of_range')).toMatch(expectPattern('object'));
      expect(await expectDenied(RANGE_DECL, { amount: null }, 'param_out_of_range')).toMatch(expectPattern('null'));
      expect(await expectDenied(RANGE_DECL, { amount: true }, 'param_out_of_range')).toMatch(expectPattern('boolean'));
      expect(await expectDenied(RANGE_DECL, { amount: NaN }, 'param_out_of_range')).toMatch(expectPattern('NaN'));
      expect(await expectDenied(RANGE_DECL, { amount: Infinity }, 'param_out_of_range')).toMatch(expectPattern('Infinity'));
    });

    it('单边 range 同样严格：仅 min / 仅 max 的非数值一律拒，括号沿既有回退文案', async () => {
      const minOnly: SpecToolDeclaration = { toolId: TOOL, riskLevel: 'L2', controlledFields: { paramRanges: { amount: { min: 5 } } } };
      const maxOnly: SpecToolDeclaration = { toolId: TOOL, riskLevel: 'L2', controlledFields: { paramRanges: { amount: { max: 5 } } } };
      expect(await expectDenied(minOnly, { amount: '5' }, 'param_out_of_range')).toMatch(/\[5, \+∞\]$/);
      expect(await expectDenied(maxOnly, { amount: '1e9' }, 'param_out_of_range')).toMatch(/\[-∞, 5\]$/);
    });

    it('多参数：前一个界内不抵消后一个类型非法；首个非法参数即拒', async () => {
      const multi: SpecToolDeclaration = {
        toolId: TOOL, riskLevel: 'L2',
        controlledFields: { paramRanges: { amount: { min: 0, max: 100 }, days: { min: 1, max: 7 } } },
      };
      const message = await expectDenied(multi, { amount: 50, days: '7' }, 'param_out_of_range');
      expect(message).toContain('参数 days ');
      await expectDenied(multi, { amount: [101], days: 7 }, 'param_out_of_range');
    });
  });

  describe('paramRanges：合法 number 与既有越界行为不变', () => {
    it('界内 number（含两端边界与小数）照常放行，impl 被调用', async () => {
      for (const amount of [0, 100, 50, 0.5]) {
        await expectPassed(RANGE_DECL, { amount });
      }
    });

    it('数值越界照常拒绝，文案与修前逐字一致', async () => {
      expect(await expectDenied(RANGE_DECL, { amount: 101 }, 'param_out_of_range')).toBe('参数 amount=101 越界（[0, 100]）');
      expect(await expectDenied(RANGE_DECL, { amount: -1 }, 'param_out_of_range')).toBe('参数 amount=-1 越界（[0, 100]）');
    });

    it('范围参数缺键：无值可校，照常放行（缺省即拒仅针对目标白名单）', async () => {
      await expectPassed(RANGE_DECL, {});
      await expectPassed(RANGE_DECL, { note: '不带 amount' });
    });
  });

  describe('目标白名单：缺省与非字符串全拒', () => {
    for (const c of BAD_TARGET_CASES) {
      it(`目标 ${c.label} → target_not_whitelisted，impl 未被调用`, async () => {
        await expectDenied(TARGET_DECL, c.args, 'target_not_whitelisted');
      });
    }

    it('拒绝文案沿既有风格：缺省 / 非字符串分别标注类型，不回显入参原文', async () => {
      expect(await expectDenied(TARGET_DECL, {}, 'target_not_whitelisted')).toMatch(/^目标参数 target 缺失，不在白名单（共 2 项）$/);
      expect(await expectDenied(TARGET_DECL, { target: ['acct-a'] }, 'target_not_whitelisted')).toMatch(/^目标参数 target 须为字符串（收到 array），不在白名单（共 2 项）$/);
      expect(await expectDenied(TARGET_DECL, { target: null }, 'target_not_whitelisted')).toMatch(/^目标参数 target 须为字符串（收到 null），不在白名单（共 2 项）$/);
      expect(await expectDenied(TARGET_DECL, { target: { id: 'acct-a', pad: 'x'.repeat(500) } }, 'target_not_whitelisted')).not.toContain('acct-a');
    });

    it('白名单内字符串照常放行；白名单外字符串的既有文案逐字不变', async () => {
      await expectPassed(TARGET_DECL, { target: 'acct-a' });
      await expectPassed(TARGET_DECL, { target: 'acct-b' });
      expect(await expectDenied(TARGET_DECL, { target: 'acct-c' }, 'target_not_whitelisted')).toBe('目标 acct-c 不在白名单（共 2 项）');
    });
  });

  describe('受控字段组合矩阵与闸门顺序', () => {
    it('（非数值范围值）×（目标缺省 / 目标数组 / 目标合法）→ 全部结构化拒绝、impl 未被调用', async () => {
      for (const bad of NON_NUMBER_CASES) {
        const code = await expectDenied(BOTH_DECL, { ...bad.args }, 'target_not_whitelisted'); // 目标缺省先于范围检查
        expect(code).toContain('缺失');
        await expectDenied(BOTH_DECL, { ...bad.args, target: ['acct-a'] }, 'target_not_whitelisted');
        await expectDenied(BOTH_DECL, { ...bad.args, target: 'acct-a' }, 'param_out_of_range');
      }
    });

    it('（数值越界 / 界内）×（目标缺省 / 目标数组）→ 目标闸门先拒；目标合法时按范围判定', async () => {
      for (const amount of [101, 50]) {
        await expectDenied(BOTH_DECL, { amount }, 'target_not_whitelisted');
        await expectDenied(BOTH_DECL, { amount, target: ['acct-a'] }, 'target_not_whitelisted');
      }
      await expectDenied(BOTH_DECL, { amount: 101, target: 'acct-a' }, 'param_out_of_range');
      await expectPassed(BOTH_DECL, { amount: 50, target: 'acct-a' });
    });
  });
});

describe('TASK-400 F-04 同型：validateInstance 的 minimum / maximum 不再对非数值放行', () => {
  const UNTYPED = { minimum: 0, maximum: 100 };

  it('未声明 type 的数值界节点：非数值实例（含界内 / 越界形态）→ 违规', () => {
    const EXPECT = 'number（声明 minimum / maximum 的节点仅接受有限数值）';
    for (const [value, actual] of [
      ['101', 'string'], ['50', 'string'], ['1e9', 'string'], [' 101 ', 'string'], ['x', 'string'],
      [[101], 'array'], [[50], 'array'], [[], 'array'],
      [{ valueOf: 50 }, 'object'], [{}, 'object'],
      [null, 'null'], [true, 'boolean'], [false, 'boolean'],
    ] as [unknown, string][]) {
      expect(validateInstance(value, UNTYPED), `value=${String(value)}`).toEqual([{ path: '$', expected: EXPECT, actual }]);
    }
    expect(validateInstance(NaN, UNTYPED)[0]?.actual).toBe('NaN');
    expect(validateInstance(Infinity, UNTYPED)[0]?.actual).toBe('Infinity');
    expect(validateInstance(-Infinity, UNTYPED)[0]?.actual).toBe('-Infinity');
  });

  it('已声明 type 的节点：类型违规仍由既有 type 检查产出（单一违规，不重复计数）', () => {
    const schema = { type: 'number', minimum: 0, maximum: 100 };
    expect(validateInstance('101', schema)).toEqual([{ path: '$', expected: 'type=number', actual: 'string' }]);
    expect(validateInstance([101], schema)).toEqual([{ path: '$', expected: 'type=number', actual: 'array' }]);
    expect(validateInstance(101, schema)).toEqual([{ path: '$', expected: '<=100', actual: '101' }]);
    expect(validateInstance(50, schema)).toEqual([]);
  });

  it('单边界（仅 minimum / 仅 maximum）同样要求数值；界内 / 越界数值的既有违规不变', () => {
    expect(validateInstance('5', { minimum: 5 })).toHaveLength(1);
    expect(validateInstance('5', { maximum: 5 })).toHaveLength(1);
    expect(validateInstance(5, { minimum: 5 })).toEqual([]);
    expect(validateInstance(4, { minimum: 5 })).toEqual([{ path: '$', expected: '>=5', actual: '4' }]);
    expect(validateInstance(6, { maximum: 5 })).toEqual([{ path: '$', expected: '<=5', actual: '6' }]);
  });

  it('嵌套属性 / 数组元素 / $defs 引用节点：违规路径沿既有 path 口径', () => {
    const objectSchema = { type: 'object', properties: { n: UNTYPED }, required: [], additionalProperties: false };
    expect(validateInstance({ n: '99' }, objectSchema)).toEqual([{ path: '$.n', expected: 'number（声明 minimum / maximum 的节点仅接受有限数值）', actual: 'string' }]);
    expect(validateInstance({ n: 99 }, objectSchema)).toEqual([]);
    const arraySchema = { type: 'array', items: UNTYPED };
    expect(validateInstance([1, 'x'], arraySchema)).toEqual([{ path: '$[1]', expected: 'number（声明 minimum / maximum 的节点仅接受有限数值）', actual: 'string' }]);
    const refSchema = {
      type: 'object', properties: { n: { $ref: '#/$defs/bounded' } }, required: [], additionalProperties: false, $defs: { bounded: UNTYPED },
    };
    expect(validateInstance({ n: [1] }, refSchema)).toEqual([{ path: '$.n', expected: 'number（声明 minimum / maximum 的节点仅接受有限数值）', actual: 'array' }]);
  });

  it('无数值界的节点行为不变；界值自身非数值时比较仍跳过，但实例值仍须为数值', () => {
    expect(validateInstance('abc', { type: 'string', minLength: 1, maxLength: 5 })).toEqual([]);
    expect(validateInstance('abc', { type: 'string' })).toEqual([]);
    expect(validateInstance({ k: 1 }, { type: 'object', properties: { k: { type: 'number' } }, required: [], additionalProperties: false })).toEqual([]);
    expect(validateInstance(5, { minimum: '0' })).toEqual([]);
    expect(validateInstance('5', { minimum: '0' })).toHaveLength(1);
  });
});
