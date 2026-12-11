/**
 * @fileoverview Provider-independent Git state snapshotting and post-attempt write_boundary enforcement.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DiscoveryError, InputError } from './types.ts';

/** Full Git snapshot used by read-only discovery to verify zero tracked/untracked mutations. */
export interface DiscoveryGitSnapshot {
  readonly root: string;
  readonly branch: string;
  readonly head: string;
  readonly status: string;
  readonly diff: string;
  readonly staged_diff: string;
}

/** Git tree baseline captured before and after an executor attempt for write_boundary checks. */
export interface BoundarySnapshot {
  readonly head: string | null;
  readonly status_porcelain: string;
  readonly stash_commit: string;
  readonly tree: string;
}

/** Post-attempt write_boundary judgment recorded into boundary.json. */
export interface BoundaryJudgment {
  readonly boundary: readonly string[];
  readonly ok: boolean;
  readonly head_moved: boolean;
  readonly changed_paths: readonly string[];
  readonly outside_paths: readonly string[];
  readonly before: BoundarySnapshot;
  readonly after: BoundarySnapshot;
  readonly process_group_alive: boolean;
  readonly diff: string | null;
}

function runGit(workspace: string, args: readonly string[], env?: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', ['--no-optional-locks', '-C', workspace, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: env ?? process.env,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

/** Captures a full Git snapshot for read-only discovery before/after verification. */
export function snapshotDiscoveryRepo(workspace: string): DiscoveryGitSnapshot {
  const resolved = fs.realpathSync(workspace);
  const queries: ReadonlyArray<readonly [keyof DiscoveryGitSnapshot, readonly string[]]> = [
    ['root', ['rev-parse', '--show-toplevel']],
    ['branch', ['rev-parse', '--abbrev-ref', 'HEAD']],
    ['head', ['rev-parse', 'HEAD']],
    ['status', ['status', '--porcelain=v1', '--untracked-files=all']],
    ['diff', ['diff', '--binary', '--no-ext-diff']],
    ['staged_diff', ['diff', '--cached', '--binary', '--no-ext-diff']],
  ];
  const values: Record<string, string> = {};
  for (const [key, args] of queries) {
    const out = runGit(resolved, args);
    if (out.status !== 0) {
      throw new DiscoveryError(`GIT_SNAPSHOT_FAILED:${key}`);
    }
    values[key] = out.stdout.replace(/\n$/, '');
  }
  if (fs.realpathSync(values['root']) !== resolved) {
    throw new DiscoveryError('WORKSPACE_NOT_REPOSITORY_ROOT');
  }
  return {
    root: values['root'],
    branch: values['branch'],
    head: values['head'],
    status: values['status'],
    diff: values['diff'],
    staged_diff: values['staged_diff'],
  };
}

/** Validates and normalizes an optional write_boundary prefix list. */
export function validateWriteBoundary(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InputError('write_boundary must be a non-empty array of workspace-relative path prefixes');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new InputError('write_boundary entries must be non-empty strings');
    }
    if (entry.startsWith('/') || entry.includes('\\')) {
      throw new InputError(`write_boundary entry must be a relative POSIX path: ${entry}`);
    }
    const stripped = entry.replace(/\/+$/, '');
    if (stripped.length === 0) {
      throw new InputError(`write_boundary entry cannot be root slash: ${entry}`);
    }
    const parts = stripped.split('/');
    if (parts.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new InputError(`write_boundary entry contains invalid segment: ${entry}`);
    }
    if (seen.has(stripped)) {
      throw new InputError(`write_boundary contains duplicate prefix: ${stripped}`);
    }
    seen.add(stripped);
    normalized.push(stripped);
  }
  return normalized;
}

/** Verifies workspace is a Git root and that a jobDir inside workspace is Git-ignored. */
export function verifyBoundaryWorkspace(workspace: string, jobDir: string): void {
  const top = runGit(workspace, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) {
    throw new InputError(`write_boundary requires a Git workspace: ${top.stderr.trim()}`);
  }
  const rootReal = fs.realpathSync(top.stdout.trim());
  const wsReal = fs.realpathSync(workspace);
  if (rootReal !== wsReal) {
    throw new InputError('write_boundary requires workspace to be the Git repository root');
  }
  const jobResolved = path.resolve(jobDir);
  const rel = path.relative(wsReal, jobResolved);
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (!outside) {
    const ignored = runGit(wsReal, ['check-ignore', '-q', '--', rel]);
    if (ignored.status !== 0) {
      throw new InputError('write_boundary job directory inside workspace must be Git-ignored');
    }
  }
}

/** Captures a working-tree Git tree ID without mutating the real index or refs. */
export function captureBoundarySnapshot(workspace: string): BoundarySnapshot {
  const headRes = runGit(workspace, ['rev-parse', '--verify', 'HEAD']);
  const head = headRes.status === 0 ? headRes.stdout.trim() : null;

  const statusRes = runGit(workspace, ['status', '--porcelain=v1', '--untracked-files=all', '-z']);
  if (statusRes.status !== 0) {
    throw new Error(`git status failed: ${statusRes.stderr.trim()}`);
  }

  const stashRes = runGit(workspace, ['stash', 'create']);
  if (stashRes.status !== 0) {
    throw new Error(`git stash create failed: ${stashRes.stderr.trim()}`);
  }

  const gitDirRes = runGit(workspace, ['rev-parse', '--git-dir']);
  if (gitDirRes.status !== 0) {
    throw new Error(`git rev-parse --git-dir failed: ${gitDirRes.stderr.trim()}`);
  }
  const gitDir = path.resolve(workspace, gitDirRes.stdout.trim());
  const realIndex = path.join(gitDir, 'index');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wac-idx-'));
  const tmpIndex = path.join(tmpDir, 'index');
  try {
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tmpIndex);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    const addRes = runGit(workspace, ['add', '-A'], env);
    if (addRes.status !== 0) {
      throw new Error(`git add -A failed: ${addRes.stderr.trim()}`);
    }
    const treeRes = runGit(workspace, ['write-tree'], env);
    if (treeRes.status !== 0) {
      throw new Error(`git write-tree failed: ${treeRes.stderr.trim()}`);
    }
    return {
      head,
      status_porcelain: statusRes.stdout,
      stash_commit: stashRes.stdout.trim(),
      tree: treeRes.stdout.trim(),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isInsideBoundary(relPath: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => relPath === prefix || relPath.startsWith(`${prefix}/`));
}

/** Compares before/after Git trees against the declared write_boundary prefixes. */
export function judgeWriteBoundary(
  workspace: string,
  before: BoundarySnapshot,
  after: BoundarySnapshot,
  boundary: readonly string[],
  processGroupAlive: boolean,
): BoundaryJudgment {
  const headMoved = before.head !== after.head;
  let changedPaths: string[] = [];
  if (before.tree !== after.tree) {
    const diffNames = runGit(workspace, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', before.tree, after.tree]);
    if (diffNames.status !== 0) {
      throw new Error(`git diff-tree failed: ${diffNames.stderr.trim()}`);
    }
    changedPaths = diffNames.stdout.split('\0').filter((entry) => entry.length > 0);
  }
  const outsidePaths = changedPaths.filter((relPath) => !isInsideBoundary(relPath, boundary));
  const ok = !headMoved && outsidePaths.length === 0;
  let diff: string | null = null;
  if (!ok && before.tree !== after.tree) {
    const patch = runGit(workspace, ['diff-tree', '-p', '--binary', '--no-renames', before.tree, after.tree]);
    diff = patch.status === 0 ? patch.stdout : null;
  }
  return {
    boundary,
    ok,
    head_moved: headMoved,
    changed_paths: changedPaths,
    outside_paths: outsidePaths,
    before,
    after,
    process_group_alive: processGroupAlive,
    diff,
  };
}
