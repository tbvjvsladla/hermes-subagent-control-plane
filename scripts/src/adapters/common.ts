/**
 * @fileoverview Shared template validation and duration helpers used across inner-harness adapters.
 */

import { InputError } from '../core/types.ts';
import type { ProviderKind } from '../core/types.ts';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALLOWED_PLACEHOLDERS: ReadonlySet<string> = new Set([
  'model',
  'effort',
  'effort_json',
  'session_id',
  'final_file',
  'max_turns',
  'workspace',
  'prompt',
]);

export const COMMON_FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  '--last',
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--ignore-user-config',
  '--ignore-rules',
  '--yolo',
  'bypassPermissions',
]);

export const MODEL_FLAG_PATTERN = /^(-m|--model)(=|$)/;
export const EFFORT_FLAG_PATTERN = /^(--effort(=|$)|model_reasoning_effort=)/;

/** Extracts placeholder names such as `{session_id}` from an argv template and rejects unknown names. */
export function placeholdersIn(argv: readonly string[]): Set<string> {
  const found = new Set<string>();
  const pattern = /\{([a-z_]+)\}/g;
  for (const token of argv) {
    for (const match of token.matchAll(pattern)) {
      const name = match[1];
      if (!ALLOWED_PLACEHOLDERS.has(name)) {
        throw new InputError(`unknown argv placeholder: {${name}}`);
      }
      found.add(name);
    }
  }
  return found;
}

/** Rejects dangerous bypass/last flags across all providers. */
export function assertNoForbiddenTokens(argv: readonly string[]): void {
  for (const token of argv) {
    if (COMMON_FORBIDDEN_TOKENS.has(token) || /^--permission-mode=bypass/i.test(token)) {
      throw new InputError(`forbidden argv token: ${token}`);
    }
  }
}

/** Verifies that `resume` equals `start` in exact token order plus only the provider resume flag/verb and `{session_id}`. */
export function resumeIsStartPlusSession(
  start: readonly string[],
  resume: readonly string[],
  kind: ProviderKind,
): boolean {
  const stripped: string[] = [];
  let resumeMarks = 0;
  let sessionMarks = 0;
  for (let i = 0; i < resume.length; i += 1) {
    const token = resume[i];
    if (kind === 'codex' && token === 'resume' && i > 0 && resume[i - 1] === 'exec') {
      resumeMarks += 1;
      continue;
    }
    if (kind === 'codex' && token === '{session_id}') {
      sessionMarks += 1;
      continue;
    }
    if ((kind === 'claude' || kind === 'agy') && (token === '--resume' || token === '-r' || (kind === 'agy' && token === '--conversation'))) {
      if (i + 1 < resume.length && resume[i + 1] === '{session_id}') {
        resumeMarks += 1;
        sessionMarks += 1;
        i += 1;
        continue;
      }
      return false;
    }
    if (
      (kind === 'claude' || kind === 'agy') &&
      (token === '--resume={session_id}' || token === '-r={session_id}' || (kind === 'agy' && token === '--conversation={session_id}'))
    ) {
      resumeMarks += 1;
      sessionMarks += 1;
      continue;
    }
    stripped.push(token);
  }
  if (resumeMarks !== 1 || sessionMarks !== 1) {
    return false;
  }
  if (stripped.length !== start.length) {
    return false;
  }
  return stripped.every((token, idx) => token === start[idx]);
}

/** Parses a Go-style or integer second duration token (e.g. "90s", "2m", "120") into seconds, or null. */
export function parseDurationSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const match = /^(\d+)(s|m|h)$/.exec(trimmed);
  if (match === null) {
    return null;
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  switch (match[2]) {
    case 's':
      return amount;
    case 'm':
      return amount * 60;
    case 'h':
      return amount * 3600;
    default:
      return null;
  }
}

/** Replaces a flag value in an argv array (supports both `--flag val` and `--flag=val`). */
export function replaceFlagValue(argv: readonly string[], flag: string, newValue: string): readonly string[] {
  const out: string[] = [];
  let replaced = false;
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flag && i + 1 < argv.length) {
      out.push(flag, newValue);
      i += 1;
      replaced = true;
    } else if (token.startsWith(prefix)) {
      out.push(`${prefix}${newValue}`);
      replaced = true;
    } else {
      out.push(token);
    }
  }
  if (!replaced) {
    out.push(flag, newValue);
  }
  return out;
}

/** Checks whether a string is a valid canonical UUID. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** Narrows an unknown JSON value to a plain record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
