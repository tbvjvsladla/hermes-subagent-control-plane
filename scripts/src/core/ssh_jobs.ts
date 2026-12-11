import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

import { isRecord, isUuid } from '../adapters/common.ts';
import { publishSshJson, readSshJson, syncDirectory } from './ssh_files.ts';
import { decodeSshLookupReply, SSH_SUBMIT_SCHEMA, SshLookupReplyError } from './ssh_lookup.ts';
import type { SshLookupReply } from './ssh_lookup.ts';
import { InputError } from './types.ts';

const INTENT_SCHEMA = 'worker-ssh-intent/1';
const SSH_CONNECT_SECONDS = 5;
const SSH_RESPONSE_MS = 10_000;
const SSH_RECOVERY_MS = 45_000;
const MAX_SSH_DIAGNOSTIC = 64 * 1024;

interface SshRoute {
  readonly alias: string;
  readonly node: string;
  readonly cli: string;
  readonly config: string;
}

interface Identity {
  readonly worker_id: string;
  readonly job_id: string;
}

/** Preserves the SSH failure reason and original job identity. */
export class SshJobError extends Error {
  readonly reason: string;
  readonly identity: Identity;

  constructor(reason: string, identity: Identity, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SshJobError';
    this.reason = reason;
    this.identity = identity;
  }
}

function readRoute(value: unknown): SshRoute {
  if (!isRecord(value)) throw new InputError('named worker requires an ssh profile');
  const { alias, node, cli, config } = value;
  if (typeof alias !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(alias)) {
    throw new InputError('ssh.alias must name an existing OpenSSH host alias');
  }
  if (typeof node !== 'string' || !path.posix.isAbsolute(node) ||
      typeof cli !== 'string' || !path.posix.isAbsolute(cli) ||
      typeof config !== 'string' || !path.posix.isAbsolute(config)) {
    throw new InputError('ssh.node, ssh.cli and ssh.config must be absolute worker paths');
  }
  return { alias, node, cli, config };
}

function registeredRoute(configPath: string, worker: string): SshRoute {
  const profiles = readSshJson(configPath)['workers'];
  if (!isRecord(profiles) || !Object.hasOwn(profiles, worker)) throw new InputError(`unknown SSH worker: ${worker}`);
  const profile = profiles[worker];
  if (!isRecord(profile)) throw new InputError(`invalid SSH profile for worker: ${worker}`);
  return readRoute(profile['ssh']);
}

function quoteSshArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readDiagnostic(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytes = Buffer.alloc(MAX_SSH_DIAGNOSTIC);
    const length = fs.readSync(fd, bytes);
    const detail = bytes.toString('utf8', 0, length).trim();
    return fs.fstatSync(fd).size > length ? `${detail} [truncated]` : detail;
  } finally {
    fs.closeSync(fd);
  }
}

async function spawnCapturedSsh(args: string[], stdin: string, deadline: number, identity: Identity, stdout: string): Promise<void> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new SshJobError('budget_exhausted', identity, 'SSH job time budget exhausted');
  const timeout = AbortSignal.timeout(Math.min(SSH_RESPONSE_MS, remaining));
  const stdoutFd = fs.openSync(stdout, 'wx', 0o600);
  let child;
  try {
    child = spawn('ssh', args, { stdio: ['pipe', stdoutFd, 'pipe'], signal: timeout, killSignal: 'SIGKILL' });
  } finally {
    fs.closeSync(stdoutFd);
  }
  const diagnostics = Buffer.alloc(MAX_SSH_DIAGNOSTIC);
  let stored = 0;
  let truncated = false;
  child.stderr.on('data', (chunk: Buffer) => {
    const copied = chunk.copy(diagnostics, stored);
    stored += copied;
    if (copied < chunk.length) truncated = true;
  });
  let transportError: Error | undefined;
  child.on('error', (error: Error) => { transportError = error; });
  let inputError: Error | undefined;
  child.stdin.on('error', (error: Error) => { inputError = error; });
  const closePipes = (): void => {
    child.stdin.destroy();
    child.stderr.destroy();
  };
  timeout.addEventListener('abort', closePipes, { once: true });
  let exit: { code: number | null; signal: NodeJS.Signals | null };
  try {
    exit = await new Promise((resolve) => {
      child.once('close', (code, signal) => { resolve({ code, signal }); });
      child.stdin.end(stdin);
    });
  } finally {
    timeout.removeEventListener('abort', closePipes);
  }
  if (timeout.aborted) throw new SshJobError('transport_timeout', identity, 'SSH job response deadline expired', { cause: transportError });
  if (transportError !== undefined) {
    throw new SshJobError('transport_failed', identity, transportError.message, { cause: transportError });
  }
  const { code, signal } = exit;
  if (code === 0) {
    if (inputError !== undefined) throw new SshJobError('transport_failed', identity, inputError.message, { cause: inputError });
    return;
  }
  let reason = 'remote_failed';
  if (code === null || code === 255) reason = 'transport_failed';
  if (code === 2) reason = 'remote_input_error';
  const errorText = diagnostics.toString('utf8', 0, stored).trim();
  const stderr = truncated ? `${errorText} [truncated]` : errorText;
  const first = reason === 'transport_failed' ? stderr : readDiagnostic(stdout);
  const detail = first || (reason === 'transport_failed' ? readDiagnostic(stdout) : stderr) || `SSH exited with ${code ?? signal}`;
  throw new SshJobError(reason, identity, detail);
}

async function sshReply(
  route: SshRoute,
  identity: Identity,
  command: 'ssh-worker-submit' | 'ssh-worker-lookup',
  stdin: string,
  deadline: number,
): Promise<SshLookupReply> {
  const remote = [route.node, route.cli, command, identity.job_id, '--config', route.config]
    .map((argument) => quoteSshArgument(argument)).join(' ');
  const args = ['-T', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${SSH_CONNECT_SECONDS}`, '--', route.alias, remote];
  const capture = fs.mkdtempSync(path.join(os.tmpdir(), 'wac-ssh-'));
  const stdout = path.join(capture, 'stdout');
  try {
    await spawnCapturedSsh(args, stdin, deadline, identity, stdout);
    return decodeSshLookupReply(fs.readFileSync(stdout, 'utf8'), identity.worker_id, identity.job_id);
  } catch (error: unknown) {
    if (!(error instanceof SshLookupReplyError)) throw error;
    throw new SshJobError(error.reason, identity, error.message, { cause: error });
  } finally {
    fs.rmSync(capture, { recursive: true, force: true });
  }
}

function recordObservation(intentDir: string, reply: SshLookupReply): void {
  publishSshJson(path.join(intentDir, `observation-${randomUUID()}.json`), reply);
}

/** Records the exact initial request and identity before attempting a single SSH submission. */
export async function submitSshJob(intentDir: string, configPath: string, worker: string, requestFile: string): Promise<SshLookupReply> {
  const deadline = performance.now() + SSH_RECOVERY_MS;
  const route = registeredRoute(configPath, worker);
  const request = readSshJson(requestFile);
  const promptFile = request['prompt_file'];
  if (typeof promptFile !== 'string' || !path.isAbsolute(promptFile)) throw new InputError('prompt_file must be an absolute controller path');
  const prompt = fs.readFileSync(promptFile, 'utf8');
  const identity = { worker_id: worker, job_id: randomUUID() };
  const submission = { schema: SSH_SUBMIT_SCHEMA, ...identity, request, prompt };
  const localDir = path.resolve(intentDir);
  try {
    fs.mkdirSync(localDir, { mode: 0o700 });
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new InputError('SSH intent directory already exists; use ssh-lookup for the original job');
    }
    throw error;
  }
  publishSshJson(path.join(localDir, 'intent.json'), { schema: INTENT_SCHEMA, ...identity, route, submission });
  syncDirectory(path.dirname(localDir));
  const reply = await sshReply(route, identity, 'ssh-worker-submit', `${JSON.stringify(submission)}\n`, deadline);
  if (reply.status === 'execution_unknown') {
    throw new SshJobError('malformed_reply', identity, 'SSH submission did not return a committed acceptance');
  }
  recordObservation(localDir, reply);
  return reply;
}

/** Reads the original registered job without resubmitting it or replacing prior observations. */
export async function lookupSshJob(intentDir: string, configPath: string): Promise<SshLookupReply> {
  const deadline = performance.now() + SSH_RECOVERY_MS;
  const intent = readSshJson(path.join(intentDir, 'intent.json'));
  const { schema, worker_id, job_id } = intent;
  if (schema !== INTENT_SCHEMA || typeof worker_id !== 'string' || !isUuid(job_id)) throw new InputError('invalid SSH job intent');
  const identity = { worker_id, job_id };
  let original: SshRoute;
  let route: SshRoute;
  try {
    original = readRoute(intent['route']);
    route = registeredRoute(configPath, worker_id);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SshJobError('invalid_route', identity, detail, { cause: error });
  }
  if (route.alias !== original.alias || route.node !== original.node || route.cli !== original.cli || route.config !== original.config) {
    throw new SshJobError('route_mismatch', identity, 'registered SSH route differs from the original submission');
  }
  const reply = await sshReply(route, identity, 'ssh-worker-lookup', '', deadline);
  recordObservation(intentDir, reply);
  return reply;
}
