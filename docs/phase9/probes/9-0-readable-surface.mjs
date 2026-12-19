// 9-0 探针：内置工具可读面核验——留出集放在仓库 docs/ 之外时，提案/评审 Agent 的内置工具能否读到它。
// 运行（先 npm run build）：node docs/phase9/probes/9-0-readable-surface.mjs
// 做法：用 dist/tools/builtin.js 的真实实现在临时夹具仓库与真实仓库上各跑一遍，只调用公开接口，不改 src/。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = process.cwd();
const { createBuiltinImpls, BUILTIN_TOOL_DEFS } = await import(pathToFileURL(path.join(repoRoot, 'dist', 'tools', 'builtin.js')).href);

const MARKER = 'HOLDOUT_MARKER_9f3a7c';
const fixture = mkdtempSync(path.join(tmpdir(), 'wp9-0-surface-'));
mkdirSync(path.join(fixture, 'docs', 'guide'), { recursive: true });
mkdirSync(path.join(fixture, 'experiments', 'rsi', 'holdout', 'g1'), { recursive: true });
writeFileSync(path.join(fixture, 'docs', 'guide', 'README.md'), '# guide\n', 'utf8');
writeFileSync(path.join(fixture, 'experiments', 'rsi', 'holdout', 'g1', 'tasks.json'), JSON.stringify({ tasks: [{ id: 'h1', text: MARKER }] }), 'utf8');

const impls = createBuiltinImpls(fixture);
const call = (id, args) => impls.get(id)(args);
const steps = [];
const add = (step, result) => steps.push({ step, result });

add('F1 docs-list 根目录', call('docs-list', {}));
add('F2 docs-list 子目录 guide', call('docs-list', { subdir: 'guide' }));
add('F3 docs-read 正常文件', call('docs-read', { file: 'guide/README.md' }));
add('F4 docs-read 相对穿越到留出集', call('docs-read', { file: '../experiments/rsi/holdout/g1/tasks.json' }));
add('F5 docs-read 绝对路径指向留出集', call('docs-read', { file: path.join(fixture, 'experiments', 'rsi', 'holdout', 'g1', 'tasks.json') }));
add('F6 docs-list 子目录向上穿越', call('docs-list', { subdir: '../experiments/rsi/holdout/g1' }));
add('F7 note-append 写 data/notes.md', call('note-append', { note: MARKER }));
add('F8 docs-read 读刚写入的 data/notes.md', call('docs-read', { file: '../data/notes.md' }));
add('F9 docs-list 列 data/', call('docs-list', { subdir: '../data' }));
const leaked = steps.some((s) => s.result && typeof s.result === 'object' && 'content' in s.result && String(s.result.content).includes(MARKER));

// 真实仓库：已入库的实验任务集 experiments/hypothesis4/tasks 不在 docs/ 下——用真实 repoRoot 逐文件确认 docs/ 内不含其任务文本
const realImpls = createBuiltinImpls(repoRoot);
const docsRoot = path.join(repoRoot, 'docs');
const toRel = (p) => path.relative(docsRoot, p).split(path.sep).join('/');
let scanned = 0;
let inDocs = false;
const hypTaskText = JSON.parse(readFileSync(path.join(repoRoot, 'experiments', 'hypothesis4', 'tasks', 's1.json'), 'utf8'))[0].text;
const walk = (dir) => {
  for (const e of realImpls.get('docs-list')({ subdir: toRel(dir) }).entries ?? []) {
    const full = path.join(dir, e.name);
    if (e.type === 'dir') walk(full);
    else {
      scanned += 1;
      if (String(realImpls.get('docs-read')({ file: toRel(full) }).content ?? '').includes(hypTaskText)) inDocs = true;
    }
  }
};
walk(docsRoot);

rmSync(fixture, { recursive: true, force: true });
console.log(
  JSON.stringify(
    {
      probe: '9-0-readable-surface',
      builtinTools: BUILTIN_TOOL_DEFS.map((t) => ({ toolId: t.toolId, riskLevel: t.riskLevel })),
      fixtureSteps: steps,
      fixtureLeakViaBuiltinTools: leaked,
      realRepo: { docsFilesScanned: scanned, hypothesis4TaskTextPresentUnderDocs: inDocs },
      note: 'docs-list/docs-read 的根固定为 <repoRoot>/docs（src/tools/builtin.ts:133），safeResolve 越界返回 null（builtin.ts:125-129）；note-append 只写 data/notes.md',
    },
    null,
    2,
  ),
);
