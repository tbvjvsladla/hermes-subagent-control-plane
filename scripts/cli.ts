#!/usr/bin/env node
/**
 * @fileoverview Unified v2.0.0 CLI for worker-agent-control (Node 24+ native TypeScript, zero deps).
 * Commands: adapters | budget | discover | run | resume | status | receipt
 */

import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { isProviderKind, listAdapters } from './src/adapters/registry.ts';
import { runDiscovery } from './src/core/discover.ts';
import { receiptJob, resumeJob, runJob, statusJob } from './src/core/executor.ts';
import { allocateBudget, isTaskGrade, VALID_GRADES } from './src/core/grades.ts';
import { InputError } from './src/core/types.ts';
import type { CodexPermissions } from './src/core/types.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..');

const USAGE = [
  'worker-agent-control v2.0.0 CLI (Node 24+ native TypeScript)',
  'Commands:',
  '  adapters',
  '  budget --provider <claude|codex|agy> --grade <S|L0|L1|L2|L3|L4>',
  '  discover --output-dir <dir> [--config <file>] [--worker <name>] [--provider <p>] [--workspace <dir>] [--task-summary <text>] [--model <id>] [--effort <level>] [--timeout <sec>] [--codex-permissions <read-only|inherit>]',
  '  run <job-dir> --request <request.json>',
  '  resume <job-dir> --request <request.json> [--budget-override <json-or-file>] [--answer <answer.json>]',
  '  status <job-dir>',
  '  receipt <job-dir> [--close-open <NOT_RUN|FAIL> --note <reason>]',
].join('\n');

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function needOption(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim() === '') {
    throw new InputError(`missing required option: ${flag}`);
  }
  return value;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      provider: { type: 'string' },
      grade: { type: 'string' },
      config: { type: 'string' },
      worker: { type: 'string' },
      workspace: { type: 'string' },
      'output-dir': { type: 'string' },
      'task-summary': { type: 'string' },
      timeout: { type: 'string' },
      'codex-permissions': { type: 'string', default: 'read-only' },
      model: { type: 'string' },
      effort: { type: 'string' },
      request: { type: 'string' },
      'budget-override': { type: 'string' },
      answer: { type: 'string' },
      'close-open': { type: 'string' },
      note: { type: 'string' },
    },
  });

  const [command, targetDir] = positionals;
  if (values.help || command === undefined) {
    process.stdout.write(`${USAGE}\n`);
    return values.help ? 0 : 2;
  }

  switch (command) {
    case 'adapters': {
      printJson({ version: '2.0.0', adapters: listAdapters() });
      return 0;
    }
    case 'budget': {
      const provider = needOption(values.provider, '--provider');
      const grade = needOption(values.grade, '--grade');
      if (!isProviderKind(provider)) {
        throw new InputError(`--provider must be claude, codex, or agy (got: ${provider})`);
      }
      if (!isTaskGrade(grade)) {
        throw new InputError(`--grade must be one of ${VALID_GRADES.join(', ')} (got: ${grade})`);
      }
      printJson(allocateBudget(provider, grade));
      return 0;
    }
    case 'discover': {
      const outputDir = needOption(values['output-dir'], '--output-dir');
      let timeoutSeconds: number | null = null;
      if (values.timeout !== undefined) {
        const parsed = Number(values.timeout);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new InputError(`--timeout must be a positive integer (got: ${values.timeout})`);
        }
        timeoutSeconds = parsed;
      }
      const codexPerms = values['codex-permissions'];
      if (codexPerms !== 'read-only' && codexPerms !== 'inherit') {
        throw new InputError('--codex-permissions must be read-only or inherit');
      }
      const out = await runDiscovery({
        skillRoot: SKILL_ROOT,
        configPath: values.config ?? null,
        worker: values.worker ?? null,
        provider: values.provider ?? null,
        workspace: values.workspace ?? null,
        outputDir,
        timeoutSeconds,
        codexPermissions: codexPerms as CodexPermissions,
        model: values.model ?? null,
        effort: values.effort ?? null,
        taskSummary: values['task-summary'] ?? null,
      });
      printJson({ ok: out.ok, ...out.receipt });
      return out.ok ? 0 : 1;
    }
    case 'run': {
      const jobDir = needOption(targetDir, '<job-dir>');
      const reqFile = needOption(values.request, '--request');
      const res = await runJob(jobDir, reqFile);
      printJson(res.body);
      return res.code;
    }
    case 'resume': {
      const jobDir = needOption(targetDir, '<job-dir>');
      const reqFile = needOption(values.request, '--request');
      const res = await resumeJob(jobDir, reqFile, values.answer ?? null, values['budget-override'] ?? null);
      printJson(res.body);
      return res.code;
    }
    case 'status': {
      const jobDir = needOption(targetDir, '<job-dir>');
      const res = statusJob(jobDir);
      printJson(res.body);
      return res.code;
    }
    case 'receipt': {
      const jobDir = needOption(targetDir, '<job-dir>');
      const closeOpen = values['close-open'] ?? null;
      if (closeOpen !== null && closeOpen !== 'NOT_RUN' && closeOpen !== 'FAIL') {
        throw new InputError('--close-open must be NOT_RUN or FAIL');
      }
      const res = receiptJob(jobDir, closeOpen, values.note ?? null);
      printJson(res.body);
      return res.code;
    }
    default: {
      throw new InputError(`unknown command: ${command}\n${USAGE}`);
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const code = err instanceof InputError ? 2 : 1;
    const message = err instanceof Error ? err.message : String(err);
    printJson({ ok: false, error: message });
    process.exitCode = code;
  });
