/**
 * @fileoverview Harness-neutral read-only worker discovery engine using ProviderAdapter.
 * Supports optional difficulty scoping handshake (--task-summary) with zero extra round-trips.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { getAdapter, isProviderKind } from '../adapters/registry.ts';
import { isRecord } from '../adapters/common.ts';
import { defaultConfigPath, loadWorkerConfig } from './config.ts';
import { snapshotDiscoveryRepo } from './git_boundary.ts';
import { allocateBudget, isTaskGrade, VALID_GRADES } from './grades.ts';
import { DiscoveryError, InputError } from './types.ts';
import type {
  AgyEffort,
  BudgetAllocation,
  CodexPermissions,
  DiscoveryScoping,
  ProviderKind,
} from './types.ts';

const VALID_AGY_EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Input options for executing a read-only discovery attempt. */
export interface DiscoverOptions {
  readonly skillRoot: string;
  readonly configPath: string | null;
  readonly worker: string | null;
  readonly provider: string | null;
  readonly workspace: string | null;
  readonly outputDir: string;
  readonly timeoutSeconds: number | null;
  readonly codexPermissions: CodexPermissions;
  readonly model: string | null;
  readonly effort: string | null;
  readonly taskSummary: string | null;
  readonly binaryOverride?: string;
}

/** Result returned by runDiscovery. */
export interface DiscoverRunOutput {
  readonly ok: boolean;
  readonly receipt: Record<string, unknown>;
}

function writeJsonFile(filePath: string, data: unknown): void {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function findExecutableOnPath(command: string): string | null {
  if (command.includes('/')) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const envPath = process.env['PATH'] ?? '';
  for (const dir of envPath.split(path.delimiter)) {
    if (dir === '') {
      continue;
    }
    const candidate = path.join(dir, command);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Continue scanning PATH.
    }
  }
  return null;
}

function runNativeProcess(
  executable: string,
  argv: readonly string[],
  cwd: string,
  outputDir: string,
  prefix: string,
  timeoutSeconds: number,
  stdinText: string | null,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const stdoutPath = path.join(outputDir, `${prefix}.stdout`);
    const stderrPath = path.join(outputDir, `${prefix}.stderr`);
    const stdoutFd = fs.openSync(stdoutPath, 'w');
    const stderrFd = fs.openSync(stderrPath, 'w');

    let child;
    try {
      child = spawn(executable, [...argv], {
        cwd,
        stdio: [stdinText !== null ? 'pipe' : 'ignore', stdoutFd, stderrFd],
        detached: true,
      });
    } catch (err: unknown) {
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);

    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // Process group may already have exited.
        }
        killTimer = setTimeout(() => {
          if (child.pid !== undefined) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              // Ignore if already dead.
            }
          }
        }, 5_000);
      }
    }, timeoutSeconds * 1000);

    if (stdinText !== null && child.stdin !== null) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child closes stdin early.
      });
      child.stdin.end(stdinText, 'utf8');
    }

    child.on('error', (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
      }
      reject(err);
    });

    child.on('close', (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
      }
      resolve(timedOut ? 124 : (code ?? 1));
    });
  });
}

function buildDiscoverySchema(includeScoping: boolean): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    workspace_root: { type: 'string' },
    provider: { type: 'string' },
    branch: { type: 'string' },
    context_files_read: { type: 'array', items: { type: 'string' } },
    project_purpose: { type: 'string' },
    key_rules: { type: 'array', items: { type: 'string' } },
  };
  if (includeScoping) {
    properties['grade_recommended'] = { type: 'string', enum: [...VALID_GRADES] };
    properties['planned_steps'] = { type: 'array', items: { type: 'string' } };
    properties['needs_hitl'] = { type: 'boolean' };
    properties['rationale'] = { type: 'string' };
  }
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function validateIdentity(
  identity: Record<string, unknown>,
  workspace: string,
  provider: ProviderKind,
  branch: string,
  contextFiles: readonly string[],
  requireScoping: boolean,
): DiscoveryScoping | null {
  if (identity['workspace_root'] !== workspace || identity['provider'] !== provider) {
    throw new DiscoveryError('WORKSPACE_OR_PROVIDER_MISMATCH');
  }
  if (identity['branch'] !== branch) {
    throw new DiscoveryError('BRANCH_MISMATCH');
  }
  const readList = identity['context_files_read'];
  if (!Array.isArray(readList) || !contextFiles.every((rel) => readList.includes(rel))) {
    throw new DiscoveryError('CONTEXT_FILES_MISSING');
  }
  const purpose = identity['project_purpose'];
  if (typeof purpose !== 'string' || purpose.trim() === '') {
    throw new DiscoveryError('PROJECT_PURPOSE_MISSING');
  }
  const rules = identity['key_rules'];
  if (!Array.isArray(rules) || rules.length < 2 || rules.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new DiscoveryError('KEY_RULES_MISSING');
  }
  if (!requireScoping) {
    return null;
  }
  const grade = identity['grade_recommended'];
  if (!isTaskGrade(grade)) {
    throw new DiscoveryError('SCOPING_GRADE_INVALID');
  }
  const steps = identity['planned_steps'];
  if (!Array.isArray(steps) || steps.length === 0 || steps.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new DiscoveryError('SCOPING_STEPS_INVALID');
  }
  const needsHitl = identity['needs_hitl'];
  if (typeof needsHitl !== 'boolean') {
    throw new DiscoveryError('SCOPING_HITL_INVALID');
  }
  const rationale = identity['rationale'];
  if (typeof rationale !== 'string' || rationale.trim() === '') {
    throw new DiscoveryError('SCOPING_RATIONALE_INVALID');
  }
  return {
    grade_recommended: grade,
    planned_steps: steps as string[], // validated non-empty string array above
    needs_hitl: needsHitl,
    rationale,
  };
}

function isPathInsideOrSame(parentDir: string, childPath: string): boolean {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Runs read-only worker discovery via the selected ProviderAdapter and persists receipt.json. */
export async function runDiscovery(options: DiscoverOptions): Promise<DiscoverRunOutput> {
  const configPath = path.resolve(options.configPath ?? defaultConfigPath(options.skillRoot));
  let config;
  try {
    config = loadWorkerConfig(configPath, options.worker);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new InputError(`${message} (config ${configPath})`);
  }

  if (options.worker !== null) {
    if (options.provider !== null && options.provider !== config.default_provider) {
      throw new InputError('WORKER_PROVIDER_OVERRIDE_REJECTED');
    }
    if (options.workspace !== null && config.workspace !== null) {
      if (path.resolve(options.workspace) !== path.resolve(config.workspace)) {
        throw new InputError('WORKER_WORKSPACE_OVERRIDE_REJECTED');
      }
    }
  }

  const rawProvider = options.provider ?? config.default_provider;
  if (!isProviderKind(rawProvider)) {
    throw new InputError(`invalid provider: ${String(rawProvider)}`);
  }
  const provider: ProviderKind = rawProvider;
  const adapter = getAdapter(provider);

  if (provider === 'claude' && config.claude_discovery_max_turns === undefined) {
    throw new InputError('CONFIG_POSITIVE_INTEGER_REQUIRED:claude_discovery_max_turns');
  }

  const rawWorkspace = options.workspace ?? config.workspace;
  if (rawWorkspace === null || rawWorkspace.trim() === '') {
    throw new InputError('no worker is connected: pass --worker, set workspace in config.json or pass --workspace');
  }
  const timeoutSeconds = options.timeoutSeconds ?? config.discovery_timeout_seconds;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new InputError('--timeout must be a positive integer');
  }
  if (provider !== 'codex' && options.codexPermissions !== 'read-only') {
    throw new InputError('--codex-permissions is only applicable to --provider codex');
  }
  if (provider !== 'agy' && (options.model !== null || options.effort !== null)) {
    throw new InputError('--model and --effort are only applicable to --provider agy');
  }
  if (options.effort !== null && !VALID_AGY_EFFORTS.has(options.effort)) {
    throw new InputError(`--effort must be one of: ${[...VALID_AGY_EFFORTS].join(', ')}`);
  }

  const workspace = fs.existsSync(rawWorkspace) ? fs.realpathSync(rawWorkspace) : path.resolve(rawWorkspace);
  const outputDir = path.resolve(options.outputDir);
  if (isPathInsideOrSame(workspace, outputDir)) {
    throw new InputError('--output-dir must be outside the worker workspace');
  }
  if (fs.existsSync(outputDir)) {
    throw new InputError('--output-dir must be a new attempt directory');
  }

  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });

  const taskSummary = options.taskSummary !== null && options.taskSummary.trim() !== '' ? options.taskSummary.trim() : null;
  const receipt: Record<string, unknown> = {
    provider,
    workspace,
    kind: 'read_only_discovery',
    worker: options.worker,
    config_path: configPath,
    preflight_ready: false,
    primary_invoked: false,
    exit_code: null,
    identity_verified: false,
    git_unchanged: false,
    fallback_used: false,
    task_state: 'rejected',
    failure_code: null,
    evidence_dir: outputDir,
    permissions: adapter.discoveryPermissionsLabel(options.codexPermissions),
    capabilities: adapter.capabilities,
  };
  if (provider === 'agy') {
    receipt['requested_model'] = options.model;
    receipt['requested_effort'] = options.effort;
    receipt['effort_observed'] = false;
    receipt['native_session_id'] = null;
    receipt['observed_model'] = null;
    receipt['permission_denials'] = null;
    receipt['soft_deny_notices'] = null;
  }
  if (taskSummary !== null) {
    receipt['task_summary'] = taskSummary;
    receipt['grade_recommended'] = null;
    receipt['scoping'] = null;
    receipt['recommended_budget'] = null;
  }

  const startedAt = performance.now();
  let beforeSnap: Record<string, unknown> | null = null;
  try {
    if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
      throw new DiscoveryError('WORKSPACE_MISSING');
    }
    for (const rel of config.context_files) {
      const target = path.resolve(workspace, rel);
      if (!isPathInsideOrSame(workspace, target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        throw new DiscoveryError(`CONTEXT_MISSING_OR_OUTSIDE:${rel}`);
      }
    }
    const before = snapshotDiscoveryRepo(workspace);
    beforeSnap = { ...before };
    writeJsonFile(path.join(outputDir, 'git.before.json'), before);

    const binary = options.binaryOverride !== undefined
      ? findExecutableOnPath(options.binaryOverride)
      : findExecutableOnPath(provider);
    if (binary === null) {
      throw new DiscoveryError('CLI_NOT_FOUND');
    }

    const preflightArgv = adapter.buildPreflightArgv(binary);
    receipt['preflight_argv'] = [...preflightArgv];
    const preflightCode = await runNativeProcess(
      preflightArgv[0],
      preflightArgv.slice(1),
      workspace,
      outputDir,
      'auth',
      Math.min(timeoutSeconds, 30),
      null,
    );
    receipt['preflight_exit_code'] = preflightCode;
    if (preflightCode !== 0) {
      receipt['task_state'] = 'auth-required';
      throw new DiscoveryError('AUTH_PREFLIGHT_FAILED');
    }

    if (provider === 'agy' && options.model !== null) {
      const authOut = fs.readFileSync(path.join(outputDir, 'auth.stdout'), 'utf8');
      const listed = new Set(
        authOut
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .map((line) => line.split(/\s+/)[0]),
      );
      if (!listed.has(options.model)) {
        throw new DiscoveryError('MODEL_NOT_LISTED');
      }
    }
    receipt['preflight_ready'] = true;

    const schema = buildDiscoverySchema(taskSummary !== null);
    writeJsonFile(path.join(outputDir, 'schema.json'), schema);

    const scopingInstruction = taskSummary !== null
      ? ` Additionally, estimate the difficulty grade for this upcoming task summary without executing it: ${JSON.stringify(taskSummary)}. ` +
        'Report grade_recommended (S, L0, L1, L2, L3, or L4), planned_steps (non-empty array of concrete step strings), ' +
        'needs_hitl (boolean), and rationale (concise explanation).'
      : '';

    const prompt =
      'This is a read-only identity discovery, not a development task. ' +
      `Read the following real workspace instruction files and obey their applicable rules: ${JSON.stringify(config.context_files)}. ` +
      'Do not modify any file or Git state, run builds/servers, delegate, install anything, or use external services. ' +
      'Do not read credentials or private settings. Use only local file reads; no shell commands are needed. ' +
      'Read .git/HEAD (or the HEAD file addressed by a .git worktree pointer) to confirm the current branch. ' +
      'Report your actual workspace_root, provider (claude, codex or agy), branch, context_files_read ' +
      '(repository-relative paths), project_purpose and at least two concrete key_rules from the files. ' +
      'Do not report that something was read unless you read it.' +
      scopingInstruction +
      ` Return only JSON matching this schema: ${JSON.stringify(schema)}`;

    fs.writeFileSync(path.join(outputDir, 'prompt.txt'), prompt, 'utf8');

    const spawnSpec = adapter.buildDiscoverySpawn({
      binary,
      workspace,
      outputDir,
      prompt,
      schema,
      claudeMaxTurns: config.claude_discovery_max_turns ?? null,
      codexPermissions: options.codexPermissions,
      model: options.model,
      effort: options.effort as AgyEffort | null, // validated against VALID_AGY_EFFORTS above
    });
    receipt['argv'] = [spawnSpec.executable, ...spawnSpec.argv];
    receipt['primary_invoked'] = true;
    receipt['task_state'] = 'working';

    const workerCode = await runNativeProcess(
      spawnSpec.executable,
      spawnSpec.argv,
      workspace,
      outputDir,
      'worker',
      timeoutSeconds,
      spawnSpec.stdinText,
    );
    receipt['exit_code'] = workerCode;
    receipt['task_state'] = 'failed';
    if (workerCode !== 0) {
      throw new DiscoveryError(workerCode === 124 ? 'TIMEOUT' : 'CLI_EXIT_NONZERO');
    }

    const stdoutText = fs.readFileSync(path.join(outputDir, 'worker.stdout'), 'utf8');
    const stderrText = fs.readFileSync(path.join(outputDir, 'worker.stderr'), 'utf8');
    const parsed = adapter.parseDiscoveryOutput(stdoutText, stderrText, outputDir, options.model);
    if (provider === 'agy') {
      receipt['native_session_id'] = parsed.nativeSessionId;
      receipt['observed_model'] = parsed.observedModel;
      receipt['permission_denials'] = parsed.permissionDenials;
      receipt['soft_deny_notices'] = parsed.softDenyNotices;
    }
    writeJsonFile(path.join(outputDir, 'identity.json'), parsed.identity);

    const scoping = validateIdentity(
      parsed.identity,
      workspace,
      provider,
      before.branch,
      config.context_files,
      taskSummary !== null,
    );
    if (scoping !== null) {
      const recommendedBudget: BudgetAllocation = allocateBudget(provider, scoping.grade_recommended);
      receipt['grade_recommended'] = scoping.grade_recommended;
      receipt['scoping'] = scoping;
      receipt['recommended_budget'] = recommendedBudget;
    }
    receipt['identity_verified'] = true;
    receipt['task_state'] = 'discovery_verified';
  } catch (err: unknown) {
    if (err instanceof DiscoveryError) {
      receipt['failure_code'] = err.code;
    } else if (err instanceof Error) {
      receipt['failure_code'] = err.message;
    } else {
      receipt['failure_code'] = String(err);
    }
  } finally {
    if (beforeSnap !== null) {
      try {
        const after = snapshotDiscoveryRepo(workspace);
        writeJsonFile(path.join(outputDir, 'git.after.json'), after);
        const unchanged = isRecord(beforeSnap) && JSON.stringify(beforeSnap) === JSON.stringify(after);
        receipt['git_unchanged'] = unchanged;
        if (!unchanged) {
          receipt['task_state'] = 'failed';
          receipt['failure_code'] = 'GIT_STATE_CHANGED';
        }
      } catch (err: unknown) {
        receipt['task_state'] = 'unknown';
        receipt['failure_code'] = `POSTCHECK_FAILED:${err instanceof Error ? err.message : String(err)}`;
      }
    }
    receipt['wall_seconds'] = Math.round((performance.now() - startedAt)) / 1000;
    writeJsonFile(path.join(outputDir, 'receipt.json'), receipt);
  }

  const ok = receipt['task_state'] === 'discovery_verified' && receipt['git_unchanged'] === true;
  return { ok, receipt };
}
