import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assertNoUnknownCommandFlags, CLI_COMMAND_FLAGS } from '../src/cliFlags.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；TASK-462）：rsi holdout / rsi run 的 CLI 接线源契约。
//   - 旗标白名单登记（未知旗标 fail-fast，先于 Runtime 构造）；
//   - usage() 列出命令；cli.ts 调用对应模块入口。

const src = readFileSync(path.resolve(__dirname, '..', 'src', 'cli.ts'), 'utf8');

describe('WP9-2b CLI 旗标登记', () => {
  it('rsi holdout / rsi run 登记白名单', () => {
    expect(CLI_COMMAND_FLAGS['rsi holdout']).toEqual({ valueFlags: ['--from', '--generation'], boolFlags: ['--demo'] });
    expect(CLI_COMMAND_FLAGS['rsi run']).toEqual({
      valueFlags: ['--proposal', '--agent', '--target', '--reviewer', '--from', '--to', '--holdout', '--n', '--budget', '--max-wall-clock', '--version'],
      boolFlags: ['--null-control'],
    });
  });

  it('未知旗标 fail-fast，错误含旗标名', () => {
    expect(() => assertNoUnknownCommandFlags('rsi', 'holdout', ['seal', '--from', 'f.json', '--gen'])).toThrow(/--gen/);
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--proposal', 'p-1', '--n', '10', '--wal'])).toThrow(/--wal/);
  });

  it('已知旗标全组合放行', () => {
    expect(() => assertNoUnknownCommandFlags('rsi', 'holdout', ['seal', '--from', 'f.json', '--generation', 'g', '--demo', '--by', 'ops'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--proposal', 'p-1', '--n', '10', '--holdout', 'g', '--budget', '5', '--max-wall-clock', '1000', '--by', 'ops'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--null-control', '--agent', 'a-1', '--n', '5', '--version', 'v-1'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--agent', 'a-1', '--target', 't-1', '--reviewer', 'r-1', '--from', 'x', '--to', 'y'])).not.toThrow();
  });
});

describe('WP9-2b CLI usage 与入口源契约', () => {
  it('usage 列出 rsi holdout seal 与 rsi run', () => {
    expect(src).toContain('shanhai rsi holdout seal --from <tasksFile> --by <who> [--generation <id>] [--demo]');
    expect(src).toContain('shanhai rsi run --proposal <proposalId> [--n <N>] [--holdout <generationId>] [--budget <maxModelCalls>] [--max-wall-clock <ms>] [--by <who>]');
    expect(src).toContain('shanhai rsi run --null-control --agent <agentId> [--n <N>] [--version <versionId>] [--budget <maxModelCalls>] [--by <who>]');
    expect(src).toContain('shanhai rsi run --agent <agentId> --target <agentId> --reviewer <agentId> --from <RFC3339> --to <RFC3339> [--holdout <generationId>] [--n <N>] [--budget <maxModelCalls>] [--max-wall-clock <ms>] [--by <who>]');
  });

  it('cli.ts 接线：holdout seal 调 sealHoldout，run 调 rsiRun 三个入口', () => {
    expect(src).toMatch(/sub === 'holdout'[\s\S]*sealHoldout\(repoRoot,/);
    expect(src).toMatch(/runProposalExperiment\(/);
    expect(src).toMatch(/runNullControl\(/);
    expect(src).toMatch(/runRsiChain\(/);
  });

  it('rsi evidence 透传 --holdout 与 repoRoot', () => {
    expect(CLI_COMMAND_FLAGS['rsi evidence'].valueFlags).toContain('--holdout');
    expect(src).toMatch(/buildEvidencePackFor\(rt, \{[\s\S]*?holdoutGenerationId:[\s\S]*?repoRoot,/);
  });
});
