/**
 * @fileoverview Antigravity CLI (agy) inner-harness adapter (agy -p, --conversation, --print-timeout, --settings).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { DiscoveryError, InputError } from '../core/types.ts';
import type {
  BudgetOverride,
  CodexPermissions,
  DiscoveryInvocationContext,
  DiscoveryParseResult,
  ExecutorRequest,
  NativeObservation,
  PermissionDenial,
  ProviderAdapter,
  SpawnSpec,
} from '../core/types.ts';
import {
  assertNoForbiddenTokens,
  EFFORT_FLAG_PATTERN,
  isRecord,
  isUuid,
  MODEL_FLAG_PATTERN,
  parseDurationSeconds,
  placeholdersIn,
  replaceFlagValue,
  resumeIsStartPlusSession,
} from './common.ts';

export const AGY_DISCOVERY_DENY: readonly string[] = [
  'write_file',
  'command',
  'unsandboxed',
  'read_url',
  'execute_url',
  'mcp',
];

export const AGY_DISCOVERY_PERMISSIONS = `session-deny(${AGY_DISCOVERY_DENY.join(',')})`;

const AGY_DENIAL_PREFIX = 'permission check failed for ';
const AGY_SOFT_DENY_MARK = 'auto-denied';

/** Linux MAX_ARG_STRLEN safety cap (128 KiB hard limit -> 100 000 UTF-8 bytes safe cap). */
export const AGY_PROMPT_ARG_LIMIT = 100_000;

const AGY_FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  '--continue',
  '-c',
  '--add-dir',
  '--remote-agent',
  '--remote-control',
  '-i',
  '--prompt-interactive',
]);

const AGY_FORBIDDEN_PREFIXES: readonly string[] = [
  '--continue=',
  '--add-dir=',
  '--remote-agent=',
  '--remote-control=',
  '--prompt-interactive=',
];

const PROMPT_FLAGS: ReadonlySet<string> = new Set(['-p', '--print', '--prompt']);

function isAgyForbidden(token: string): boolean {
  return AGY_FORBIDDEN_TOKENS.has(token) || AGY_FORBIDDEN_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function promptSlotValid(argv: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '{prompt}') {
      count += 1;
      if (i === 0 || !PROMPT_FLAGS.has(argv[i - 1])) {
        return false;
      }
    } else if (argv[i].includes('{prompt}')) {
      return false;
    }
  }
  return count === 1;
}

function streamJsonOnce(argv: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output-format' && i + 1 < argv.length) {
      if (argv[i + 1] !== 'stream-json') {
        return false;
      }
      count += 1;
      i += 1;
    } else if (argv[i].startsWith('--output-format=')) {
      if (argv[i] !== '--output-format=stream-json') {
        return false;
      }
      count += 1;
    }
  }
  return count === 1;
}

interface ParsedAgyStream {
  readonly conversationId: string;
  readonly model: string | null;
  readonly result: Record<string, unknown>;
  readonly permissionDenials: readonly PermissionDenial[];
  readonly softDenyNotices: readonly string[];
}

function parseAgyStream(stdout: string, stderr: string): ParsedAgyStream {
  const conversations: unknown[] = [];
  const inits: Record<string, unknown>[] = [];
  const results: Record<string, unknown>[] = [];
  const denialsByStep = new Map<string, PermissionDenial>();
  let unindexedDenialCount = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      throw new DiscoveryError('AGY_EVENT_INVALID');
    }
    if (!isRecord(event) || typeof event['event'] !== 'string') {
      throw new DiscoveryError('AGY_EVENT_INVALID');
    }
    const kind = event['event'];
    if (kind !== 'init' && kind !== 'step_update' && kind !== 'result') {
      continue;
    }
    const body = event[kind];
    if (!isRecord(body)) {
      throw new DiscoveryError('AGY_EVENT_INVALID');
    }
    const convSource = kind === 'init' ? event : body;
    conversations.push(convSource['conversation_id']);
    if (kind === 'init') {
      inits.push(body);
    } else if (kind === 'result') {
      results.push(body);
    } else if (body['step_type'] === 'tool' && body['state'] === 'ERROR') {
      const tool = body['tool_info'];
      const errObj = isRecord(tool) ? tool['error'] : null;
      const message = isRecord(errObj) ? errObj['message'] : null;
      if (typeof message === 'string' && message.startsWith(AGY_DENIAL_PREFIX)) {
        const stepKey = body['step_index'] !== undefined ? String(body['step_index']) : `u-${unindexedDenialCount += 1}`;
        if (!denialsByStep.has(stepKey)) {
          const toolName = isRecord(tool) && typeof tool['name'] === 'string'
            ? tool['name']
            : (typeof body['tool_name'] === 'string' ? body['tool_name'] : null);
          denialsByStep.set(stepKey, {
            tool: toolName,
            parameters: isRecord(tool) ? tool['parameters'] ?? null : null,
            message,
          });
        }
      }
    }
  }

  if (inits.length > 1 || results.length > 1) {
    throw new DiscoveryError('AGY_EVENT_INVALID');
  }
  if (results.length === 0) {
    throw new DiscoveryError('AGY_RESULT_MISSING');
  }

  const firstConv = conversations[0];
  if (!isUuid(firstConv) || !conversations.every((entry) => entry === firstConv)) {
    throw new DiscoveryError('AGY_CONVERSATION_INVALID');
  }

  const result = results[0];
  const softDenyNotices = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(AGY_SOFT_DENY_MARK));

  let permissionDenials: PermissionDenial[] = [...denialsByStep.values()];
  if (permissionDenials.length === 0 && Array.isArray(result['denied_actions']) && result['denied_actions'].length > 0) {
    permissionDenials = result['denied_actions'].map((entry) => ({
      tool: isRecord(entry) && typeof entry['tool'] === 'string' ? entry['tool'] : null,
      parameters: isRecord(entry) ? entry['parameters'] ?? null : null,
      message: typeof entry === 'string' ? entry : JSON.stringify(entry),
    }));
  } else if (permissionDenials.length === 0 && softDenyNotices.length > 0) {
    permissionDenials = softDenyNotices.map((notice) => ({
      tool: null,
      parameters: null,
      message: notice,
    }));
  }

  const initModel = inits.length === 1 && typeof inits[0]['model'] === 'string' ? inits[0]['model'] : null;

  return {
    conversationId: firstConv,
    model: initModel,
    result,
    permissionDenials,
    softDenyNotices,
  };
}

/** Inner-harness adapter for Google Antigravity CLI (agy). */
export const agyAdapter: ProviderAdapter = {
  kind: 'agy',
  capabilities: {
    turnBudget: false,
    nativeTimeoutFlag: true,
    capacityAutoRetry: false,
    reportsPermissionDenials: true,
    promptTransport: 'argv',
    supportsSchemaEnforcement: true,
  },
  defaultStartArgv: null,
  defaultResumeArgv: null,
  discoveryPermissionsLabel(_codexPermissions: CodexPermissions): string {
    return AGY_DISCOVERY_PERMISSIONS;
  },

  buildPreflightArgv(binary: string): readonly string[] {
    return [binary, 'models'];
  },

  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec {
    const settingsPath = path.join(ctx.outputDir, 'session-settings.json');
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify({ permissions: { deny: AGY_DISCOVERY_DENY.map((name) => `${name}(*)`) } }, null, 2)}\n`,
      'utf8',
    );
    const argv: string[] = [
      '-p',
      ctx.prompt,
      '--output-format',
      'stream-json',
      '--json-schema',
      path.join(ctx.outputDir, 'schema.json'),
      '--disable-slash-commands',
      '--settings',
      settingsPath,
    ];
    if (ctx.model !== null) {
      argv.push('--model', ctx.model);
    }
    if (ctx.effort !== null) {
      argv.push('--effort', ctx.effort);
    }
    return {
      executable: ctx.binary,
      argv,
      stdinText: null,
    };
  },

  parseDiscoveryOutput(stdout: string, stderr: string, _outputDir: string, requestedModel: string | null): DiscoveryParseResult {
    const observed = parseAgyStream(stdout, stderr);
    if (observed.permissionDenials.length > 0 || observed.softDenyNotices.length > 0) {
      throw new DiscoveryError('AGY_CONTROL_FAILED');
    }
    if (observed.result['status'] !== 'SUCCESS') {
      throw new DiscoveryError('AGY_STATUS_NOT_SUCCESS');
    }
    if (requestedModel !== null && observed.model !== requestedModel) {
      throw new DiscoveryError('MODEL_MISMATCH');
    }
    let identity: unknown = observed.result['structured_output'];
    if (identity === undefined || identity === null) {
      const response = observed.result['response'];
      if (typeof response !== 'string') {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
      try {
        identity = JSON.parse(response);
      } catch {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
    }
    if (!isRecord(identity)) {
      throw new DiscoveryError('IDENTITY_NOT_OBJECT');
    }
    return {
      identity,
      nativeSessionId: observed.conversationId,
      observedModel: observed.model,
      permissionDenials: observed.permissionDenials,
      softDenyNotices: observed.softDenyNotices,
    };
  },

  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void {
    assertNoForbiddenTokens(start);
    assertNoForbiddenTokens(resume);
    for (const token of [...start, ...resume]) {
      if (isAgyForbidden(token)) {
        throw new InputError(`forbidden argv token for agy: ${token}`);
      }
    }
    const startHolders = placeholdersIn(start);
    const resumeHolders = placeholdersIn(resume);
    if (startHolders.has('session_id')) {
      throw new InputError('a start template cannot carry {session_id}');
    }
    if (!resumeHolders.has('session_id')) {
      throw new InputError('a resume template must carry {session_id}');
    }
    if (!promptSlotValid(start) || !promptSlotValid(resume)) {
      throw new InputError('agy templates must carry {prompt} exactly once right after -p, --print, or --prompt');
    }
    if (!streamJsonOnce(start) || !streamJsonOnce(resume)) {
      throw new InputError('agy templates must carry --output-format stream-json exactly once');
    }
    if (!resumeIsStartPlusSession(start, resume, 'agy')) {
      throw new InputError('agy resume template must equal start template plus only --conversation/--resume/-r and {session_id}');
    }
    if (profile.model === null) {
      if (startHolders.has('model') || start.some((token) => MODEL_FLAG_PATTERN.test(token))) {
        throw new InputError('profile.model is null: templates must not carry a model flag');
      }
    } else if (!startHolders.has('model')) {
      throw new InputError('templates must pass {model} when profile.model is set');
    }
    if (profile.effort === null) {
      if (startHolders.has('effort') || startHolders.has('effort_json') || start.some((token) => EFFORT_FLAG_PATTERN.test(token))) {
        throw new InputError('profile.effort is null: templates must not carry an effort flag');
      }
    } else if (!startHolders.has('effort') && !startHolders.has('effort_json')) {
      throw new InputError('templates must pass {effort} when profile.effort is set');
    }
  },

  applyBudgetOverrideToArgv(argv: readonly string[], override: BudgetOverride): readonly string[] {
    if (override.print_timeout_seconds !== undefined) {
      return replaceFlagValue(argv, '--print-timeout', `${override.print_timeout_seconds}s`);
    }
    return argv;
  },

  extractPrintTimeoutSeconds(argv: readonly string[]): number | null {
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--print-timeout' && i + 1 < argv.length) {
        return parseDurationSeconds(argv[i + 1]);
      }
      if (token.startsWith('--print-timeout=')) {
        return parseDurationSeconds(token.slice('--print-timeout='.length));
      }
    }
    return null;
  },

  observeAttempt(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    _finalFile: string,
    expectedSession: string | null,
  ): NativeObservation {
    let parsed: ParsedAgyStream;
    try {
      parsed = parseAgyStream(stdout, stderr);
    } catch (err: unknown) {
      const code = err instanceof DiscoveryError ? err.code : 'AGY_EVENT_INVALID';
      return {
        outcome: code === 'AGY_CONVERSATION_INVALID' ? 'session_unresolved' : 'invalid_events',
        sessionId: expectedSession,
        primaryModels: [],
        usageModels: [],
        childModels: [],
        permissionDenials: [],
        softDenyNotices: stderr
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.includes(AGY_SOFT_DENY_MARK)),
        errors: [code],
        finalText: null,
        finishedReason: null,
        rawUsage: null,
      };
    }

    if (expectedSession !== null && parsed.conversationId !== expectedSession) {
      return {
        outcome: 'session_unresolved',
        sessionId: expectedSession,
        primaryModels: parsed.model !== null ? [parsed.model] : [],
        usageModels: [],
        childModels: [],
        permissionDenials: parsed.permissionDenials,
        softDenyNotices: parsed.softDenyNotices,
        errors: [`conversation mismatch: expected ${expectedSession}, got ${parsed.conversationId}`],
        finalText: null,
        finishedReason: typeof parsed.result['finished_reason'] === 'string' ? parsed.result['finished_reason'] : null,
        rawUsage: parsed.result['usage'] ?? null,
      };
    }

    const status = parsed.result['status'];
    const finishedReason = typeof parsed.result['finished_reason'] === 'string' ? parsed.result['finished_reason'] : null;
    const response = parsed.result['response'];
    const finalText = typeof response === 'string' && response.trim() !== ''
      ? response
      : (parsed.result['structured_output'] !== undefined && parsed.result['structured_output'] !== null
        ? JSON.stringify(parsed.result['structured_output'])
        : null);

    const errors: string[] = [];
    if (parsed.result['error'] !== undefined && parsed.result['error'] !== null) {
      errors.push(typeof parsed.result['error'] === 'string' ? parsed.result['error'] : JSON.stringify(parsed.result['error']));
    }

    const nominalSuccess = exitCode === 0 && status === 'SUCCESS' && finalText !== null;
    let outcome: NativeObservation['outcome'];
    if (parsed.permissionDenials.length > 0) {
      outcome = nominalSuccess ? 'native_success' : 'permission_denied';
    } else if (status === 'ERROR' && finishedReason === 'print_timeout') {
      // agy capacity is NEVER inferred; only print_timeout is an open budget checkpoint.
      outcome = 'budget_exhausted';
    } else if (status === 'ERROR') {
      outcome = 'native_error';
    } else if (nominalSuccess) {
      outcome = 'native_success';
    } else {
      outcome = 'native_failure';
    }

    return {
      outcome,
      sessionId: parsed.conversationId,
      primaryModels: parsed.model !== null ? [parsed.model] : [],
      usageModels: [],
      childModels: [],
      permissionDenials: parsed.permissionDenials,
      softDenyNotices: parsed.softDenyNotices,
      errors,
      finalText,
      finishedReason,
      rawUsage: parsed.result['usage'] ?? null,
    };
  },
};
