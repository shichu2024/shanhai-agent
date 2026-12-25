// 解析 tsc 的输出（TASK-489）。纯函数：只看文本，不启动进程。
//
// --pretty false 下，每条错误以一行「文件(行,列): error TSnnnn: 消息」开头，消息较长时后面跟缩进的续行。
// 统计条数只数起始行。除起始行和缩进续行之外的非空行（例如配置文件不存在时的「error TS5058: ...」）
// 一律记为「无法归类的行」——门见到任何一行就判失败（失败关闭），不会把它们当成 0 条错误放过。
export interface ParsedDiagnostic {
  /** 归一化后的路径：反斜杠统一成正斜杠；tsc 对仓库内的文件输出相对仓库根的路径 */
  file: string;
  line: number;
  column: number;
  code: string;
  /** 起始行上的消息部分（不含续行） */
  message: string;
}

export interface ParsedTscOutput {
  /** stdout 与 stderr 里的全部非空行，按出现顺序（先 stdout 后 stderr），行尾的回车已去掉 */
  nonEmptyLines: string[];
  diagnostics: ParsedDiagnostic[];
  /** 无法归入任何一条错误的非空行，原样保留 */
  unclassified: string[];
}

/** 错误起始行：文件路径后面紧跟最后一组「(行,列): error TSnnnn: 」。文件名本身带括号时也能取对位置 */
const START_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

export function parseTscOutput(stdout: string, stderr: string): ParsedTscOutput {
  const nonEmptyLines: string[] = [];
  const diagnostics: ParsedDiagnostic[] = [];
  const unclassified: string[] = [];
  let open = false; // 上一行是否属于某一条已解析的错误（其后紧跟的缩进行是它的续行）
  for (const rawLine of `${stdout}\n${stderr}`.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === '') continue;
    nonEmptyLines.push(line);
    const match = START_LINE.exec(line);
    if (match !== null && !/^\s/.test(line)) {
      diagnostics.push({ file: match[1].split('\\').join('/'), line: Number(match[2]), column: Number(match[3]), code: match[4], message: match[5] });
      open = true;
    } else if (/^\s/.test(line) && open) {
      // 缩进续行：归入上一条错误，不单独计数
    } else {
      unclassified.push(line);
    }
  }
  return { nonEmptyLines, diagnostics, unclassified };
}

/** 按文件合计错误条数 */
export function countByFile(diagnostics: readonly ParsedDiagnostic[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const diagnostic of diagnostics) counts[diagnostic.file] = (counts[diagnostic.file] ?? 0) + 1;
  return counts;
}
