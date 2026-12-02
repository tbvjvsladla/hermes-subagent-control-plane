/**
 * @fileoverview Harness-neutral difficulty grade engine and provider-specific budget allocation table.
 * Enforces the scope ⊥ budget invariant: never shrink budget on exhaustion; scale up within safe ceilings.
 */

import { InputError } from './types.ts';
import type { BudgetAllocation, BudgetOverride, ControlPattern, ProviderKind, TaskGrade } from './types.ts';

/** Ordered list of supported difficulty grades. */
export const VALID_GRADES: readonly TaskGrade[] = ['S', 'L0', 'L1', 'L2', 'L3', 'L4'];

/** Default soft guardrail threshold for cumulative resume counts (non-blocking). */
export const DEFAULT_SOFT_RESUME_LIMIT = 5;

/** Provider minimum floors for recommended/auto-scaled allocations (never reject explicit test inputs). */
export const PROVIDER_BUDGET_FLOORS = {
  claudeMinTurns: 6,
  agyMinPrintTimeoutSeconds: 60,
  codexMinAttemptTimeoutSeconds: 120,
} as const;

/** Safe per-attempt scale-up ceilings to prevent runaway single-attempt allocations. */
export const PROVIDER_SCALE_CEILINGS = {
  claudeMaxTurns: 120,
  agyMaxPrintTimeoutSeconds: 1800,
  attemptTimeoutSeconds: 3600,
} as const;

interface GradeSpec {
  readonly controlPattern: ControlPattern;
  readonly claudeTurns: number;
  readonly claudeTimeoutSeconds: number;
  readonly codexTimeoutSeconds: number;
  readonly agyPrintTimeoutSeconds: number;
}

const GRADE_TABLE: Readonly<Record<TaskGrade, GradeSpec>> = {
  S: {
    controlPattern: 'handshake',
    claudeTurns: 10,
    claudeTimeoutSeconds: 180,
    codexTimeoutSeconds: 180,
    agyPrintTimeoutSeconds: 90,
  },
  L0: {
    controlPattern: 'bounded',
    claudeTurns: 8,
    claudeTimeoutSeconds: 180,
    codexTimeoutSeconds: 240,
    agyPrintTimeoutSeconds: 90,
  },
  L1: {
    controlPattern: 'bounded',
    claudeTurns: 16,
    claudeTimeoutSeconds: 300,
    codexTimeoutSeconds: 420,
    agyPrintTimeoutSeconds: 150,
  },
  L2: {
    controlPattern: 'bounded',
    claudeTurns: 26,
    claudeTimeoutSeconds: 600,
    codexTimeoutSeconds: 900,
    agyPrintTimeoutSeconds: 300,
  },
  L3: {
    controlPattern: 'background_watch',
    claudeTurns: 42,
    claudeTimeoutSeconds: 1200,
    codexTimeoutSeconds: 1500,
    agyPrintTimeoutSeconds: 600,
  },
  L4: {
    controlPattern: 'relay_hitl',
    claudeTurns: 64,
    claudeTimeoutSeconds: 1800,
    codexTimeoutSeconds: 1800,
    agyPrintTimeoutSeconds: 900,
  },
};

/** Checks whether an arbitrary value is a supported TaskGrade. */
export function isTaskGrade(value: unknown): value is TaskGrade {
  return typeof value === 'string' && (VALID_GRADES as readonly string[]).includes(value);
}

/** Allocates a provider-aware initial budget from a difficulty grade, honoring floors and honest unsupported knobs. */
export function allocateBudget(
  provider: ProviderKind,
  grade: TaskGrade,
  overrides: BudgetOverride = {},
): BudgetAllocation {
  if (!isTaskGrade(grade)) {
    throw new InputError(`unknown task grade: ${String(grade)}`);
  }
  const spec = GRADE_TABLE[grade];
  const backoffSeconds = overrides.backoff_seconds ?? 15;
  const softResumeLimit = overrides.soft_resume_limit ?? DEFAULT_SOFT_RESUME_LIMIT;

  switch (provider) {
    case 'claude': {
      const maxTurns = Math.max(PROVIDER_BUDGET_FLOORS.claudeMinTurns, overrides.max_turns ?? spec.claudeTurns);
      const attemptTimeoutSeconds = Math.max(60, overrides.attempt_timeout_seconds ?? spec.claudeTimeoutSeconds);
      const burstSeconds = Math.max(attemptTimeoutSeconds + backoffSeconds + 60, overrides.burst_seconds ?? attemptTimeoutSeconds * 2);
      return {
        provider,
        grade,
        controlPattern: spec.controlPattern,
        maxTurns,
        printTimeoutSeconds: null,
        attemptTimeoutSeconds,
        burstSeconds,
        additionalCapacityAttempts: 0,
        backoffSeconds,
        softResumeLimit,
        unsupportedKnobs: ['print_timeout_seconds', 'capacity_auto_retry'],
      };
    }
    case 'codex': {
      const attemptTimeoutSeconds = Math.max(
        PROVIDER_BUDGET_FLOORS.codexMinAttemptTimeoutSeconds,
        overrides.attempt_timeout_seconds ?? spec.codexTimeoutSeconds,
      );
      const additionalCapacityAttempts = overrides.additional_capacity_attempts ?? 2;
      const burstSeconds = Math.max(
        attemptTimeoutSeconds + backoffSeconds + 60,
        overrides.burst_seconds ?? attemptTimeoutSeconds * 2 + backoffSeconds * 3,
      );
      return {
        provider,
        grade,
        controlPattern: spec.controlPattern,
        maxTurns: null,
        printTimeoutSeconds: null,
        attemptTimeoutSeconds,
        burstSeconds,
        additionalCapacityAttempts,
        backoffSeconds,
        softResumeLimit,
        unsupportedKnobs: ['max_turns', 'print_timeout_seconds'],
      };
    }
    case 'agy': {
      const printTimeoutSeconds = Math.max(
        PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds,
        overrides.print_timeout_seconds ?? spec.agyPrintTimeoutSeconds,
      );
      const minAttempt = printTimeoutSeconds + 60;
      const attemptTimeoutSeconds = Math.max(minAttempt, overrides.attempt_timeout_seconds ?? minAttempt);
      const burstSeconds = Math.max(attemptTimeoutSeconds + backoffSeconds + 60, overrides.burst_seconds ?? attemptTimeoutSeconds * 2);
      return {
        provider,
        grade,
        controlPattern: spec.controlPattern,
        maxTurns: null,
        printTimeoutSeconds,
        attemptTimeoutSeconds,
        burstSeconds,
        additionalCapacityAttempts: 0,
        backoffSeconds,
        softResumeLimit,
        unsupportedKnobs: ['max_turns', 'capacity_auto_retry'],
      };
    }
    default: {
      throw new InputError(`unsupported provider: ${String(provider)}`);
    }
  }
}

/** Snapshot of current effective numeric budgets used to compute scale-up recommendations. */
export interface CurrentBudgetSnapshot {
  readonly maxTurns: number | null;
  readonly printTimeoutSeconds: number | null;
  readonly attemptTimeoutSeconds: number;
  readonly backoffSeconds: number;
  readonly burstSeconds: number;
}

/**
 * Recommends a scaled-up budget after budget exhaustion or timeout.
 * Never shrinks budget (scope ⊥ budget); enforces cold-start floors and safe ceilings.
 */
export function scaleBudgetForReinvocation(
  provider: ProviderKind,
  current: CurrentBudgetSnapshot,
): BudgetOverride {
  const scaleUp = (value: number, floor: number, ceiling: number): number => {
    const grown = Math.ceil(value * 1.5);
    return Math.min(ceiling, Math.max(floor, grown));
  };

  switch (provider) {
    case 'claude': {
      const baseTurns = current.maxTurns ?? PROVIDER_BUDGET_FLOORS.claudeMinTurns;
      const nextTurns = scaleUp(baseTurns, PROVIDER_BUDGET_FLOORS.claudeMinTurns, PROVIDER_SCALE_CEILINGS.claudeMaxTurns);
      const nextAttempt = scaleUp(current.attemptTimeoutSeconds, 120, PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds);
      const nextBurst = Math.max(current.burstSeconds, nextAttempt + current.backoffSeconds + 60);
      return {
        max_turns: nextTurns,
        attempt_timeout_seconds: nextAttempt,
        burst_seconds: nextBurst,
        reason: 'scale_up_after_budget_exhaustion',
      };
    }
    case 'agy': {
      const basePrint = current.printTimeoutSeconds ?? PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds;
      const nextPrint = scaleUp(basePrint, PROVIDER_BUDGET_FLOORS.agyMinPrintTimeoutSeconds, PROVIDER_SCALE_CEILINGS.agyMaxPrintTimeoutSeconds);
      const nextAttempt = Math.min(
        PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds,
        Math.max(nextPrint + 60, current.attemptTimeoutSeconds),
      );
      const nextBurst = Math.max(current.burstSeconds, nextAttempt + current.backoffSeconds + 60);
      return {
        print_timeout_seconds: nextPrint,
        attempt_timeout_seconds: nextAttempt,
        burst_seconds: nextBurst,
        reason: 'scale_up_after_print_timeout',
      };
    }
    case 'codex': {
      const nextAttempt = scaleUp(
        current.attemptTimeoutSeconds,
        PROVIDER_BUDGET_FLOORS.codexMinAttemptTimeoutSeconds,
        PROVIDER_SCALE_CEILINGS.attemptTimeoutSeconds,
      );
      const nextBurst = Math.max(current.burstSeconds, nextAttempt + current.backoffSeconds + 60);
      return {
        attempt_timeout_seconds: nextAttempt,
        burst_seconds: nextBurst,
        reason: 'scale_up_after_timeout',
      };
    }
    default: {
      throw new InputError(`unsupported provider: ${String(provider)}`);
    }
  }
}
