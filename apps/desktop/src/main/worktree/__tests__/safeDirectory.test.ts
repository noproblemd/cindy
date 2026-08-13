import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WorktreeMeta } from '../types';
import {
  _resetSafeDirectoryStateForTests,
  _setActiveWorktreesProviderForTests,
  _setSafeDirectoryGitRunnerForTests,
  _setSafeDirectoryLedgerStoreForTests,
  beginSafeDirectoryRetention,
  ensureSafeDirectory,
  reconcileSafeDirectories,
} from '../safeDirectory';

class ConfigFailure extends Error {
  readonly exitCode: number;

  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

class MemoryLedgerStore {
  grants: unknown[] = [];

  get(_key: 'grants', defaultValue: unknown[]): unknown {
    return this.grants ?? defaultValue;
  }

  set(_key: 'grants', value: unknown[]): void {
    this.grants = structuredClone(value);
  }
}

interface ConfigEntry {
  filePath: string;
  value: string;
}

function makeMeta(baseRepo: string, worktreePath: string): WorktreeMeta {
  return {
    sessionId: 'session-1',
    name: path.basename(worktreePath),
    path: worktreePath,
    baseRepo,
    branch: `cindy/${path.basename(worktreePath)}`,
    sourceBranch: 'main',
    createdAt: '2026-08-13T00:00:00.000Z',
  };
}

describe('safe.directory ownership ledger', () => {
  let tmpRoot: string;
  let globalConfig: string;
  let entries: ConfigEntry[];
  let activeWorktrees: WorktreeMeta[];
  let ledger: MemoryLedgerStore;
  let duplicateOnAdd: boolean;
  let executeConfig: ReturnType<typeof vi.fn>;
  let persistEntries: (replaceFile?: boolean) => void;
  let onOriginRead: (() => void) | null;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-safe-directory-'));
    globalConfig = path.join(tmpRoot, 'global.gitconfig');
    entries = [];
    activeWorktrees = [];
    ledger = new MemoryLedgerStore();
    duplicateOnAdd = false;
    onOriginRead = null;
    persistEntries = (replaceFile = false) => {
      const contents = JSON.stringify(entries);
      if (!replaceFile) {
        fs.writeFileSync(globalConfig, contents);
        return;
      }
      const replacement = `${globalConfig}.replacement`;
      fs.writeFileSync(replacement, contents);
      fs.renameSync(replacement, globalConfig);
    };

    executeConfig = vi.fn(async (args: readonly string[]) => {
      if (args.includes('--show-origin')) {
        if (entries.length === 0) throw new ConfigFailure(1, 'missing key');
        return {
          stdout: entries.map((entry) => `file:${entry.filePath}\0${entry.value}\0`).join(''),
          stderr: '',
        };
      }

      if (args.includes('--global') && args.includes('--add')) {
        const value = args.at(-1)!;
        entries.push({ filePath: globalConfig, value });
        if (duplicateOnAdd) entries.push({ filePath: globalConfig, value });
        persistEntries(true);
        return { stdout: '', stderr: '' };
      }

      if (args.includes('--file') && args.includes('--get-all')) {
        onOriginRead?.();
        onOriginRead = null;
        const filePath = args[args.indexOf('--file') + 1];
        const values = entries
          .filter((entry) => entry.filePath === filePath)
          .map((entry) => entry.value);
        if (values.length === 0) throw new ConfigFailure(1, 'missing key');
        return { stdout: values.map((value) => `${value}\0`).join(''), stderr: '' };
      }

      if (args.includes('--file') && args.includes('--unset')) {
        const filePath = args[args.indexOf('--file') + 1];
        const value = args.at(-1)!;
        const matches = entries.filter(
          (entry) => entry.filePath === filePath && entry.value === value,
        );
        if (matches.length !== 1) throw new ConfigFailure(5, 'multiple matches');
        const index = entries.findIndex(
          (entry) => entry.filePath === filePath && entry.value === value,
        );
        entries.splice(index, 1);
        persistEntries(true);
        return { stdout: '', stderr: '' };
      }

      throw new Error(`unexpected git config args: ${args.join(' ')}`);
    });

    _setSafeDirectoryLedgerStoreForTests(ledger);
    _setSafeDirectoryGitRunnerForTests(executeConfig);
    _setActiveWorktreesProviderForTests(() => activeWorktrees);
  });

  afterEach(() => {
    _resetSafeDirectoryStateForTests();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('does not claim or remove an exact value that already existed', async () => {
    const repositoryPath = path.join(tmpRoot, "repo with 'quote'");
    entries.push({ filePath: globalConfig, value: repositoryPath });

    await ensureSafeDirectory(repositoryPath);
    await reconcileSafeDirectories();

    expect(entries).toEqual([{ filePath: globalConfig, value: repositoryPath }]);
    expect(ledger.grants).toEqual([]);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--add'))).toBe(false);
  });

  it('adds after an empty reset even when the same value appeared earlier', async () => {
    const repositoryPath = path.join(tmpRoot, 'repo');
    entries.push(
      { filePath: globalConfig, value: repositoryPath },
      { filePath: globalConfig, value: '' },
    );
    persistEntries();

    await ensureSafeDirectory(repositoryPath);

    expect(entries).toEqual([
      { filePath: globalConfig, value: repositoryPath },
      { filePath: globalConfig, value: '' },
      { filePath: globalConfig, value: repositoryPath },
    ]);
    // 两个同值条目无法按行定位，台账保守记 ambiguous，之后绝不自动删除。
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: repositoryPath, state: 'ambiguous' }),
    ]);
  });

  it('keeps an owned value for an active worktree, then removes it after out-of-band deletion', async () => {
    const baseRepo = path.join(tmpRoot, 'repo');
    const worktreePath = path.join(baseRepo, '.cindy-worktrees', 'feature');
    const unrelatedPath = path.join(tmpRoot, 'user-owned-repo');
    fs.mkdirSync(worktreePath, { recursive: true });
    activeWorktrees = [makeMeta(baseRepo, worktreePath)];
    entries.push({ filePath: globalConfig, value: unrelatedPath });

    await ensureSafeDirectory(worktreePath);
    await reconcileSafeDirectories();

    expect(entries).toEqual([
      { filePath: globalConfig, value: unrelatedPath },
      { filePath: globalConfig, value: worktreePath },
    ]);
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: worktreePath, state: 'owned', origin: globalConfig }),
    ]);

    // 模拟用户绕过 Cindy，在终端直接删除目录，但 worktree store 仍残留旧记录。
    fs.rmSync(worktreePath, { recursive: true, force: true });
    await reconcileSafeDirectories();

    expect(entries).toEqual([{ filePath: globalConfig, value: unrelatedPath }]);
    expect(ledger.grants).toEqual([]);
    const unsetCall = executeConfig.mock.calls.find(([args]) => args.includes('--unset'))?.[0];
    expect(unsetCall).toEqual([
      'config',
      '--file',
      globalConfig,
      '--fixed-value',
      '--unset',
      'safe.directory',
      worktreePath,
    ]);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--unset-all'))).toBe(false);
  });

  it('preserves duplicate exact values because ownership is ambiguous', async () => {
    const repositoryPath = path.join(tmpRoot, 'repo');
    await ensureSafeDirectory(repositoryPath);
    entries.push({ filePath: globalConfig, value: repositoryPath });
    persistEntries(true);

    await reconcileSafeDirectories();

    expect(entries).toHaveLength(2);
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: repositoryPath, state: 'owned' }),
    ]);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--unset'))).toBe(false);
  });

  it('does not delete a same-value entry recreated by the user', async () => {
    const repositoryPath = path.join(tmpRoot, 'repo');
    await ensureSafeDirectory(repositoryPath);

    // 最终 value + origin 与 Cindy 写入时完全相同，但配置文件已被外部删除并重建。
    entries = [];
    persistEntries(true);
    entries = [{ filePath: globalConfig, value: repositoryPath }];
    persistEntries(true);

    await reconcileSafeDirectories();

    expect(entries).toEqual([{ filePath: globalConfig, value: repositoryPath }]);
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: repositoryPath, state: 'owned' }),
    ]);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--unset'))).toBe(false);
  });

  it('keeps all same-value claims when owned and pending records overlap', async () => {
    const repositoryPath = path.join(tmpRoot, 'repo');
    await ensureSafeDirectory(repositoryPath);
    const owned = ledger.grants[0] as Record<string, unknown>;
    ledger.grants.push({
      ...owned,
      id: 'pending-overlap',
      state: 'pending',
      origin: undefined,
      originWitness: undefined,
    });

    await reconcileSafeDirectories();

    expect(entries).toEqual([{ filePath: globalConfig, value: repositoryPath }]);
    expect(ledger.grants).toHaveLength(2);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--unset'))).toBe(false);
  });

  it('refreshes witnesses across multiple Cindy additions and removals in one config file', async () => {
    const firstPath = path.join(tmpRoot, 'first');
    const secondPath = path.join(tmpRoot, 'second');

    await ensureSafeDirectory(firstPath);
    await ensureSafeDirectory(secondPath);
    await reconcileSafeDirectories();

    expect(entries).toEqual([]);
    expect(ledger.grants).toEqual([]);
    expect(executeConfig.mock.calls.filter(([args]) => args.includes('--unset'))).toHaveLength(2);
  });

  it('never deletes a grant made ambiguous by a concurrent duplicate, but compacts A after B is gone', async () => {
    const repositoryPath = path.join(tmpRoot, 'repo');
    duplicateOnAdd = true;

    await ensureSafeDirectory(repositoryPath);
    await reconcileSafeDirectories();

    expect(entries).toHaveLength(2);
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: repositoryPath, state: 'ambiguous' }),
    ]);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--unset'))).toBe(false);

    entries = [];
    await reconcileSafeDirectories();
    expect(ledger.grants).toEqual([]);
  });

  it('treats an in-flight creation claim as C until worktree metadata can be persisted', async () => {
    const worktreePath = path.join(tmpRoot, 'repo', '.cindy-worktrees', 'creating');
    const retention = beginSafeDirectoryRetention({ subtreePaths: [worktreePath] });

    await ensureSafeDirectory(worktreePath);
    await reconcileSafeDirectories();
    expect(entries).toEqual([{ filePath: globalConfig, value: worktreePath }]);

    retention.release();
    await reconcileSafeDirectories();
    expect(entries).toEqual([]);
  });

  it('rechecks C when a creation claim appears after reconciliation started', async () => {
    const worktreePath = path.join(tmpRoot, 'repo', '.cindy-worktrees', 'creating');
    await ensureSafeDirectory(worktreePath);

    let retention: ReturnType<typeof beginSafeDirectoryRetention> | undefined;
    onOriginRead = () => {
      retention = beginSafeDirectoryRetention({ subtreePaths: [worktreePath] });
    };
    await reconcileSafeDirectories();

    expect(entries).toEqual([{ filePath: globalConfig, value: worktreePath }]);
    expect(executeConfig.mock.calls.some(([args]) => args.includes('--unset'))).toBe(false);

    retention?.release();
    await reconcileSafeDirectories();
    expect(entries).toEqual([]);
  });
});
