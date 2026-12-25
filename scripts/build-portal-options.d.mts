// scripts/build-portal-options.mjs 的类型声明（TASK-493）。只写类型，行为以 .mjs 源码为准。
// tests/wp7-1-portal-freshness.test.ts 导入这个模块；.mjs 旁边的 .d.mts 就是它的类型。
import type { BuildOptions } from 'esbuild';

/** 门户 UI 构建入口：键是产物文件名（不带扩展名），值是相对仓库根的源码路径。 */
export const PORTAL_ENTRIES: Readonly<Record<'app' | 'style', string>>;

/** 构建产物输出目录（相对仓库根）。 */
export const PORTAL_OUTDIR: string;

/**
 * 门户 UI 构建选项，构建脚本与新鲜度契约测试共用这一份：
 * scripts/build-portal.mjs 用它写盘，tests/wp7-1-portal-freshness.test.ts 把 write 改成 false 后在进程内构建。
 */
export const PORTAL_BUILD_OPTIONS: BuildOptions;
