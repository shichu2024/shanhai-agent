// 第八阶段 8H（TASK-484）：门户界面按键查表的统一入口。
// 界面的文案表 / 配置表都是普通对象字面量。方括号取值会沿原型链取到 constructor、toString、__proto__ 这类属性名对应的内容
// （显示成「function Object() { [native code] }」「[object Object]」），调用方的「?? 兜底」对它们不生效。
// 键不是字面常量的查表一律经本文件读取：只认表自己的键，未登记时由调用方决定兜底。
// 构建目标是 es2020（scripts/build-portal-options.mjs），所以不用 ES2022 的 Object.hasOwn。

const { hasOwnProperty } = Object.prototype;

/** 表里登记过的键 → 对应的值；未登记（包括与对象原型上的属性同名的键）→ undefined */
export function ownValue<V>(table: Readonly<Record<string, V>>, key: string): V | undefined {
  return hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** 文案表取值：登记过的键 → 表里的文案；未登记 → 键本身原样显示（界面「未知值显示原值」的统一口径） */
export function textOf(table: Readonly<Record<string, string>>, key: string): string {
  return ownValue(table, key) ?? key;
}
