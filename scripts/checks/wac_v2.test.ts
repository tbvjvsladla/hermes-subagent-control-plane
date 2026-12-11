/**
 * @fileoverview Offline unit and fake-child E2E tests for worker-agent-control v2.0.0 TypeScript engine.
 */

import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { isRecord } from '../src/adapters/common.ts';
import { getAdapter, listAdapters } from '../src/adapters/registry.ts';
import { runDiscovery } from '../src/core/discover.ts';
import { receiptJob, resumeJob, runJob, statusJob } from '../src/core/executor.ts';
import { verifyBoundaryWorkspace } from '../src/core/git_boundary.ts';
import { allocateBudget, PROVIDER_BUDGET_FLOORS, scaleBudgetForReinvocation } from '../src/core/grades.ts';
import { evaluateContinuationGuidance } from '../src/core/guardrail.ts';
import { decodeSshLookupReply, SshLookupReplyError } from '../src/core/ssh_lookup.ts';
import type { ExecutorRequest } from '../src/core/types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(HERE, '..');
const SKILL_ROOT = path.resolve(SCRIPTS_DIR, '..');
const CLI_TS = path.join(SCRIPTS_DIR, 'cli.ts');

const SSH_LOOKUP_IDENTITY = { worker_id: 'fixture-worker', job_id: 'fixture-job' };
const SSH_LOOKUP_HEADER = { schema: 'worker-ssh-lookup/1', ...SSH_LOOKUP_IDENTITY };

function decodeLookupFixture(stdout: string) {
  return decodeSshLookupReply(stdout, SSH_LOOKUP_IDENTITY.worker_id, SSH_LOOKUP_IDENTITY.job_id);
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGitRepo(dir: string): string {
  fs.mkdirSync(path.join(dir, 'allowed'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'protected'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Fake Worker\nRule 1: edit allowed/.\nRule 2: keep protected/.\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'allowed/note.txt'), 'init\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'protected/keep.txt'), 'keep\n', 'utf8');
  const git = (args: string[]): void => {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'test-bot']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return fs.realpathSync(dir);
}

function writeExecutableScript(filePath: string, body: string): string {
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return filePath;
}

function readFixtureJson(filePath: string): Record<string, unknown> {
  const data: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.ok(isRecord(data));
  return data;
}

function postAttemptGitFailureEnv(dir: string, failure: 'nonzero' | 'timeout'): NodeJS.ProcessEnv {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(dir);
  const marker = path.join(dir, 'worker-ended');
  writeExecutableScript(path.join(dir, 'git'), `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const args = process.argv.slice(2);
    if (args[3] === 'status' && fs.existsSync(${JSON.stringify(marker)})) {
      ${failure === 'timeout'
        ? "require('node:timers/promises').setTimeout(60_000);"
        : "console.error('fixture post-attempt status failure'); process.exitCode = 42;"}
    } else {
      const git = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
      if (git.error) throw git.error;
      process.exitCode = git.status ?? 1;
    }
  `);
  return { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}`, WAC_TEST_POST_ATTEMPT_MARKER: marker };
}

function runFailingBoundaryCli(jobDir: string, request: string, env: NodeJS.ProcessEnv, answer?: string): void {
  const args = answer === undefined
    ? ['run', jobDir, '--request', request]
    : ['resume', jobDir, '--request', request, '--answer', answer];
  const result = spawnSync(process.execPath, [CLI_TS, ...args], {
    encoding: 'utf8',
    env,
    timeout: 75_000,
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
}

async function assertBoundaryBlocked(jobDir: string, request: string, state: string, attempts: number): Promise<Record<string, unknown>> {
  const status = statusJob(jobDir).body;
  assert.equal(status['state'], state);
  assert.equal(status['pending_question'], null);
  assert.equal(status['answer_recorded'], false);
  const guidance = status['continuation_guidance'];
  assert.ok(isRecord(guidance));
  assert.equal(guidance['needsReinvocation'], false);
  assert.equal(guidance['reason'], 'terminal_failure');
  const receipt = readFixtureJson(path.join(jobDir, 'receipt.json'));
  assert.equal(receipt['status'], 'FAIL');
  assert.equal(receipt['state'], state);
  const resume = await resumeJob(jobDir, request, null, null);
  assert.equal(resume.code, 3);
  assert.equal(resume.body['state'], state);
  assert.equal(statusJob(jobDir).body['attempts'], attempts);
  return receipt;
}

test('T1: adapter registry exposes all 3 harnesses with honest capabilities', () => {
  const adapters = listAdapters();
  assert.deepEqual(adapters.map((a) => a.kind), ['claude', 'codex', 'agy']);
  assert.equal(getAdapter('claude').capabilities.turnBudget, true);
  assert.equal(getAdapter('claude').capabilities.capacityAutoRetry, false);
  assert.equal(getAdapter('codex').capabilities.capacityAutoRetry, true);
  assert.equal(getAdapter('codex').capabilities.reportsPermissionDenials, false);
  assert.equal(getAdapter('agy').capabilities.nativeTimeoutFlag, true);
  assert.equal(getAdapter('agy').capabilities.promptTransport, 'argv');
  assert.equal(getAdapter('agy').capabilities.capacityAutoRetry, false);
});

test('T2: grade budget table enforces provider floors, unsupported knobs, and scale-up never shrinks', () => {
  const claudeL0 = allocateBudget('claude', 'L0', { max_turns: 2 });
  assert.equal(claudeL0.maxTurns, PROVIDER_BUDGET_FLOORS.claudeMinTurns);
  assert.equal(claudeL0.printTimeoutSeconds, null);
  assert.ok(claudeL0.unsupportedKnobs.includes('print_timeout_seconds'));

  const agyL0 = allocateBudget('agy', 'L0', { print_timeout_seconds: 12 });
  assert.equal(agyL0.printTimeoutSeconds, PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds);
  assert.ok(agyL0.attemptTimeoutSeconds >= agyL0.printTimeoutSeconds + 60);
  assert.ok(agyL0.unsupportedKnobs.includes('max_turns'));

  const codexL1 = allocateBudget('codex', 'L1', { attempt_timeout_seconds: 30 });
  assert.equal(codexL1.attemptTimeoutSeconds, PROVIDER_BUDGET_FLOORS.codexMinAttemptTimeoutSeconds);
  assert.equal(codexL1.maxTurns, null);

  const scaledAgy = scaleBudgetForReinvocation('agy', {
    maxTurns: null,
    printTimeoutSeconds: 12,
    attemptTimeoutSeconds: 30,
    backoffSeconds: 5,
    burstSeconds: 100,
  });
  assert.ok((scaledAgy.print_timeout_seconds ?? 0) >= 60);
  assert.ok((scaledAgy.attempt_timeout_seconds ?? 0) >= (scaledAgy.print_timeout_seconds ?? 0) + 60);
});

test('T3: soft guardrail never blocks and emits advisory + scaled budget recommendation', () => {
  const normal = evaluateContinuationGuidance({
    provider: 'agy',
    state: 'budget_exhausted',
    resumeCount: 1,
    softGuardrailLimit: 5,
    currentBudget: { maxTurns: null, printTimeoutSeconds: 90, attemptTimeoutSeconds: 150, backoffSeconds: 5, burstSeconds: 300 },
  });
  assert.equal(normal.needsReinvocation, true);
  assert.equal(normal.guardrailTriggered, false);
  assert.equal(normal.recommendedBudget?.print_timeout_seconds, 135);

  const triggered = evaluateContinuationGuidance({
    provider: 'claude',
    state: 'budget_exhausted',
    resumeCount: 6,
    softGuardrailLimit: 5,
    currentBudget: { maxTurns: 16, printTimeoutSeconds: null, attemptTimeoutSeconds: 300, backoffSeconds: 5, burstSeconds: 600 },
  });
  assert.equal(triggered.needsReinvocation, true);
  assert.equal(triggered.guardrailTriggered, true);
  assert.ok(triggered.advisory.includes('무한 호출 방지 가드레일'));
  assert.equal(triggered.recommendedBudget?.max_turns, 24);
});

test('T4: discovery supports optional --task-summary grade handshake for agy and keeps 6-field mode', async () => {
  const tmp = makeTempDir('wac-v2-disc-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const cfgPath = path.join(tmp, 'cfg.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workspace: null,
        default_provider: 'agy',
        context_files: ['AGENTS.md'],
        discovery_timeout_seconds: 60,
      }),
      'utf8',
    );
    const convId = '11111111-1111-4111-8111-111111111111';
    const fakeAgy = writeExecutableScript(
      path.join(tmp, 'fake-agy'),
      `
      const args = process.argv.slice(2);
      if (args[0] === 'models') {
        console.log('gemini-4-neon-low  Gemini 4 Neon (Low)');
        process.exit(0);
      }
      const prompt = args[args.indexOf('-p') + 1] || '';
      const hasScoping = prompt.includes('grade_recommended');
      const identity = {
        workspace_root: ${JSON.stringify(ws)},
        provider: 'agy',
        branch: 'main',
        context_files_read: ['AGENTS.md'],
        project_purpose: 'Fake worker repo',
        key_rules: ['Edit allowed/ only', 'Keep protected/ intact'],
      };
      if (hasScoping) {
        identity.grade_recommended = 'L1';
        identity.planned_steps = ['Read allowed/note.txt', 'Apply edit', 'Verify diff'];
        identity.needs_hitl = false;
        identity.rationale = 'Single file update under allowed/.';
      }
      console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)}, init: { model: 'gemini-4-neon-low' } }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', structured_output: identity } }));
      `,
    );

    const withScoping = await runDiscovery({
      skillRoot: SKILL_ROOT,
      configPath: cfgPath,
      worker: null,
      provider: 'agy',
      workspace: ws,
      outputDir: path.join(tmp, 'out-scoping'),
      timeoutSeconds: 30,
      codexPermissions: 'read-only',
      model: 'gemini-4-neon-low',
      effort: 'low',
      taskSummary: 'Update one file under allowed/',
      binaryOverride: fakeAgy,
    });
    assert.equal(withScoping.ok, true);
    assert.equal(withScoping.receipt['grade_recommended'], 'L1');
    const recBudget = withScoping.receipt['recommended_budget'] as Record<string, unknown>;
    assert.equal(recBudget['printTimeoutSeconds'], 150);

    const plain = await runDiscovery({
      skillRoot: SKILL_ROOT,
      configPath: cfgPath,
      worker: null,
      provider: 'agy',
      workspace: ws,
      outputDir: path.join(tmp, 'out-plain'),
      timeoutSeconds: 30,
      codexPermissions: 'read-only',
      model: 'gemini-4-neon-low',
      effort: 'low',
      taskSummary: null,
      binaryOverride: fakeAgy,
    });
    assert.equal(plain.ok, true);
    assert.equal('grade_recommended' in plain.receipt, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T5 & T6: agy print_timeout -> resume --budget-override succeeds, and soft_resume_limit never blocks (6+ resumes allowed)', async () => {
  const tmp = makeTempDir('wac-v2-override-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const convId = '22222222-2222-4222-8222-222222222222';
    const settingsFile = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { deny: ['mcp(*)'] } }), 'utf8');
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Do bounded work', 'utf8');

    // Fake agy returns print_timeout whenever --print-timeout is < 60s, else writes allowed/note.txt and succeeds.
    const fakeAgy = writeExecutableScript(
      path.join(tmp, 'fake-agy'),
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const tIdx = args.indexOf('--print-timeout');
      const rawTimeout = tIdx >= 0 ? args[tIdx + 1] : '90s';
      const sec = Number(rawTimeout.replace(/s$/, ''));
      console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)}, init: { model: 'gemini-4-neon-low' } }));
      if (sec < 60) {
        console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(convId)}, status: 'ERROR', finished_reason: 'print_timeout', error: 'deadline' } }));
        process.exit(3);
      }
      fs.writeFileSync('allowed/note.txt', 'overridden-ok\\n');
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: 'DONE_AFTER_OVERRIDE' } }));
      `,
    );

    const reqFile = path.join(tmp, 'req.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'agy-override-test' },
        comparison_key: 'agy-override',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'agy',
          executable: fakeAgy,
          start_argv: ['-p', '{prompt}', '--model', '{model}', '--effort', '{effort}', '--output-format', 'stream-json', '--settings', settingsFile, '--print-timeout', '12s'],
          resume_argv: ['-p', '{prompt}', '--conversation', '{session_id}', '--model', '{model}', '--effort', '{effort}', '--output-format', 'stream-json', '--settings', settingsFile, '--print-timeout', '12s'],
        },
        profile: {
          main_profile_id: 'p1',
          sub_profile_id: 'p1',
          cli: 'agy',
          model: 'gemini-4-neon-low',
          effort: 'low',
          expected_primary_models: ['gemini-4-neon-low'],
        },
        budget: {
          attempt_timeout_seconds: 30,
          additional_capacity_attempts: 0,
          backoff_seconds: 1,
          burst_seconds: 120,
          soft_resume_limit: 2,
        },
        write_boundary: ['allowed'],
      }),
      'utf8',
    );

    const jobDir = path.join(tmp, 'job');
    // Initial start with explicit 12s (NOT rejected by >=60s recommendation floor).
    const r1 = await runJob(jobDir, reqFile);
    assert.equal(r1.code, 75);
    assert.equal(r1.body['state'], 'budget_exhausted');
    const g1 = r1.body['continuation_guidance'] as Record<string, unknown>;
    assert.equal(g1['needsReinvocation'], true);
    assert.equal(g1['guardrailTriggered'], false);
    assert.ok(((g1['recommendedBudget'] as Record<string, number>)['print_timeout_seconds']) >= 60);

    // Resume 1 & 2 & 3 still at 20s -> hits soft_resume_limit=2, NEVER rejected, emits guardrailTriggered=true!
    const r2 = await resumeJob(jobDir, reqFile, null, JSON.stringify({ print_timeout_seconds: 20, reason: 'try 20s' }));
    assert.equal(r2.code, 75);
    assert.equal((r2.body['continuation_guidance'] as Record<string, unknown>)['guardrailTriggered'], false);

    const r3 = await resumeJob(jobDir, reqFile, null, JSON.stringify({ print_timeout_seconds: 25, reason: 'try 25s' }));
    assert.equal(r3.code, 75);
    assert.equal((r3.body['continuation_guidance'] as Record<string, unknown>)['guardrailTriggered'], true);

    // Resume 3rd time (exceeding soft_resume_limit=2) -> STILL ALLOWED, now scale to 90s -> PASS!
    const r4 = await resumeJob(
      jobDir,
      reqFile,
      null,
      JSON.stringify({ print_timeout_seconds: 90, attempt_timeout_seconds: 150, burst_seconds: 300, reason: 'scale to 90s' }),
    );
    assert.equal(r4.code, 0);
    assert.equal(r4.body['state'], 'returned');
    assert.equal((r4.body['continuation_guidance'] as Record<string, unknown>)['guardrailTriggered'], true);
    assert.equal(fs.readFileSync(path.join(ws, 'allowed/note.txt'), 'utf8'), 'overridden-ok\n');

    const jobData = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8')) as Record<string, unknown>;
    assert.equal((jobData['budget_adjustments'] as unknown[]).length, 3);
    assert.equal(jobData['native_session_id'], convId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T7: timeout with observed session becomes resumable timeout_checkpoint and succeeds after override', async () => {
  const tmp = makeTempDir('wac-v2-timeout-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const tid = '33333333-3333-4333-8333-333333333333';
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Run codex task', 'utf8');

    const fakeCodex = writeExecutableScript(
      path.join(tmp, 'fake-codex'),
      `
      const args = process.argv.slice(2);
      const isResume = args[1] === 'resume';
      console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(tid)}, model: 'gpt-6.2-sol' }));
      if (!isResume) {
        setTimeout(() => {}, 10000);
      } else {
        console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'RESUMED_OK' } }));
        console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 } }));
      }
      `,
    );

    const reqFile = path.join(tmp, 'req.json');
    fs.writeFileSync(
      reqFile,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'codex-timeout' },
        comparison_key: 'codex-timeout',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: { kind: 'codex', executable: fakeCodex },
        profile: { main_profile_id: 'c1', sub_profile_id: 'c1', cli: 'codex', model: 'gpt-6.2-sol', effort: 'low', expected_primary_models: ['gpt-6.2-sol'] },
        budget: { attempt_timeout_seconds: 1, additional_capacity_attempts: 0, backoff_seconds: 0, burst_seconds: 5 },
      }),
      'utf8',
    );

    const jobDir = path.join(tmp, 'job');
    const r1 = await runJob(jobDir, reqFile);
    assert.equal(r1.code, 75);
    assert.equal(r1.body['state'], 'timeout_checkpoint');
    assert.equal(r1.body['native_session_id'], tid);

    const r2 = await resumeJob(jobDir, reqFile, null, JSON.stringify({ attempt_timeout_seconds: 10, burst_seconds: 30 }));
    assert.equal(r2.code, 0);
    assert.equal(r2.body['state'], 'returned');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T8: Codex retries exact capacity within the write boundary; Claude never auto-retries capacity-like errors', async () => {
  const tmp = makeTempDir('wac-v2-cap-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const tid = '44444444-4444-4444-8444-444444444444';
    const capacityMessage = 'Selected model is at capacity. Please try a different model.';
    const workerQuestion = { worker_status: 'input-required', question: { id: 'q1', prompt: 'Continue?', blocking: true } };
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Capacity test', 'utf8');

    const writeCodex = (name: string, askFirst: boolean): string => writeExecutableScript(
      path.join(tmp, name),
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const isResume = args[1] === 'resume';
      const askFirst = ${askFirst};
      console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(tid)}, model: 'gpt-6.2-sol' }));
      if (askFirst ? isResume : !isResume) {
        console.log(JSON.stringify({ type: 'turn.failed', error: { message: ${JSON.stringify(capacityMessage)} } }));
        if (askFirst) fs.writeFileSync('protected/keep.txt', 'after capacity');
        const marker = process.env.WAC_TEST_POST_ATTEMPT_MARKER;
        if (marker !== undefined) fs.writeFileSync(marker, 'ended');
        if (process.env.WAC_TEST_INVALID_FINAL_FILE === '1') fs.mkdirSync(args[args.indexOf('-o') + 1]);
        process.exit(1);
      }
      const text = askFirst ? ${JSON.stringify(JSON.stringify(workerQuestion))} : 'RECOVERED';
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } }));
      console.log(JSON.stringify({ type: 'turn.completed' }));
      `,
    );
    const fakeCodex = writeCodex('fake-codex', false);
    const reqCodex = path.join(tmp, 'req-codex.json');
    const codexRequest: ExecutorRequest = {
      schema: 'task-executor-request/2',
      request_identity: { attempt_id: 'cap-codex' },
      comparison_key: 'cap-codex',
      executor_id: 'native-executor',
      evidence_mode: 'fixture',
      workspace: ws,
      prompt_file: promptFile,
      provider: { kind: 'codex', executable: fakeCodex },
      profile: { main_profile_id: 'c', sub_profile_id: 'c', cli: 'codex', model: 'gpt-6.2-sol', effort: 'low', expected_primary_models: null },
      budget: { attempt_timeout_seconds: 10, additional_capacity_attempts: 1, backoff_seconds: 0, burst_seconds: 30 },
      write_boundary: ['allowed'],
    };
    fs.writeFileSync(reqCodex, JSON.stringify(codexRequest), 'utf8');
    const rCodex = await runJob(path.join(tmp, 'job-codex'), reqCodex);
    assert.equal(rCodex.code, 0);
    const stCodex = statusJob(path.join(tmp, 'job-codex'));
    assert.equal(stCodex.body['attempts'], 2);

    const blockedJob = path.join(tmp, 'job-codex-boundary');
    const gitEnv = postAttemptGitFailureEnv(path.join(tmp, 'git-failure'), 'nonzero');
    runFailingBoundaryCli(blockedJob, reqCodex, gitEnv);
    const blockedReceipt = await assertBoundaryBlocked(blockedJob, reqCodex, 'boundary_unverified', 1);
    assert.equal(blockedReceipt['native_session_id'], tid);
    assert.equal(blockedReceipt['permission_denials_total'], null);
    const native = readFixtureJson(path.join(blockedJob, 'attempts', 'attempt-0001', 'native.json'));
    assert.equal(native['outcome'], 'capacity');
    assert.equal(native['classified_state'], 'boundary_unverified');
    assert.deepEqual(native['primary_models'], ['gpt-6.2-sol']);
    assert.equal(native['permission_denials'], null);

    const unreadableJob = path.join(tmp, 'job-codex-unreadable-final');
    const unreadableEnv = postAttemptGitFailureEnv(path.join(tmp, 'git-failure-unreadable-final'), 'nonzero');
    runFailingBoundaryCli(unreadableJob, reqCodex, { ...unreadableEnv, WAC_TEST_INVALID_FINAL_FILE: '1' });
    const unreadableReceipt = await assertBoundaryBlocked(unreadableJob, reqCodex, 'boundary_unverified', 1);
    assert.equal(unreadableReceipt['native_session_id'], tid);
    const unreadableObserved = unreadableReceipt['observed'];
    assert.ok(isRecord(unreadableObserved));
    assert.deepEqual(unreadableObserved['models'], ['gpt-6.2-sol']);
    const unreadableNative = readFixtureJson(path.join(unreadableJob, 'attempts', 'attempt-0001', 'native.json'));
    assert.equal(unreadableNative['classified_state'], 'boundary_unverified');
    assert.equal(unreadableNative['outcome'], 'capacity');
    assert.equal(unreadableNative['session_id'], tid);
    assert.deepEqual(unreadableNative['primary_models'], ['gpt-6.2-sol']);
    const errors = unreadableNative['errors'];
    assert.ok(Array.isArray(errors) && typeof errors[1] === 'string');
    assert.equal(errors[0], capacityMessage);
    assert.match(errors[1], /EISDIR.*final\.txt/);

    const questionReq = path.join(tmp, 'req-codex-question.json');
    const questionWorker = writeCodex('question-codex', true);
    fs.writeFileSync(questionReq, JSON.stringify({ ...codexRequest, provider: { kind: 'codex', executable: questionWorker } }), 'utf8');
    const questionJob = path.join(tmp, 'job-codex-question');
    const questionResult = await runJob(questionJob, questionReq);
    assert.equal(questionResult.code, 75);
    assert.equal(questionResult.body['state'], 'input_required');
    const answerPath = path.join(tmp, 'answer-codex.json');
    const answer = {
      question_id: workerQuestion.question.id,
      question: workerQuestion.question.prompt,
      answer: 'Continue',
      answered_utc: '2026-12-02T07:00:00Z',
      source: 'user',
    };
    fs.writeFileSync(answerPath, JSON.stringify(answer), 'utf8');
    const resumeResult = await resumeJob(questionJob, questionReq, answerPath, null);
    assert.equal(resumeResult.code, 1);
    const answerReceipt = await assertBoundaryBlocked(questionJob, questionReq, 'boundary_violation', 2);
    assert.equal(answerReceipt['answers_recorded'], 1);
    assert.equal(answerReceipt['answers_delivered'], 0);
    assert.deepEqual(readFixtureJson(path.join(questionJob, 'turns', '0001', 'answer.json')), answer);
    const answerAttempts = readFixtureJson(path.join(questionJob, 'job.json'))['attempts'];
    assert.ok(Array.isArray(answerAttempts) && isRecord(answerAttempts[1]));
    assert.equal(answerAttempts[1]['answer_turn'], 1);
    const answerNative = readFixtureJson(path.join(questionJob, 'attempts', 'attempt-0002', 'native.json'));
    assert.equal(answerNative['outcome'], 'capacity');
    assert.equal(answerNative['classified_state'], 'boundary_violation');

    // Claude reporting a capacity-like string must fail immediately (1 attempt, never retried).
    const fakeClaude = writeExecutableScript(
      path.join(tmp, 'fake-claude'),
      `
      console.log(JSON.stringify({ type: 'result', session_id: '55555555-5555-4555-8555-555555555555', subtype: 'error', is_error: true, errors: ['Selected model is at capacity. Please try a different model.'] }));
      process.exit(1);
      `,
    );
    const reqClaude = path.join(tmp, 'req-claude.json');
    fs.writeFileSync(
      reqClaude,
      JSON.stringify({
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'cap-claude' },
        comparison_key: 'cap-claude',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: fakeClaude,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: { main_profile_id: 'cl', sub_profile_id: 'cl', cli: 'claude', model: null, effort: null, expected_primary_models: null },
        budget: { attempt_timeout_seconds: 10, additional_capacity_attempts: 2, backoff_seconds: 0, burst_seconds: 30, max_turns: 6 },
      }),
      'utf8',
    );
    const rClaude = await runJob(path.join(tmp, 'job-claude'), reqClaude);
    assert.equal(rClaude.code, 1);
    assert.equal(statusJob(path.join(tmp, 'job-claude')).body['attempts'], 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T9: resumed answers are recorded even when the worker violates the write boundary', async () => {
  const tmp = makeTempDir('wac-v2-qb-');
  try {
    const ws = makeGitRepo(path.join(tmp, 'ws'));
    const sid = '66666666-6666-4666-8666-666666666666';
    const model = 'fixture-sonnet';
    const denial = { tool_name: 'Write', tool_input: { file_path: 'denied.txt' }, message: 'fixture policy denied write' };
    const promptFile = path.join(tmp, 'prompt.txt');
    fs.writeFileSync(promptFile, 'Ask then write', 'utf8');

    const writeClaude = (name: string, violate: boolean): string => writeExecutableScript(
      path.join(tmp, name),
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const isResume = args.includes('--resume');
      const stdin = fs.readFileSync(0, 'utf8');
      if (!isResume) {
        console.log(JSON.stringify({ type: 'result', session_id: ${JSON.stringify(sid)}, subtype: 'success', is_error: false, result: '{"worker_status": "input-required", "question": {"id": "q1", "prompt": "Pick A or B", "blocking": true}}' }));
      } else {
        fs.writeFileSync(${JSON.stringify(violate ? 'protected/keep.txt' : 'allowed/note.txt')}, stdin.includes('Pick B') ? 'B\\n' : 'OTHER\\n');
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(sid)}, model: ${JSON.stringify(model)} }));
        console.log(JSON.stringify({ type: 'result', session_id: ${JSON.stringify(sid)}, subtype: 'success', is_error: false, permission_denials: ${JSON.stringify(violate ? [denial] : [])}, result: ${JSON.stringify(violate ? 'BOUNDARY_REPLY_AFTER_ANSWER\n{"worker_status":"input-required","question":{"id":"q2","prompt":"Ask again?","blocking":true}}' : 'DONE')} }));
      }
      `,
    );
    const fakeClaude = writeClaude('fake-claude', false);

    const reqFile = path.join(tmp, 'req.json');
    const request: ExecutorRequest = {
      schema: 'task-executor-request/2',
      request_identity: { attempt_id: 'q-test' },
      comparison_key: 'q-test',
      executor_id: 'native-executor',
      evidence_mode: 'fixture',
      workspace: ws,
      prompt_file: promptFile,
      provider: {
        kind: 'claude',
        executable: fakeClaude,
        start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
      },
      profile: { main_profile_id: 'cl', sub_profile_id: 'cl', cli: 'claude', model: null, effort: null, expected_primary_models: null },
      budget: { attempt_timeout_seconds: 10, additional_capacity_attempts: 0, backoff_seconds: 1, burst_seconds: 30, max_turns: 6 },
      write_boundary: ['allowed'],
    };
    fs.writeFileSync(reqFile, JSON.stringify(request), 'utf8');

    const jobDir = path.join(tmp, 'job-q');
    const r1 = await runJob(jobDir, reqFile);
    assert.equal(r1.code, 75);
    assert.equal(r1.body['state'], 'input_required');

    const ansFile = path.join(tmp, 'ans.json');
    fs.writeFileSync(
      ansFile,
      JSON.stringify({
        question_id: 'q1',
        question: 'Pick A or B',
        answer: 'Pick B',
        answered_utc: '2026-12-02T07:00:00Z',
        source: 'user',
      }),
      'utf8',
    );
    const r2 = await resumeJob(jobDir, reqFile, ansFile, null);
    assert.equal(r2.code, 0);
    assert.equal(fs.readFileSync(path.join(ws, 'allowed/note.txt'), 'utf8'), 'B\n');
    const rec = receiptJob(jobDir, null, null);
    assert.equal(rec.code, 0);

    const badClaude = writeClaude('bad-claude', true);
    const reqBad = path.join(tmp, 'req-bad.json');
    fs.writeFileSync(reqBad, JSON.stringify({ ...request, provider: { ...request.provider, executable: badClaude } }), 'utf8');
    const badJob = path.join(tmp, 'job-bad');
    const question = await runJob(badJob, reqBad);
    assert.equal(question.code, 75);
    assert.equal(question.body['state'], 'input_required');
    const rBad = await resumeJob(badJob, reqBad, ansFile, null);
    assert.equal(rBad.code, 1);
    const receipt = await assertBoundaryBlocked(badJob, reqBad, 'boundary_violation', 2);
    assert.equal(receipt['native_session_id'], sid);
    assert.equal(receipt['permission_denials_total'], 1);
    const observed = receipt['observed'];
    assert.ok(isRecord(observed));
    assert.deepEqual(observed['models'], [model]);
    assert.equal(receipt['answers_recorded'], 1);
    assert.equal(receipt['answers_delivered'], 1);
    assert.deepEqual(readFixtureJson(path.join(badJob, 'turns', '0001', 'answer.json')), readFixtureJson(ansFile));
    const attempts = readFixtureJson(path.join(badJob, 'job.json'))['attempts'];
    assert.ok(Array.isArray(attempts) && isRecord(attempts[1]));
    assert.equal(attempts[1]['answer_turn'], 1);
    assert.equal(attempts[1]['state'], 'boundary_violation');
    assert.equal(fs.readFileSync(path.join(ws, 'protected/keep.txt'), 'utf8'), 'B\n');

    const attempt = path.join(badJob, 'attempts', 'attempt-0002');
    const boundary = readFixtureJson(path.join(attempt, 'boundary.json'));
    assert.equal(boundary['ok'], false);
    assert.deepEqual(boundary['outside_paths'], ['protected/keep.txt']);
    assert.match(fs.readFileSync(path.join(attempt, 'boundary.diff'), 'utf8'), /protected\/keep\.txt/);
    assert.match(fs.readFileSync(path.join(attempt, 'stdout.log'), 'utf8'), /BOUNDARY_REPLY_AFTER_ANSWER/);
    const native = readFixtureJson(path.join(attempt, 'native.json'));
    assert.equal(native['outcome'], 'native_success');
    assert.equal(native['classified_state'], 'boundary_violation');
    assert.equal(native['session_id'], sid);
    assert.deepEqual(native['primary_models'], [model]);
    assert.deepEqual(native['permission_denials'], [{ tool: denial.tool_name, parameters: denial.tool_input, message: denial.message }]);
    assert.equal(native['question'], null);

    const writeFailureWorkspace = makeGitRepo(path.join(tmp, 'ws-native-write'));
    const writeFailureReq = path.join(tmp, 'req-native-write.json');
    fs.writeFileSync(writeFailureReq, JSON.stringify({
      ...request,
      workspace: writeFailureWorkspace,
      provider: { ...request.provider, executable: badClaude },
    }), 'utf8');
    const writeFailureJob = path.join(tmp, 'job-native-write');
    const writeFailureStart = await runJob(writeFailureJob, writeFailureReq);
    assert.equal(writeFailureStart.code, 75);
    assert.equal(writeFailureStart.body['state'], 'input_required');
    const writeFailureAttempt = path.join(writeFailureJob, 'attempts', 'attempt-0002');
    fs.mkdirSync(path.join(writeFailureAttempt, 'native.json'), { recursive: true });
    runFailingBoundaryCli(writeFailureJob, writeFailureReq, process.env, ansFile);
    const writeFailureReceipt = await assertBoundaryBlocked(writeFailureJob, writeFailureReq, 'boundary_violation', 2);
    assert.equal(writeFailureReceipt['native_session_id'], sid);
    assert.equal(writeFailureReceipt['answers_recorded'], 1);
    assert.equal(writeFailureReceipt['answers_delivered'], 1);
    const writeFailureAttempts = readFixtureJson(path.join(writeFailureJob, 'job.json'))['attempts'];
    assert.ok(Array.isArray(writeFailureAttempts) && isRecord(writeFailureAttempts[1]));
    assert.equal(writeFailureAttempts[1]['answer_turn'], 1);
    assert.equal(writeFailureAttempts[1]['state'], 'boundary_violation');
    const writeError = writeFailureAttempts[1]['native_write_error'];
    assert.ok(typeof writeError === 'string');
    assert.match(writeError, /EISDIR.*native\.json/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T10: CLI adapters and budget subcommands work end-to-end via node scripts/cli.ts', () => {
  const adaptersOut = JSON.parse(execFileSync('node', [CLI_TS, 'adapters'], { encoding: 'utf8' })) as Record<string, unknown>;
  assert.equal(adaptersOut['version'], '2.0.0');
  assert.equal((adaptersOut['adapters'] as unknown[]).length, 3);

  const budgetOut = JSON.parse(
    execFileSync('node', [CLI_TS, 'budget', '--provider', 'agy', '--grade', 'L2'], { encoding: 'utf8' }),
  ) as Record<string, unknown>;
  assert.equal(budgetOut['provider'], 'agy');
  assert.equal(budgetOut['grade'], 'L2');
  assert.equal(budgetOut['printTimeoutSeconds'], 300);
});

const POST_ATTEMPT_GIT_FAILURES: ReadonlyArray<'nonzero' | 'timeout'> = ['nonzero', 'timeout'];
for (const failure of POST_ATTEMPT_GIT_FAILURES) {
  test(`T11: preserves a successful worker's native reply after Git status ${failure}`, async () => {
    const tmp = makeTempDir('wac-v2-post-boundary-');
    try {
      const ws = makeGitRepo(path.join(tmp, 'ws'));
      const jobDir = path.join(tmp, 'job');
      const reqFile = path.join(tmp, 'request.json');
      const promptFile = path.join(tmp, 'prompt.txt');
      fs.writeFileSync(promptFile, 'Request a decision', 'utf8');
      const session = '77777777-7777-4777-8777-777777777777';
      const model = 'fixture-sonnet';
      const answerRequest = {
        worker_status: 'input-required',
        question: { id: 'q1', prompt: 'Pick A or B', blocking: true },
      };
      const denial = { tool_name: 'Write', tool_input: { file_path: 'denied.txt' }, message: 'fixture policy denied write' };
      const stdout = [
        { type: 'system', subtype: 'init', session_id: session, model },
        {
          type: 'result', subtype: 'success', is_error: false, session_id: session, permission_denials: [denial],
          result: `WORKER_REPLY_WAS_SAVED\n${JSON.stringify(answerRequest)}`,
        },
      ].map((event) => `${JSON.stringify(event)}\n`).join('');
      const stderr = 'fixture worker diagnostic\n';
      const fakeClaude = writeExecutableScript(path.join(tmp, 'fake-claude'), `
        const fs = require('node:fs');
        fs.readFileSync(0, 'utf8');
        process.stdout.write(${JSON.stringify(stdout)});
        process.stderr.write(${JSON.stringify(stderr)});
        fs.writeFileSync(process.env.WAC_TEST_POST_ATTEMPT_MARKER, 'ended');
      `);
      const request: ExecutorRequest = {
        schema: 'task-executor-request/2',
        request_identity: { attempt_id: 'post-boundary' },
        comparison_key: 'post-boundary',
        executor_id: 'native-executor',
        evidence_mode: 'fixture',
        workspace: ws,
        prompt_file: promptFile,
        provider: {
          kind: 'claude',
          executable: fakeClaude,
          start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
          resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
        },
        profile: { main_profile_id: 'cl', sub_profile_id: 'cl', cli: 'claude', model: null, effort: null, expected_primary_models: [model] },
        budget: { attempt_timeout_seconds: 10, additional_capacity_attempts: 0, backoff_seconds: 0, burst_seconds: 60, max_turns: 6 },
        write_boundary: ['allowed'],
      };
      fs.writeFileSync(reqFile, JSON.stringify(request), 'utf8');
      const childEnv = postAttemptGitFailureEnv(path.join(tmp, 'git-failure'), failure);
      runFailingBoundaryCli(jobDir, reqFile, childEnv);

      const attempt = path.join(jobDir, 'attempts', 'attempt-0001');
      const exit = readFixtureJson(path.join(attempt, 'exit.json'));
      assert.equal(exit['exit_code'], 0);
      assert.equal(exit['timed_out'], false);
      assert.equal(exit['launch_error'], null);
      const boundary = readFixtureJson(path.join(attempt, 'boundary.json'));
      assert.equal(boundary['ok'], false);
      const boundaryError = boundary['error'];
      assert.ok(typeof boundaryError === 'string');
      if (failure === 'timeout') {
        assert.match(boundaryError, /spawnSync git ETIMEDOUT/);
      } else {
        assert.equal(boundaryError, 'git status failed: fixture post-attempt status failure');
      }
      assert.equal(fs.readFileSync(path.join(attempt, 'stdout.log'), 'utf8'), stdout);
      assert.equal(fs.readFileSync(path.join(attempt, 'stderr.log'), 'utf8'), stderr);
      const native = readFixtureJson(path.join(attempt, 'native.json'));
      assert.equal(native['outcome'], 'native_success');
      assert.equal(native['classified_state'], 'boundary_unverified');
      assert.equal(native['question'], null);
      assert.equal(native['session_id'], session);
      assert.deepEqual(native['primary_models'], [model]);
      assert.deepEqual(native['permission_denials'], [{ tool: denial.tool_name, parameters: denial.tool_input, message: denial.message }]);
      const receipt = await assertBoundaryBlocked(jobDir, reqFile, 'boundary_unverified', 1);
      assert.equal(receipt['native_session_id'], session);
      assert.equal(receipt['permission_denials_total'], 1);
      const observed = receipt['observed'];
      assert.ok(isRecord(observed));
      assert.deepEqual(observed['models'], [model]);
      assert.equal(observed['model_check'], 'MATCH');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test('T12: SSH lookup distinguishes explicit missing, accepted, running and finished', () => {
  const missing = JSON.stringify({ ...SSH_LOOKUP_HEADER, status: 'missing' });
  assert.deepEqual(decodeLookupFixture(`${missing}\n`), {
    ...SSH_LOOKUP_IDENTITY,
    status: 'execution_unknown',
    reason: 'record_missing',
  });

  for (const status of ['accepted', 'running']) {
    assert.deepEqual(decodeLookupFixture(JSON.stringify({ ...SSH_LOOKUP_HEADER, status })), {
      ...SSH_LOOKUP_IDENTITY,
      status,
    });
  }

  const results = [
    { code: 0, body: { ok: true, state: 'returned', receipt: { status: 'PASS' } } },
    { code: 1, body: { ok: false, state: 'boundary_unverified', receipt: { status: 'FAIL', native_session_id: 'fixture-session' } } },
    { code: 75, body: { ok: false, state: 'input_required', native_session_id: 'fixture-session' } },
  ];
  for (const result of results) {
    const stdout = JSON.stringify({ ...SSH_LOOKUP_HEADER, status: 'finished', result });
    assert.deepEqual(decodeLookupFixture(stdout), { ...SSH_LOOKUP_IDENTITY, status: 'finished', result });
  }
});

test('T13: SSH lookup rejects invalid replies and missing replies for another identity', () => {
  const missing = { ...SSH_LOOKUP_HEADER, status: 'missing' };
  const finished = { ...SSH_LOOKUP_HEADER, status: 'finished' };
  const invalidReplies = [
    '',
    'ssh: connection timed out',
    '{"schema":"worker-ssh-lookup/1",',
    'null',
    JSON.stringify({ ...missing, schema: 'worker-ssh-lookup/2' }),
    JSON.stringify({ ...missing, worker_id: '' }),
    JSON.stringify({ ...missing, job_id: undefined }),
    JSON.stringify({ ...missing, status: 'timeout' }),
    JSON.stringify({ ...missing, result: { code: 0, body: {} } }),
    JSON.stringify(finished),
    JSON.stringify({ ...finished, result: { code: '0', body: {} } }),
    JSON.stringify({ ...finished, result: { code: 0, body: [] } }),
  ];
  for (const stdout of invalidReplies) {
    assert.throws(() => decodeLookupFixture(stdout), (error: unknown) => {
      return error instanceof SshLookupReplyError && error.reason === 'malformed_reply';
    });
  }

  assert.throws(() => decodeLookupFixture(JSON.stringify({ ...missing, worker_id: 'another-worker' })), {
    name: 'SshLookupReplyError',
    reason: 'worker_mismatch',
  });
  assert.throws(() => decodeLookupFixture(JSON.stringify({ ...missing, job_id: 'another-job' })), {
    name: 'SshLookupReplyError',
    reason: 'job_id_mismatch',
  });
});

test('T14: public SSH CLI recovers the same detached job after a lost reply', async () => {
  const tmp = makeTempDir('wac-v2-ssh-');
  const workspace = makeGitRepo(path.join(tmp, 'workspace'));
  const workspaceAlias = path.join(tmp, 'workspace-alias');
  fs.symlinkSync(workspace, workspaceAlias, 'dir');
  const go = path.join(tmp, 'release-worker');
  const jobs = path.join(tmp, 'jobs');
  const intent = path.join(tmp, 'intent');
  const receiver = path.join(tmp, 'receiver config.json');
  const controller = path.join(tmp, 'controller.json');
  const prompt = path.join(tmp, 'prompt.txt');
  const request = path.join(tmp, 'request.json');
  const counts = path.join(tmp, 'submissions.log');
  const comparisonKey = 'x'.repeat(9 * 1024 * 1024);
  fs.mkdirSync(jobs);
  const provider = writeExecutableScript(path.join(tmp, 'fixture-claude'), `
    const fs = require('node:fs');
    const prompt = fs.readFileSync(0, 'utf8');
    fs.appendFileSync('allowed/executions.txt', prompt + '\\n');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(go)})) return;
      clearInterval(timer);
      const session = '77777777-7777-4777-8777-777777777777';
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'fixture-sonnet' }));
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(257 * 1024) }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: 'recovered fixture result' }));
    }, 25);
  `);
  writeExecutableScript(path.join(tmp, 'ssh'), `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const mode = process.env.WAC_SSH_FIXTURE;
    const remote = process.argv.at(-1);
    const submit = remote.includes("'ssh-worker-submit'");
    if (submit) fs.appendFileSync(${JSON.stringify(counts)}, 'submit\\n');
    if (submit && mode === 'before-send') process.exit(255);
    const child = spawnSync('/bin/sh', ['-c', remote], { input: fs.readFileSync(0), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (child.error) throw child.error;
    if (child.status !== 0) {
      process.stderr.write(child.stderr || child.stdout);
      process.exit(child.status ?? 255);
    }
    if (mode === 'mismatch') {
      const reply = JSON.parse(child.stdout);
      process.stdout.write(JSON.stringify({ ...reply, job_id: 'another-job' }));
    } else {
      process.stdout.write(child.stdout);
    }
    if (submit && mode === 'drop-reply') process.exitCode = 255;
    if (mode === 'timeout') require('node:timers/promises').setTimeout(30_000);
  `);
  fs.writeFileSync(controller, JSON.stringify({ workers: { 'fixture-worker': { ssh: {
    alias: 'local-fixture', node: process.execPath, cli: CLI_TS, config: receiver,
  } } } }));
  const receiverProfile = { worker_id: 'fixture-worker', job_root: jobs, workspace: workspaceAlias, provider: 'claude', executable: provider };
  fs.writeFileSync(receiver, JSON.stringify({ ssh_receiver: receiverProfile }));
  fs.writeFileSync(prompt, 'original prompt');
  fs.writeFileSync(request, JSON.stringify({
    schema: 'task-executor-request/2', request_identity: { id: 'fixture' }, comparison_key: comparisonKey,
    executor_id: 'fixture', evidence_mode: 'fixture', workspace: workspaceAlias, prompt_file: prompt,
    provider: {
      kind: 'claude',
      executable: provider,
      start_argv: ['-p', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
      resume_argv: ['-p', '--resume', '{session_id}', '--max-turns', '{max_turns}', '--output-format', 'stream-json'],
    },
    profile: { main_profile_id: 'fixture', sub_profile_id: 'fixture', cli: 'claude', model: null, effort: null, expected_primary_models: ['fixture-sonnet'] },
    budget: { attempt_timeout_seconds: 15, additional_capacity_attempts: 0, backoff_seconds: 0, burst_seconds: 30, max_turns: 6 },
    write_boundary: ['allowed'],
  } satisfies ExecutorRequest));

  const call = (args: string[], mode = '') => {
    const result = spawnSync(process.execPath, [CLI_TS, ...args, '--config', controller], {
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}`, WAC_SSH_FIXTURE: mode },
    });
    if (result.error) throw result.error;
    const body: unknown = JSON.parse(result.stdout);
    assert.ok(isRecord(body));
    return { code: result.status, body };
  };

  try {
    const submitArgs = ['ssh-submit', intent, '--worker', 'fixture-worker', '--request', request];
    const failure = call(submitArgs, 'drop-reply');
    const saved = readFixtureJson(path.join(intent, 'intent.json'));
    const jobId = saved['job_id'];
    assert.ok(typeof jobId === 'string');
    const reserved = readFixtureJson(path.join(jobs, jobId, 'reservation.json'));
    assert.equal(reserved['workspace'], workspace);
    assert.equal(reserved['worker_id'], 'fixture-worker');
    assert.equal(failure.code, 1);
    assert.equal(failure.body['reason'], 'transport_failed', JSON.stringify(failure.body));
    assert.equal(failure.body['job_id'], jobId);
    assert.equal(call(submitArgs).code, 2);
    const duplicate = spawnSync(process.execPath, [CLI_TS, 'ssh-worker-submit', jobId, '--config', receiver], {
      input: JSON.stringify(saved['submission']), encoding: 'utf8', timeout: 5_000,
    });
    if (duplicate.error) throw duplicate.error;
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stdout, /already reserved/);

    const lookupArgs = ['ssh-lookup', intent];
    const running = call(lookupArgs);
    assert.equal(running.code, 0);
    assert.equal(running.body['job_id'], jobId);
    assert.ok(['accepted', 'running'].includes(String(running.body['status'])));
    fs.writeFileSync(go, 'release');
    let finished = call(lookupArgs);
    const deadline = performance.now() + 7_000;
    while (finished.body['status'] !== 'finished' && performance.now() < deadline) {
      await wait(25);
      finished = call(lookupArgs);
    }
    assert.equal(finished.code, 0);
    assert.equal(finished.body['status'], 'finished');
    assert.equal(finished.body['job_id'], jobId);
    const result = finished.body['result'];
    assert.ok(isRecord(result) && isRecord(result['body']));
    assert.equal(result['code'], 0);
    assert.equal(result['body']['state'], 'returned');
    const receipt = result['body']['receipt'];
    assert.ok(isRecord(receipt) && receipt['comparison_key'] === comparisonKey);
    const evidence = finished.body['evidence'];
    assert.ok(isRecord(evidence) && typeof evidence['native_json'] === 'string' && isRecord(evidence['artifact_status']));
    assert.match(evidence['native_json'], /77777777-7777-4777-8777-777777777777/);
    assert.equal(evidence['artifact_status']['stdout'], 'too_large');
    assert.equal(evidence['stdout'], undefined);
    assert.equal(evidence['answer'], 'recovered fixture result');
    assert.equal(fs.readFileSync(path.join(workspace, 'allowed/executions.txt'), 'utf8'), 'original prompt\n');

    const stderr = path.join(jobs, jobId, 'executor/attempts/attempt-0001/stderr.log');
    if (process.getuid?.() !== 0) {
      fs.chmodSync(stderr, 0);
      try {
        const reply = call(lookupArgs);
        assert.equal(reply.code, 0);
        assert.equal(reply.body['status'], 'finished');
        const available = reply.body['evidence'];
        assert.ok(isRecord(available) && isRecord(available['artifact_status']));
        assert.equal(available['artifact_status']['stderr'], 'unreadable');
        assert.equal(available['answer'], 'recovered fixture result');
      } finally {
        fs.chmodSync(stderr, 0o600);
      }
    }
    const prior = fs.readdirSync(intent).filter((file) => file.startsWith('observation-')).sort();
    assert.ok(prior.length >= 2);

    const mismatch = call(lookupArgs, 'mismatch');
    assert.equal(mismatch.code, 1);
    assert.equal(mismatch.body['reason'], 'job_id_mismatch', JSON.stringify(mismatch.body));
    const timeout = call(lookupArgs, 'timeout');
    assert.equal(timeout.code, 1);
    assert.equal(timeout.body['reason'], 'transport_timeout', JSON.stringify(timeout.body));
    assert.deepEqual(fs.readdirSync(intent).filter((file) => file.startsWith('observation-')).sort(), prior);
    assert.equal(fs.readFileSync(counts, 'utf8'), 'submit\n');

    const missingIntent = path.join(tmp, 'missing-intent');
    const beforeSend = call(['ssh-submit', missingIntent, '--worker', 'fixture-worker', '--request', request], 'before-send');
    assert.equal(beforeSend.body['reason'], 'transport_failed', JSON.stringify(beforeSend.body));
    const missingId = beforeSend.body['job_id'];
    assert.ok(typeof missingId === 'string');
    const missingJob = path.join(jobs, missingId);
    fs.mkdirSync(missingJob);
    const missing = call(['ssh-lookup', missingIntent]);
    assert.equal(missing.code, 4);
    assert.equal(missing.body['status'], 'execution_unknown');
    assert.equal(missing.body['job_id'], beforeSend.body['job_id']);
    assert.equal(fs.readFileSync(counts, 'utf8'), 'submit\nsubmit\n');
    fs.writeFileSync(path.join(missingJob, 'accepted.json'), '{');
    const invalidAcceptance = call(['ssh-lookup', missingIntent]);
    assert.equal(invalidAcceptance.code, 2);
    assert.match(String(invalidAcceptance.body['error']), /cannot decode JSON.*accepted\.json/);

    const changedIdentity = randomUUID();
    const reservedJob = path.join(jobs, changedIdentity);
    fs.mkdirSync(reservedJob);
    fs.writeFileSync(path.join(reservedJob, 'reservation.json'), JSON.stringify({ ...reserved, job_id: changedIdentity }));
    const reservedPrompt = path.join(reservedJob, 'prompt.txt');
    fs.writeFileSync(reservedPrompt, 'changed worker must not run');
    fs.writeFileSync(path.join(reservedJob, 'request.json'), JSON.stringify({
      ...readFixtureJson(path.join(jobs, jobId, 'request.json')), prompt_file: reservedPrompt,
    }));
    fs.writeFileSync(receiver, JSON.stringify({ ssh_receiver: { ...receiverProfile, worker_id: 'other-worker' } }));
    const refused = spawnSync(process.execPath, [CLI_TS, 'ssh-worker-run', changedIdentity, '--config', receiver], { encoding: 'utf8' });
    if (refused.error) throw refused.error;
    assert.equal(refused.status, 2);
    assert.match(refused.stdout, /differs from the original reservation/);
    assert.deepEqual(fs.readdirSync(reservedJob).sort(), ['prompt.txt', 'request.json', 'reservation.json']);

    const unignored = path.join(workspace, '..jobs');
    fs.mkdirSync(unignored);
    fs.writeFileSync(receiver, JSON.stringify({ ssh_receiver: { ...receiverProfile, job_root: unignored } }));
    const unsafeIntent = path.join(tmp, 'unsafe-intent');
    const input = call(['ssh-submit', unsafeIntent, '--worker', 'fixture-worker', '--request', request]);
    assert.equal(input.code, 2);
    assert.equal(input.body['reason'], 'remote_input_error');
    assert.equal(input.body['job_id'], readFixtureJson(path.join(unsafeIntent, 'intent.json'))['job_id']);
    assert.match(String(input.body['error']), /job directory inside workspace must be Git-ignored/);
    assert.deepEqual(fs.readdirSync(unignored), []);

    const malformed = path.join(tmp, 'malformed-workspace.json');
    fs.writeFileSync(malformed, JSON.stringify({ ...readFixtureJson(request), workspace: path.join(prompt, 'child') }));
    const malformedIntent = path.join(tmp, 'malformed-intent');
    const invalidWorkspace = call(['ssh-submit', malformedIntent, '--worker', 'fixture-worker', '--request', malformed]);
    assert.equal(invalidWorkspace.code, 2);
    assert.equal(invalidWorkspace.body['reason'], 'remote_input_error');
    assert.equal(invalidWorkspace.body['job_id'], readFixtureJson(path.join(malformedIntent, 'intent.json'))['job_id']);
    assert.match(String(invalidWorkspace.body['error']), /non-directory path component/);
    assert.deepEqual(fs.readdirSync(unignored), []);
    fs.appendFileSync(path.join(workspace, '.git/info/exclude'), '\n/..jobs/\n');
    verifyBoundaryWorkspace(workspace, path.join(unignored, randomUUID()));
  } finally {
    fs.writeFileSync(go, 'release');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
