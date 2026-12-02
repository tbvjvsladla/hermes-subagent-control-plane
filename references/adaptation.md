# Codex 프로젝트 로컬 적용 기록

원본: `seed/hermes-subagent-control-plane` v4.3.0 (AhnSangHun, MIT).

- `origin/claude-code-control`: `1f09b96f5659f0008131fa381ad679e666dca11d`
- `origin/codex-cli-control`: `d80eac0fc85b6b607d42e1574b4c84f5a822eb17`

두 브랜치를 checkout/변경하지 않고 읽어 실제 CLI 호출, preflight → discovery → bounded action → 직접 검증, 실행자 무결성·부분 결과 보존 규율을 이식했다. 단순 문자열 치환 사본이 아니다. Hermes 도구·Slack/게이트웨이·특정 과거 업무 사례는 가져오지 않았다. 원본 파일의 해시 manifest를 변경 설치본의 manifest로 재사용하지 않는다.

지휘자는 val_agent Codex 전용이며 워커 기본 Claude Code, 명시 요청 시 Codex CLI다. 하나의 로컬 스킬이 두 provider를 선택하므로 공통 규칙을 중복 설치하지 않는다. 원본의 Agent Card는 필수가 아니며 현재 워커의 실제 AGENTS.md → CLAUDE.md·규칙 체인으로 확인한다. 카드 부재를 보고 후 실제 진입문서로 판단하는 원본 common-rules §B 원칙을 따른다.

2026-11-14 개정(v1.4.0, 과업 `inner-harness-agnostic-261114151405`): 이너 하네스 애그노스틱 정책에 따라 지휘자는 val_agent의 현재 이너 하네스(Codex 또는 Claude Code)다. 위 문단은 최초 설치 당시의 기록으로 보존한다. 정본은 `skills/worker-agent-control/`이고 각 하네스 발견 경로는 심볼릭 링크다.

2026-11-18 개정(v1.5.0, 과업 `evs-rust-native-261118054736` 사용자 결정 U7): 워커 프로젝트 easy-vllm-simulator의 메인↔서브 A2A 평면을 읽기 전용으로 검토했다. 검토 대상은 `terraforming_node` `references/orchestration/a2a_relay.md`, relay의 `pending_hitl.json`과 `## 이어받기` 조립, 그리고 "답의 존재는 승인이 아니다"·"기술 feedback은 답이 아니다"·승인 대필 금지 규칙이다.
- 다음 원칙을 이 스킬에 맞게 옮겼다: 질문 블록·답 원문 전사·같은 세션 재개, 답≠승인, 거부를 사건으로 다루기, 신호≠사용자 취소.
- 워커 고유의 vLLM 리포트 스키마, 러너 사다리 회전, 서브 overlay 배달, 캠페인 셀 술어는 가져오지 않았다. 도메인 전용이거나 조용한 대체 금지·스킬 독립성 규칙과 충돌하기 때문이다.

2026-11-28 개정(v1.6.0, 과업 `worker-profile-restore-261128174721`): 과업 `three-worker-connection-261106101317`(v1.2.0)에서 넣은 여러 워커 프로필(`workers`, `--worker`, `--config`, `selftest_discover.py`)이 공개 정본 `skills/`로 옮겨지지 않아, 그 형식의 로컬 설정에서 discover.py가 KeyError로 멈췄다. 1.5.0 위에 다시 넣었다. 단일 설정·예시 대체·경로 지정 전 거부는 1.5.0대로 두고, `claude_discovery_max_turns`는 Claude discovery에서만 요구한다. 공개본 생성기의 워커별 경로 가리기도 함께 복원했다.

2026-11-29 개정(v1.7.0, 과업 `wac-agy-worker-261129203943`): Antigravity CLI(agy) 1.5.20을 세 번째 워커 provider로 더했다. 최종 계약(연결 확인 receipt, 실행자 기록, 거부 목록, 워커 질문 중계, 같은 native 세션 재개)은 Claude Code·Codex와 같고, 강제 수단은 agy 방식이다.
- 연결 확인은 `--settings` 세션 deny, stream-json의 거부 판정, 사후 Git 비교로 제한한다. 본작업은 세션 설정과 실행기의 선택 `write_boundary`(사후 Git 대조)로 범위를 둔다. 전역 agy 설정은 바꾸지 않는다.
- 강제 강도의 한계: 세션 deny 규칙은 OS 격리가 아니다. 문서가 정한 규칙 종류 밖의 도구(예: 이미지 생성, 일정)는 규칙으로 막지 않는다.
- agy capacity 재시도 래퍼는 관측된 capacity 오류가 없어 만들지 않았다.
- 적용의 선택: 인증 상태 명령이 없어 `agy models`(인증이 필요한 서버 목록)를 인증 사전점검으로 쓴다. `json` 출력에는 모델이 없어 stream-json의 `init.model`만 주 모델 근거로 쓴다. effort는 이벤트에 없어 `effort_observed: false`다.

2026-12-02 개정(v2.0.0, 사용자 결정 `wac-v2-ts-adapter-261202161400`): 난이도 판단(`S/L0~L4`)·Provider별 예산표·재호출 가드레일을 공통 추상화 계층(`scripts/src/core/`)으로 정리하고, Claude Code·Codex CLI·Antigravity CLI를 3종 어댑터(`scripts/src/adapters/{claude,codex,agy}.ts`)로 분리한 Node 24+ zero-deps TypeScript 통합 CLI(`scripts/cli.ts`)를 도입했다.
- **비차단 소프트 가드레일(`continuation_guidance`)**: 재호출은 정상 운용의 일부로 보고 횟수나 예산 조정 때문에 거부하지 않는다. `resume --budget-override`로 예산 증액을 허용해 `budget_adjustments[]`에 감사 기록을 남기고, `soft_resume_limit`(기본 5회) 도달·초과 시 차단 대신 무한 호출 점검용 추가 지침을 회신한다.
- **Provider별 예산 하한과 정직한 미지원 표기**: Claude `maxTurns >= 6`, AGY `--print-timeout >= 60s`(콜드 스타트 실측 8~12초 반영), Codex `attempt_timeout_seconds >= 120s` 하한을 권장표·상향 계산에 적용하되, 호출자가 `request.json`에 명시한 테스트용 타임아웃은 입력 오류로 거부하지 않는다. 미지원 knob은 `unsupportedKnobs`로 보고하고 `claude`·`agy`의 미관측 capacity 자동 추정은 계속 금지한다.
- **하위 호환 유지**: 기존 `discover.py`, `run_codex.py`, `task_executor.mjs`와 회귀 테스트 113건을 그대로 보존한다.

원본의 파일 기반 auth preflight 대신 CLI native auth status를 사용한다. 현재 인증·모델·권한·환경은 상속하며 HOME이나 CODEX_HOME을 다른 변수로 바꾸지 않는다. 원본의 일괄 dot-directory 제한 주장·고정 재시도 금지·기계적 grade 예산을 현재 Codex의 보편 규칙으로 복제하지 않았다. 권한과 재개는 실제 CLI·사용자 정책·워커 헌장이 우선한다.

공식 문서(2026-11-03 실제 열람):

- [Build skills](https://learn.chatgpt.com/docs/build-skills): 프로젝트 `.agents/skills`, name·description 포함 SKILL.md, 선택적 agents/openai.yaml, 명시/자동 선택. 신규 스킬은 자동 감지되며 보이지 않을 때 재시작한다.
- [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode): `codex exec`, `-C`, read-only sandbox, JSONL 이벤트, `-o` 최종 응답, JSON schema, 기존 인증 재사용. 설치된 `codex exec --help`와 `claude --help`도 대조했다.

공식 문서(2026-11-29 열람, 위 과업의 interview 「확인한 사실」): [Headless 모드](https://antigravity.google/docs/cli/headless/), [권한](https://antigravity.google/docs/permissions?tab=cli), [설정](https://antigravity.google/docs/settings?tab=cli).

- 입력과 출력: 프롬프트는 `-p` 인자이고 stdin은 `--input-format stream-json`에서만 쓴다. `json` 출력 키는 `conversation_id`·`status`·`response`·`error`·`num_turns`·`usage`이고 model이 없다. `stream-json` init에는 `cwd`·`permission_mode`가 있고, `--model`을 주면 `model`도 있다. result의 `response`는 현재 턴만 담는다.
- 재개와 권한: 재개는 `--conversation <id>`다. 읽기 전용 도구 제한 플래그는 없고 allow/ask/deny 규칙(Deny>Ask>Allow)으로 제한한다. headless에서 거부된 도구는 soft-deny되며, exit 0에 stderr 알림만 남고 JSON 필드는 없다고 적혀 있다.
- 인증·예산·종료: 인증 상태 명령은 없고, 인증되지 않았으면 `authentication required` 오류로 끝난다. 턴 예산은 없고 `--print-timeout`만 있다. 알 수 없는 모델은 대체 없이 exit 1, `status` `ERROR`로 끝난다.
- `--settings`가 세션 전용이고 저장되지 않는다는 것은 설치본 `agy --help`에서 확인했다.

관측(2026-11-29, agy 1.5.20, 모델 `gemini-4-neon-medium`, effort medium, val_agent 밖의 임시 Git 저장소) 중 문서와 다르거나 문서에 없는 것:

1. `--settings`의 병합: 세션 deny가 사용자 settings의 allow(`command(ls)` 등)보다 이겼다. 문서에는 병합 방식이 없다.
2. 거부의 모양: 문서는 headless 거부를 stderr 알림으로만 설명한다. 관측에서는 거부된 도구 단계가 stream-json에 `state: ERROR`로 남았고, `tool_info.error.message`는 `permission check failed for …`였다.
   - deny 규칙은 `… Matches user-configured deny rule.`이었고 stderr가 비었다.
   - ask 규칙은 `… user denied permission for …`이었다. 응답이 비면 stderr에 `jetski: no output produced — … auto-denied. …` 알림이 남았다. 이 알림 문구는 문서에 없다.
   - 모두 exit 0이었다.
3. 시간 초과 상태: `--print-timeout` 만료는 exit 3, `result.status: ERROR`, `finished_reason: print_timeout`이었고 stderr에 `AGY_ERROR: {"status":"DEADLINE_EXCEEDED","reason":"print_timeout",…}`가 남았다. 문서에는 만료 때의 동작이 없다.
4. print 모드의 권한: init의 `permission_mode`는 `request-review`였지만, 기본 print 모드에서 workspace 안 파일 쓰기가 묻지 않고 실행됐다.

실제 설치·검증 근거는 task_id `codex-worker-control-261103192138`의 docs/interview·plan·devlog·checklist에 있다. 이 파일의 설명만으로 실제 호출이나 자동 스킬 선택 성공을 주장하지 않는다. 1.7.0 agy 관측의 원시 출력은 task_id `wac-agy-worker-261129203943`의 devlog에 있고, 1.7.0의 실호출 검증 근거는 같은 과업의 checklist에 적는다.
