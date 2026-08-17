import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorktreeMeta } from '../types';
import { gitExec } from '../gitExec';
import {
  _resetSafeDirectoryStateForTests,
  _setActiveWorktreesProviderForTests,
  _setSafeDirectoryLedgerStoreForTests,
  reconcileSafeDirectories,
} from '../safeDirectory';

class MemoryLedgerStore {
  grants: unknown[] = [];

  get(_key: 'grants', defaultValue: unknown[]): unknown {
    return this.grants ?? defaultValue;
  }

  set(_key: 'grants', value: unknown[]): void {
    this.grants = structuredClone(value);
  }
}

function invokeGit(
  args: readonly string[],
  cwd?: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      { cwd, encoding: 'utf8', env: process.env },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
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

describe('safe.directory real Git lifecycle', () => {
  const environmentKeys = [
    'HOME',
    'XDG_CONFIG_HOME',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_TEST_ASSUME_DIFFERENT_OWNER',
    'LC_ALL',
  ] as const;
  let previousEnvironment: Partial<Record<(typeof environmentKeys)[number], string>>;
  let tmpRoot: string;
  let globalConfig: string;
  let activeWorktrees: WorktreeMeta[];
  let ledger: MemoryLedgerStore;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-safe-directory-git-'));
    activeWorktrees = [];
    ledger = new MemoryLedgerStore();
    previousEnvironment = {};
    for (const key of environmentKeys) {
      if (process.env[key] !== undefined) previousEnvironment[key] = process.env[key];
    }

    process.env.HOME = path.join(tmpRoot, 'home');
    process.env.XDG_CONFIG_HOME = path.join(tmpRoot, 'xdg');
    globalConfig = path.join(process.env.HOME, '.gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    process.env.LC_ALL = 'C';
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

    _setSafeDirectoryLedgerStoreForTests(ledger);
    _setActiveWorktreesProviderForTests(() => activeWorktrees);
  });

  afterEach(() => {
    _resetSafeDirectoryStateForTests();
    for (const key of environmentKeys) {
      const previous = previousEnvironment[key];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function createLinkedWorktree(name: string): Promise<{
    baseRepo: string;
    worktreePath: string;
    trustedPath: string;
  }> {
    const baseRepo = path.join(tmpRoot, `base-${name}`);
    const worktreePath = path.join(baseRepo, '.cindy-worktrees', name);
    fs.mkdirSync(baseRepo, { recursive: true });
    await invokeGit(['init', '--initial-branch=main'], baseRepo);
    fs.writeFileSync(path.join(baseRepo, 'README.md'), 'test\n');
    await invokeGit(['add', 'README.md'], baseRepo);
    await invokeGit(
      [
        '-c',
        'user.name=Cindy Test',
        '-c',
        'user.email=cindy@example.invalid',
        'commit',
        '--no-gpg-sign',
        '-m',
        'initial',
      ],
      baseRepo,
    );
    await invokeGit(['worktree', 'add', '-b', 'feature', worktreePath], baseRepo);
    return { baseRepo, worktreePath, trustedPath: fs.realpathSync(worktreePath) };
  }

  it('adds only after a real dubious error, keeps while active, and cleans after manual deletion', async () => {
    const { baseRepo, worktreePath, trustedPath } =
      await createLinkedWorktree("worktree with 'quote'");
    activeWorktrees = [makeMeta(baseRepo, worktreePath)];
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';

    await expect(invokeGit(['status', '--short'], worktreePath)).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });

    await expect(gitExec(['status', '--short'], worktreePath)).resolves.toMatchObject({
      stdout: '',
    });
    await expect(
      invokeGit(['config', '--global', '--get-all', 'safe.directory']),
    ).resolves.toMatchObject({ stdout: `${trustedPath}\n` });
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: trustedPath, state: 'owned', origin: globalConfig }),
    ]);

    await reconcileSafeDirectories();
    await expect(
      invokeGit(['config', '--global', '--get-all', 'safe.directory']),
    ).resolves.toMatchObject({ stdout: `${trustedPath}\n` });

    // 模拟会话先归档、用户随后在终端自行删除 worktree；store 中仍留有历史记录。
    fs.rmSync(worktreePath, { recursive: true, force: true });
    await reconcileSafeDirectories();

    await expect(
      invokeGit(['config', '--global', '--get-all', 'safe.directory']),
    ).rejects.toMatchObject({ code: 1 });
    expect(ledger.grants).toEqual([]);
  });

  it('preserves a same-value global entry recreated outside Cindy', async () => {
    const { worktreePath, trustedPath } = await createLinkedWorktree('user-recreated');
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';

    await gitExec(['status', '--short'], worktreePath);
    await invokeGit([
      'config',
      '--global',
      '--fixed-value',
      '--unset',
      'safe.directory',
      trustedPath,
    ]);
    await invokeGit(['config', '--global', '--add', 'safe.directory', trustedPath]);

    await reconcileSafeDirectories();

    await expect(
      invokeGit(['config', '--global', '--get-all', 'safe.directory']),
    ).resolves.toMatchObject({ stdout: `${trustedPath}\n` });
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: trustedPath, state: 'owned' }),
    ]);
  });

  it('recovers when an earlier exact value was invalidated by an empty reset', async () => {
    const { worktreePath, trustedPath } = await createLinkedWorktree('after-reset');
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    await invokeGit(['config', '--global', '--add', 'safe.directory', trustedPath]);
    await invokeGit(['config', '--global', '--add', 'safe.directory', '']);

    await expect(invokeGit(['status', '--short'], worktreePath)).rejects.toMatchObject({
      stderr: expect.stringContaining('dubious ownership'),
    });
    await expect(gitExec(['status', '--short'], worktreePath)).resolves.toMatchObject({
      stdout: '',
    });

    await expect(
      invokeGit(['config', '--global', '--null', '--get-all', 'safe.directory']),
    ).resolves.toMatchObject({ stdout: `${trustedPath}\0\0${trustedPath}\0` });
    expect(ledger.grants).toEqual([
      expect.objectContaining({ value: trustedPath, state: 'ambiguous' }),
    ]);
  });
});
