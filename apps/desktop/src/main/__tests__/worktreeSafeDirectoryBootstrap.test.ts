import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const bootstrapSource = readFileSync(resolve(__dirname, '..', 'bootstrap-electron.ts'), 'utf8');
const poolSource = readFileSync(resolve(__dirname, '..', 'worktree', 'WorktreePool.ts'), 'utf8');

describe('safe.directory startup reconciliation', () => {
  it('is triggered without awaiting it in the bootstrap path', () => {
    expect(bootstrapSource).toContain('void reconcileSafeDirectories().catch((err) => {');
    expect(bootstrapSource).not.toContain('await reconcileSafeDirectories()');
  });

  it('does not turn recoverPool cleanup into an indirect startup blocker', () => {
    const recoverPoolBody = poolSource.slice(
      poolSource.indexOf('export async function recoverPool'),
    );
    expect(recoverPoolBody).toContain('await evictIfOverLimit(liveSessionPathKeys, false);');
    expect(recoverPoolBody).not.toContain('reconcileSafeDirectoriesAfterCleanup()');
  });
});
