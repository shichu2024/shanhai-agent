import { readdirSync, readFileSync, existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import path from 'node:path';
import { ENVREF_PLACEHOLDER } from '../mcp/client.js';

// T3 发布安全扫描（A5 §4-3）：已知密钥格式正则 + 模型权重文件检查（扩展名/魔数/结构嗅探）。
// 零命中方为通过；命中即拒绝发布（退出码 1）。与开源前置待办（定稿 §11-2）复用同一实现。
// 批次四（§4.10）机制化：扫描清单配置化（入配置、可审计）+ safetensors 真实样本结构嗅探
// + 测试夹具目录豁免规则（豁免入配置、可审计——P2-4 修复：夹具不误报）。
// TASK-399 安全修复批 B：F-05 密钥规则清单 +10 族（两处清单同源）；F-06 按名文本 BOM / NUL 探测 + UTF-16 解码扫描；
// F-07 本地 scan 段只增不减（追加合并 + 告警 + 显式追加计数行；返修 R2：按实际影响输出 + 逐条列出追加豁免 / 规则）。
// TASK-405：配置来源的本地值拼入输出 / 告警行前转义控制字符（escapeControlChars，防伪造行；config.ts 的本地 redaction 告警共用）。
// TASK-485（8D 走查 D-6）：扫描侧词边界——带 scanWordBoundary 字段的规则（sk 前缀三条）在扫描编译检测正则时前置
// 「命中前一字符不是英文字母或数字」的断言，task- / risk- / desk- 起头的长标识不再误报；脱敏侧 SECRET_PATTERNS 不读取该字段。

export interface ScanExemption {
  /** 相对扫描根的路径前缀（目录或文件）；命中即跳过 */
  path: string;
  /** 豁免理由（可审计——无理由的豁免不允许） */
  reason: string;
}

/** 密钥规则条目（发布扫描与运行时脱敏同源清单的一条） */
export interface ScanSecretPattern {
  name: string;
  /** 正则源文本（配置形态可审计；redaction 侧统一加 g） */
  pattern: string;
  /** 扫描侧词边界（TASK-485 / 8D 走查 D-6）：为 true 时发布扫描在编译检测正则时前置「命中前一字符不是英文字母或数字」的断言——
   *  命中起点紧挨着 A–Z / a–z / 0–9 的候选是某个词的尾巴（如 task- / risk- / desk- 起头的长标识），不算命中；
   *  前一字符是下划线 / 连字符 / 引号 / 等号 / 空白 / 换行 / 中文等，或命中位于文件开头时，照常命中。
   *  只用于字面前缀可能成为英文词尾巴的规则（sk- / sk-ant- / sk_live_ 三条）。仅扫描编译读取本字段；
   *  脱敏侧（SECRET_PATTERNS → redaction 默认规则集）不读取——脱敏宁可多遮，继续用不带边界的原正则。 */
  scanWordBoundary?: boolean;
}

export interface ScanConfig {
  /** 密钥格式清单（正则源文本——配置形态可审计；复用载体：redaction 默认规则集同源） */
  secretPatterns: ScanSecretPattern[];
  /** 权重文件扩展名清单 */
  weightExtensions: string[];
  /** 权重魔数清单（首 4 字节） */
  weightMagics: number[][];
  /** safetensors 结构嗅探（8B LE headerLen + JSON 首字节 + 长度一致性——真实样本形态） */
  sniffSafetensors: boolean;
  /** 豁免清单（入配置、可审计；P2-4：测试夹具阳性对照不误报） */
  exemptions: ScanExemption[];
}

/** 大小写双写类构造：规则以无 flag 的正则源文本入配置（可审计、redaction 侧统一加 g），不能依赖 i 标志——
 *  词内每个字母展开为 [Aa] 形态。 */
const ci = (word: string): string => word.replace(/[a-z]/g, (ch) => `[${ch.toUpperCase()}${ch}]`);

/** hex 凭据规则的键名语境前缀（F-05）：`<键名>["']?\s*[:=]\s*["']?`——键名为 key / secret / token / password /
 *  passwd / auth 本词或以其结尾（后缀匹配：覆盖 apiKey / clientSecret / accessToken / API_KEY 等大小写与拼接形态；
 *  代价是 monkey 一类同尾粘合词同样触发——hex 值本身已是强信号，取舍为宁报勿漏）；逐键大小写不敏感。 */
const HEX_CREDENTIAL_PREFIX =
  `(?:${ci('key')}|${ci('secret')}|${ci('token')}|${ci('password')}|${ci('passwd')}|${ci('auth')})["']?\\s*[:=]\\s*["']?`;

/** Authorization: Bearer 凭据头规则（F-05）：`Authorization: Bearer <≥16 位令牌>`；令牌字符类复用于负向前瞻 */
const BEARER_TOKEN_CHARS = '[A-Za-z0-9._~+/=-]';
const BEARER_CREDENTIAL =
  `${ci('authorization')}["']?\\s*[:=]\\s*["']?${ci('bearer')}\\s+(?![A-Za-z]+(?:-[A-Za-z]+)+-0{8,}(?!${BEARER_TOKEN_CHARS}))${BEARER_TOKEN_CHARS}{16,}`;

export const DEFAULT_SCAN_CONFIG: ScanConfig = {
  // 密钥规则清单（单一来源：redaction 默认规则集经 SECRET_PATTERNS 再导出——两处同源同改）。
  // 只增不减；新规则一律追加在尾部（redaction ruleId = secret-<序号>，既有序号不移位）。
  // TASK-399（F-05）追加 10 族（第 8-17 条）：bigmodel 形态 / JWT / 门户 Token / 通用 hex 以「形态边界」锚定——
  //   裸 32 / 64 hex 与 sha256 / 提交哈希不可区分，须带键名语境（key / secret / token / password 等）方命中。
  // TASK-485（8D 走查 D-6）：第 1 / 2 / 10 条（sk 前缀）标 scanWordBoundary（扫描侧词边界；pattern 源文本与顺序不变）。
  secretPatterns: [
    { name: 'OpenAI sk- 密钥', pattern: 'sk-[A-Za-z0-9_-]{20,}', scanWordBoundary: true },
    { name: 'Anthropic sk-ant- 密钥', pattern: 'sk-ant-[A-Za-z0-9_-]{20,}', scanWordBoundary: true },
    { name: 'AWS AKIA 访问键', pattern: 'AKIA[0-9A-Z]{16}' },
    { name: 'GitHub token (ghp_/gho_/ghu_/ghs_)', pattern: 'gh[pous]_[A-Za-z0-9]{36,}' },
    { name: 'Slack xox 令牌', pattern: 'xox[abprs]-[A-Za-z0-9-]{10,}' },
    { name: 'Google AIza 密钥', pattern: 'AIza[0-9A-Za-z_-]{35}' },
    { name: '通用 Bearer 长令牌（可能的私钥/JWT）', pattern: '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----' },
    { name: 'GitHub fine-grained token (github_pat_)', pattern: 'github_pat_[A-Za-z0-9_]{22,}' },
    { name: 'GitHub refresh token (ghr_)', pattern: 'ghr_[A-Za-z0-9]{36,}' },
    { name: 'Stripe live secret key (sk_live_)', pattern: 'sk_live_[A-Za-z0-9]{16,}', scanWordBoundary: true },
    { name: 'npm access token (npm_)', pattern: 'npm_[A-Za-z0-9]{36,}' },
    { name: 'JWT（eyJ 头.载荷.签名）', pattern: '(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*' },
    // 写法说明：`BLOCK-{5}` 与字面量等价——源码内不出现完整命中形态（T3 自扫零命中，同既有 PEM 规则惯用法）
    { name: 'PGP 私钥块', pattern: '-----BEGIN PGP PRIVATE KEY BLOCK-{5}' },
    // 形态边界：凭据 = 不透明高熵串；「字母词连字符拼接 + 连续 0 尾段」的人类可读占位标识（如 test-token-0000…）不属凭据形态——
    // 负向前瞻排除（占位值不含真实密钥材料，同 config.example 占位不视为命中的既有口径）；
    // 含连字符的其余令牌（UUID / 混排 / 词-词-非零数字）照常命中；键名与方案词大小写不敏感（AUTHORIZATION: BEARER 同命中）。
    { name: 'Authorization: Bearer 凭据头', pattern: BEARER_CREDENTIAL },
    { name: 'bigmodel 形态密钥（<32hex id>.<16 位 secret>）', pattern: '(?<![A-Za-z0-9.])[0-9A-Fa-f]{32}\\.[A-Za-z0-9]{16}(?![A-Za-z0-9])' },
    // 键名语境（见 HEX_CREDENTIAL_PREFIX）；长度分段：32-63 位归通用 hex 族、≥64 位归门户 Token 族（更长值不漏报）
    { name: '门户 Token（64 hex，token 键名语境）', pattern: HEX_CREDENTIAL_PREFIX + '[0-9A-Fa-f]{64,}(?![0-9A-Za-z])' },
    { name: '通用 32 hex 密钥（key/secret/token/password 键名语境）', pattern: HEX_CREDENTIAL_PREFIX + '[0-9A-Fa-f]{32,63}(?![0-9A-Za-z])' },
  ],
  weightExtensions: ['.gguf', '.safetensors', '.pth', '.pt', '.onnx', '.bin', '.ckpt', '.pb', '.tflite', '.h5'],
  weightMagics: [
    [0x47, 0x47, 0x55, 0x46], // GGUF "GGUF"
    [0x89, 0x48, 0x44, 0x46], // HDF5
  ],
  sniffSafetensors: true,
  exemptions: [
    {
      path: path.join('tests', 'fixtures', 'positive-controls'),
      reason: 'T3 阳性对照夹具（批次四 DoD-②：每族一个阳性对照样本；豁免入配置、可审计——P2-4）',
    },
  ],
};

/** 向后兼容导出：redaction 默认规则集与既有测试消费同一清单（配置 → RegExp 形态）。
 *  不读取扫描侧字段 scanWordBoundary——脱敏沿用不带边界的原正则（TASK-485：脱敏宁可多遮，task-input-… 一类标识照遮）。 */
export const SECRET_PATTERNS: { name: string; re: RegExp }[] = DEFAULT_SCAN_CONFIG.secretPatterns.map((p) => ({
  name: p.name,
  re: new RegExp(p.pattern),
}));

/** 扫描侧词边界断言（TASK-485 / 8D 走查 D-6）：命中前一字符不是英文字母或数字。以编译期前置断言实现（pattern 源文本不改），
 *  语义 = 自左向右取第一个不是词尾巴的候选：每条规则对每个解码文本只报首个命中（exec 一次，正则无 g），
 *  被排除的词尾候选不占这个报告名额，同一文件内其后的真实凭据仍被报告；落在被排除候选延长段内、
 *  以连字符 / 下划线起头的候选同样取到。 */
const SCAN_WORD_BOUNDARY = '(?<![A-Za-z0-9])';

/** 扫描侧检测正则编译：带扫描侧词边界字段的规则前置边界断言，其余按源文本编译 */
const compileScanRegex = (rule: ScanSecretPattern): RegExp =>
  new RegExp(rule.scanWordBoundary ? SCAN_WORD_BOUNDARY + rule.pattern : rule.pattern);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'data', 'traces', 'experiment-runs', '.claude', '.dsh', '.multica', 'coverage']);
// 第三阶段批次一（D-21）扩面 +11 项 = 10 个简单扩展名（extname 可取）+ 1 个多段扩展名（.env.local，按文件名后缀匹配）：
// .pem/.key/.log/.env/.p12/.pfx/.crt/.ini/.cfg/.conf + .env.local
// TASK-399 返修 R1（反方 P1）扩面 +16 项常见文本扩展名：反方探针 10 项 .py/.tsx/.csv/.xml/.svg/.toml/.bat/.cmd/.psm1/.go
// + 同类常见 6 项 .jsx/.rs/.java/.rb/.php/.vue——按名文本走 BOM / NUL 探测与解码扫描（PowerShell 5.1 `>` 重定向产出的
// UTF-16LE 文本不再因扩展名落在白名单外而逃逸）；取舍：不收 .pyc/.class/.woff 等固有二进制扩展名（仍走二进制探测）。
// TASK-405 顺手项 4 再补 7 项常见文本扩展名：.c/.h/.kt/.swift/.properties/.tf/.scss——白名单外扩展名在无 BOM 的宽字符
// 文本下落「二进制残余」exit 0（可观测、未扫描，原裁定接受风险）；按名文本白名单只增不减，白名单外扩展名的二进制探测分支不变。
const TEXT_EXTENSIONS = new Set([
  '.ts', '.js', '.json', '.md', '.txt', '.yml', '.yaml', '.example', '.gitignore', '.mjs', '.cjs', '.sql', '.sh', '.ps1', '.html', '.css', '.jsonl',
  '.pem', '.key', '.log', '.env', '.p12', '.pfx', '.crt', '.ini', '.cfg', '.conf',
  '.py', '.tsx', '.csv', '.xml', '.svg', '.toml', '.bat', '.cmd', '.psm1', '.go', '.jsx', '.rs', '.java', '.rb', '.php', '.vue',
  '.c', '.h', '.kt', '.swift', '.properties', '.tf', '.scss',
]);
// 多段扩展名（extname 只能取到最后一段 .local，按文件名后缀匹配）
const COMPOUND_TEXT_SUFFIXES = ['.env.local'];

export interface ScanFinding {
  kind: 'secret' | 'model_weight' | 'credential_ref';
  file: string;
  detail: string;
}

/** 扫描统计（可审计残余面：二进制探测跳过数——A6 §8.1 已知未扫描残余的可观测化；
 * 批次四 P2-1：不可读（EACCES 等）单列计数——属「应扫而未扫」exit 2 语义，不与二进制残余混同） */
export interface ScanStats {
  binarySkipped: number;
  unreadableSkipped: number;
}

// 正反斜杠均归一（配置内手写正斜杠路径在 Windows 上不得静默失配）
const toFwd = (p: string): string => p.split(/[\\/]/).join('/');
const segmentsOf = (p: string): string[] => toFwd(p).split('/').filter((s) => s.length > 0);

/** 日志可信度（TASK-405 顺手项 1）：配置来源的本地值（豁免路径 / reason、密钥规则名、未识别字段名）拼入
 *  输出 / 告警行前转义控制字符（C0 / DEL / C1 / 行段分隔符）为 \uXXXX 可见形态——含换行的本地值不得在扫描
 *  输出里伪造一行（如伪造「零命中：通过」；exit 码不可伪造，属日志可信度问题）。无控制字符时为恒等。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export function escapeControlChars(value: string): string {
  return value.replace(CONTROL_CHARS, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}`);
}

/** 豁免锚定（第三阶段批次一，D-21）：豁免段序列必须是文件「相对扫描根路径」的前缀——
 * 豁免必须位于扫描根内、从扫描根起算；绝对路径任意嵌套位置命中不再豁免（fail-closed：
 * 在扫描树内深挖同名目录结构不再能借豁免隐藏命中）。 */
const exemptAnchored = (relSegments: string[], exemptionSegments: string[][]): boolean =>
  exemptionSegments.some(
    (segs) => segs.length > 0 && segs.length <= relSegments.length && segs.every((s, i) => relSegments[i] === s),
  );

/** 扫描根本身位于豁免路径内（如直接以夹具目录为根）——短路态判定（绝对路径段序列包含，任意嵌套从严）：
 * CLI 层据此输出 exit 2（未扫描 ≠ 干净），或经 --allow-exempted-root 显式放行。 */
export function rootExemption(root: string, config: ScanConfig = DEFAULT_SCAN_CONFIG): ScanExemption | null {
  const rootSegs = segmentsOf(path.resolve(root));
  for (const x of config.exemptions) {
    const segs = segmentsOf(x.path);
    if (segs.length === 0 || rootSegs.length < segs.length) continue;
    for (let i = 0; i + segs.length <= rootSegs.length; i++) {
      if (segs.every((s, j) => rootSegs[i + j] === s)) return x;
    }
  }
  return null;
}

export function scanForRelease(root: string, config: ScanConfig = DEFAULT_SCAN_CONFIG, stats?: ScanStats): ScanFinding[] {
  const compiled = config.secretPatterns.map((p) => ({ name: p.name, re: compileScanRegex(p) }));
  const weightExtensions = new Set(config.weightExtensions.map((e) => e.toLowerCase()));
  const rootAbs = path.resolve(root);
  const exemptionSegments = config.exemptions.map((x) => segmentsOf(x.path));
  const findings: ScanFinding[] = [];
  walk(root);
  return findings;

  function walk(dir: string): void {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue; // 符号链接（含目录 junction）不跟随、不扫描
      // 只跳过 .git 本体（内部对象库）——.github/.gitlab 等目录是 CI/流程配置的真实发布面，必须扫描
      if (entry.name === '.git' && entry.isDirectory()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      const file = path.join(dir, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      const rel = toFwd(path.relative(rootAbs, file));
      if (exemptAnchored(segmentsOf(rel), exemptionSegments)) continue; // 锚定豁免命中：跳过（豁免清单随配置可审计）

      if (weightExtensions.has(ext)) {
        findings.push({ kind: 'model_weight', file: rel, detail: `模型权重文件扩展名 ${ext}` });
        continue;
      }
      // A5 §4-3 魔数检查（TASK-40 F-4）：无权重扩展名的文件按首 4 字节判定，防改名绕过
      if (hasWeightMagic(file, config.weightMagics)) {
        findings.push({ kind: 'model_weight', file: rel, detail: '模型权重文件魔数匹配' });
        continue;
      }
      // 批次四 DoD-③：safetensors 真实样本结构嗅探——8B LE headerLen + JSON 首字节 + 长度一致
      if (config.sniffSafetensors && isSafetensors(file)) {
        findings.push({ kind: 'model_weight', file: rel, detail: 'safetensors 结构嗅探命中（headerLen + JSON header）' });
        continue;
      }
      // config.example 中的占位与文档中的示例说明不视为命中（占位值不含真实密钥材料）
      const isTextByName = TEXT_EXTENSIONS.has(ext) || !ext || COMPOUND_TEXT_SUFFIXES.some((s) => entry.name.toLowerCase().endsWith(s));
      if (isTextByName) {
        // 批次四 DoD-③ 之后的规则族序不变；F-06（TASK-399）：按名文本先经 BOM / NUL 探测与解码再扫（见 readTextDecodings）
        scanTextFile(file, rel, compiled, findings, stats, ext === '.json');
        continue;
      }
      // 择项（D-21）：白名单外扩展名——二进制探测先行（反方执行注记：探测必须先于解码扫描，
      // 二进制内容不得进入 UTF-8 解码），探测放行的未知扩展文本按宽松解码扫描（fail-closed 收敛）；
      // 探测判为二进制 = 已知未扫描残余（A6 §8 v1.3 成文口径）；
      // 批次四 P2-1：不可读（EACCES 等）≠ 二进制——单列计数（应扫而未扫，exit 2 语义）。
      const probe = probeBinary(file);
      if (probe === 'unreadable') {
        if (stats) stats.unreadableSkipped += 1;
      } else if (probe === 'binary') {
        if (stats) stats.binarySkipped += 1; // 残余可观测：探测判二进制跳过的文件数进统计（CLI 汇总行输出）
      } else {
        scanTextFile(file, rel, compiled, findings, stats, false);
      }
    }
  }
}

/** 文本文件扫描入口（F-06）：读取并按探测结果解码（一种或多种解码文本），逐解码过密钥规则族；
 *  .json 载体另过 envRefs 值位规则族（第四阶段批次二 §4.3-6，D-29 / A-17：mcpServers 段 envRefs 值不为
 *  ${VAR} 占位形态即命中——凭据永不落配置面。扫描面澄清（P3-4）：config.local.json 本不入发布物，
 *  本规则实际保护 config.example.json 与误提交的本地配置副本/样例）。 */
function scanTextFile(
  file: string,
  rel: string,
  compiled: { name: string; re: RegExp }[],
  findings: ScanFinding[],
  stats: ScanStats | undefined,
  withEnvRefsRule: boolean,
): void {
  const decodings = readTextDecodings(file, stats);
  if (decodings === null) return;
  for (const text of decodings) {
    for (const { name, re } of compiled) {
      const m = re.exec(text);
      if (m) {
        findings.push({ kind: 'secret', file: rel, detail: `${escapeControlChars(name)}：${m[0].slice(0, 8)}…（位置 ${m.index}）` });
      }
    }
  }
  if (withEnvRefsRule) scanEnvRefs(decodings, rel, findings);
}

/** 文本读取与解码探测（TASK-399 F-06：UTF-16 / UTF-32 文本逃逸收口）——返回待扫描的解码文本列表：
 *  - 读失败（EACCES 等）→ null：批次四 P2-1 口径，应扫而未扫单列计数，扫描不中断；
 *  - 带 UTF BOM（UTF-32LE / BE 4 字节优先于 UTF-16LE / BE 2 字节判定，见 detectUtfBom）→ 按 BOM 对应编码解码后扫描，
 *    并保留 UTF-8 宽松视图并扫（防「伪 BOM 前缀 + UTF-8 载荷」借单一解码逃逸——不弱于修前的 UTF-8 直扫）；
 *  - 无 BOM 且不含 NUL → UTF-8 宽松解码（非法序列替换为 U+FFFD，不中断扫描）——既有路径；
 *  - 无 BOM 但含 NUL → 解码扫描（择项说明）：UTF-8 宽松解码 + UTF-16LE / BE + UTF-32LE / BE 并扫，
 *    任一序命中即报告；不计二进制残余（文件已被扫描而非跳过）。宽字符文本的 ASCII 段必含 NUL，
 *    故无 BOM 形态在此被覆盖（PowerShell 5.1 `>` 重定向缺省即 UTF-16LE）。 */
function readTextDecodings(file: string, stats?: ScanStats): string[] | null {
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch {
    // 批次四 P2-1：读失败（EACCES 等）= 应扫而未扫——单列计数，扫描不中断（其余文件继续），CLI 终判 exit 2
    if (stats) stats.unreadableSkipped += 1;
    return null;
  }
  const utf8 = buf.toString('utf8'); // 宽松解码：非法序列替换为 U+FFFD，不中断扫描
  const bom = detectUtfBom(buf);
  if (bom !== null) return [decodeByBom(buf, bom), utf8];
  if (!buf.includes(0)) return [utf8];
  return [utf8, decodeUtf16(buf, false), decodeUtf16(buf, true), decodeUtf32(buf, false), decodeUtf32(buf, true)];
}

type UtfBom = 'utf-32le' | 'utf-32be' | 'utf-16le' | 'utf-16be';

/** UTF BOM 判定（按名文本路径与白名单外扩展名的二进制探测路径共用——返修 R1：全路径统一先判 BOM）：
 *  4 字节 UTF-32 BOM 优先于 2 字节 UTF-16 BOM（UTF-32LE BOM 的前两字节即 UTF-16LE BOM）；无 BOM → null。 */
function detectUtfBom(buf: Buffer): UtfBom | null {
  if (startsWith4(buf, 0xff, 0xfe, 0x00, 0x00)) return 'utf-32le';
  if (startsWith4(buf, 0x00, 0x00, 0xfe, 0xff)) return 'utf-32be';
  if (startsWith2(buf, 0xff, 0xfe)) return 'utf-16le';
  if (startsWith2(buf, 0xfe, 0xff)) return 'utf-16be';
  return null;
}

/** 按 BOM 对应编码解码（去 BOM 后的码元序列交给对应解码器） */
function decodeByBom(buf: Buffer, bom: UtfBom): string {
  switch (bom) {
    case 'utf-32le':
      return decodeUtf32(buf.subarray(4), false);
    case 'utf-32be':
      return decodeUtf32(buf.subarray(4), true);
    case 'utf-16le':
      return decodeUtf16(buf.subarray(2), false);
    case 'utf-16be':
      return decodeUtf16(buf.subarray(2), true);
  }
}

const startsWith2 = (buf: Buffer, first: number, second: number): boolean =>
  buf.length >= 2 && buf[0] === first && buf[1] === second;

const startsWith4 = (buf: Buffer, first: number, second: number, third: number, fourth: number): boolean =>
  buf.length >= 4 && buf[0] === first && buf[1] === second && buf[2] === third && buf[3] === fourth;

/** UTF-16 解码（入参 = 已去 BOM 的码元字节序列）：按字节序转 UTF-16LE；
 *  尾随孤字节（奇数长度）不成码元——截尾。BE 经 swap16 归一（副本上交换，不改写原缓冲）。 */
function decodeUtf16(units: Buffer, bigEndian: boolean): string {
  const even = units.length % 2 === 1 ? units.subarray(0, units.length - 1) : units;
  return (bigEndian ? Buffer.from(even).swap16() : even).toString('utf16le');
}

/** UTF-32 解码（入参 = 已去 BOM 的码点字节序列；Buffer 无 UTF-32 编码名，逐码点读取）：
 *  尾随残字节（长度非 4 的倍数）不成码点——截尾；越界码点（> U+10FFFF）替换为 U+FFFD（与宽松解码同口径，不中断扫描）。 */
function decodeUtf32(units: Buffer, bigEndian: boolean): string {
  const whole = units.length - (units.length % 4);
  const chars: string[] = [];
  for (let i = 0; i < whole; i += 4) {
    const codePoint = bigEndian ? units.readUInt32BE(i) : units.readUInt32LE(i);
    chars.push(codePoint > 0x10ffff ? '\ufffd' : String.fromCodePoint(codePoint));
  }
  return chars.join('');
}

/** envRefs 值位规则族（§4.3-6，D-29）：与 resolveEnvRefs 占位正则同源——值非 ${VAR} 形态即命中。
 *  P3-1′（批次三收敛）：占位正则收敛为 mcp/client.ts 单一导出（ENVREF_PLACEHOLDER），本处消费同一源（原三处复制已消除）。
 *  只治理键名 envRefs 的对象值位（其他键下的字面量不误报）；各解码均非 JSON 则跳过（其余规则族照常）——
 *  取首个可解析的解码文本（F-06：UTF-16 编码的 JSON 配置同样进入本规则族）。 */

function scanEnvRefs(decodings: string[], rel: string, findings: ScanFinding[]): void {
  let parsed: unknown = undefined;
  let parsedOk = false;
  for (const text of decodings) {
    try {
      parsed = JSON.parse(text);
      parsedOk = true;
      break;
    } catch {
      // 当前解码非 JSON：尝试下一解码
    }
  }
  if (!parsedOk) return; // 非 JSON 内容不归本规则族（宽松解码归密钥规则族）
  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'envRefs' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const [refKey, refVal] of Object.entries(value as Record<string, unknown>)) {
          if (typeof refVal !== 'string' || !ENVREF_PLACEHOLDER.test(refVal)) {
            findings.push({
              kind: 'credential_ref',
              file: rel,
              // 键名与键路径取自被扫描的 JSON 配置（配置来源的本地值）——转义控制字符，防伪造行
              detail: `envRefs.${escapeControlChars(refKey)} 值位非 \${VAR} 环境变量引用形态（D-29：MCP 凭据只允许环境变量引用，值永不落配置面；位置 ${path ? `${escapeControlChars(path)}.` : ''}envRefs.${escapeControlChars(refKey)}）`,
            });
          }
        }
      }
      walk(value, path ? `${path}.${key}` : key);
    }
  };
  walk(parsed, '');
}

/** 二进制探测（批次四 P2-1 三态化）：首 8KB 含 NUL 字节即判二进制（文本文件不含 NUL；权重文件已被前置检查拦截）；
 *  带 UTF BOM（UTF-16 / UTF-32）= 文本确证 → 判 'text' 交解码扫描、不计二进制残余（返修 R1：全路径统一先判 BOM；
 *  本探测位于权重扩展名 / 魔数 / safetensors 嗅探之后，不吞既有权重命中）；
 * 读取失败（EACCES 等）= unreadable——与二进制严格区分，不混入残余计数。 */
function probeBinary(file: string): 'text' | 'binary' | 'unreadable' {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(8192);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (detectUtfBom(head) !== null) return 'text';
    return head.includes(0) ? 'binary' : 'text';
  } catch {
    return 'unreadable';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function hasWeightMagic(file: string, magics: number[][]): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(4);
    const bytesRead = readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    return magics.some((magic) => magic.length > 0 && magic.every((b, i) => buf[i] === b));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** safetensors 结构嗅探：文件 = 8 字节 LE u64 headerLen + header JSON + 数据区。
 * 判定：headerLen ∈ [2, 10MB]、第 9 字节为 '{'、8 + headerLen ≤ 文件大小。 */
function isSafetensors(file: string): boolean {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    if (size < 10) return false;
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(9);
    const bytesRead = readSync(fd, buf, 0, 9, 0);
    if (bytesRead < 9) return false;
    const headerLen = Number(buf.readBigUInt64LE(0));
    return headerLen >= 2 && headerLen <= 10 * 1024 * 1024 && buf[8] === 0x7b /* '{' */ && 8 + headerLen <= size;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function formatFindings(findings: ScanFinding[]): string {
  if (findings.length === 0) return '零命中：通过（T3 发布安全断言）';
  return findings.map((f) => `- [${f.kind}] ${f.file}: ${f.detail}`).join('\n');
}

/** 本地 config.local.json 的 scan 段实际追加条数（F-07：输出显式一行「本地 scan 追加」的数据源） */
interface LocalScanDelta {
  secretPatterns: number;
  weightExtensions: number;
  weightMagics: number;
  exemptions: number;
}

interface LoadedScanConfig {
  config: ScanConfig;
  /** null = 未装载本地段（无配置文件 / 无 scan 段 / 配置损坏退默认），或本地段未产生实际影响
   *  （追加数全零且无条目被丢弃 / 忽略、无未识别字段——返修 R2：不输出「+0 / +0」噪声行） */
  localDelta: LocalScanDelta | null;
  /** 被追加的豁免（逐条输出路径与 reason，可审计——本地豁免对发布门的影响必须逐条可见） */
  appendedExemptions: ScanExemption[];
  /** 被追加的密钥规则名称（逐条输出） */
  appendedRuleNames: string[];
}

const SCAN_SECTION_KEYS = ['secretPatterns', 'weightExtensions', 'weightMagics', 'sniffSafetensors', 'exemptions'] as const;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** CLI 侧可选配置装载（config.local.json 的 scan 段；无配置/无段 = 默认清单）。
 *  TASK-399（F-07）契约——本地 scan 段只增不减（本地未入库文件不得静默削弱发布门）：
 *  - secretPatterns / weightExtensions / weightMagics：本地条目与默认追加合并（按值去重），本地无法删减默认项；
 *  - sniffSafetensors：本地置 false 不生效，stderr 告警；
 *  - exemptions：追加合并；reason 去空白后为空的条目丢弃并 stderr 告警（无理由的豁免不允许）；
 *  - 形状非法的条目 / 字段丢弃并 stderr 告警（丢弃的是追加项——默认清单不受影响）；
 *  - 配置损坏（非法 JSON / scan 段非对象）仍退默认（既有行为），并 stderr 告警；
 *  - 返修 R2：「本地 scan 追加」行仅在本段产生实际影响时输出，并逐条列出被追加的密钥规则名称与豁免（路径 + reason）；
 *    本地 weightMagics 条目须为 0-255 整数，否则丢弃并告警。 */
function loadScanConfigFrom(repoRoot: string, warn: (line: string) => void): LoadedScanConfig {
  const fallback: LoadedScanConfig = { config: DEFAULT_SCAN_CONFIG, localDelta: null, appendedExemptions: [], appendedRuleNames: [] };
  const file = path.join(repoRoot, 'config.local.json');
  if (!existsSync(file)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { scan?: unknown } | null;
    if (raw !== null && typeof raw !== 'object') {
      warn('T3 发布安全扫描：config.local.json 顶层不是对象——本地 scan 段未装载，退默认清单');
      return fallback;
    }
    const local = raw?.scan;
    if (local === undefined || local === null) return fallback;
    if (!isRecord(local)) {
      warn('T3 发布安全扫描：config.local.json 的 scan 段不是对象——未装载，退默认清单');
      return fallback;
    }
    return mergeLocalScan(local, warn);
  } catch {
    warn('T3 发布安全扫描：config.local.json 解析失败——本地 scan 段未装载，退默认清单');
    return fallback; // 配置损坏退默认（fail-safe：默认清单照扫）
  }
}

const drop = (warn: (line: string) => void, message: string): void => warn(`T3 发布安全扫描：${message}——已丢弃`);

/** 追加合并：默认清单在前、本地新增在后；返回合并配置、实际追加条数与逐条追加明细。
 *  本地段「产生实际影响」= 追加数非零、有条目被丢弃、sniffSafetensors 被忽略、存在未识别字段——
 *  仅此时 CLI 输出「本地 scan 追加」行（返修 R2）；去重属静默（无影响）。 */
function mergeLocalScan(local: Record<string, unknown>, warn: (line: string) => void): LoadedScanConfig {
  let notes = 0;
  const note = (line: string): void => {
    notes += 1;
    warn(line);
  };
  for (const key of Object.keys(local)) {
    if (!key.startsWith('$') && !(SCAN_SECTION_KEYS as readonly string[]).includes(key)) {
      note(`T3 发布安全扫描：本地 scan 段未识别字段 ${escapeControlChars(key)}（已知：${SCAN_SECTION_KEYS.join(' / ')}）——检查拼写`);
    }
  }
  const list = (field: unknown, name: string): unknown[] => {
    if (field === undefined) return [];
    if (!Array.isArray(field)) {
      note(`T3 发布安全扫描：本地 scan.${name} 不是数组——该字段未装载（本地段只能追加，不替代默认）`);
      return [];
    }
    return field;
  };

  const defaults = DEFAULT_SCAN_CONFIG;
  const delta: LocalScanDelta = { secretPatterns: 0, weightExtensions: 0, weightMagics: 0, exemptions: 0 };
  const appendedRuleNames: string[] = [];
  const appendedExemptions: ScanExemption[] = [];

  const secretPatterns = [...defaults.secretPatterns];
  const seenPatterns = new Set(secretPatterns.map((p) => p.pattern));
  list(local.secretPatterns, 'secretPatterns').forEach((entry, i) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.pattern !== 'string') {
      return drop(note, `本地 scan.secretPatterns 第 ${i + 1} 条形状非法（须为 name / pattern 均为字符串的对象）`);
    }
    if (seenPatterns.has(entry.pattern)) return; // 与默认（或更早本地条目）同值去重
    seenPatterns.add(entry.pattern);
    // 只取 name / pattern：本地条目不带扫描侧词边界字段（不加边界，从严——TASK-485）
    secretPatterns.push({ name: entry.name, pattern: entry.pattern });
    appendedRuleNames.push(entry.name);
    delta.secretPatterns += 1;
  });

  const weightExtensions = [...defaults.weightExtensions];
  const seenExtensions = new Set(weightExtensions);
  list(local.weightExtensions, 'weightExtensions').forEach((entry, i) => {
    if (typeof entry !== 'string') return drop(note, `本地 scan.weightExtensions 第 ${i + 1} 条不是字符串`);
    // 扩展名比对口径 = path.extname（带点、小写）：无前导点的本地条目补点，避免「已追加但永不命中」的死条目
    const value = entry.startsWith('.') ? entry.toLowerCase() : `.${entry.toLowerCase()}`;
    if (seenExtensions.has(value)) return;
    seenExtensions.add(value);
    weightExtensions.push(value);
    delta.weightExtensions += 1;
  });

  const weightMagics = defaults.weightMagics.map((m) => [...m]);
  const seenMagics = new Set(weightMagics.map((m) => JSON.stringify(m)));
  list(local.weightMagics, 'weightMagics').forEach((entry, i) => {
    // 魔数比对只读首 4 字节（hasWeightMagic）：长度 1-4 之外、含非 0-255 整数的条目永不命中——丢弃（不留死条目）
    if (!Array.isArray(entry) || entry.length === 0 || entry.length > 4 || !entry.every((b) => typeof b === 'number' && Number.isInteger(b) && b >= 0 && b <= 255)) {
      return drop(note, `本地 scan.weightMagics 第 ${i + 1} 条不是长度 1-4 的 0-255 整数数组`);
    }
    const value = entry as number[];
    const key = JSON.stringify(value);
    if (seenMagics.has(key)) return;
    seenMagics.add(key);
    weightMagics.push(value);
    delta.weightMagics += 1;
  });

  if (local.sniffSafetensors !== undefined && local.sniffSafetensors !== true) {
    note('T3 发布安全扫描：本地 scan.sniffSafetensors=false 不生效（只增不减——结构嗅探保持开启）');
  }

  const exemptions = [...defaults.exemptions];
  const seenPaths = new Set(exemptions.map((x) => segmentsOf(x.path).join('/')));
  list(local.exemptions, 'exemptions').forEach((entry, i) => {
    if (!isRecord(entry) || typeof entry.path !== 'string' || segmentsOf(entry.path).length === 0) {
      return drop(note, `本地 scan.exemptions 第 ${i + 1} 条形状非法（须为 path 非空字符串 + reason 字符串的对象）`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      return drop(note, `本地 scan.exemptions「${escapeControlChars(entry.path)}」的 reason 去空白后为空（无理由的豁免不允许）`);
    }
    const key = segmentsOf(entry.path).join('/');
    if (seenPaths.has(key)) return; // 与默认（或更早本地条目）同路径去重
    seenPaths.add(key);
    exemptions.push({ path: entry.path, reason: entry.reason });
    appendedExemptions.push({ path: entry.path, reason: entry.reason });
    delta.exemptions += 1;
  });

  const impactful = delta.secretPatterns + delta.weightExtensions + delta.weightMagics + delta.exemptions + notes > 0;
  return {
    config: { secretPatterns, weightExtensions, weightMagics, sniffSafetensors: defaults.sniffSafetensors, exemptions },
    localDelta: impactful ? delta : null,
    appendedExemptions,
    appendedRuleNames,
  };
}

// CLI 入口（第三阶段批次一，D-21）：函数化 + exit 码三元组——命中=1 / 干净=0 / 未扫描=2。
// 「未扫描 ≠ 干净」：短路根（扫描根本身位于豁免路径内）与扫描根不存在均为应扫而未扫，exit 2；
// --allow-exempted-root 显式放行短路根（如夹具自检），放行动作进输出日志。
export interface CliRunOptions {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export function runReleaseScanCli(argv: string[], opts: CliRunOptions = {}): number {
  const out = opts.stdout ?? console.log;
  const err = opts.stderr ?? console.error;
  const cwd = opts.cwd ?? process.cwd();
  const flags = argv.filter((a) => a.startsWith('--'));
  const positional = argv.filter((a) => !a.startsWith('--'));
  const allowExemptedRoot = flags.includes('--allow-exempted-root');
  for (const f of flags) {
    if (f !== '--allow-exempted-root') err(`T3 发布安全扫描：未识别参数 ${f}（已知：--allow-exempted-root）`); // 拼错 flag 不得静默
  }
  // 批次四 P3-2：第二及以后位置参数被忽略 → 告警（与未识别 flag 同款纪律，拼错命令面不得静默）
  if (positional.length > 1) {
    err(`T3 发布安全扫描：第二及以后位置参数被忽略（仅接受一个扫描根，收到 ${positional.length} 个）——检查命令拼写`);
  }
  const root = path.resolve(cwd, positional[0] ?? '.');
  const loaded = loadScanConfigFrom(cwd, err);
  const { config } = loaded;

  if (!existsSync(root)) {
    err(`T3 发布安全扫描：扫描根不存在——未扫描（exit 2）：${root}`);
    return 2;
  }
  const rootExempt = rootExemption(root, config);
  if (rootExempt !== null) {
    if (!allowExemptedRoot) {
      err(`T3 发布安全扫描：扫描根位于豁免路径内（豁免 ${escapeControlChars(rootExempt.path)}；判定=扫描根绝对路径包含该段序列，任意嵌套从严）——未扫描 ≠ 干净（exit 2）；如确需以此根扫描（如夹具自检），加 --allow-exempted-root 显式放行`);
      return 2;
    }
    out(`T3 发布安全扫描：--allow-exempted-root 已放行豁免根（${escapeControlChars(rootExempt.path)}：${escapeControlChars(rootExempt.reason)}）——继续扫描`);
  }
  // 扫描执行异常（不可读目录 / 非法正则配置 / root 为文件等）不得落入 exit 1（命中）语义——未扫描 ≠ 干净
  let findings: ScanFinding[];
  const stats: ScanStats = { binarySkipped: 0, unreadableSkipped: 0 };
  try {
    findings = scanForRelease(root, config, stats);
  } catch (e) {
    // 异常消息会原样内嵌本地非法正则的源文本（配置来源的本地值）——同样转义控制字符，防伪造行
    err(`T3 发布安全扫描：扫描执行异常——未扫描 ≠ 干净（exit 2）：${escapeControlChars(e instanceof Error ? e.message : String(e))}`);
    return 2;
  }
  out(`T3 发布安全扫描：${root}（清单 ${config.secretPatterns.length} 密钥正则 / ${config.weightExtensions.length} 扩展名 / ${config.weightMagics.length} 魔数 / safetensors 嗅探 ${config.sniffSafetensors ? 'on' : 'off'} / 豁免 ${config.exemptions.length} 项 / 二进制残余 ${stats.binarySkipped} 个文件 / 不可读 ${stats.unreadableSkipped} 个文件）`);
  // TASK-399（F-07）：本地 scan 段产生实际影响 → 显式一行追加计数 + 逐条列出被追加的密钥规则 / 豁免
  // （返修 R2：无实际影响——追加数全零且无丢弃 / 忽略 / 未识别字段——不输出，避免「+0 / +0」噪声行稀释可观测性）
  if (loaded.localDelta) {
    const d = loaded.localDelta;
    const weights = d.weightExtensions + d.weightMagics > 0 ? ` / 扩展名 +${d.weightExtensions} / 魔数 +${d.weightMagics}` : '';
    out(`T3 发布安全扫描：本地 scan 追加：密钥规则 +${d.secretPatterns} / 豁免 +${d.exemptions}${weights}`);
    // 逐条列出的规则名 / 豁免路径与 reason 为配置来源的本地值——转义控制字符（防伪造行，TASK-405 顺手项 1）
    for (const name of loaded.appendedRuleNames) out(`T3 发布安全扫描：本地 scan 追加：密钥规则：${escapeControlChars(name)}`);
    for (const x of loaded.appendedExemptions) out(`T3 发布安全扫描：本地 scan 追加：豁免：${escapeControlChars(x.path)}（reason：${escapeControlChars(x.reason)}）`);
  }
  out(formatFindings(findings));
  // 批次四 P2-1：不可读（EACCES 等）= 应扫而未扫 ≠ 干净——exit 2（单列计数可观测，扫描不中断但终判不放过）
  if (stats.unreadableSkipped > 0) {
    err(`T3 发布安全扫描：${stats.unreadableSkipped} 个文件不可读（EACCES 等）——应扫而未扫 ≠ 干净（exit 2）`);
    return 2;
  }
  return findings.length === 0 ? 0 : 1;
}

// CLI 入口
if (process.argv[1] && /release[-_]?scan\.js$/i.test(process.argv[1])) {
  process.exit(runReleaseScanCli(process.argv.slice(2)));
}
