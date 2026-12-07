import { describe, expect, it } from 'vitest';
import { checkSubset, validateInstance } from '../src/modules/contractSchema.js';

// TASK-385 第九十五批：`modules/contractSchema.ts` C 类 branches 加固（8 条目标路径，纯函数直调）。
// 基线（main @ fd4efc1）coverage-final.json 零计数路径 → 本文件用例映射：
//   :121 if        → #1  resolve：$ref 指向 $defs 内不存在的名字（悬空 $ref → 回退原节点）
//   :141 if        → #2  validate：schema 节点无 type 字段（仅 enum 约束 → 跳过类型链）
//   :148 binary    → #3  type:"boolean" 且值为 boolean（类型链短路第二操作数）
//   :149 binary    → #4  type:"null" 且值为 null（类型链短路第二操作数）
//   :187 if        → #5  array 类型契约无 items（元素不递归）
//   :193 binary    → #6  object 节点无 properties（props 回退空对象）
//   :200 if        → #7  object 契约未声明 additionalProperties:false（不检查未声明字段）
//   :217 if        → #8  以非对象 schema 调用（getDefs 对非对象根返回 null）

describe('TASK-385 contractSchema：实例校验类型链与结构回退臂', () => {
  it('#1 悬空 $ref（#/$defs/ 不存在）→ 回退原节点校验，$defs 存在但目标非对象亦回退', () => {
    // 子集校验放行同文档 #/$defs/ 前缀引用（不校验目标存在）；实例校验侧解析失败即按原节点处理
    const schema = { $defs: { ok: { type: 'string' } }, type: 'object', properties: { a: { $ref: '#/$defs/missing' }, b: { $ref: '#/$defs/ok' } }, required: ['a'], additionalProperties: false };
    expect(checkSubset(schema)).toEqual([]);
    // a 的 $ref 悬空：原节点仅有 $ref、无 type/enum → 任意值均通过
    expect(validateInstance({ a: 123, b: 'x' }, schema)).toEqual([]);
    expect(validateInstance({ a: { any: 'thing' }, b: 'x' }, schema)).toEqual([]);
    // 对照：b 的 $ref 可解析 → string 约束生效
    expect(validateInstance({ a: 1, b: 2 }, schema)).toEqual([{ path: '$.b', expected: 'type=string', actual: 'number' }]);
  });

  it('#2 schema 节点无 type 字段 → 跳过类型链，仅 enum / 长度等约束生效', () => {
    const schema = { enum: ['a', 'b'] };
    expect(validateInstance('a', schema)).toEqual([]);
    expect(validateInstance('zzz', schema)).toEqual([{ path: '$', expected: 'enum(["a","b"])', actual: '"zzz"' }]);
    // 无 type 亦无 enum 的空节点：任何值通过（含 null / 数组 / 对象）
    expect(validateInstance(null, {})).toEqual([]);
    expect(validateInstance([1, 2], {})).toEqual([]);
    expect(validateInstance({ k: 'v' }, {})).toEqual([]);
  });

  it('#3 type:"boolean" 且值为 boolean → 类型链在 boolean 子句短路', () => {
    expect(validateInstance(true, { type: 'boolean' })).toEqual([]);
    expect(validateInstance(false, { type: 'boolean' })).toEqual([]);
    expect(validateInstance('true', { type: 'boolean' })).toEqual([{ path: '$', expected: 'type=boolean', actual: 'string' }]);
  });

  it('#4 type:"null" 且值为 null → 类型链在 null 子句短路', () => {
    expect(validateInstance(null, { type: 'null' })).toEqual([]);
    expect(validateInstance(0, { type: 'null' })).toEqual([{ path: '$', expected: 'type=null', actual: 'number' }]);
    expect(validateInstance({}, { type: 'null' })).toEqual([{ path: '$', expected: 'type=null', actual: 'object' }]);
  });

  it('#5 array 类型契约无 items → 仅 minItems/maxItems 约束，元素不递归', () => {
    const schema = { type: 'array', minItems: 1, maxItems: 2 };
    expect(validateInstance(['x', 42], schema)).toEqual([]);
    expect(validateInstance([], schema)).toEqual([{ path: '$', expected: 'items>=1', actual: '0' }]);
    expect(validateInstance([1, 2, 3], schema)).toEqual([{ path: '$', expected: 'items<=2', actual: '3' }]);
    // 对照：声明 items 时元素递归校验
    expect(validateInstance([1, 'x'], { type: 'array', items: { type: 'number' } })).toEqual([{ path: '$[1]', expected: 'type=number', actual: 'string' }]);
  });

  it('#6 object 节点无 properties → props 回退空对象（闭合对象下任何字段均为未声明）', () => {
    const schema = { type: 'object' };
    expect(validateInstance({ a: 1, b: 'x' }, schema)).toEqual([]);
    // 无 properties 但闭合：所有键均为「未声明字段」
    expect(validateInstance({ a: 1 }, { type: 'object', additionalProperties: false })).toEqual([
      { path: '$.a', expected: '未声明字段（闭合对象）', actual: '存在' },
    ]);
    // 无 properties 但声明 required：必填字段缺失
    expect(validateInstance({}, { type: 'object', required: ['a'] })).toEqual([{ path: '$.a', expected: '必填字段', actual: '缺失' }]);
  });

  it('#7 object 契约未声明 additionalProperties:false → 不检查未声明字段', () => {
    const schema = { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] };
    expect(validateInstance({ a: 1, extra: 'whatever', another: null }, schema)).toEqual([]);
    // 对照：闭合对象下同一实例被拒
    expect(validateInstance({ a: 1, extra: 'x' }, { ...schema, additionalProperties: false })).toEqual([
      { path: '$.extra', expected: '未声明字段（闭合对象）', actual: '存在' },
    ]);
  });

  it('#8 以非对象 schema 调用 → getDefs 返回 null，validate 对非对象节点直接返回', () => {
    // schema 为字符串 / 数组 / null：均非对象节点 → 零违规
    expect(validateInstance({ a: 1 }, 'not-a-schema')).toEqual([]);
    expect(validateInstance({ a: 1 }, [{ type: 'object' }])).toEqual([]);
    expect(validateInstance({ a: 1 }, null)).toEqual([]);
    // 对照：对象根含 $defs → 可解析
    expect(validateInstance('x', { $defs: { s: { type: 'string' } }, type: 'object' })).toEqual([{ path: '$', expected: 'type=object', actual: 'string' }]);
  });
});
