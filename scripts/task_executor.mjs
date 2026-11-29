#!/usr/bin/env node
// Neutral task executor bridge (prototype): request -> ONE existing external native worker CLI -> raw evidence -> public EXECUTION receipt.
//
// Responsibilities (and only these): start / status / resume of one job; frozen immutable request + prompt identity; exclusive job directory and lock;
// persisted startup/argv/cwd/PID/native session/events/stdout/stderr/exit BEFORE any interpretation; bounded capacity/budget checkpoints that resume the SAME
// native session; relaying a worker question and the person's verbatim answer on that session; with an optional `write_boundary`, the Git check below;
// an execution receipt whose PASS/FAIL/NOT_RUN reports the EXECUTION only.
//
// It never judges domain correctness, never creates an evaluation PASS, never calls another skill/harness, never reads credentials, never writes a global or
// auth setting, never runs a shell string (`shell: false`, argv arrays, prompt on stdin, or for agy as one argv token) and inherits the caller's
// environment/auth/native settings and default permissions untouched. Node built-ins only, plus the `git` executable when a write boundary is declared.
//
// The write boundary reads the workspace's Git state around every attempt on a COPY of the index: the work tree, the real index and the refs are never
// written (Git only adds objects to its object database). An attempt that changed a non-ignored work-tree path outside the boundary, or moved HEAD, fails;
// nothing is reverted. Writes under Git-ignored paths and changes to refs other than HEAD are not seen.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'task-executor-request/2';
export const CAPACITY = 'Selected model is at capacity. Please try a different model.';
export const CAPACITY_MESSAGES = [CAPACITY, CAPACITY.replace(/\.$/, '')];
export const RESUME_REMINDER =
  'Resume this same task. Inspect saved progress and any running command before acting; ' +
  'continue only unfinished work without repeating completed external effects.\n\n';
/** The marker a headless worker puts on ONE line of its final message to stop and ask a person (the caller relays it; nothing here answers it). */
export const QUESTION_STATUS = 'input-required';
const ANSWER_KEYS = ['question_id', 'question', 'answer', 'answered_utc', 'source'];

const FORBIDDEN_TOKENS = new Set([
  '--last', '--dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox',
  '--ignore-user-config', '--ignore-rules', '--yolo', 'bypassPermissions',
]);
/** agy-only: last-conversation resume, extra write roots, remote execution and interactive modes. */
const AGY_FORBIDDEN_TOKENS = new Set(['--continue', '-c', '--add-dir', '--remote-agent', '--remote-control', '-i', '--prompt-interactive']);
const PROMPT_FLAGS = new Set(['-p', '--print', '--prompt']);
/**
 * agy receives the prompt as ONE argv token. Linux caps one argument at MAX_ARG_STRLEN (32 pages: 128 KiB with 4 KiB pages, include/uapi/linux/binfmts.h),
 * so a prompt above this is refused before anything is launched or frozen.
 */
export const PROMPT_ARG_LIMIT = 100000;
const PLACEHOLDERS = new Set(['model', 'effort', 'effort_json', 'session_id', 'final_file', 'max_turns', 'workspace', 'prompt']);
const CODEX_START = ['exec', '--json', '-m', '{model}', '-c', 'model_reasoning_effort={effort_json}', '-o', '{final_file}', '-'];
const CODEX_RESUME = ['exec', 'resume', '--json', '-m', '{model}', '-c', 'model_reasoning_effort={effort_json}', '-o', '{final_file}', '{session_id}', '-'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InputError extends Error {}

// ---------------------------------------------------------------------------------------------------------------- small helpers
const utc = () => new Date().toISOString();

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function saveAtomic(file, value) {
  const pending = file + '.writing';
  fs.writeFileSync(pending, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(pending, file);
}

function writeNew(file, text) {
  fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isInt(value, min, max = Infinity) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** Linux process start ticks (field 22 of /proc/PID/stat), or null where unavailable: with the PID it identifies one process. */
export function startTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

export function processAlive(pid, ticks) {
  if (!isInt(pid, 1)) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code !== 'EPERM') return false;
  }
  const now = startTicks(pid);
  return ticks == null || now == null || now === ticks;
}

// ---------------------------------------------------------------------------------------------------------------- request
function tokensOf(tail) {
  const out = [];
  for (const token of tail) {
    if (typeof token !== 'string' || token === '') throw new InputError('argv templates are arrays of non-empty strings');
    out.push(token);
  }
  return out;
}

function placeholdersIn(tail) {
  const found = new Set();
  for (const token of tail) {
    for (const match of token.matchAll(/\{([^{}]*)\}/g)) {
      if (!PLACEHOLDERS.has(match[1])) throw new InputError(`unknown placeholder {${match[1]}}`);
      found.add(match[1]);
    }
  }
  return found;
}

const MODEL_FLAG = (t) => t === '--model' || t === '-m' || t.startsWith('--model=');
const EFFORT_FLAG = (t) => t === '--effort' || t.startsWith('--effort=') || t.includes('reasoning_effort');

/**
 * ORDERED comparison: removing ONLY the provider's resume verb/flag and the session placeholder from the resume template must give the start template exactly
 * (same tokens, same order, same flag/value associations, repeated flags included). Accepted resume forms: the verb `resume` + a standalone `{session_id}`
 * (codex exec resume), an adjacent pair `--resume|-r {session_id}`, or the single token `--resume={session_id}`. For `kind` agy the pair
 * `--conversation {session_id}` and the token `--conversation={session_id}` are accepted as well. No sorting, no multiset equivalence.
 */
export function resumeIsStartPlusSession(start, resume, kind = null) {
  const same = (a, b) => a.length === b.length && a.every((t, i) => t === b[i]);
  const at = (fn) => resume.map((t, i) => (fn(t, i) ? i : -1)).filter((i) => i >= 0);
  const without = (drop) => resume.filter((_, i) => !drop.includes(i));
  const pairFlags = kind === 'agy' ? ['--resume', '-r', '--conversation'] : ['--resume', '-r'];
  const joinedTokens = kind === 'agy' ? ['--resume={session_id}', '--conversation={session_id}'] : ['--resume={session_id}'];
  const ids = at((t) => t === '{session_id}');
  const verbs = at((t) => t === 'resume');
  const pairs = at((t, i) => pairFlags.includes(t) && resume[i + 1] === '{session_id}');
  const joined = at((t) => joinedTokens.includes(t));
  const forms = [];
  if (verbs.length === 1 && ids.length === 1 && !pairs.length && !joined.length) forms.push(without([verbs[0], ids[0]]));
  if (pairs.length === 1 && !verbs.length && ids.length === 1 && !joined.length) forms.push(without([pairs[0], pairs[0] + 1]));
  if (joined.length === 1 && !verbs.length && !ids.length && !pairs.length) forms.push(without([joined[0]]));
  return forms.length === 1 && same(forms[0], start);
}

/** A long agy flag is refused in its `=` form too (`--add-dir=/x`); a short one is an exact token. */
const agyForbidden = (t) => AGY_FORBIDDEN_TOKENS.has(t) || (t.startsWith('--') && AGY_FORBIDDEN_TOKENS.has(t.split('=', 1)[0]));

/** The agy prompt is one argv token: `text`, a text the job will send, over PROMPT_ARG_LIMIT UTF-8 bytes is an input error naming it as `what`. */
function boundArgvPrompt(kind, text, what) {
  if (kind !== 'agy') return;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > PROMPT_ARG_LIMIT) throw new InputError(`the agy prompt travels as one argv token: ${what} is ${bytes} bytes, over the ${PROMPT_ARG_LIMIT}-byte limit`);
}

/** `--output-format stream-json` (a pair, or the single `=` token) exactly once: the only agy output observeAgy reads. */
function streamJsonOnce(tail) {
  const at = tail.flatMap((t, i) => (t === '--output-format' || t.startsWith('--output-format=') ? [i] : []));
  if (at.length !== 1) return false;
  return tail[at[0]] === '--output-format' ? tail[at[0] + 1] === 'stream-json' : tail[at[0]] === '--output-format=stream-json';
}

/** `{prompt}` exactly once, as a whole token right after -p/--print/--prompt (never part of a token). */
function promptSlotOk(tail) {
  const at = tail.flatMap((t, i) => (t.includes('{prompt}') ? [i] : []));
  return at.length === 1 && tail[at[0]] === '{prompt}' && PROMPT_FLAGS.has(tail[at[0] - 1]);
}

/** write_boundary: a non-empty array of workspace-relative path prefixes, matched by whole path segments; returned without the optional trailing '/'. */
function boundaryPrefixes(value) {
  const rule = 'write_boundary must be a non-empty array of distinct workspace-relative paths (no absolute path, no backslash, no "", "." or ".." segment)';
  if (!Array.isArray(value) || value.length === 0) throw new InputError(rule);
  const prefixes = value.map((entry) => {
    if (!nonEmpty(entry) || path.posix.isAbsolute(entry) || entry.includes('\\')) throw new InputError(`${rule}: ${JSON.stringify(entry)}`);
    const prefix = entry.endsWith('/') ? entry.slice(0, -1) : entry;
    if (prefix.split('/').some((s) => s === '' || s === '.' || s === '..')) throw new InputError(`${rule}: ${JSON.stringify(entry)}`);
    return prefix;
  });
  if (new Set(prefixes).size !== prefixes.length) throw new InputError(`${rule}: a duplicate after removing the trailing '/'`);
  return prefixes;
}

/**
 * Strict validation of the immutable input. Returns `{ request, workspace_real, prompt_text, prompt_sha256, boundary }`: the normalized request (templates
 * filled in for the codex provider) and `boundary`, the write_boundary prefixes without a trailing '/' (null without the key).
 */
export function validateRequest(raw, baseDir = process.cwd()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('the request is not an object');
  const needed = ['schema', 'request_identity', 'comparison_key', 'executor_id', 'evidence_mode', 'workspace', 'prompt_file', 'provider', 'profile', 'budget'];
  const extra = Object.keys(raw).filter((k) => !needed.includes(k) && k !== 'write_boundary');
  const missing = needed.filter((k) => !(k in raw));
  if (extra.length || missing.length) {
    throw new InputError(`request keys must be exactly: ${needed.join(', ')}, plus the optional write_boundary (extra: ${extra}; missing: ${missing})`);
  }
  const boundary = 'write_boundary' in raw ? boundaryPrefixes(raw.write_boundary) : null;
  if (raw.schema !== SCHEMA) throw new InputError(`schema must be ${SCHEMA}`);
  if (raw.request_identity === null || raw.request_identity === undefined) throw new InputError('request_identity must be present (opaque, echoed unchanged)');
  for (const key of ['comparison_key', 'executor_id']) if (!nonEmpty(raw[key])) throw new InputError(`${key} must be a non-empty string`);
  if (!['fixture', 'observed'].includes(raw.evidence_mode)) throw new InputError('evidence_mode must be fixture or observed');
  for (const key of ['workspace', 'prompt_file']) {
    if (!nonEmpty(raw[key]) || !path.isAbsolute(raw[key])) throw new InputError(`${key} must be an absolute path`);
  }
  let workspace;
  try {
    workspace = fs.realpathSync(raw.workspace);
    if (!fs.statSync(workspace).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new InputError('workspace must be an existing directory');
  }
  let promptBytes;
  try {
    if (!fs.statSync(raw.prompt_file).isFile()) throw new Error('not a file');
    promptBytes = fs.readFileSync(raw.prompt_file);
  } catch {
    throw new InputError('prompt_file must be an existing regular file');
  }
  if (promptBytes.toString('utf8').trim() === '') throw new InputError('the prompt is empty');

  const provider = raw.provider;
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) throw new InputError('provider must be an object');
  const pextra = Object.keys(provider).filter((k) => !['kind', 'executable', 'start_argv', 'resume_argv'].includes(k));
  if (pextra.length) throw new InputError(`provider has unknown keys: ${pextra}`);
  if (!['codex', 'claude', 'agy'].includes(provider.kind)) throw new InputError('provider.kind must be codex, claude or agy (the three event parsers)');
  if (!nonEmpty(provider.executable)) throw new InputError('provider.executable must be a non-empty string');
  let start = provider.start_argv;
  let resume = provider.resume_argv;
  if (provider.kind === 'codex') {
    start ??= CODEX_START;
    resume ??= CODEX_RESUME;
  }
  if (!Array.isArray(start) || !Array.isArray(resume)) throw new InputError('provider.start_argv and provider.resume_argv are required for this provider');
  start = tokensOf(start);
  resume = tokensOf(resume);
  for (const token of [...start, ...resume]) {
    if (FORBIDDEN_TOKENS.has(token) || /^--permission-mode=bypass/i.test(token)) throw new InputError(`forbidden argv token: ${token}`);
    if (provider.kind === 'agy' && agyForbidden(token)) throw new InputError(`forbidden argv token for agy: ${token}`);
  }
  const startHolders = placeholdersIn(start);
  const resumeHolders = placeholdersIn(resume);
  if (startHolders.has('session_id')) throw new InputError('a start template cannot carry {session_id}');
  if (!resumeHolders.has('session_id')) throw new InputError('a resume template must carry {session_id} (never --last)');
  if (provider.kind === 'agy') {
    for (const [which, tail] of [['start', start], ['resume', resume]]) {
      if (!promptSlotOk(tail)) throw new InputError(`the agy ${which} template must carry {prompt} exactly once, as its own token right after -p, --print or --prompt`);
      if (!streamJsonOnce(tail)) throw new InputError(`the agy ${which} template must carry --output-format stream-json exactly once`);
    }
  } else if (startHolders.has('prompt') || resumeHolders.has('prompt')) {
    throw new InputError('{prompt} is an agy placeholder: the other providers receive the prompt on stdin');
  }
  // ORDERED: resume = start + only the resume verb/flag and {session_id}
  if (!resumeIsStartPlusSession(start, resume, provider.kind)) {
    throw new InputError('the resume template must equal the start template (same tokens, same order) plus only the resume verb/flag and {session_id}');
  }

  const profile = raw.profile;
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new InputError('profile must be an object');
  const profileKeys = ['main_profile_id', 'sub_profile_id', 'cli', 'model', 'effort', 'expected_primary_models'];
  const prextra = Object.keys(profile).filter((k) => !profileKeys.includes(k));
  const prmissing = profileKeys.filter((k) => !(k in profile));
  if (prextra.length || prmissing.length) {
    throw new InputError(`profile keys must be exactly: ${profileKeys.join(', ')} (extra: ${prextra}; missing: ${prmissing}; an unspecified model/effort is an explicit null, never an omitted key)`);
  }
  for (const key of ['main_profile_id', 'sub_profile_id', 'cli']) {
    if (!nonEmpty(profile[key])) throw new InputError(`profile.${key} must be an explicit non-empty string`);
  }
  for (const key of ['model', 'effort']) {
    if (profile[key] !== null && !nonEmpty(profile[key])) throw new InputError(`profile.${key} must be a non-empty string or an explicit null (unspecified)`);
    if (provider.kind === 'codex' && profile[key] === null) throw new InputError(`profile.${key} must be an explicit string for the codex provider (the existing Codex burst contract)`);
  }
  const expected = profile.expected_primary_models;
  if (expected !== null && (!Array.isArray(expected) || expected.length === 0 || !expected.every(nonEmpty) || new Set(expected).size !== expected.length)) {
    throw new InputError('profile.expected_primary_models must be null or a non-empty array of unique exact canonical model names (no alias database)');
  }
  if (profile.main_profile_id !== profile.sub_profile_id) throw new InputError('main and sub profile ids must be the same profile id');
  // a declared selection is passed by the templates; an unspecified one is absent from them (no literal flag may contradict null)
  const passes = (names) => names.some((n) => startHolders.has(n));
  if (profile.model === null) {
    if (passes(['model'])) throw new InputError('profile.model is null: the templates must not carry {model}');
    if (start.some(MODEL_FLAG)) throw new InputError('profile.model is null: the templates must not carry a model flag');
  } else if (!passes(['model'])) {
    throw new InputError('the templates must pass the declared model ({model})');
  }
  if (profile.effort === null) {
    if (passes(['effort', 'effort_json'])) throw new InputError('profile.effort is null: the templates must not carry {effort}/{effort_json}');
    if (start.some(EFFORT_FLAG)) throw new InputError('profile.effort is null: the templates must not carry an effort option');
  } else if (!passes(['effort', 'effort_json'])) {
    throw new InputError('the templates must pass the declared effort ({effort} or {effort_json})');
  }

  const budget = raw.budget;
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) throw new InputError('budget must be an object');
  const bextra = Object.keys(budget).filter((k) => !['attempt_timeout_seconds', 'additional_capacity_attempts', 'backoff_seconds', 'burst_seconds', 'max_turns'].includes(k));
  if (bextra.length) throw new InputError(`budget has unknown keys: ${bextra}`);
  if (!isInt(budget.attempt_timeout_seconds, 1)) throw new InputError('budget.attempt_timeout_seconds must be an integer >= 1');
  if (!isInt(budget.additional_capacity_attempts, 0, 10)) throw new InputError('budget.additional_capacity_attempts must be an integer 0..10');
  if (!isInt(budget.backoff_seconds, 0)) throw new InputError('budget.backoff_seconds must be an integer >= 0');
  if (!isInt(budget.burst_seconds, 1)) throw new InputError('budget.burst_seconds must be an integer >= 1');
  if (budget.burst_seconds <= budget.attempt_timeout_seconds + budget.backoff_seconds) {
    throw new InputError('burst_seconds must fit one full attempt, the resume backoff and launch overhead');
  }
  if (startHolders.has('max_turns') && !isInt(budget.max_turns, 1)) throw new InputError('the templates carry {max_turns}: budget.max_turns must be an integer >= 1');

  const promptText = promptBytes.toString('utf8');
  // the longest text the job itself sends is a checkpoint resume: a start that could not be resumed is refused here
  boundArgvPrompt(provider.kind, resumeTurnText(promptText), 'the resume reminder plus the prompt');
  // an absent write_boundary stays absent: a request frozen before the key existed keeps its request_sha256 and frozen request on resume
  return {
    request: { ...raw, provider: { kind: provider.kind, executable: provider.executable, start_argv: start, resume_argv: resume } },
    workspace_real: workspace,
    prompt_text: promptText,
    prompt_sha256: sha256(promptBytes),
    boundary,
  };
}

function fill(tail, values) {
  return tail.map((token) => token.replace(/\{([^{}]*)\}/g, (_, name) => String(values[name])));
}

// ---------------------------------------------------------------------------------------------------------------- native event interpretation
const CODEX_PRIMARY_EVENTS = new Set(['thread.started', 'turn.started', 'turn.completed']);

/** Codex `exec --json` events, the installed run_codex.py contract: exact structured capacity only. A model counts as PRIMARY only when a
 *  `thread.started`/`turn.started`/`turn.completed` event reports it in its own top-level `model` member; payload models are ignored. */
export function observeCodex(text, code, expectedSession) {
  const errors = [];
  const sessions = [];
  const primary = [];
  const active = new Set();
  let failed = false;
  let completed = false;
  let lastMessage = null;
  const empty = (outcome, session) => ({ outcome, session, primary: [], usage_models: [], child_models: [], errors: [], format: 'codex-jsonl' });
  try {
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('event is not an object');
      if (typeof event.model === 'string' && CODEX_PRIMARY_EVENTS.has(event.type)) primary.push({ value: event.model, source: `codex.${event.type}.model` });
      switch (event.type) {
        case 'thread.started':
          if (typeof event.thread_id !== 'string' || !UUID.test(event.thread_id)) throw new Error('bad thread id');
          sessions.push(event.thread_id);
          break;
        case 'error':
          errors.push(event.message);
          break;
        case 'turn.failed':
          failed = true;
          errors.push(event.error && typeof event.error === 'object' ? event.error.message : null);
          break;
        case 'turn.completed':
          completed = true;
          break;
        case 'item.started':
        case 'item.completed': {
          const id = event.item && typeof event.item === 'object' ? event.item.id : null;
          if (typeof id !== 'string' || id === '') throw new Error('item lifecycle has no identity');
          if (event.type === 'item.started') active.add(id);
          else {
            active.delete(id);
            if (event.item.type === 'agent_message' && typeof event.item.text === 'string') lastMessage = event.item.text;
          }
          break;
        }
        default:
      }
    }
  } catch {
    return empty('invalid_events', expectedSession ?? null);
  }
  const distinct = [...new Set(sessions)];
  if (distinct.length !== 1 || (expectedSession && distinct[0] !== expectedSession)) {
    return { ...empty('session_unresolved', expectedSession ?? null), errors };
  }
  let outcome;
  if (active.size) outcome = 'inflight_items';
  else if (code === 1 && failed && !completed && errors.length && errors.every((e) => CAPACITY_MESSAGES.includes(e))) outcome = 'capacity';
  else if (code === 0 && completed && !failed && errors.length === 0) outcome = 'native_success';
  else outcome = 'native_failure';
  return { outcome, session: distinct[0], primary, usage_models: [], child_models: [], errors, format: 'codex-jsonl', final_text: lastMessage, denials: null };
}

/** The events of a JSONL text ([] for an empty one), or null when any non-empty line is not a JSON object. */
function jsonLines(text) {
  const events = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let event;
    try { event = JSON.parse(line); } catch { return null; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    events.push(event);
  }
  return events;
}

/** One JSON object (the `--output-format json` wrapper) or JSONL (`--output-format stream-json`); null when neither parses. */
function parseClaudeOutput(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { format: 'wrapper', events: [value] };
  } catch { /* maybe JSONL */ }
  const events = jsonLines(text);
  return events?.length ? { format: 'stream-json', events } : null;
}

/**
 * Claude output. The terminal result object decides, never the exit code alone. PRIMARY model evidence exists only in stream-json: `system`/`init`
 * `model` and the top-level `message.model` of MAIN-thread `assistant` events (no `parent_tool_use_id`, not `<synthetic>`); child-thread assistant models
 * are `child_models`; `modelUsage` keys are `usage_models` (aggregate, possibly cumulative/child-inclusive) and are never promoted. Thinking metadata,
 * content blocks and tool payload models are ignored. The `--output-format json` wrapper carries no authoritative primary model: nothing is inferred.
 */
export function observeClaude(text, code, expectedSession) {
  const parsed = parseClaudeOutput(text);
  const bare = (outcome, session, extra = {}) => ({ outcome, session, primary: [], usage_models: [], child_models: [], errors: [], format: parsed?.format ?? null, ...extra });
  if (!parsed) return bare('invalid_events', expectedSession ?? null);
  const result = parsed.format === 'wrapper' ? parsed.events[0] : [...parsed.events].reverse().find((e) => e.type === 'result');
  if (!result) return bare('invalid_events', expectedSession ?? null);
  const sessions = new Set();
  let sessionBad = false;
  for (const event of parsed.events) {
    if (!('session_id' in event)) continue;
    if (typeof event.session_id === 'string' && UUID.test(event.session_id)) sessions.add(event.session_id);
    else sessionBad = true;
  }
  const primary = [];
  const child = [];
  if (parsed.format === 'stream-json') {
    for (const event of parsed.events) {
      if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') primary.push({ value: event.model, source: 'claude.stream.system.init.model' });
      else if (event.type === 'assistant' && event.message && typeof event.message === 'object' && typeof event.message.model === 'string' && event.message.model !== '<synthetic>') {
        if (event.parent_tool_use_id == null) primary.push({ value: event.message.model, source: 'claude.stream.assistant.message.model(main)' });
        else child.push({ value: event.message.model, source: 'claude.stream.assistant.message.model(child)' });
      }
    }
  }
  const usageModels = result.modelUsage && typeof result.modelUsage === 'object' && !Array.isArray(result.modelUsage) ? Object.keys(result.modelUsage) : [];
  const usage = {
    usage: result.usage ?? null, modelUsage: result.modelUsage ?? null, total_cost_usd: result.total_cost_usd ?? null,
    duration_api_ms: result.duration_api_ms ?? null, num_turns: result.num_turns ?? null, scope: 'unknown_possibly_cumulative_possibly_includes_children',
  };
  const base = { primary, usage_models: usageModels, child_models: child, usage, format: parsed.format };
  if (sessionBad || sessions.size !== 1 || (expectedSession && [...sessions][0] !== expectedSession)) {
    return { ...base, outcome: 'session_unresolved', session: expectedSession ?? null, errors: [] };
  }
  const session = [...sessions][0];
  const errorsKey = 'errors' in result;
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const denials = Array.isArray(result.permission_denials) ? result.permission_denials : [];
  const finalText = typeof result.result === 'string' ? result.result : null;
  const final = (outcome) => ({ ...base, outcome, session, errors, denials, final_text: finalText });
  const hasResult = (typeof result.result === 'string' && result.result.trim() !== '') || result.structured_output != null;
  const nominal = code === 0 && result.subtype === 'success' && result.is_error === false && !errors.length && !(errorsKey && !Array.isArray(result.errors)) && hasResult;
  // a denial is an EVENT: a run that still returned a nominal success keeps the denials on record; otherwise the denial is the failure
  if (denials.length) return final(nominal ? 'native_success' : 'permission_denied');
  if (result.subtype === 'error_max_turns') return final('budget_exhausted');
  if (errorsKey && !Array.isArray(result.errors)) return final('invalid_events');
  if (result.is_error !== false || (typeof result.subtype === 'string' && result.subtype.startsWith('error'))) return final('native_error');
  if (errors.length) return final('native_error');
  return final(nominal ? 'native_success' : 'native_failure');
}

/** Where each agy event carries its own `conversation_id`; other event kinds are skipped. */
const AGY_SESSION_HOLDERS = new Map([['init', (e) => e], ['step_update', (e) => e.step_update], ['result', (e) => e.result]]);

/**
 * agy `--output-format stream-json` as agy 1.5.20 printed it for a plain run, an ask-rule soft-deny, a deny rule, a print timeout and a resume (the `event`
 * key names the kind). The last `result` event decides, never the exit code alone.
 * - Session: the `conversation_id` of `init` (top level), of every `step_update` and of `result` must be one UUID, and the expected one on resume. Nested
 *   ids (a subagent conversation inside `tool_info`) are not read.
 * - PRIMARY model: `init.init.model` only; there are no usage_models or child_models.
 * - Denials: every ERROR tool step whose `tool_info.error.message` starts with `permission check failed for `, once per `step_index`. Without one, the
 *   structured `result.denied_actions` (seen beside the soft-deny), else the stderr `auto-denied` notices count as denials, so a denial reported in only
 *   one of these places is not missed; the notices are always kept. As for Claude, a denial on a nominal success keeps the run returned with the denials on
 *   record; otherwise the denial is the failure.
 * - `print_timeout` is the agy turn budget, an open checkpoint like Claude's max turns. Capacity is never inferred.
 */
export function observeAgy(stdout, stderr, code, expectedSession) {
  const notices = stderr.split('\n').filter((line) => line.includes('auto-denied'));
  const events = jsonLines(stdout);
  const result = events ? [...events].reverse().find((e) => e.event === 'result')?.result : null;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { outcome: 'invalid_events', session: expectedSession ?? null, primary: [], usage_models: [], child_models: [], errors: [], format: 'agy-stream-json', extra: { soft_deny_notices: notices, denied_actions: null, finished_reason: null } };
  }
  const primary = events.filter((e) => e.event === 'init' && e.init && typeof e.init.model === 'string').map((e) => ({ value: e.init.model, source: 'agy.stream.init.model' }));
  const usage = { usage: result.usage ?? null, num_turns: result.num_turns ?? null, duration_seconds: result.duration_seconds ?? null, scope: 'cumulative over the conversation' };
  const extra = { soft_deny_notices: notices, denied_actions: result.denied_actions ?? null, finished_reason: result.finished_reason ?? null };
  const base = { primary, usage_models: [], child_models: [], usage, format: 'agy-stream-json', extra };
  const sessions = new Set();
  let sessionBad = false;
  for (const event of events) {
    const holderOf = AGY_SESSION_HOLDERS.get(event.event);
    if (!holderOf) continue;
    const holder = holderOf(event);
    const id = holder && typeof holder === 'object' ? holder.conversation_id : undefined;
    if (typeof id === 'string' && UUID.test(id)) sessions.add(id);
    else sessionBad = true;
  }
  if (sessionBad || sessions.size !== 1 || (expectedSession && [...sessions][0] !== expectedSession)) {
    return { ...base, outcome: 'session_unresolved', session: expectedSession ?? null, errors: [] };
  }
  const steps = new Set();
  let denials = [];
  for (const event of events) {
    const step = event.event === 'step_update' ? event.step_update : null;
    const info = step?.tool_info && typeof step.tool_info === 'object' ? step.tool_info : null;
    const message = info?.error && typeof info.error === 'object' ? info.error.message : null;
    if (step?.state !== 'ERROR' || typeof message !== 'string' || !message.startsWith('permission check failed for ')) continue;
    if (Number.isInteger(step.step_index)) {
      if (steps.has(step.step_index)) continue;
      steps.add(step.step_index);
    }
    denials.push({ tool: info.name ?? step.tool_name ?? null, parameters: info.parameters ?? null, message });
  }
  const deniedActions = Array.isArray(result.denied_actions) ? result.denied_actions : [];
  if (!denials.length && deniedActions.length) {
    denials = deniedActions.map((a) => ({ tool: (a && typeof a === 'object' ? a.action : null) ?? null, parameters: null, message: 'result.denied_actions' }));
  } else if (!denials.length) {
    denials = notices.map((line) => ({ tool: null, parameters: null, message: line }));
  }
  const response = result.response;
  const final = (outcome) => ({ ...base, outcome, session: [...sessions][0], errors: nonEmpty(result.error) ? [result.error] : [], denials, final_text: typeof response === 'string' ? response : null });
  const nominal = code === 0 && result.status === 'SUCCESS' && (nonEmpty(response) || result.structured_output != null);
  if (denials.length) return final(nominal ? 'native_success' : 'permission_denied');
  if (result.status === 'ERROR') return final(result.finished_reason === 'print_timeout' ? 'budget_exhausted' : 'native_error');
  return final(nominal ? 'native_success' : 'native_failure');
}

/**
 * The worker's own stop-and-ask line, read FAIL-CLOSED: a worker question must never silently become a terminal success.
 * - A JSON-object line is a question attempt when its `worker_status` normalises (letters only, case-folded) to `inputrequired`, or when it carries
 *   both `worker_status` and a `question` object. Other `worker_status` lines (e.g. `completed`) are not questions.
 * - A line whose question id or prompt is a `<...>` placeholder is a quoted template and ignored, unless it is the last line (then it is invalid).
 * - One attempt that is exact (`worker_status` spelled `input-required`, `question` with exactly id/prompt/blocking) on the last non-empty line (a single
 *   closing ``` fence line after it is tolerated) is `{ question }`. Anything else that looks like an attempt is `{ invalid }`.
 * - Tripwire: any remaining text that mentions a worker_status of input-required (any quoting, spacing, separator or
 *   case, fenced, prefixed or pretty-printed) is `{ invalid }`, never success. Plain prose without that marker is not a question.
 */
export function parseQuestion(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  let lastIndex = lines.length - 1;
  if (lastIndex > 0 && lines[lastIndex] === '```') lastIndex -= 1;
  const placeholder = (v) => typeof v === 'string' && /^<.*>$/.test(v.trim());
  const recognizedLines = new Set();
  const attempts = [];
  lines.forEach((line, index) => {
    if (!line.startsWith('{') || !line.endsWith('}')) return;
    let value;
    try { value = JSON.parse(line); } catch { return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    // status key variants (workerStatus, worker-status, status beside a question) and a bare question object all count as attempts
    const statusKey = Object.keys(value).find((k) => /^worker[\W_]*status$/i.test(k)) ?? ('status' in value && 'question' in value ? 'status' : null);
    const q = value.question;
    const hasQuestion = q && typeof q === 'object' && !Array.isArray(q);
    const statusLike = statusKey !== null && String(value[statusKey]).toLowerCase().replace(/[^a-z]/g, '') === 'inputrequired';
    if (!statusLike && !(hasQuestion && (statusKey !== null || 'prompt' in q))) return;
    recognizedLines.add(index);
    if (hasQuestion && placeholder(q.id) && placeholder(q.prompt) && index !== lastIndex) return;
    attempts.push({ value, index, statusKey });
  });
  if (attempts.length > 1) return { invalid: 'more than one question line: ask one question at a time' };
  const remaining = lines.filter((_, index) => !recognizedLines.has(index)).join('\n');
  if (/worker[\W_]*status["'`]?\s*[:=]\s*["'`]?\s*input[\W_]*required/i.test(remaining)) {
    return { invalid: 'an input-required marker appears outside the single allowed question line' };
  }
  if (!attempts.length) return null;
  const [{ value, index, statusKey }] = attempts;
  if (statusKey !== 'worker_status' || value.worker_status !== QUESTION_STATUS) return { invalid: `the key must be exactly worker_status and its value exactly "${QUESTION_STATUS}"` };
  if (index !== lastIndex) return { invalid: 'the input-required line must be the last non-empty line of the final message (nothing after it)' };
  const q = value.question;
  const keys = q && typeof q === 'object' && !Array.isArray(q) ? Object.keys(q) : [];
  if (!q || keys.length !== 3 || !['id', 'prompt', 'blocking'].every((k) => keys.includes(k))) {
    return { invalid: 'question must have exactly id, prompt and blocking (put facts, options and a recommendation inside prompt)' };
  }
  if (!nonEmpty(q.id) || !nonEmpty(q.prompt) || typeof q.blocking !== 'boolean' || placeholder(q.id) || placeholder(q.prompt)) {
    return { invalid: 'question.id and question.prompt must be real non-empty strings and question.blocking a boolean' };
  }
  return { question: { id: q.id, prompt: q.prompt, blocking: q.blocking } };
}

/** Bind the answer to the pending question ID and use the worker's recorded prompt for transport. */
export function validateAnswer(raw, pending) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('the answer is not an object');
  const extra = Object.keys(raw).filter((k) => !ANSWER_KEYS.includes(k));
  const missing = ANSWER_KEYS.filter((k) => !(k in raw));
  if (extra.length || missing.length) throw new InputError(`answer keys must be exactly: ${ANSWER_KEYS.join(', ')} (extra: ${extra}; missing: ${missing})`);
  if (raw.source !== 'user') throw new InputError('answer.source must be "user": only a person answers a worker question (a caller correction is a new instruction, not an answer)');
  if (raw.question_id !== pending.id) throw new InputError(`answer.question_id must be the pending question id ${pending.id}`);
  if (!nonEmpty(raw.question)) throw new InputError('answer.question must be a non-empty string');
  if (!nonEmpty(raw.answer)) throw new InputError('answer.answer must be the non-empty verbatim words of the person');
  if (typeof raw.answered_utc !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(raw.answered_utc) || Number.isNaN(Date.parse(raw.answered_utc))) {
    throw new InputError('answer.answered_utc must be an ISO UTC time YYYY-MM-DDTHH:MM:SS[.fff]Z');
  }
  return { ...raw, question: pending.prompt };
}

function answerBlock(answer) {
  return [
    '## Continuation: the person\'s answer to your question (verbatim, relayed by the caller)',
    `- question id: ${answer.question_id}`,
    `- your question: ${answer.question}`,
    `- answer (${answer.answered_utc}, source=${answer.source}): ${answer.answer}`,
    '',
    'This is the answer to that question only. It does not widen any approval or add an instruction. ' +
      'Record an approval only if these words themselves approve the specific action you asked about; then transcribe them verbatim with the UTC ' +
      'in your own approval format. Otherwise record no approval. The existence of an answer is not an approval.',
    '',
  ].join('\n');
}

/** What a checkpoint resume sends: the resume reminder and the frozen prompt. */
const resumeTurnText = (promptText) => RESUME_REMINDER + promptText;
/** What an answer turn sends: the resume reminder and the answer block, never the frozen prompt again (it is already in the native session). */
const answerTurnText = (answer) => RESUME_REMINDER + answerBlock(answer);

/** The primary-model verdict against the caller-frozen exact expectation; never inferred from usage, never an alias lookup. */
export function judgeModel(primary, expected) {
  if (expected === null) return 'NO_EXPECTATION';
  if (!primary.length) return 'UNVERIFIED';
  return primary.every((p) => expected.includes(p.value)) ? 'MATCH' : 'MISMATCH';
}

function mergeVerdict(previous, now, expected) {
  if (previous === 'MISMATCH' || now === 'MISMATCH') return 'MISMATCH';
  if (previous === 'MATCH' || now === 'MATCH') return 'MATCH';
  return expected === null ? 'NO_EXPECTATION' : 'UNVERIFIED';
}

// ---------------------------------------------------------------------------------------------------------------- job files
const OPEN_STATES = new Set(['capacity_deferred', 'budget_exhausted', 'input_required']);
const RESUMABLE = OPEN_STATES;
const RETURNED = new Set(['returned', 'returned_with_denials']);

function paths(jobDir) {
  return {
    request: path.join(jobDir, 'request.json'), prompt: path.join(jobDir, 'prompt.txt'), job: path.join(jobDir, 'job.json'),
    lock: path.join(jobDir, '.lock'), receipt: path.join(jobDir, 'receipt.json'), attempts: path.join(jobDir, 'attempts'),
  };
}

function acquireLock(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let holder = null;
    try { holder = readJson(file); } catch { /* unreadable */ }
    const alive = holder ? processAlive(holder.pid, holder.start_ticks) : null;
    return { ok: false, holder, alive };
  }
  const token = randomUUID();
  fs.writeSync(fd, JSON.stringify({ pid: process.pid, start_ticks: startTicks(process.pid), token, utc: utc() }));
  fs.closeSync(fd);
  return { ok: true, release() {
    try {
      if (readJson(file).token === token) fs.unlinkSync(file);
    } catch { /* already gone */ }
  } };
}

const round3 = (value) => Math.round(value * 1000) / 1000;

/** Public wall: the sum of the OBSERVED burst wall times (native attempts, errors, retries, observed backoff and local overhead, never counted twice). */
function wallTotal(job) {
  return job.bursts.reduce((sum, b) => sum + (typeof b.wall_ms === 'number' ? b.wall_ms : 0), 0);
}

function evidenceList(root, job) {
  const files = [paths(root).request, paths(root).prompt, paths(root).job];
  job.attempts.forEach((a, i) => {
    const dir = path.join(paths(root).attempts, 'attempt-' + String(i + 1).padStart(4, '0'));
    for (const name of ['launch.json', 'process.json', 'exit.json', 'stdout.log', 'stderr.log', 'final.txt', 'native.json', 'git.before.json', 'git.after.json', 'boundary.json', 'boundary.diff']) {
      files.push(path.join(dir, name));
    }
  });
  for (const t of job.turns ?? []) files.push(t.file);
  return files.filter((f) => fs.existsSync(f));
}

/** The public execution receipt of a TERMINAL job (never an evaluation); null while the job is open/unknown. */
export function buildReceipt(root, job, identity) {
  let status;
  if (RETURNED.has(job.state)) status = 'PASS';
  else if (job.state === 'launch_failed') status = job.attempts.every((a) => a.state === 'launch_failed') ? 'NOT_RUN' : 'FAIL';
  else if (job.state === 'canceled') status = job.attempts.length === 0 ? 'NOT_RUN' : 'FAIL';
  else if (OPEN_STATES.has(job.state) || ['working', 'ready', 'inflight', 'unknown_launch_window', 'unknown_exit'].includes(job.state)) return null;
  else status = 'FAIL';
  const denied = job.denials;
  const denialNote = denied == null ? 'UNREPORTED (the provider does not report denials)' : `${denied}${denied ? ' (cumulative; see attempts/*/native.json; denied actions did not run)' : ''}`;
  const recorded = (job.turns ?? []).length;
  const delivered = (job.turns ?? []).filter((t) => t.consumed_by_attempt != null).length;
  return receiptBody(root, job, identity, status, `execution report only, not a business verdict; state=${job.state}; permission_denials=${denialNote}; answers_recorded=${recorded}; answers_delivered=${delivered}`);
}

function receiptBody(root, job, identity, status, note) {
  const model = job.observed.models.length ? job.observed.models.join(',') : 'UNREPORTED';
  return {
    identity,
    status,
    executor_id: job.executor_id,
    comparison_key: job.comparison_key,
    evidence: evidenceList(root, job),
    metrics: { compute_ms: null, wall_ms: round3(wallTotal(job)), cost_usd: null, input_tokens: null, output_tokens: null },
    note: `${note}; evidence_mode=${job.evidence_mode}; session=${job.native_session_id ?? 'UNREPORTED'}; observed_primary_model=${model}; model_check=${job.observed.model_check}; observed_effort=UNREPORTED; attempts=${job.attempts.length}; bursts=${job.bursts.length}; wall_ms=sum of observed burst wall (native attempts, retries, observed backoff, local overhead; gaps between bursts and unfinished bursts are not observed and not charged; unobserved_bursts=${job.bursts.filter((b) => b.wall_ms == null).length})`,
  };
}

function writeReceipt(root, job, receipt) {
  try {
    writeNew(paths(root).receipt, JSON.stringify(receipt, null, 2) + '\n');
    return { written: true, receipt };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { written: false, receipt: readJson(paths(root).receipt) };
  }
}

function persist(root, job) {
  job.updated_utc = utc();
  saveAtomic(paths(root).job, job);
}

// ---------------------------------------------------------------------------------------------------------------- write boundary (Git)
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * One Git call on the workspace repository only: argv without a shell, the caller's location variables removed, no discovery above the workspace
 * (`GIT_CEILING_DIRECTORIES`), no optional index refresh (`GIT_OPTIONAL_LOCKS=0`). `index` names the index copy for the calls that need one. A failed
 * command is returned, never thrown: the caller judges `status`.
 */
function runGit(workspace, args, { index = null, stdout = 'pipe' } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CEILING_DIRECTORIES: path.dirname(workspace) };
  for (const name of GIT_LOCATION_VARS) delete env[name];
  if (index) env.GIT_INDEX_FILE = index;
  const run = spawnSync('git', ['-C', workspace, ...args], { env, shell: false, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', stdout, 'pipe'] });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.error ? `${run.stderr ?? ''}${run.error.message}` : run.stderr };
}

const gitFailure = (step, run) => ({ error: { step, status: run.status, stderr: run.stderr } });
const lineOf = (text) => text.replace(/\n$/, '');

/**
 * The workspace's Git state: HEAD (null before the first commit), `status -z`, a `stash create` commit ('' without a tracked change, null without HEAD)
 * and the tree of the whole work tree (untracked files included, ignored ones not). The stash and the tree use a COPY of the real index, because
 * `stash create` rewrites a stat-stale index (git 2.43; the control in test WB1 re-checks it); the copy also keeps tracked files that an ignore pattern
 * matches. Returns `{ error }` at the first failed step.
 */
function gitSnapshot(workspace, tmpIndex) {
  try {
    const head = runGit(workspace, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (head.status !== 0 && head.status !== 1) return gitFailure('rev-parse HEAD', head);
    const status = runGit(workspace, ['status', '--porcelain=v1', '--untracked-files=all', '-z']);
    if (status.status !== 0) return gitFailure('status', status);
    const where = runGit(workspace, ['rev-parse', '--git-path', 'index']);
    if (where.status !== 0) return gitFailure('rev-parse --git-path index', where);
    const realIndex = path.resolve(workspace, lineOf(where.stdout));
    if (fs.existsSync(realIndex)) {
      try {
        fs.copyFileSync(realIndex, tmpIndex);
      } catch (error) {
        return { error: { step: 'copy index', status: null, stderr: error.message } };
      }
    }
    let stash = null;
    if (head.status === 0) {
      const created = runGit(workspace, ['stash', 'create'], { index: tmpIndex });
      // exit 1 with no output at all: the copy was stat-stale and, once refreshed, held no tracked change (git 2.43, test WB1); exit 1 with a message fails
      const unchanged = created.status === 1 && created.stdout === '' && created.stderr === '';
      if (created.status !== 0 && !unchanged) return gitFailure('stash create', created);
      stash = created.stdout.trim();
    }
    const added = runGit(workspace, ['add', '-A'], { index: tmpIndex });
    if (added.status !== 0) return gitFailure('add -A', added);
    const tree = runGit(workspace, ['write-tree'], { index: tmpIndex });
    if (tree.status !== 0) return gitFailure('write-tree', tree);
    return { utc: utc(), head: head.status === 0 ? head.stdout.trim() : null, status_z: status.stdout, stash, tree: tree.stdout.trim() };
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }
}

/**
 * A declared boundary needs the workspace to be the root of a Git work tree, and a job directory inside the workspace to be Git-ignored (the executor's own
 * files would otherwise count as worker writes). Checked before the job directory is created (start) or an answer is frozen (resume).
 */
function checkBoundaryWorkspace(normalized, jobRoot) {
  if (!normalized.boundary) return;
  const workspace = normalized.workspace_real;
  const top = runGit(workspace, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) {
    throw new InputError(`write_boundary needs the workspace to be the root of a Git work tree; git rev-parse --show-toplevel exited ${top.status}: ${top.stderr.trim()}`);
  }
  if (fs.realpathSync(lineOf(top.stdout)) !== workspace) {
    throw new InputError(`write_boundary needs the workspace to be the root of a Git work tree; the work tree root is ${lineOf(top.stdout)}`);
  }
  let existing = jobRoot;
  const rest = [];
  while (!fs.existsSync(existing)) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const rel = path.relative(workspace, path.join(fs.realpathSync(existing), ...rest));
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return;
  if (rel === '') throw new InputError('with write_boundary the job directory cannot be the workspace itself');
  const ignored = runGit(workspace, ['check-ignore', '-q', '--', rel]);
  if (ignored.status === 1) {
    throw new InputError(`with write_boundary a job directory inside the workspace must be a Git-ignored path, or lie outside the workspace: ${rel} is not ignored`);
  }
  if (ignored.status !== 0) throw new InputError(`git check-ignore of the job directory ${rel} exited ${ignored.status}: ${ignored.stderr.trim()}`);
}

/** Whether a process of the child's process group still exists (a zombie counts too): a member alive after the leader's exit could still write. */
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/**
 * After the attempt: the changed paths between the baseline tree and the new one, matched against the boundary by whole path segments, and HEAD.
 * `diff-tree --no-renames` lists a move under its old and its new path, so moving a file away from an outside path is a violation. `boundary.json` is
 * always written (with `process_group_alive`, evidence only: a member still running could write after this read), `boundary.diff` on a violation; nothing
 * is reverted. Returns `boundary_violation`, `boundary_unverified` (the state could not be read) or null.
 */
function judgeBoundary(workspace, dir, declared, prefixes, before, processGroupAlive) {
  const ids = (s) => ({ head: s.head, tree: s.tree, stash: s.stash });
  const record = {
    write_boundary: declared, before: ids(before), after: null, changed_paths: null, outside_paths: null, head_moved: null, violation: null,
    process_group_alive: processGroupAlive,
  };
  const save = (result) => {
    writeNew(path.join(dir, 'boundary.json'), JSON.stringify(record, null, 2) + '\n');
    return result;
  };
  const after = gitSnapshot(workspace, path.join(dir, 'git-index.tmp'));
  if (after.error) {
    record.error = after.error;
    return save('boundary_unverified');
  }
  writeNew(path.join(dir, 'git.after.json'), JSON.stringify(after, null, 2) + '\n');
  record.after = ids(after);
  const names = runGit(workspace, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', before.tree, after.tree]);
  if (names.status !== 0) {
    record.error = gitFailure('diff-tree --name-only', names).error;
    return save('boundary_unverified');
  }
  record.changed_paths = names.stdout.split('\0').filter(Boolean);
  record.outside_paths = record.changed_paths.filter((p) => !prefixes.some((e) => p === e || p.startsWith(e + '/')));
  record.head_moved = before.head !== after.head;
  record.violation = record.outside_paths.length > 0 || record.head_moved;
  if (!record.violation) return save(null);
  const fd = fs.openSync(path.join(dir, 'boundary.diff'), 'wx', 0o600);
  let patch;
  try {
    patch = runGit(workspace, ['diff-tree', '-r', '-p', '--binary', '--no-renames', before.tree, after.tree], { stdout: fd });
  } finally {
    fs.closeSync(fd);
  }
  // the violation is already established from the names; a failed patch only leaves its evidence incomplete
  if (patch.status !== 0) record.diff_error = gitFailure('diff-tree -p', patch).error;
  return save('boundary_violation');
}

// ---------------------------------------------------------------------------------------------------------------- one native attempt
async function runAttempt(root, job, normalized, deps, signal) {
  const { request } = normalized;
  const agy = request.provider.kind === 'agy';
  const n = job.attempts.length + 1;
  const dir = path.join(paths(root).attempts, 'attempt-' + String(n).padStart(4, '0'));
  fs.mkdirSync(dir);
  const resuming = Boolean(job.native_session_id);
  const turn = job.pending_answer ?? null;
  const prompt = turn ? answerTurnText(turn.answer) : resuming ? resumeTurnText(normalized.prompt_text) : normalized.prompt_text;
  const values = {
    model: request.profile.model, effort: request.profile.effort, effort_json: request.profile.effort === null ? null : JSON.stringify(request.profile.effort),
    session_id: job.native_session_id, final_file: path.join(dir, 'final.txt'), max_turns: request.budget.max_turns, workspace: normalized.workspace_real, prompt,
  };
  const argv = [request.provider.executable, ...fill(resuming ? request.provider.resume_argv : request.provider.start_argv, values)];
  const row = { n, mode: resuming ? 'resume' : 'start', argv, cwd: normalized.workspace_real, state: 'starting', pid: null, exit_code: null, signal: null, native_active_ms: null, burst: job.bursts.length };
  job.attempts.push(row);
  job.state = 'working';
  const baseline = normalized.boundary ? gitSnapshot(row.cwd, path.join(dir, 'git-index.tmp')) : null;
  if (baseline?.error) {
    // without a baseline the boundary could never be judged: nothing is launched
    row.state = 'launch_failed';
    row.error = 'boundary_baseline_failed';
    writeNew(path.join(dir, 'exit.json'), JSON.stringify({ launch_error: 'boundary_baseline_failed', git: baseline.error, native_active_ms: null, ended_utc: utc() }, null, 2) + '\n');
    job.state = 'launch_failed';
    persist(root, job);
    return 'launch_failed';
  }
  if (baseline) writeNew(path.join(dir, 'git.before.json'), JSON.stringify(baseline, null, 2) + '\n');
  // persisted BEFORE the child exists: a crash in this window is `unknown_launch_window`, never a blind replay
  writeNew(path.join(dir, 'launch.json'), JSON.stringify({ argv, cwd: row.cwd, started_utc: utc(), prompt_sha256: sha256(prompt), resumed_from_session: job.native_session_id, answer_file: turn ? turn.file : null }, null, 2) + '\n');
  if (turn) row.answer_turn = turn.n;
  persist(root, job);

  const outFd = fs.openSync(path.join(dir, 'stdout.log'), 'wx', 0o600);
  const errFd = fs.openSync(path.join(dir, 'stderr.log'), 'wx', 0o600);
  const began = performance.now();
  let child;
  const outcome = await new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: row.cwd, stdio: ['pipe', outFd, errFd], shell: false, detached: true, env: process.env });
    } catch (error) {
      done({ launchError: error });
      return;
    }
    child.once('error', (error) => done({ launchError: error }));
    child.once('spawn', () => {
      row.pid = child.pid;
      row.state = 'working';
      writeNew(path.join(dir, 'process.json'), JSON.stringify({ pid: child.pid, start_ticks: startTicks(child.pid), spawned_utc: utc() }, null, 2) + '\n');
      persist(root, job);
      child.stdin.on('error', () => {});
      child.stdin.end(agy ? '' : prompt);
    });
    let interrupted = null;
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
    const stop = (why) => {
      interrupted = why;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 5000).unref();
    };
    const timer = setTimeout(() => stop('timeout'), request.budget.attempt_timeout_seconds * 1000);
    const onAbort = () => stop('canceled');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.once('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      done({ code, sig, interrupted });
    });
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  row.native_active_ms = round3(performance.now() - began);

  if (outcome.launchError) {
    row.state = 'launch_failed';
    row.error = outcome.launchError.code ?? 'launch_error';
    writeNew(path.join(dir, 'exit.json'), JSON.stringify({ launch_error: String(outcome.launchError.message), code: outcome.launchError.code ?? null, native_active_ms: row.native_active_ms, ended_utc: utc() }, null, 2) + '\n');
    job.state = 'launch_failed';
    persist(root, job);
    return 'launch_failed';
  }
  // the first exit is persisted before any interpretation
  row.exit_code = outcome.code;
  row.signal = outcome.sig;
  writeNew(path.join(dir, 'exit.json'), JSON.stringify({ exit_code: outcome.code, signal: outcome.sig, timed_out: outcome.interrupted === 'timeout', interrupted: outcome.interrupted, native_active_ms: row.native_active_ms, ended_utc: utc() }, null, 2) + '\n');
  row.state = 'exited';
  persist(root, job);

  const boundary = baseline ? judgeBoundary(row.cwd, dir, request.write_boundary, normalized.boundary, baseline, groupAlive(child.pid)) : null;
  const text = fs.readFileSync(path.join(dir, 'stdout.log'), 'utf8');
  const seen = agy
    ? observeAgy(text, fs.readFileSync(path.join(dir, 'stderr.log'), 'utf8'), outcome.code, job.native_session_id)
    : (request.provider.kind === 'codex' ? observeCodex : observeClaude)(text, outcome.code, job.native_session_id);
  const expectedModels = request.profile.expected_primary_models;
  const verdict = judgeModel(seen.primary, expectedModels);
  let result = seen.outcome;
  if (verdict === 'MISMATCH' && ['native_success', 'capacity', 'budget_exhausted'].includes(result)) result = 'identity_mismatch';
  if (outcome.interrupted) result = outcome.interrupted;
  else if (outcome.sig || outcome.code === null) result = 'process_signal';
  // a boundary result outranks every other one: a session that wrote outside, or whose after-state could not be read, is never retried, resumed from a
  // checkpoint or asked to continue
  if (boundary) result = boundary;
  // a returned run may end by asking a person; the final text is the worker's (Claude result / agy response / Codex -o file), never stderr or tool payloads
  let finalText = seen.final_text ?? null;
  if (request.provider.kind === 'codex' && fs.existsSync(values.final_file)) finalText = fs.readFileSync(values.final_file, 'utf8');
  const asked = result === 'native_success' ? parseQuestion(finalText) : null;
  if (asked?.invalid) result = 'invalid_question';
  else if (asked?.question) {
    result = 'input_required';
    job.pending_question = { ...asked.question, attempt: n, asked_utc: utc() };
  }
  // Claude and agy report denials; Codex events do not, so its count stays UNREPORTED (null), never a measured 0
  const denials = Array.isArray(seen.denials) ? seen.denials : [];
  if (Array.isArray(seen.denials)) job.denials = (job.denials ?? 0) + denials.length;
  else job.denials ??= null;
  if (result === 'native_success' && job.denials > 0) result = 'returned_with_denials';
  if (turn && result !== 'capacity') {
    // the answer reached a native turn that did not fail at capacity: it is consumed (a capacity retry resends it verbatim)
    delete job.pending_answer;
    job.turns[turn.n - 1].consumed_by_attempt = n;
  }
  if (seen.session) job.native_session_id = seen.session;
  for (const [list, found] of [[job.observed.models, seen.primary], [job.observed.child_models, seen.child_models]]) {
    for (const m of found) if (!list.includes(m.value)) list.push(m.value);
  }
  for (const m of seen.usage_models) if (!job.observed.usage_models.includes(m)) job.observed.usage_models.push(m);
  job.observed.model_check = mergeVerdict(job.observed.model_check, verdict, expectedModels);
  writeNew(path.join(dir, 'native.json'), JSON.stringify({
    provider: request.provider.kind, source_format: seen.format, native_outcome: seen.outcome, errors: seen.errors ?? [],
    permission_denials: Array.isArray(seen.denials) ? denials : 'UNREPORTED', question: asked ?? null, result_state: result,
    model_provenance: { requested_model: request.profile.model, expected_primary_models: expectedModels, primary_models: seen.primary, child_models: seen.child_models, usage_models: seen.usage_models, verdict, note: 'primary = authoritative main-session fields only; usage/child models are never promoted; the request is never copied into observed' },
    usage_raw: seen.usage ?? null,
    ...(agy ? seen.extra : {}),
  }, null, 2) + '\n');
  row.state = result;
  job.state = result === 'native_success' ? 'returned' : result;
  persist(root, job);
  return result;
}

/** A wait that an abort interrupts; the OBSERVED duration is returned (an aborted wait is not charged as the planned wait). */
async function waitCancelable(ms, deps, signal) {
  const began = performance.now();
  let aborted = Boolean(signal?.aborted);
  if (!aborted) {
    try {
      await deps.sleep(ms, signal);
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) aborted = true;
      else throw error;
    }
  }
  if (signal?.aborted) aborted = true;
  return { observed_ms: round3(performance.now() - began), aborted };
}

/** One bounded burst: exact capacity failures retry the SAME native session after backoff; everything else is a state, not a retry.
 *  Cancellation (AbortSignal / SIGINT / SIGTERM) is honoured before every attempt, throughout every wait and immediately before every spawn. */
async function execute(root, job, normalized, deps, signal) {
  const burst = { n: job.bursts.length + 1, started_utc: utc(), ended_utc: null, wall_ms: null, native_active_ms: null, backoff_observed_ms: 0, overhead_ms: null, backoffs: [], canceled_phase: null };
  const began = performance.now();
  job.bursts.push(burst);
  persist(root, job);
  try {
    return await executeBurst(root, job, normalized, deps, signal, burst);
  } finally {
    burst.wall_ms = round3(performance.now() - began);
    burst.native_active_ms = round3(job.attempts.filter((a) => a.burst === burst.n).reduce((sum, a) => sum + (a.native_active_ms ?? 0), 0));
    burst.overhead_ms = round3(Math.max(0, burst.wall_ms - burst.native_active_ms - burst.backoff_observed_ms));
    burst.ended_utc = utc();
    persist(root, job);
  }
}

async function executeBurst(root, job, normalized, deps, signal, burst) {
  const budget = normalized.request.budget;
  const deadline = deps.now() + budget.burst_seconds * 1000;
  // the capacity backoff applies to re-running a failed turn; an answer turn after a worker question is a new turn and does not wait
  const resumeOffset = job.native_session_id && job.state !== 'input_required' ? 1 : 0;
  const before = job.state;
  let ran = false;
  const cancel = () => {
    const phase = ran ? 'between_attempts' : 'before_launch';
    job.state = 'canceled';
    job.cancel = { utc: utc(), phase: burst.backoffs.at(-1)?.aborted ? 'backoff' : phase };
    burst.canceled_phase = job.cancel.phase;
    persist(root, job);
    return 1;
  };
  for (let slot = 0; slot <= budget.additional_capacity_attempts; slot += 1) {
    const wait = budget.backoff_seconds * (slot + resumeOffset);
    if (signal?.aborted) return cancel();
    if (deadline - deps.now() < (wait + budget.attempt_timeout_seconds) * 1000) break;
    if (wait) {
      job.next_delay_seconds = wait;
      persist(root, job);
      const waited = await waitCancelable(wait * 1000, deps, signal);
      burst.backoffs.push({ planned_ms: wait * 1000, observed_ms: waited.observed_ms, aborted: waited.aborted });
      burst.backoff_observed_ms = round3(burst.backoff_observed_ms + waited.observed_ms);
      delete job.next_delay_seconds;
      if (waited.aborted) return cancel();
    }
    if (signal?.aborted) return cancel();
    ran = true;
    const result = await runAttempt(root, job, normalized, deps, signal);
    if (result === 'native_success' || result === 'returned_with_denials') return 0;
    if (result === 'input_required') return 75;
    if (result === 'canceled') {
      job.cancel = { utc: utc(), phase: 'active_attempt' };
      burst.canceled_phase = 'active_attempt';
      persist(root, job);
      return 1;
    }
    if (result === 'budget_exhausted') return 75;
    if (result !== 'capacity') return 1;
    job.state = 'capacity_deferred';
    persist(root, job);
  }
  job.state = ran ? 'capacity_deferred' : before;
  persist(root, job);
  return 75;
}

// ---------------------------------------------------------------------------------------------------------------- public operations
const defaultDeps = () => ({ sleep: (ms, signal) => delay(ms, undefined, { signal }), now: () => performance.now() });

function finish(root, job, normalized, code) {
  const receipt = buildReceipt(root, job, normalized.request.request_identity);
  const written = receipt ? writeReceipt(root, job, receipt) : null;
  return {
    code, state: job.state, native_session_id: job.native_session_id, attempts: job.attempts.length, open: OPEN_STATES.has(job.state),
    permission_denials: job.denials ?? null, question: job.state === 'input_required' ? job.pending_question ?? null : null, receipt: written ? paths(root).receipt : null,
  };
}

/** Start a NEW job in a NEW directory (exclusive) and run one burst in the foreground. */
export async function startJob(jobDir, requestFile, deps = defaultDeps(), signal) {
  const requestText = fs.readFileSync(requestFile, 'utf8');
  const normalized = validateRequest(JSON.parse(requestText));
  const root = path.resolve(jobDir);
  const p = paths(root);
  checkBoundaryWorkspace(normalized, root);
  try {
    fs.mkdirSync(root);
  } catch (error) {
    if (error.code === 'EEXIST') return { code: 3, state: 'duplicate_job', reason: 'the job directory already exists (start never reuses or overwrites it)' };
    throw error;
  }
  fs.mkdirSync(p.attempts);
  const lock = acquireLock(p.lock);
  try {
    // the frozen inputs: the original request bytes and the prompt, never rewritten
    writeNew(p.request, requestText);
    writeNew(p.prompt, normalized.prompt_text);
    const job = {
      schema: 'task-executor-job/1', created_utc: utc(), updated_utc: utc(), state: 'ready', executor_id: normalized.request.executor_id,
      comparison_key: normalized.request.comparison_key, evidence_mode: normalized.request.evidence_mode,
      request_sha256: sha256(canonical(normalized.request)), prompt_sha256: normalized.prompt_sha256, workspace_real: normalized.workspace_real,
      requested: { model: normalized.request.profile.model, effort: normalized.request.profile.effort, expected_primary_models: normalized.request.profile.expected_primary_models, main_profile_id: normalized.request.profile.main_profile_id, sub_profile_id: normalized.request.profile.sub_profile_id, cli: normalized.request.profile.cli },
      observed: { models: [], usage_models: [], child_models: [], model_check: normalized.request.profile.expected_primary_models === null ? 'NO_EXPECTATION' : 'UNVERIFIED', effort: null }, native_session_id: null, attempts: [], bursts: [],
      denials: ['claude', 'agy'].includes(normalized.request.provider.kind) ? 0 : null, turns: [],
    };
    persist(root, job);
    const code = await execute(root, job, normalized, deps, signal);
    return finish(root, job, normalized, code);
  } finally {
    lock.release();
  }
}

function loadJob(root) {
  const p = paths(root);
  if (!fs.existsSync(p.job)) throw new InputError('not a job directory (no job.json)');
  return readJson(p.job);
}

/** The observed state of the last attempt: inflight / unknown windows are reported, never replayed. */
function liveState(root, job) {
  const last = job.attempts[job.attempts.length - 1];
  if (!last || last.state === 'exited' || !['starting', 'working'].includes(last.state)) return job.state;
  const dir = path.join(paths(root).attempts, 'attempt-' + String(last.n).padStart(4, '0'));
  if (fs.existsSync(path.join(dir, 'exit.json'))) return job.state;
  if (last.pid == null) return 'unknown_launch_window';
  let ticks = null;
  try { ticks = readJson(path.join(dir, 'process.json')).start_ticks; } catch { /* none */ }
  return processAlive(last.pid, ticks) ? 'inflight' : 'unknown_exit';
}

export function statusJob(jobDir) {
  const root = path.resolve(jobDir);
  const job = loadJob(root);
  const p = paths(root);
  let lock = null;
  if (fs.existsSync(p.lock)) {
    let holder = null;
    try { holder = readJson(p.lock); } catch { /* unreadable */ }
    lock = { present: true, pid: holder?.pid ?? null, alive: holder ? processAlive(holder.pid, holder.start_ticks) : null };
  }
  const state = lock?.alive ? 'locked_inflight' : liveState(root, job);
  return {
    state, recorded_state: job.state, open: OPEN_STATES.has(state), resumable: RESUMABLE.has(state) && Boolean(job.native_session_id) && !lock,
    resume_needs_answer: state === 'input_required' && !job.pending_answer, answer_recorded: Boolean(job.pending_answer),
    question: state === 'input_required' ? job.pending_question ?? null : null,
    permission_denials: job.denials ?? null, answered_turns: (job.turns ?? []).map((t) => ({ n: t.n, question_id: t.question_id, file: t.file, consumed_by_attempt: t.consumed_by_attempt ?? null })),
    native_session_id: job.native_session_id, requested: job.requested, observed: job.observed, evidence_mode: job.evidence_mode,
    attempts: job.attempts.map((a) => ({ n: a.n, mode: a.mode, state: a.state, pid: a.pid, exit_code: a.exit_code, signal: a.signal, burst: a.burst, native_active_ms: a.native_active_ms })),
    bursts: job.bursts,
    lock, receipt: fs.existsSync(p.receipt) ? p.receipt : null,
  };
}

/**
 * Resume the SAME job with the unchanged request: from a capacity/budget checkpoint (no answer), or from an `input_required` stop with the person's
 * verbatim answer (`answerFile`), which is frozen as `turns/NNNN/answer.json` before anything is spawned. Nothing is spawned unless every check passes.
 */
export async function resumeJob(jobDir, requestFile, deps = defaultDeps(), signal, answerFile = null) {
  const normalized = validateRequest(readJson(requestFile));
  const root = path.resolve(jobDir);
  const p = paths(root);
  const job = loadJob(root);
  const lock = acquireLock(p.lock);
  if (!lock.ok) return { code: 3, state: lock.alive ? 'locked_inflight' : 'stale_lock', reason: 'another invocation holds or left the lock; it is never deleted automatically', lock: lock.holder };
  try {
    const changed = [];
    if (sha256(canonical(normalized.request)) !== job.request_sha256) changed.push('request');
    if (normalized.prompt_sha256 !== job.prompt_sha256) changed.push('prompt');
    if (normalized.workspace_real !== job.workspace_real) changed.push('workspace');
    if (canonical(normalized.request) !== canonical(validateRequest(readJson(p.request)).request)) changed.push('frozen_request');
    if (changed.length) return { code: 2, state: 'changed_input', changed, reason: 'resume requires the identical frozen request, prompt, workspace, profile and permission templates' };
    checkBoundaryWorkspace(normalized, root);
    if (fs.existsSync(p.receipt)) return { code: 3, state: job.state, reason: 'the job has a terminal receipt; it is not overwritten or replayed', receipt: p.receipt };
    const live = liveState(root, job);
    if (['unknown_launch_window', 'inflight', 'unknown_exit'].includes(live)) {
      return { code: 4, state: live, reason: 'the last attempt has no recorded exit; nothing is spawned (an external effect may exist or still be running)' };
    }
    if (!RESUMABLE.has(job.state) || !job.native_session_id) {
      return { code: 3, state: job.state, reason: 'only a capacity/budget/input_required checkpoint with an observed native session can be resumed' };
    }
    job.turns ??= [];
    if (job.state === 'input_required' && !job.pending_answer) {
      if (!answerFile) return { code: 2, state: 'answer_required', question: job.pending_question, reason: 'the worker stopped to ask a person: resume needs --answer with the verbatim answer to this question' };
      let raw;
      try { raw = readJson(answerFile); } catch { throw new InputError('the answer file is not readable JSON'); }
      const answer = validateAnswer(raw, job.pending_question);
      // refused before it is frozen, so the job stays input_required and a shorter answer can still be sent
      boundArgvPrompt(normalized.request.provider.kind, answerTurnText(answer), 'the answer turn (reminder, question and answer)');
      const n = job.turns.length + 1;
      const dir = path.join(root, 'turns', String(n).padStart(4, '0'));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'answer.json');
      if (fs.existsSync(file)) {
        // a crash between freezing and recording left this file: the same answer is adopted, a different one is refused (never overwritten)
        let frozen;
        try { frozen = readJson(file); } catch {
          throw new InputError(`the frozen answer ${file} is unreadable; it is never overwritten (close the job with receipt --close-open and start a new job)`);
        }
        if (canonical(frozen) !== canonical(answer)) {
          throw new InputError(`a different answer is already frozen at ${file}; resend that same answer file, or close the job with receipt --close-open and start a new job`);
        }
      } else {
        // atomic and exclusive: write a temporary file, then hard-link it into place (fails if the target appeared meanwhile)
        const pending = `${file}.${process.pid}.writing`;
        fs.writeFileSync(pending, JSON.stringify(answer, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        try { fs.linkSync(pending, file); } finally { fs.rmSync(pending, { force: true }); }
      }
      job.turns.push({ n, question_id: answer.question_id, file, recorded_utc: utc() });
      job.pending_answer = { n, file, answer };
      delete job.pending_question;
      persist(root, job);
    } else if (answerFile) {
      const reason = job.pending_answer
        ? `an answer is already recorded (turn ${job.pending_answer.n}): resume without --answer to deliver it`
        : 'an answer is accepted only for a pending worker question (input_required)';
      return { code: 2, state: job.pending_answer ? 'answer_recorded' : job.state, reason };
    }
    const code = await execute(root, job, normalized, deps, signal);
    return finish(root, job, normalized, code);
  } finally {
    lock.release();
  }
}

/** Write the receipt of a terminal job, or (explicit caller decision) close an open/unknown job with NOT_RUN/FAIL; an existing receipt is never overwritten. */
export function receiptJob(jobDir, close = null) {
  const root = path.resolve(jobDir);
  const job = loadJob(root);
  const identity = validateRequest(readJson(paths(root).request)).request.request_identity;
  const live = liveState(root, job);
  if (live !== job.state) job.state = live;
  let receipt = buildReceipt(root, job, identity);
  if (!receipt) {
    if (!close) return { code: 3, state: job.state, open: true, receipt: null, reason: 'the job is open or unknown: no receipt (pass --close-open NOT_RUN|FAIL with --note to close it by explicit decision)' };
    if (!['NOT_RUN', 'FAIL'].includes(close.status) || !nonEmpty(close.note)) throw new InputError('--close-open takes NOT_RUN or FAIL and a non-empty --note');
    receipt = receiptBody(root, job, identity, close.status, `closed by explicit caller decision: ${close.note}; state=${job.state}`);
  }
  const written = writeReceipt(root, job, receipt);
  return { code: 0, state: job.state, receipt: paths(root).receipt, written: written.written, status: written.receipt.status };
}

// ---------------------------------------------------------------------------------------------------------------- CLI
const USAGE = `usage:
  task_executor.mjs run <new-job-dir> --request FILE
  task_executor.mjs status <job-dir>
  task_executor.mjs resume <job-dir> --request FILE [--answer ANSWER.json]
  task_executor.mjs receipt <job-dir> [--close-open NOT_RUN|FAIL --note TEXT]
exit: 0 native returned (check permission_denials) | 75 open checkpoint (capacity, budget, or input_required: a worker question to relay) | 1 terminal failure | 2 invalid/changed input or answer required | 3 refused (duplicate, lock, terminal) | 4 unknown/inflight (no replay)`;

function option(args, name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

export async function main(argv) {
  const [command, jobDir, ...rest] = argv;
  const out = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  try {
    if (!command || !jobDir) throw new InputError(USAGE);
    const controller = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => controller.abort());
    let result;
    if (command === 'run' || command === 'resume') {
      const request = option(rest, '--request');
      if (!request) throw new InputError('--request FILE is required');
      if (command === 'run' && rest.includes('--answer')) throw new InputError('--answer belongs to resume (a new job has no pending question)');
      result = command === 'run'
        ? await startJob(jobDir, request, undefined, controller.signal)
        : await resumeJob(jobDir, request, undefined, controller.signal, option(rest, '--answer') ?? null);
    } else if (command === 'status') {
      result = { code: 0, ...statusJob(jobDir) };
    } else if (command === 'receipt') {
      const status = option(rest, '--close-open');
      result = receiptJob(jobDir, status ? { status, note: option(rest, '--note') } : null);
    } else {
      throw new InputError(USAGE);
    }
    const { code, ...body } = result;
    out(body);
    return code;
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: error.message, input_error: error instanceof InputError }) + '\n');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
