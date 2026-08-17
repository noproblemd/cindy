/**
 * Git safe.directory 的所有权台账与声明式对账。
 *
 * Cindy 只在 Git 明确报 dubious ownership 时写全局配置。写入前先持久化 pending
 * 记录，写入后再根据全局配置的精确 value + origin 确认所有权。清理时只删除：
 *   A. 台账能证明由 Cindy 独占写入；
 *   B. 当前全局配置仍只有这一条精确记录；
 *   C. 已不存在需要它的 Cindy worktree。
 *
 * pending、并发产生的重复项、来源不明或读取失败都按保守方向保留，绝不使用
 * `--unset-all`。
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';

import Store from 'electron-store';

import { createLogger } from '../logger';
import * as worktreeStore from './worktreeStore';

import type { WorktreeMeta } from './types';

const log = createLogger('worktreeSafeDirectory');

type SafeDirectoryGrantState = 'pending' | 'owned' | 'ambiguous';

interface SafeDirectoryGrantRecord {
  id: string;
  value: string;
  state: SafeDirectoryGrantState;
  createdAt: string;
  /** owned 状态下 Cindy 写入记录所在的精确配置文件。 */
  origin?: string;
  /**
   * Cindy 最后一次改动该配置文件后留下的见证。只要文件被外部重写，即使同值
   * safe.directory 又出现，也不再把它当成 Cindy 原先写入的那一条。
   */
  originWitness?: ConfigFileWitness;
  /** ambiguous 状态下观测到的候选文件，仅用于确认记录是否已由外部清除。 */
  candidateOrigins?: string[];
}

interface ConfigFileWitness {
  realPath: string;
  device: string;
  inode: string;
  mode: string;
  size: string;
  modifiedAtNs: string;
  changedAtNs: string;
  sha256: string;
}

interface SafeDirectoryLedgerShape {
  version: number;
  grants: SafeDirectoryGrantRecord[];
}

interface SafeDirectoryLedgerStore {
  get(key: 'grants', defaultValue: SafeDirectoryGrantRecord[]): unknown;
  set(key: 'grants', value: SafeDirectoryGrantRecord[]): void;
}

interface GitConfigResult {
  stdout: string;
  stderr: string;
}

type GitConfigRunner = (
  args: readonly string[],
  extraEnv?: Record<string, string>,
) => Promise<GitConfigResult>;

interface GlobalSafeDirectoryEntry {
  origin: string;
  filePath: string | null;
  value: string;
}

type RetentionMode = 'exact' | 'subtree';

interface RetentionRoot {
  path: string;
  mode: RetentionMode;
}

export interface SafeDirectoryRetention {
  /** 保留与该路径完全相同的 safe.directory（用于 base repository）。 */
  addExact(value: string): void;
  /** 保留该目录及其内部仓库的 safe.directory（用于 linked worktree）。 */
  addSubtree(value: string): void;
  release(): void;
}

class GitConfigError extends Error {
  readonly exitCode: number | null;

  constructor(message: string, exitCode: number | null) {
    super(message);
    this.name = 'GitConfigError';
    this.exitCode = exitCode;
  }
}

let ledgerStore: SafeDirectoryLedgerStore | null = null;
let gitConfigRunner: GitConfigRunner = runGitConfig;
let activeWorktreesProvider: () => readonly WorktreeMeta[] = () => worktreeStore.getAll();
let operationTail: Promise<void> = Promise.resolve();

const inflightRetentionRoots = new Map<string, RetentionRoot & { count: number }>();
let inflightRetentionGeneration = 0;

const GIT_CONFIG_TIMEOUT_MS = 10_000;

function getLedgerStore(): SafeDirectoryLedgerStore {
  if (ledgerStore) return ledgerStore;
  ledgerStore = new Store<SafeDirectoryLedgerShape>({
    name: 'git-safe-directory-grants',
    defaults: { version: 1, grants: [] },
    schema: {
      version: { type: 'number' },
      grants: { type: 'array' },
    },
    clearInvalidConfig: true,
  }) as unknown as SafeDirectoryLedgerStore;
  return ledgerStore;
}

function isAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && !value.includes('\0') && path.isAbsolute(value)
  );
}

function isGrantState(value: unknown): value is SafeDirectoryGrantState {
  return value === 'pending' || value === 'owned' || value === 'ambiguous';
}

function parseConfigFileWitness(value: unknown): ConfigFileWitness | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Partial<ConfigFileWitness>;
  const decimalFields = [
    candidate.device,
    candidate.inode,
    candidate.mode,
    candidate.size,
    candidate.modifiedAtNs,
    candidate.changedAtNs,
  ];
  if (
    !isAbsolutePath(candidate.realPath) ||
    decimalFields.some((field) => typeof field !== 'string' || !/^\d+$/.test(field)) ||
    typeof candidate.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(candidate.sha256)
  ) {
    return null;
  }
  return candidate as ConfigFileWitness;
}

function parseGrantRecord(value: unknown): SafeDirectoryGrantRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Partial<SafeDirectoryGrantRecord>;
  if (
    typeof candidate.id !== 'string' ||
    !candidate.id ||
    !isAbsolutePath(candidate.value) ||
    !isGrantState(candidate.state) ||
    typeof candidate.createdAt !== 'string'
  ) {
    return null;
  }

  const origins = Array.isArray(candidate.candidateOrigins)
    ? [...new Set(candidate.candidateOrigins.filter(isAbsolutePath))]
    : undefined;
  const origin = isAbsolutePath(candidate.origin) ? candidate.origin : undefined;
  const originWitness = parseConfigFileWitness(candidate.originWitness);
  if (candidate.state === 'owned' && (!origin || !originWitness)) return null;

  return {
    id: candidate.id,
    value: candidate.value,
    state: candidate.state,
    createdAt: candidate.createdAt,
    ...(origin ? { origin } : {}),
    ...(originWitness ? { originWitness } : {}),
    ...(origins && origins.length > 0 ? { candidateOrigins: origins } : {}),
  };
}

function readLedger(): SafeDirectoryGrantRecord[] {
  const raw = getLedgerStore().get('grants', []);
  if (!Array.isArray(raw)) return [];
  return raw
    .map(parseGrantRecord)
    .filter((record): record is SafeDirectoryGrantRecord => record !== null);
}

function writeLedger(records: readonly SafeDirectoryGrantRecord[]): void {
  getLedgerStore().set('grants', [...records]);
}

function runGitConfig(
  args: readonly string[],
  extraEnv?: Record<string, string>,
): Promise<GitConfigResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: GIT_CONFIG_TIMEOUT_MS,
        windowsHide: true,
        env: extraEnv ? { ...process.env, ...extraEnv } : undefined,
      },
      (err, stdout, stderr) => {
        const stdoutText = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const stderrText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (err) {
          const code = (err as unknown as { code?: unknown }).code;
          reject(
            new GitConfigError(
              stderrText.trim() || err.message,
              typeof code === 'number' ? code : null,
            ),
          );
          return;
        }
        resolve({ stdout: stdoutText, stderr: stderrText });
      },
    );
  });
}

function exitCodeOf(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null;
  const exitCode = (error as { exitCode?: unknown }).exitCode;
  if (typeof exitCode === 'number') return exitCode;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : null;
}

function parseNullFields(stdout: string): string[] {
  const fields = stdout.split('\0');
  if (fields.at(-1) === '') fields.pop();
  return fields;
}

function filePathFromOrigin(origin: string): string | null {
  if (!origin.startsWith('file:')) return null;
  const candidate = origin.slice('file:'.length);
  return isAbsolutePath(candidate) ? candidate : null;
}

function parseGlobalEntries(stdout: string): GlobalSafeDirectoryEntry[] {
  if (!stdout) return [];
  const fields = parseNullFields(stdout);
  if (fields.length % 2 !== 0) {
    throw new Error('git config returned malformed --show-origin --null output');
  }

  const entries: GlobalSafeDirectoryEntry[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const origin = fields[index];
    const value = fields[index + 1];
    entries.push({ origin, filePath: filePathFromOrigin(origin), value });
  }
  return entries;
}

function effectiveGlobalEntries(
  entries: readonly GlobalSafeDirectoryEntry[],
): readonly GlobalSafeDirectoryEntry[] {
  // Git 按配置读取顺序解释 safe.directory；空值会清空此前累积的信任列表。
  // 因而“重置前已有同值”不能阻止我们在真实 dubious error 后追加有效条目。
  let lastReset = -1;
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index].value === '') lastReset = index;
  }
  return entries.slice(lastReset + 1);
}

async function listGlobalEntries(
  extraEnv?: Record<string, string>,
): Promise<GlobalSafeDirectoryEntry[]> {
  try {
    const { stdout } = await gitConfigRunner(
      [
        'config',
        '--global',
        '--includes',
        '--show-origin',
        '--null',
        '--get-all',
        'safe.directory',
      ],
      extraEnv,
    );
    return parseGlobalEntries(stdout);
  } catch (error) {
    // `git config --get-all` 用 exit 1 表示 key 不存在，不是读取失败。
    if (exitCodeOf(error) === 1) return [];
    throw error;
  }
}

async function listValuesAtOrigin(origin: string): Promise<string[]> {
  if (!isAbsolutePath(origin)) throw new Error('invalid safe.directory config origin');
  try {
    const { stdout } = await gitConfigRunner([
      'config',
      '--file',
      origin,
      '--null',
      '--get-all',
      'safe.directory',
    ]);
    return parseNullFields(stdout);
  } catch (error) {
    if (exitCodeOf(error) === 1) return [];
    throw error;
  }
}

function serializeOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationTail.then(operation, operation);
  operationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function replaceRecord(
  records: readonly SafeDirectoryGrantRecord[],
  replacement: SafeDirectoryGrantRecord,
): SafeDirectoryGrantRecord[] {
  return records.map((record) => (record.id === replacement.id ? replacement : record));
}

function uniqueFileOrigins(entries: readonly GlobalSafeDirectoryEntry[]): string[] {
  return [
    ...new Set(
      entries.map((entry) => entry.filePath).filter((origin): origin is string => origin !== null),
    ),
  ];
}

function sameConfigFileWitness(
  left: ConfigFileWitness | undefined,
  right: ConfigFileWitness | null | undefined,
): boolean {
  return (
    left !== undefined &&
    right != null &&
    left.realPath === right.realPath &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.modifiedAtNs === right.modifiedAtNs &&
    left.changedAtNs === right.changedAtNs &&
    left.sha256 === right.sha256
  );
}

async function captureConfigFileWitness(filePath: string): Promise<ConfigFileWitness | null> {
  if (!isAbsolutePath(filePath)) return null;
  try {
    const before = await fs.lstat(filePath, { bigint: true });
    // 不跟随最终路径上的符号链接。否则外部切换链接目标后，origin 字符串不变却已
    // 指向另一份用户配置，无法再证明当前条目仍是 Cindy 写入的那一条。
    if (!before.isFile()) return null;
    const contents = await fs.readFile(filePath);
    const after = await fs.lstat(filePath, { bigint: true });
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mode !== after.mode ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      return null;
    }

    return {
      realPath: await fs.realpath(filePath),
      device: after.dev.toString(),
      inode: after.ino.toString(),
      mode: after.mode.toString(),
      size: after.size.toString(),
      modifiedAtNs: after.mtimeNs.toString(),
      changedAtNs: after.ctimeNs.toString(),
      sha256: createHash('sha256').update(contents).digest('hex'),
    };
  } catch {
    return null;
  }
}

async function captureOwnedOriginWitnesses(
  records: readonly SafeDirectoryGrantRecord[],
): Promise<Map<string, ConfigFileWitness | null>> {
  const origins = [
    ...new Set(
      records
        .filter((record) => record.state === 'owned' && record.origin)
        .map((record) => record.origin!),
    ),
  ];
  const witnesses = await Promise.all(origins.map(captureConfigFileWitness));
  return new Map(origins.map((origin, index) => [origin, witnesses[index]]));
}

function refreshOwnedOriginWitnesses(
  records: readonly SafeDirectoryGrantRecord[],
  origin: string,
  before: ConfigFileWitness | null | undefined,
  after: ConfigFileWitness,
): SafeDirectoryGrantRecord[] {
  return records.map((record) =>
    record.state === 'owned' &&
    record.origin !== undefined &&
    sameConfigFile(record.origin, origin) &&
    sameConfigFileWitness(record.originWitness, before)
      ? { ...record, originWitness: after }
      : record,
  );
}

function classifyAddedRecord(
  pending: SafeDirectoryGrantRecord,
  matches: readonly GlobalSafeDirectoryEntry[],
  addSucceeded: boolean,
  originWitness: ConfigFileWitness | null,
): SafeDirectoryGrantRecord {
  if (addSucceeded && matches.length === 1 && matches[0].filePath && originWitness) {
    return {
      ...pending,
      state: 'owned',
      origin: matches[0].filePath,
      originWitness,
      candidateOrigins: undefined,
    };
  }
  return {
    ...pending,
    state: 'ambiguous',
    origin: undefined,
    originWitness: undefined,
    candidateOrigins: uniqueFileOrigins(matches),
  };
}

/**
 * Git 确实报告 dubious ownership 后调用。若同值已存在则不取得所有权；否则先记
 * pending，再新增全局配置并确认 value + origin。所有检查和写入在进程内串行，避免
 * Cindy 自身并发制造重复项。
 */
export function ensureSafeDirectory(
  repositoryPath: string,
  extraEnv?: Record<string, string>,
): Promise<void> {
  if (!isAbsolutePath(repositoryPath)) {
    return Promise.reject(new Error('safe.directory path must be absolute'));
  }

  return serializeOperation(async () => {
    const before = await listGlobalEntries(extraEnv);
    if (effectiveGlobalEntries(before).some((entry) => entry.value === repositoryPath)) return;

    const records = readLedger();
    const beforeOriginWitnesses = await captureOwnedOriginWitnesses(records);
    const reusablePending = records.find(
      (record) => record.value === repositoryPath && record.state === 'pending',
    );
    const pending: SafeDirectoryGrantRecord = reusablePending
      ? { ...reusablePending, createdAt: new Date().toISOString() }
      : {
          id: randomUUID(),
          value: repositoryPath,
          state: 'pending',
          createdAt: new Date().toISOString(),
        };
    const withPending = reusablePending ? replaceRecord(records, pending) : [...records, pending];

    // 台账无法落盘时不允许先改 Git；否则将失去“只删除自己写入项”的证明。
    writeLedger(withPending);

    let addError: unknown;
    try {
      await gitConfigRunner(
        ['config', '--global', '--add', 'safe.directory', repositoryPath],
        extraEnv,
      );
    } catch (error) {
      addError = error;
    }

    let after: GlobalSafeDirectoryEntry[];
    try {
      after = await listGlobalEntries(extraEnv);
    } catch (error) {
      // 写入可能已经成功；保留 pending 作为保守证据，不让确认失败阻断原 Git 命令重试。
      log.warn(
        '[safe.directory] failed to verify global config after add; keeping pending grant:',
        error instanceof Error ? error.message : String(error),
      );
      if (addError) throw addError;
      return;
    }

    const matches = after.filter((entry) => entry.value === repositoryPath);
    if (addError && matches.length === 0) {
      writeLedger(withPending.filter((record) => record.id !== pending.id));
      throw addError;
    }

    const addedOrigin = matches.length === 1 ? matches[0].filePath : null;
    const afterOriginWitness = addedOrigin ? await captureConfigFileWitness(addedOrigin) : null;
    const matchingBeforeWitness = addedOrigin
      ? [...beforeOriginWitnesses].find(([origin]) => sameConfigFile(origin, addedOrigin))?.[1]
      : undefined;
    const refreshedRecords =
      addError === undefined && addedOrigin && afterOriginWitness
        ? refreshOwnedOriginWitnesses(
            withPending,
            addedOrigin,
            matchingBeforeWitness,
            afterOriginWitness,
          )
        : withPending;
    const finalized = classifyAddedRecord(
      pending,
      matches,
      addError === undefined,
      afterOriginWitness,
    );
    try {
      writeLedger(replaceRecord(refreshedRecords, finalized));
    } catch (error) {
      // pending 已先持久化；最终状态写失败时宁可永不自动删，也不影响刚获得的 Git 信任。
      log.warn(
        '[safe.directory] failed to finalize grant ownership; keeping pending grant:',
        error instanceof Error ? error.message : String(error),
      );
    }

    if (addError && matches.length === 0) throw addError;
  });
}

function normalizeRetentionPath(value: string): string | null {
  if (!value || value.includes('\0')) return null;
  try {
    return path.resolve(value);
  } catch {
    return null;
  }
}

function retentionMapKey(value: string, mode: RetentionMode): string {
  const folded = process.platform === 'win32' ? value.toLowerCase() : value;
  return `${mode}\0${folded}`;
}

/**
 * 创建流程在 worktreeStore 落盘前持有的 C 集合补充项，防止启动后台对账与创建竞态。
 */
export function beginSafeDirectoryRetention(
  options: {
    exactPaths?: readonly string[];
    subtreePaths?: readonly string[];
  } = {},
): SafeDirectoryRetention {
  const ownedKeys = new Set<string>();
  let released = false;

  const add = (value: string, mode: RetentionMode) => {
    if (released) return;
    const normalized = normalizeRetentionPath(value);
    if (!normalized) return;
    const key = retentionMapKey(normalized, mode);
    if (ownedKeys.has(key)) return;
    ownedKeys.add(key);
    const existing = inflightRetentionRoots.get(key);
    inflightRetentionRoots.set(key, {
      path: normalized,
      mode,
      count: (existing?.count ?? 0) + 1,
    });
    inflightRetentionGeneration += 1;
  };

  for (const value of options.exactPaths ?? []) add(value, 'exact');
  for (const value of options.subtreePaths ?? []) add(value, 'subtree');

  return {
    addExact: (value) => add(value, 'exact'),
    addSubtree: (value) => add(value, 'subtree'),
    release: () => {
      if (released) return;
      released = true;
      let changed = false;
      for (const key of ownedKeys) {
        const current = inflightRetentionRoots.get(key);
        if (!current) continue;
        if (current.count <= 1) inflightRetentionRoots.delete(key);
        else inflightRetentionRoots.set(key, { ...current, count: current.count - 1 });
        changed = true;
      }
      ownedKeys.clear();
      if (changed) inflightRetentionGeneration += 1;
    },
  };
}

function isDefinitivelyMissing(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function pathMayExist(value: string): Promise<boolean> {
  try {
    await fs.access(value);
    return true;
  } catch (error) {
    // 权限、瞬时 IO 等无法证明“不存在”，必须保留。
    return !isDefinitivelyMissing(error);
  }
}

async function collectRetentionRoots(): Promise<RetentionRoot[]> {
  const roots: RetentionRoot[] = [...inflightRetentionRoots.values()].map(
    ({ path: value, mode }) => ({
      path: value,
      mode,
    }),
  );
  const metas = activeWorktreesProvider();

  for (const meta of metas) {
    if (!meta || !isAbsolutePath(meta.path) || !isAbsolutePath(meta.baseRepo)) {
      throw new Error('worktree store contains malformed path data');
    }
    if (meta.quarantinePath !== undefined && !isAbsolutePath(meta.quarantinePath)) {
      throw new Error('worktree store contains malformed quarantine path data');
    }

    const physicalCandidates = meta.quarantinePath ? [meta.path, meta.quarantinePath] : [meta.path];
    const existence = await Promise.all(physicalCandidates.map(pathMayExist));
    if (!existence.some(Boolean)) continue;

    // baseRepo 只能保留它自身；不能把同仓库下已经消失的兄弟 worktree 一并保留。
    roots.push({ path: meta.baseRepo, mode: 'exact' });
    roots.push({ path: meta.path, mode: 'subtree' });
    if (meta.quarantinePath) roots.push({ path: meta.quarantinePath, mode: 'subtree' });
  }
  return roots;
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function pathVariants(value: string): Promise<string[]> {
  const variants = new Set<string>([comparablePath(value)]);
  try {
    variants.add(comparablePath(await fs.realpath(value)));
  } catch {
    // 路径已删除时逻辑路径仍足够完成 A/B/C 对账。
  }
  return [...variants];
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

async function isGrantRetained(
  value: string,
  roots: readonly RetentionRoot[],
  variantsCache: Map<string, Promise<string[]>>,
): Promise<boolean> {
  const variantsFor = (candidate: string) => {
    let pending = variantsCache.get(candidate);
    if (!pending) {
      pending = pathVariants(candidate);
      variantsCache.set(candidate, pending);
    }
    return pending;
  };

  const grantVariants = await variantsFor(value);
  for (const root of roots) {
    const rootVariants = await variantsFor(root.path);
    for (const rootVariant of rootVariants) {
      for (const grantVariant of grantVariants) {
        if (
          root.mode === 'exact' ? rootVariant === grantVariant : isInside(rootVariant, grantVariant)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

async function isGrantRetainedNow(
  value: string,
  variantsCache: Map<string, Promise<string[]>>,
): Promise<boolean> {
  // 创建声明可能在 collectRetentionRoots() 的异步磁盘探测期间变化。只有前后代次
  // 一致的 C 快照才可用于删除；持续变化时按保守方向保留。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const generation = inflightRetentionGeneration;
    const roots = await collectRetentionRoots();
    const retained = await isGrantRetained(value, roots, variantsCache);
    if (generation === inflightRetentionGeneration) return retained;
  }
  return true;
}

function sameConfigFile(left: string | null, right: string): boolean {
  if (!left) return false;
  try {
    return comparablePath(left) === comparablePath(right);
  } catch {
    return false;
  }
}

async function candidateOriginsAreEmpty(record: SafeDirectoryGrantRecord): Promise<boolean> {
  const origins = record.candidateOrigins ?? [];
  if (origins.length === 0) return true;
  try {
    const values = await Promise.all(origins.map(listValuesAtOrigin));
    return values.every((entries) => !entries.includes(record.value));
  } catch {
    return false;
  }
}

/**
 * 按 A ∩ (B - C) 对账：A 是 Cindy 的持久化所有权台账，B 是当前全局 Git 配置，
 * C 是磁盘上仍保留的 worktree 记录与创建中的临时声明。
 */
export function reconcileSafeDirectories(): Promise<void> {
  return serializeOperation(async () => {
    let records = readLedger();
    if (records.length === 0) return;

    const globalEntries = await listGlobalEntries();
    const variantsCache = new Map<string, Promise<string[]>>();
    let next: SafeDirectoryGrantRecord[] = [];

    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      // C 无法确认时整个清理失败关闭；不能用空集合代替后继续删配置。
      if (await isGrantRetainedNow(record.value, variantsCache)) {
        next.push(record);
        continue;
      }

      const globalMatches = globalEntries.filter((entry) => entry.value === record.value);
      if (record.state !== 'owned' || !record.origin) {
        if (globalMatches.length > 0 || !(await candidateOriginsAreEmpty(record))) {
          next.push(record);
        }
        // 当前 B 与候选文件都已没有该值，压缩 A；从未自动删除不确定记录。
        continue;
      }

      if (globalMatches.length === 0) {
        try {
          if ((await listValuesAtOrigin(record.origin)).includes(record.value)) {
            // 记录仍存在，但该 origin 当前不属于 B；不跨环境删除。
            next.push(record);
          }
        } catch {
          next.push(record);
        }
        continue;
      }

      // 同值出现多次、origin 改变或台账自身重复时所有权已经有歧义，一律保留。
      const sameValueClaims = records.filter((candidate) => candidate.value === record.value);
      if (
        globalMatches.length !== 1 ||
        !sameConfigFile(globalMatches[0].filePath, record.origin) ||
        sameValueClaims.length !== 1
      ) {
        next.push(record);
        continue;
      }

      let valuesAtOrigin: string[];
      try {
        valuesAtOrigin = await listValuesAtOrigin(record.origin);
      } catch (error) {
        log.warn(
          '[safe.directory] failed to inspect owned config entry; preserving:',
          error instanceof Error ? error.message : String(error),
        );
        next.push(record);
        continue;
      }
      if (valuesAtOrigin.filter((value) => value === record.value).length !== 1) {
        next.push(record);
        continue;
      }

      const currentWitness = await captureConfigFileWitness(record.origin);
      if (!sameConfigFileWitness(record.originWitness, currentWitness)) {
        // origin/value 相同仍不足以证明是同一条配置：用户可能删除后重加，或替换
        // 了整个配置文件。文件身份或内容任一变化都放弃自动删除。
        next.push(record);
        continue;
      }

      // 上述 Git/文件探测都包含 await；删除前重新取得稳定 C 快照，关闭“对账先
      // 快照、随后创建才注册临时声明”的窗口。返回后到启动 git 子进程之间没有
      // 再次让出事件循环。
      if (await isGrantRetainedNow(record.value, variantsCache)) {
        next.push(record);
        continue;
      }

      try {
        await gitConfigRunner([
          'config',
          '--file',
          record.origin,
          '--fixed-value',
          '--unset',
          'safe.directory',
          record.value,
        ]);
        const remaining = await listValuesAtOrigin(record.origin);
        if (remaining.includes(record.value)) {
          next.push(record);
          continue;
        }

        // git config 通过 lockfile 重写配置文件，会改变 inode/内容见证。只有此前
        // 见证仍与本轮删除前一致的其它 owned 记录，才可安全继承新的见证。
        const afterWitness = await captureConfigFileWitness(record.origin);
        if (afterWitness) {
          records = refreshOwnedOriginWitnesses(
            records,
            record.origin,
            currentWitness,
            afterWitness,
          );
          next = refreshOwnedOriginWitnesses(next, record.origin, currentWitness, afterWitness);
        }
      } catch (error) {
        // `--unset` 在重复匹配时会失败；其它写入/锁错误也都只保留，不影响 worktree 清理。
        log.warn(
          '[safe.directory] failed to remove owned config entry; preserving ownership record:',
          error instanceof Error ? error.message : String(error),
        );
        next.push(record);
      }
    }

    writeLedger(next);
  });
}

// ── 测试钩子 ────────────────────────────────────────────────────────────────

export function _setSafeDirectoryLedgerStoreForTests(value: SafeDirectoryLedgerStore | null): void {
  ledgerStore = value;
}

export function _setSafeDirectoryGitRunnerForTests(value: GitConfigRunner | null): void {
  gitConfigRunner = value ?? runGitConfig;
}

export function _setActiveWorktreesProviderForTests(
  value: (() => readonly WorktreeMeta[]) | null,
): void {
  activeWorktreesProvider = value ?? (() => worktreeStore.getAll());
}

export function _resetSafeDirectoryStateForTests(): void {
  ledgerStore = null;
  gitConfigRunner = runGitConfig;
  activeWorktreesProvider = () => worktreeStore.getAll();
  operationTail = Promise.resolve();
  inflightRetentionRoots.clear();
  inflightRetentionGeneration = 0;
}
