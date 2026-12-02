/**
 * @fileoverview Claude Code inner-harness adapter (claude -p, --max-turns, --resume, stream-json/json).
 */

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
  MODEL_FLAG_PATTERN,
  placeholdersIn,
  replaceFlagValue,
  resumeIsStartPlusSession,
} from './common.ts';

function collectDenials(raw: unknown): PermissionDenial[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: PermissionDenial[] = [];
  for (const entry of raw) {
    if (isRecord(entry)) {
      const tool = typeof entry['tool_name'] === 'string'
        ? entry['tool_name']
        : (typeof entry['tool'] === 'string' ? entry['tool'] : null);
      const message = typeof entry['message'] === 'string'
        ? entry['message']
        : JSON.stringify(entry);
      out.push({ tool, parameters: entry['tool_input'] ?? null, message });
    } else if (typeof entry === 'string') {
      out.push({ tool: null, parameters: null, message: entry });
    }
  }
  return out;
}

function collectErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
}

/** Inner-harness adapter for Claude Code CLI. */
export const claudeAdapter: ProviderAdapter = {
  kind: 'claude',
  capabilities: {
    turnBudget: true,
    nativeTimeoutFlag: false,
    capacityAutoRetry: false,
    reportsPermissionDenials: true,
    promptTransport: 'stdin',
    supportsSchemaEnforcement: true,
  },
  defaultStartArgv: null,
  defaultResumeArgv: null,
  discoveryPermissionsLabel(_codexPermissions: CodexPermissions): string {
    return 'Read-tools-only';
  },

  buildPreflightArgv(binary: string): readonly string[] {
    return [binary, 'auth', 'status'];
  },

  buildDiscoverySpawn(ctx: DiscoveryInvocationContext): SpawnSpec {
    if (ctx.claudeMaxTurns === null || ctx.claudeMaxTurns <= 0) {
      throw new DiscoveryError('CONFIG_POSITIVE_INTEGER_REQUIRED:claude_discovery_max_turns');
    }
    return {
      executable: ctx.binary,
      argv: [
        '-p',
        '--tools',
        'Read',
        '--allowedTools',
        'Read',
        '--max-turns',
        String(ctx.claudeMaxTurns),
        '--output-format',
        'json',
        '--json-schema',
        JSON.stringify(ctx.schema),
      ],
      stdinText: ctx.prompt,
    };
  },

  parseDiscoveryOutput(stdout: string, _stderr: string, _outputDir: string, _requestedModel: string | null): DiscoveryParseResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new DiscoveryError('CLAUDE_ENVELOPE_INVALID');
    }
    if (!isRecord(parsed)) {
      throw new DiscoveryError('CLAUDE_ENVELOPE_INVALID');
    }
    const denials = collectDenials(parsed['permission_denials']);
    const errors = collectErrors(parsed['errors']);
    if (parsed['is_error'] !== false || errors.length > 0 || denials.length > 0) {
      throw new DiscoveryError('CLAUDE_CONTROL_FAILED');
    }
    if (parsed['subtype'] !== 'success') {
      throw new DiscoveryError('CLAUDE_SUBTYPE_NOT_SUCCESS');
    }
    let identity: unknown = parsed['structured_output'];
    if (identity === undefined || identity === null) {
      const resultText = parsed['result'];
      if (typeof resultText !== 'string') {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
      try {
        identity = JSON.parse(resultText);
      } catch {
        throw new DiscoveryError('IDENTITY_NOT_OBJECT');
      }
    }
    if (!isRecord(identity)) {
      throw new DiscoveryError('IDENTITY_NOT_OBJECT');
    }
    return {
      identity,
      nativeSessionId: typeof parsed['session_id'] === 'string' ? parsed['session_id'] : null,
      observedModel: null,
      permissionDenials: denials,
      softDenyNotices: [],
    };
  },

  validateTemplates(start: readonly string[], resume: readonly string[], profile: ExecutorRequest['profile']): void {
    assertNoForbiddenTokens(start);
    assertNoForbiddenTokens(resume);
    const startHolders = placeholdersIn(start);
    const resumeHolders = placeholdersIn(resume);
    if (startHolders.has('prompt') || resumeHolders.has('prompt')) {
      throw new InputError('{prompt} is an agy placeholder: claude receives prompts on stdin');
    }
    if (startHolders.has('session_id')) {
      throw new InputError('a start template cannot carry {session_id}');
    }
    if (!resumeHolders.has('session_id')) {
      throw new InputError('a resume template must carry {session_id}');
    }
    if (!resumeIsStartPlusSession(start, resume, 'claude')) {
      throw new InputError('claude resume template must equal start template plus only --resume/-r and {session_id}');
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
    if (override.max_turns !== undefined) {
      return replaceFlagValue(argv, '--max-turns', String(override.max_turns));
    }
    return argv;
  },

  extractPrintTimeoutSeconds(_argv: readonly string[]): number | null {
    return null;
  },

  observeAttempt(
    stdout: string,
    _stderr: string,
    exitCode: number | null,
    _finalFile: string,
    expectedSession: string | null,
  ): NativeObservation {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length === 0) {
      return {
        outcome: 'invalid_events',
        sessionId: expectedSession,
        primaryModels: [],
        usageModels: [],
        childModels: [],
        permissionDenials: [],
        softDenyNotices: [],
        errors: ['empty stdout'],
        finalText: null,
        finishedReason: null,
        rawUsage: null,
      };
    }

    const events: Record<string, unknown>[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return {
          outcome: 'invalid_events',
          sessionId: expectedSession,
          primaryModels: [],
          usageModels: [],
          childModels: [],
          permissionDenials: [],
          softDenyNotices: [],
          errors: ['malformed json line'],
          finalText: null,
          finishedReason: null,
          rawUsage: null,
        };
      }
      if (!isRecord(parsed)) {
        return {
          outcome: 'invalid_events',
          sessionId: expectedSession,
          primaryModels: [],
          usageModels: [],
          childModels: [],
          permissionDenials: [],
          softDenyNotices: [],
          errors: ['non-object json event'],
          finalText: null,
          finishedReason: null,
          rawUsage: null,
        };
      }
      events.push(parsed);
    }

    const sessions = new Set<string>();
    const primaryModels = new Set<string>();
    const usageModels = new Set<string>();
    const childModels = new Set<string>();
    let resultEvent: Record<string, unknown> | null = null;

    for (const event of events) {
      if (typeof event['session_id'] === 'string' && event['session_id'].trim() !== '') {
        sessions.add(event['session_id']);
      }
      const eventType = event['type'];
      const subtype = event['subtype'];
      if (eventType === 'system' && subtype === 'init' && typeof event['model'] === 'string') {
        primaryModels.add(event['model']);
      } else if (eventType === 'assistant') {
        const message = event['message'];
        const parentTool = event['parent_tool_use_id'];
        if (isRecord(message) && typeof message['model'] === 'string') {
          const model = message['model'];
          if (model.startsWith('<')) {
            // Synthetic placeholder model, never primary.
          } else if (parentTool !== null && parentTool !== undefined) {
            childModels.add(model);
          } else {
            primaryModels.add(model);
          }
        }
      } else if (eventType === 'result') {
        resultEvent = event;
      }
      const modelUsage = event['modelUsage'];
      if (isRecord(modelUsage)) {
        for (const modelKey of Object.keys(modelUsage)) {
          usageModels.add(modelKey);
        }
      }
    }

    if (resultEvent === null) {
      return {
        outcome: 'invalid_events',
        sessionId: expectedSession,
        primaryModels: [...primaryModels],
        usageModels: [...usageModels],
        childModels: [...childModels],
        permissionDenials: [],
        softDenyNotices: [],
        errors: ['missing terminal result event'],
        finalText: null,
        finishedReason: null,
        rawUsage: null,
      };
    }

    if (sessions.size !== 1) {
      return {
        outcome: 'session_unresolved',
        sessionId: expectedSession,
        primaryModels: [...primaryModels],
        usageModels: [...usageModels],
        childModels: [...childModels],
        permissionDenials: collectDenials(resultEvent['permission_denials']),
        softDenyNotices: [],
        errors: ['ambiguous or missing session_id'],
        finalText: null,
        finishedReason: typeof resultEvent['subtype'] === 'string' ? resultEvent['subtype'] : null,
        rawUsage: resultEvent['usage'] ?? null,
      };
    }

    const sessionId = [...sessions][0];
    if (expectedSession !== null && sessionId !== expectedSession) {
      return {
        outcome: 'session_unresolved',
        sessionId: expectedSession,
        primaryModels: [...primaryModels],
        usageModels: [...usageModels],
        childModels: [...childModels],
        permissionDenials: collectDenials(resultEvent['permission_denials']),
        softDenyNotices: [],
        errors: [`session mismatch: expected ${expectedSession}, got ${sessionId}`],
        finalText: null,
        finishedReason: typeof resultEvent['subtype'] === 'string' ? resultEvent['subtype'] : null,
        rawUsage: resultEvent['usage'] ?? null,
      };
    }

    const denials = collectDenials(resultEvent['permission_denials']);
    const errors = collectErrors(resultEvent['errors']);
    const subtype = typeof resultEvent['subtype'] === 'string' ? resultEvent['subtype'] : null;
    const isError = resultEvent['is_error'];
    const rawResult = resultEvent['result'];
    const finalText = typeof rawResult === 'string' && rawResult.trim() !== ''
      ? rawResult
      : (resultEvent['structured_output'] !== undefined && resultEvent['structured_output'] !== null
        ? JSON.stringify(resultEvent['structured_output'])
        : null);

    let outcome: NativeObservation['outcome'];
    if (subtype === 'error_max_turns') {
      outcome = 'budget_exhausted';
    } else if (exitCode === 0 && isError === false && subtype === 'success' && errors.length === 0 && finalText !== null) {
      outcome = 'native_success';
    } else if (denials.length > 0) {
      outcome = 'permission_denied';
    } else if (errors.length > 0 || isError === true) {
      outcome = 'native_error';
    } else {
      outcome = 'native_failure';
    }

    return {
      outcome,
      sessionId,
      primaryModels: [...primaryModels],
      usageModels: [...usageModels],
      childModels: [...childModels],
      permissionDenials: denials,
      softDenyNotices: [],
      errors,
      finalText,
      finishedReason: subtype,
      rawUsage: resultEvent['usage'] ?? null,
    };
  },
};
