import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';

import { isRecord, isUuid } from '../adapters/common.ts';
import { isProviderKind } from '../adapters/registry.ts';
import { normalizeRequest, runJob } from './executor.ts';
import type { ExecutorCommandResult } from './executor.ts';
import { verifyBoundaryWorkspace } from './git_boundary.ts';
import { isMissingFile, publishSshJson, readSshJson, syncDirectory } from './ssh_files.ts';
import { decodeSshLookupReply, SSH_EVIDENCE_FILES, SSH_LOOKUP_SCHEMA, SSH_SUBMIT_SCHEMA } from './ssh_lookup.ts';
import type { LookupArtifactStatus, LookupEvidence } from './ssh_lookup.ts';
import { InputError } from './types.ts';
import type { ProviderKind } from './types.ts';

const ACCEPTANCE_WAIT_MS = 8_000;
const ARTIFACT_LIMIT = 256 * 1024;

interface ReceiverConfig {
  readonly workerId: string;
  readonly jobRoot: string;
  readonly workspace: string;
  readonly provider: ProviderKind;
  readonly executable: string;
}

function readReceiverConfig(configPath: string, forExecution = false): ReceiverConfig {
  const config = readSshJson(configPath)['ssh_receiver'];
  if (!isRecord(config)) throw new InputError('worker config requires ssh_receiver');
  const { worker_id, job_root, workspace, provider, executable } = config;
  if (typeof worker_id !== 'string' || worker_id.trim() === '' ||
      typeof job_root !== 'string' || !path.isAbsolute(job_root) ||
      typeof workspace !== 'string' || !path.isAbsolute(workspace) ||
      !isProviderKind(provider) || typeof executable !== 'string' || !path.isAbsolute(executable)) {
    throw new InputError('ssh_receiver requires worker_id, absolute job_root, workspace and executable, and a known provider');
  }
  const jobRoot = fs.realpathSync(job_root);
  if (!fs.statSync(jobRoot).isDirectory()) throw new InputError('ssh_receiver.job_root is not a directory');
  return { workerId: worker_id, jobRoot, workspace: forExecution ? fs.realpathSync(workspace) : path.resolve(workspace),
    provider, executable: path.resolve(executable) };
}

function jobDirectory(receiver: ReceiverConfig, jobId: string): string {
  if (!isUuid(jobId)) throw new InputError('invalid SSH job ID');
  return path.join(receiver.jobRoot, jobId);
}

function reservation(receiver: ReceiverConfig, jobId: string): Record<string, string> {
  return { worker_id: receiver.workerId, job_id: jobId, job_root: receiver.jobRoot,
    workspace: receiver.workspace, provider: receiver.provider, executable: receiver.executable };
}

function verifyReservation(receiver: ReceiverConfig, jobId: string, jobDir: string): void {
  const saved = readSshJson(path.join(jobDir, 'reservation.json'));
  const expected = reservation(receiver, jobId);
  if (Object.entries(expected).some(([key, value]) => saved[key] !== value)) {
    throw new InputError('SSH receiver profile differs from the original reservation');
  }
}

function readOptionalRecord(filePath: string): Record<string, unknown> | undefined {
  const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (entry === undefined) return undefined;
  if (!entry.isFile()) throw new Error(`invalid SSH job record: ${path.basename(filePath)}`);
  return readSshJson(filePath);
}

function readableArtifact(filePath: string): { status: LookupArtifactStatus; contents?: string } {
  try {
    const info = fs.lstatSync(filePath);
    if (!info.isFile()) return { status: 'unreadable' };
    if (info.size > ARTIFACT_LIMIT) return { status: 'too_large' };
    return { status: 'available', contents: fs.readFileSync(filePath, 'utf8') };
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    return { status: isMissingFile(error) ? 'missing' : 'unreadable' };
  }
}

function latestEvidence(jobDir: string): LookupEvidence | undefined {
  const attemptsDir = path.join(jobDir, 'executor', 'attempts');
  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(attemptsDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    entries = fs.readdirSync(attemptsDir, { withFileTypes: true });
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    return undefined;
  }
  const attempts = entries
    .filter((entry) => entry.isDirectory() && /^attempt-\d{4,}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((first, second) => first.length - second.length || first.localeCompare(second));
  const attempt = attempts.at(-1);
  if (attempt === undefined) return undefined;
  const attemptDir = path.join(attemptsDir, attempt);
  const artifactStatus: Record<string, LookupArtifactStatus> = {};
  const contents: Record<string, string> = {};
  for (const [name, filename] of Object.entries(SSH_EVIDENCE_FILES)) {
    const artifact = readableArtifact(path.join(attemptDir, filename));
    artifactStatus[name] = artifact.status;
    if (artifact.contents !== undefined) contents[name] = artifact.contents;
  }
  return { attempt, ...contents, artifact_status: artifactStatus };
}

function readWorkerJob(receiver: ReceiverConfig, jobId: string): Record<string, unknown> {
  const jobDir = jobDirectory(receiver, jobId);
  const header = { schema: SSH_LOOKUP_SCHEMA, worker_id: receiver.workerId, job_id: jobId };
  const info = fs.lstatSync(jobDir, { throwIfNoEntry: false });
  if (info === undefined) return { ...header, status: 'missing' };
  if (!info.isDirectory()) throw new InputError('invalid SSH job record directory');

  const acceptance = readOptionalRecord(path.join(jobDir, 'accepted.json'));
  if (acceptance === undefined) return { ...header, status: 'missing' };
  if (acceptance['worker_id'] !== receiver.workerId || acceptance['job_id'] !== jobId) {
    throw new Error('stored SSH acceptance is bound to a different worker or job');
  }

  const result = readOptionalRecord(path.join(jobDir, 'result.json'));
  if (result !== undefined) {
    const reply = { ...header, status: 'finished', result, evidence: latestEvidence(jobDir) };
    decodeSshLookupReply(JSON.stringify(reply), receiver.workerId, jobId);
    return reply;
  }
  const running = readOptionalRecord(path.join(jobDir, 'started.json'));
  return { ...header, status: running === undefined ? 'accepted' : 'running' };
}

/** Returns the worker's current durable state without writes or launching execution. */
export function lookupWorkerSshJob(configPath: string, jobId: string): Record<string, unknown> {
  return readWorkerJob(readReceiverConfig(configPath), jobId);
}

/** Reserves a received job once and waits for its detached runner to commit acceptance. */
export async function receiveWorkerSshJob(configPath: string, cliPath: string, jobId: string): Promise<Record<string, unknown>> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  let message: unknown;
  try {
    message = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InputError(`cannot read SSH job submission: ${detail}`);
  }
  if (!isRecord(message) || message['schema'] !== SSH_SUBMIT_SCHEMA ||
      message['worker_id'] !== receiver.workerId || message['job_id'] !== jobId ||
      !isRecord(message['request']) || typeof message['prompt'] !== 'string') {
    throw new InputError('invalid SSH submission schema, identity, request or prompt');
  }
  const request = message['request'];
  const provider = request['provider'];
  const requestWorkspace = request['workspace'];
  if (typeof requestWorkspace !== 'string' || !path.isAbsolute(requestWorkspace) ||
      !isRecord(provider) ||
      provider['kind'] !== receiver.provider || provider['executable'] !== receiver.executable) {
    throw new InputError('SSH request workspace and provider must match the worker profile');
  }
  let workspace: string;
  try {
    workspace = fs.realpathSync(requestWorkspace);
  } catch (error: unknown) {
    if (isMissingFile(error)) throw new InputError('SSH request workspace does not exist');
    if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') {
      throw new InputError('SSH request workspace has a non-directory path component');
    }
    throw error;
  }
  if (workspace !== receiver.workspace) throw new InputError('SSH request workspace does not match the worker profile');
  if (Object.hasOwn(request, 'write_boundary')) verifyBoundaryWorkspace(workspace, jobDir);

  try {
    fs.mkdirSync(jobDir, { mode: 0o700 });
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new InputError('SSH job ID already reserved; use ssh-worker-lookup');
    }
    throw error;
  }
  const promptFile = path.join(jobDir, 'prompt.txt');
  const requestFile = path.join(jobDir, 'request.json');
  publishSshJson(path.join(jobDir, 'reservation.json'), reservation(receiver, jobId));
  fs.writeFileSync(promptFile, message['prompt'], { flag: 'wx', mode: 0o600, flush: true });
  publishSshJson(requestFile, { ...request, workspace, prompt_file: promptFile });
  normalizeRequest(requestFile);
  syncDirectory(receiver.jobRoot);

  const log = fs.openSync(path.join(jobDir, 'runner.log'), 'wx', 0o600);
  try {
    verifyReservation(readReceiverConfig(configPath, true), jobId, jobDir);
    const runner = spawn(process.execPath, [cliPath, 'ssh-worker-run', jobId, '--config', configPath], {
      detached: true,
      stdio: ['ignore', log, log],
    });
    await once(runner, 'spawn');
    runner.unref();
  } finally {
    fs.closeSync(log);
  }

  const deadline = performance.now() + ACCEPTANCE_WAIT_MS;
  const acceptancePath = path.join(jobDir, 'accepted.json');
  while (performance.now() < deadline) {
    if (readOptionalRecord(acceptancePath) !== undefined) {
      syncDirectory(jobDir);
      return readWorkerJob(receiver, jobId);
    }
    await wait(25);
  }
  throw new Error('SSH runner did not confirm durable acceptance within the response budget');
}

/** Runs one reserved job in a process detached from the SSH transport. */
export async function runWorkerSshJob(configPath: string, jobId: string): Promise<void> {
  const receiver = readReceiverConfig(configPath, true);
  const jobDir = jobDirectory(receiver, jobId);
  if (!fs.lstatSync(jobDir, { throwIfNoEntry: false })?.isDirectory()) throw new InputError('SSH job was not reserved');
  verifyReservation(receiver, jobId, jobDir);
  const requestFile = path.join(jobDir, 'request.json');
  const request = normalizeRequest(requestFile).request;
  if (request.workspace !== receiver.workspace || request.provider.kind !== receiver.provider ||
      request.provider.executable !== receiver.executable || request.prompt_file !== path.join(jobDir, 'prompt.txt')) {
    throw new InputError('reserved SSH request does not match the worker profile');
  }
  if (request.write_boundary !== undefined) verifyBoundaryWorkspace(receiver.workspace, jobDir);
  fs.mkdirSync(path.join(jobDir, 'execution'), { mode: 0o700 });
  publishSshJson(path.join(jobDir, 'accepted.json'), {
    worker_id: receiver.workerId,
    job_id: jobId,
    accepted_utc: new Date().toISOString(),
  });
  publishSshJson(path.join(jobDir, 'started.json'), { started_utc: new Date().toISOString() });
  let result: ExecutorCommandResult;
  try {
    result = await runJob(path.join(jobDir, 'executor'), requestFile, { captureFinalText: true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    result = { code: error instanceof InputError ? 2 : 1, body: { ok: false, error: message } };
  }
  publishSshJson(path.join(jobDir, 'result.json'), result);
}
