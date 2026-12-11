import * as fs from 'node:fs';
import * as path from 'node:path';

import { isRecord } from '../adapters/common.ts';
import { InputError } from './types.ts';

/** Distinguishes missing files from access, filesystem and format errors. */
export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Reads a JSON object and retains path context for malformed input. */
export function readSshJson(filePath: string): Record<string, unknown> {
  const contents = fs.readFileSync(filePath, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InputError(`cannot decode JSON in ${filePath}: ${detail}`);
  }
  if (!isRecord(value)) throw new InputError(`expected a JSON object in ${filePath}`);
  return value;
}

/** Flushes a directory entry before the process reports it to another system. */
export function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Publishes a private JSON file atomically in a directory owned by one writer. */
export function publishSshJson(filePath: string, value: unknown): void {
  const temp = `${filePath}.writing`;
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600, flush: true });
  fs.renameSync(temp, filePath);
  syncDirectory(path.dirname(filePath));
}
