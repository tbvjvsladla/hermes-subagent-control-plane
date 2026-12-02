/**
 * @fileoverview Non-blocking continuation guidance and infinite-loop soft guardrail.
 * Re-invocation is expected and never rejected by count; the guardrail returns actionable advisory text.
 */

import { DEFAULT_SOFT_RESUME_LIMIT, scaleBudgetForReinvocation } from './grades.ts';
import type { CurrentBudgetSnapshot } from './grades.ts';
import type { BudgetOverride, ContinuationGuidance, ContinuationReason, ProviderKind } from './types.ts';

/** Inputs for evaluating continuation guidance after any job run, resume, or status inspection. */
export interface GuardrailInput {
  readonly provider: ProviderKind;
  readonly state: string;
  readonly resumeCount: number;
  readonly softGuardrailLimit?: number;
  readonly currentBudget: CurrentBudgetSnapshot;
}

function classifyReason(state: string): ContinuationReason {
  switch (state) {
    case 'budget_exhausted':
      return 'budget_exhausted';
    case 'capacity_deferred':
      return 'capacity_deferred';
    case 'input_required':
      return 'input_required';
    case 'timeout_checkpoint':
      return 'timeout_checkpoint';
    case 'returned':
    case 'returned_with_denials':
      return 'completed';
    default:
      return 'terminal_failure';
  }
}

/**
 * Evaluates continuation guidance and soft infinite-loop guardrail state.
 * Never blocks execution: when resumeCount reaches softGuardrailLimit, adds an explicit orchestrator warning.
 */
export function evaluateContinuationGuidance(input: GuardrailInput): ContinuationGuidance {
  const limit = input.softGuardrailLimit ?? DEFAULT_SOFT_RESUME_LIMIT;
  const reason = classifyReason(input.state);
  const needsReinvocation =
    reason === 'budget_exhausted' ||
    reason === 'capacity_deferred' ||
    reason === 'input_required' ||
    reason === 'timeout_checkpoint';
  const guardrailTriggered = input.resumeCount >= limit;

  let recommendedBudget: BudgetOverride | null = null;
  if (reason === 'budget_exhausted' || reason === 'timeout_checkpoint') {
    recommendedBudget = scaleBudgetForReinvocation(input.provider, input.currentBudget);
  }

  let baseAdvisory: string;
  switch (reason) {
    case 'budget_exhausted':
      baseAdvisory =
        '예산 체크포인트에 도달해 작업이 열려 있습니다. 부분 산출물을 확인한 뒤 동일 native 세션으로 재호출(`resume --budget-override`)하세요(예산 축소 금지).';
      break;
    case 'timeout_checkpoint':
      baseAdvisory =
        '실행 시간 초과로 체크포인트에 멈췄으나 native 세션이 보존되었습니다. 저장된 진행과 남은 작업을 확인한 뒤 상향 예산(`resume --budget-override`)으로 재호출하세요.';
      break;
    case 'capacity_deferred':
      baseAdvisory =
        '모델 capacity 오류로 동일 native 세션이 보존되었습니다. 백오프 후 동일 요청으로 다음 묶음을 재호출하세요.';
      break;
    case 'input_required':
      baseAdvisory =
        '워커가 사람 확인 질문을 반환하고 대기 중입니다. 질문 원문을 사용자에게 중계하고 답 JSON으로 `resume --answer`를 호출하세요.';
      break;
    case 'completed':
      baseAdvisory = '네이티브 반환이 완료되었습니다. 실제 변경 파일·권한 거부·검사 근거를 대조해 업무 완료를 판정하세요.';
      break;
    case 'terminal_failure':
    default:
      baseAdvisory = '종료 실패 상태입니다. 원시 로그·실패 원인을 확인하고 필요한 경우 새 job 또는 수정된 조건으로 실행하세요.';
      break;
  }

  const guardrailNote = guardrailTriggered
    ? ` [무한 호출 방지 가드레일 안내: 누적 재호출 ${input.resumeCount}회 ≥ 기준 ${limit}회. 재호출은 차단하지 않으나, 추가 재호출 전 부분 산출물·원인·작업 범위 분리 여부를 점검하고 필요 시 사용자에게 확인하세요.]`
    : '';

  return {
    needsReinvocation,
    reason,
    resumeCount: input.resumeCount,
    softGuardrailLimit: limit,
    guardrailTriggered,
    advisory: baseAdvisory + guardrailNote,
    recommendedBudget,
  };
}
