// 运行一次 tests 类型检查门（TASK-489）：收集输入（读写都在 io.ts）→ 交给纯函数判断（evaluate.ts）。
// 守卫用例 tests/typecheckGate.test.ts 调用这里的 runGate；需要时在同一轮里按实测结果更新基线（只允许缩小）。
import path from 'node:path';
import type { ObservedCounts, SuppressionCounts } from './baseline.js';
import { evaluateGate, type BaselineUpdate, type GateVerdict } from './evaluate.js';
import {
  BASELINE_FILE,
  countSuppressionsInScope,
  listCheckedFiles,
  listTestFiles,
  readBaselineFile,
  readVitestPatterns,
  runTsc,
  TYPECHECK_ARGS,
  updateBaselineFile,
} from './io.js';
import { countByFile, parseTscOutput } from './parseTscOutput.js';

export interface GateRunOptions {
  /** 仓库根目录 */
  root: string;
  /** 为 true 时按这次运行的结果把基线更新为当前条数。门通过，或者存量错误已经全部修掉时，才会真的写文件；
   *  运行结果不可信、输入读取失败、范围守卫有缺口、或者不满足「只允许缩小」时都不更新，原因写在 baselineUpdate 里 */
  updateBaseline?: boolean;
}

export interface GateRun {
  verdict: GateVerdict;
  observed: ObservedCounts;
  /** 枚举到的测试文件与 tsc 的检查范围（守卫用例据此确认枚举不是空转） */
  facts: { testFiles: string[]; checkedFiles: string[] };
  /** 请求更新基线时才有值：门没有给出可信的运行结果、或者不满足「只允许缩小」时，是不更新的结果 */
  baselineUpdate: BaselineUpdate | null;
}

export async function runGate(options: GateRunOptions): Promise<GateRun> {
  const root = options.root;
  const inputErrors: string[] = [];
  const patterns = readVitestPatterns();
  if ('error' in patterns) inputErrors.push(patterns.error);
  const baselineRead = readBaselineFile(root);
  if ('error' in baselineRead) inputErrors.push(baselineRead.error);

  // 类型检查、检查范围清单、测试文件枚举三者互不依赖，同时进行。
  // 类型检查的参数只在 TYPECHECK_ARGS 里维护（含 --noEmit 与 --noCheck false），不要在别处另写一份。
  const [tsc, checked, testFiles] = await Promise.all([
    runTsc(root, TYPECHECK_ARGS),
    listCheckedFiles(root),
    'error' in patterns ? [] : listTestFiles(root, patterns),
  ]);

  let checkedFiles: string[] = [];
  let suppressions: Record<string, SuppressionCounts> = {};
  if ('error' in checked) {
    inputErrors.push(checked.error);
  } else {
    checkedFiles = checked.files;
    const counted = countSuppressionsInScope(root, checkedFiles);
    if ('error' in counted) inputErrors.push(counted.error);
    else suppressions = counted.suppressions;
  }

  const observed: ObservedCounts = { errors: countByFile(parseTscOutput(tsc.stdout, tsc.stderr).diagnostics), suppressions };
  const verdict = evaluateGate({
    tsc,
    baseline: 'baseline' in baselineRead ? baselineRead.baseline : null,
    testFiles,
    checkedFiles,
    suppressions,
    inputErrors,
  });
  const baselineUpdate = options.updateBaseline === true ? updateBaselineFile(path.join(root, BASELINE_FILE), observed, verdict) : null;
  return { verdict, observed, facts: { testFiles, checkedFiles }, baselineUpdate };
}
