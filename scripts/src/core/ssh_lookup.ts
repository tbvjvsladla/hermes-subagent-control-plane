import { isRecord } from '../adapters/common.ts';
import type { ExecutorCommandResult } from './executor.ts';

/** Version of the SSH lookup reply shared by controller and worker. */
export const SSH_LOOKUP_SCHEMA = 'worker-ssh-lookup/1';

/** Version of the initial SSH submission message. */
export const SSH_SUBMIT_SCHEMA = 'worker-ssh-submit/1';

/** Attempt artifacts included in a finished lookup reply when readable. */
export const SSH_EVIDENCE_FILES = {
  native_json: 'native.json', stdout: 'stdout.log', stderr: 'stderr.log',
  final_text: 'final.txt', answer: 'observed-final.txt',
};

/** Availability of an optional attempt artifact. */
export type LookupArtifactStatus = 'available' | 'missing' | 'too_large' | 'unreadable';

interface LookupIdentity {
  readonly worker_id: string;
  readonly job_id: string;
}

interface MissingLookup extends LookupIdentity {
  readonly status: 'execution_unknown';
  readonly reason: 'record_missing';
}

interface ActiveLookup extends LookupIdentity {
  readonly status: 'accepted' | 'running';
}

interface FinishedLookup extends LookupIdentity {
  readonly status: 'finished';
  readonly result: ExecutorCommandResult;
  readonly evidence?: LookupEvidence;
}

/** Existing executor evidence available for the latest native attempt. */
export interface LookupEvidence {
  readonly attempt: string;
  readonly native_json?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly final_text?: string;
  readonly answer?: string;
  readonly artifact_status?: Readonly<Record<string, LookupArtifactStatus>>;
}

/** Outcome after validating a worker's response and matching its job identity. */
export type SshLookupReply = MissingLookup | ActiveLookup | FinishedLookup;
type SshLookupReplyErrorReason = 'malformed_reply' | 'worker_mismatch' | 'job_id_mismatch';

/** Identifies why a received lookup reply could not be used. */
export class SshLookupReplyError extends Error {
  readonly reason: SshLookupReplyErrorReason;

  constructor(reason: SshLookupReplyErrorReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SshLookupReplyError';
    this.reason = reason;
  }
}

function decodeEvidence(value: unknown): LookupEvidence | undefined {
  if (value === undefined) return undefined;
  if (isRecord(value)) {
    const { attempt, native_json, stdout, stderr, final_text, answer, artifact_status } = value;
    if (typeof attempt === 'string' && /^attempt-\d{4,}$/.test(attempt) &&
        (native_json === undefined || typeof native_json === 'string') &&
        (stdout === undefined || typeof stdout === 'string') &&
        (stderr === undefined || typeof stderr === 'string') &&
        (final_text === undefined || typeof final_text === 'string') &&
        (answer === undefined || typeof answer === 'string')) {
      return { attempt, native_json, stdout, stderr, final_text, answer,
        ...(artifact_status !== undefined ? { artifact_status: decodeArtifactStatus(artifact_status) } : {}) };
    }
  }
  throw new SshLookupReplyError('malformed_reply', 'SSH lookup reply has invalid native evidence');
}

function decodeArtifactStatus(value: unknown): Record<string, LookupArtifactStatus> {
  if (!isRecord(value)) throw new SshLookupReplyError('malformed_reply', 'SSH lookup has invalid artifact availability');
  const result: Record<string, LookupArtifactStatus> = {};
  for (const name of Object.keys(SSH_EVIDENCE_FILES)) {
    const status = value[name];
    if (status !== 'available' && status !== 'missing' && status !== 'too_large' && status !== 'unreadable') {
      throw new SshLookupReplyError('malformed_reply', `SSH lookup has invalid artifact availability for ${name}`);
    }
    result[name] = status;
  }
  return result;
}

/** Decodes one lookup reply from stdout after the SSH transport completed successfully. */
export function decodeSshLookupReply(stdout: string, workerId: string, jobId: string): SshLookupReply {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (cause: unknown) {
    throw new SshLookupReplyError('malformed_reply', 'SSH lookup reply is not valid JSON', { cause });
  }

  if (!isRecord(value) || value['schema'] !== SSH_LOOKUP_SCHEMA) {
    throw new SshLookupReplyError('malformed_reply', 'SSH lookup reply has an invalid schema');
  }
  const { worker_id, job_id, status, result, evidence } = value;
  if (typeof worker_id !== 'string' || worker_id.trim() === '' || typeof job_id !== 'string' || job_id.trim() === '') {
    throw new SshLookupReplyError('malformed_reply', 'SSH lookup reply requires worker_id and job_id');
  }
  if (worker_id !== workerId) {
    throw new SshLookupReplyError('worker_mismatch', 'SSH lookup reply names a different worker');
  }
  if (job_id !== jobId) {
    throw new SshLookupReplyError('job_id_mismatch', 'SSH lookup reply names a different job');
  }

  if (status !== 'finished' && (result !== undefined || evidence !== undefined)) {
    throw new SshLookupReplyError('malformed_reply', 'Only a finished SSH lookup reply can include a result or evidence');
  }
  switch (status) {
    case 'missing':
      return { worker_id, job_id, status: 'execution_unknown', reason: 'record_missing' };
    case 'accepted':
    case 'running':
      return { worker_id, job_id, status };
    case 'finished': {
      if (!isRecord(result)) {
        throw new SshLookupReplyError('malformed_reply', 'Finished SSH lookup reply requires a result');
      }
      const { code, body } = result;
      if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 255 || !isRecord(body)) {
        throw new SshLookupReplyError('malformed_reply', 'Finished SSH lookup reply has an invalid exit code or result body');
      }
      const decodedEvidence = decodeEvidence(evidence);
      return { worker_id, job_id, status, result: { code, body }, ...(decodedEvidence !== undefined ? { evidence: decodedEvidence } : {}) };
    }
    default:
      throw new SshLookupReplyError('malformed_reply', 'SSH lookup reply has an unknown status');
  }
}
