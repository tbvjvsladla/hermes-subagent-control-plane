/**
 * @fileoverview Worker configuration loader supporting single-target and named multi-worker profiles.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { DiscoveryError } from './types.ts';
import type { ProviderKind } from './types.ts';

const VALID_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'agy']);

/** Validated worker configuration resolved for a single discovery run. */
export interface ResolvedWorkerConfig {
  readonly default_provider: ProviderKind;
  readonly workspace: string | null;
  readonly context_files: readonly string[];
  readonly discovery_timeout_seconds: number;
  readonly claude_discovery_max_turns?: number;
}

/** Returns local config.json when present, otherwise the shipped config.example.json. */
export function defaultConfigPath(skillRoot: string): string {
  const localPath = path.join(skillRoot, 'config.json');
  return fs.existsSync(localPath) ? localPath : path.join(skillRoot, 'config.example.json');
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates routing, context files, and discovery budgets before starting any native process. */
export function validateWorkerConfig(config: Record<string, unknown>): ResolvedWorkerConfig {
  const provider = config['default_provider'];
  if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) {
    throw new DiscoveryError('CONFIG_PROVIDER_INVALID');
  }
  const workspace = config['workspace'];
  if (workspace !== null && workspace !== undefined) {
    if (typeof workspace !== 'string' || workspace.trim() === '') {
      throw new DiscoveryError('CONFIG_WORKSPACE_INVALID');
    }
  }
  const contexts = config['context_files'];
  if (!Array.isArray(contexts) || contexts.length === 0) {
    throw new DiscoveryError('CONFIG_CONTEXT_FILES_MISSING');
  }
  if (contexts.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new DiscoveryError('CONFIG_CONTEXT_FILES_INVALID');
  }
  const timeout = config['discovery_timeout_seconds'];
  if (!isPositiveInteger(timeout)) {
    throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:discovery_timeout_seconds');
  }
  let claudeTurns: number | undefined;
  if ('claude_discovery_max_turns' in config && config['claude_discovery_max_turns'] !== undefined) {
    const rawTurns = config['claude_discovery_max_turns'];
    if (!isPositiveInteger(rawTurns)) {
      throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:claude_discovery_max_turns');
    }
    claudeTurns = rawTurns;
  }
  const base: ResolvedWorkerConfig = {
    default_provider: provider as ProviderKind, // validated against VALID_PROVIDERS above
    workspace: typeof workspace === 'string' ? workspace : null,
    context_files: contexts as string[], // validated non-empty string array above
    discovery_timeout_seconds: timeout,
    ...(claudeTurns !== undefined ? { claude_discovery_max_turns: claudeTurns } : {}),
  };
  return base;
}

/** Loads a named worker profile from `workers`, or returns a single-target config directly. */
export function loadWorkerConfig(configPath: string, workerName: string | null): ResolvedWorkerConfig {
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!isPlainObject(parsed)) {
    throw new DiscoveryError('CONFIG_NOT_OBJECT');
  }
  const profiles = parsed['workers'];
  let merged: Record<string, unknown> = parsed;
  if (profiles !== undefined && profiles !== null) {
    if (!isPlainObject(profiles) || Object.keys(profiles).length === 0) {
      throw new DiscoveryError('WORKERS_NOT_NONEMPTY_OBJECT');
    }
    if (workerName === null) {
      throw new DiscoveryError(`WORKER_REQUIRED:${Object.keys(profiles).sort().join(',')}`);
    }
    const profile = profiles[workerName];
    if (!isPlainObject(profile)) {
      throw new DiscoveryError(`UNKNOWN_WORKER:${workerName}`);
    }
    merged = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== 'workers') {
        merged[key] = value;
      }
    }
    for (const [key, value] of Object.entries(profile)) {
      merged[key] = value;
    }
    const ws = merged['workspace'];
    if (typeof ws !== 'string' || ws.trim() === '') {
      throw new DiscoveryError(`CONFIG_WORKSPACE_MISSING:${workerName}`);
    }
  } else if (workerName !== null) {
    throw new DiscoveryError(`WORKER_NOT_CONFIGURED:${workerName}`);
  }
  return validateWorkerConfig(merged);
}
