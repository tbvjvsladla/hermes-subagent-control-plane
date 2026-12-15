# 중립 작업 실행기

Node.js 24+ 기본 모듈만 사용하는 통합 TypeScript CLI `scripts/cli.ts`(`scripts/src/core/` + `scripts/src/adapters/{claude,codex,agy}.ts`)와 하위 호환 실행기 `scripts/task_executor.mjs`다. 하나의 공개 요청을 기존 Claude Code·Codex·Antigravity CLI(agy)로 실행하고 stdout/stderr·PID·native session·첫 종료 결과와 중립 실행 receipt를 남긴다. 실제 평가·main/sub 배치·작업 흐름 제어는 호출자가 소유한다. 이 실행기는 다른 도구를 선택하거나 부르지 않는다.

```bash
# v2.0.0 통합 TypeScript CLI (권장: 어댑터·예산표·--budget-override·비차단 continuation_guidance 지원)
node <skill-dir>/scripts/cli.ts adapters
node <skill-dir>/scripts/cli.ts budget --provider <claude|codex|agy> --grade <S|L0|L1|L2|L3|L4>
node <skill-dir>/scripts/cli.ts run <새-job-dir> --request <request.json>
node <skill-dir>/scripts/cli.ts status <job-dir>
node <skill-dir>/scripts/cli.ts resume <같은-job-dir> --request <같은-request.json> [--budget-override <json-or-file>] [--answer <answer.json>]
node <skill-dir>/scripts/cli.ts receipt <job-dir> [--close-open <NOT_RUN|FAIL> --note <이유>]

# 하위 호환 1.x 진입점
node <skill-dir>/scripts/task_executor.mjs run <새-job-dir> --request <request.json>
node <skill-dir>/scripts/task_executor.mjs status <job-dir>
node <skill-dir>/scripts/task_executor.mjs resume <같은-job-dir> --request <같은-request.json>
node <skill-dir>/scripts/task_executor.mjs resume <같은-job-dir> --request <같은-request.json> --answer <answer.json>
node <skill-dir>/scripts/task_executor.mjs receipt <job-dir>
```

`run`/`resume`는 foreground의 한정된 실행 묶음이다. 호스트의 진행 세션으로 관측한다. 종료 0은 native 성공 반환(`permission_denials` 수를 확인한다), 75는 열린 체크포인트(capacity, 턴 예산이나 agy `print_timeout`, 세션 관측된 `timeout_checkpoint`, 또는 워커 질문 `input_required`), 1은 실행 실패, 2는 잘못되거나 변경된 입력 또는 답이 필요한 재개(`answer_required`), 3은 중복/lock/종료된 작업 등 재실행 거부, 4는 실행 중이거나 종료가 불명확해 기동하지 않았다는 뜻이다. 75이면 저장된 부분 결과와 상태를 확인하고 동일 요청으로 다음 묶음을 재개한다. v2.0.0 `cli.ts`는 `--budget-override`로 예산(`max_turns`, `print_timeout_seconds`, `attempt_timeout_seconds`, `burst_seconds` 등)을 조정해 재개할 수 있으며(`job.budget_adjustments[]` 감사 기록), `soft_resume_limit`(기본 5회) 초과 시에도 재호출을 거부하지 않고 `continuation_guidance`에 무한 호출 점검용 추가 지침을 회신한다. `input_required`면 질문을 사용자에게 중계하고, 답을 받은 뒤 `--answer`로 재개한다. 한 묶음의 한도가 과업 수명이 아니다.

## SSH 제출과 결과 조회

제어자와 워커 모두에 Node 24+와 같은 스킬을 준비한다. 제어자 로컬 설정의 `workers.<등록명>.ssh`에 기존 OpenSSH `alias`와 워커의 절대 실행 경로 `node`, `cli`, `config`를 지정한다. 워커 설정의 `ssh_receiver`에는 `worker_id`(제어자의 등록명), 작업 설치가 승인된 기존 `job_root`, `workspace`, `provider`, `executable`을 둔다. `workspace`, `job_root`, `executable`은 워커의 절대 경로다. `job_root`는 쓰기 경계에 맞게 워크스페이스 밖이나 Git이 무시하는 위치에 둔다. 설정과 상태 파일은 해당 SSH 계정의 작업 권한 아래에 둔다.

```bash
node <skill-dir>/scripts/cli.ts ssh-submit <새-intent-dir> --config <제어자.json> --worker <등록명> --request <request.json>
node <skill-dir>/scripts/cli.ts ssh-lookup <같은-intent-dir> --config <제어자.json>
```

요청의 `workspace`와 `provider.executable`은 승인된 워커 설정과 일치해야 한다. `prompt_file`은 제어자가 읽을 절대 경로다. 제어자는 고른 경로와 UUID, 요청과 프롬프트를 `intent.json`에 영속 기록하고 한 번 제출한다. 기존 의도 디렉터리에 대한 제출은 거절된다. SSH 접수 응답을 받지 못하면 같은 의도 디렉터리에서 조회한다. 제어자 연결 제한은 5초, 각 SSH 호출은 최대 10초, 복구 호출의 총 예산은 45초다.

워커는 요청과 등록 설정의 실제 작업공간 경로를 대조한다. `write_boundary`가 있으면 작업공간에 첫 작업 파일을 쓰기 전에 기존 Git 배치 검사를 적용한다. 해당 ID의 예약에는 원래 워커 정체성과 정규화 경로, 실행기 정보를 적는다. 분리 실행 프로세스는 그 예약을 다시 대조한 뒤 `accepted.json`을 저장하고 기존 v2 실행을 호출해 `result.json`에 원래 `code`와 `body`를 남긴다. 조회는 워커에서 대조, 읽기, 회신만 수행하며 제어자는 유효한 관측을 별개 파일로 남긴다. 응답의 `worker_id`는 워커 설정에서 읽고 제어자가 원래 등록명·ID를 확인한다.

| 조회 값 | 의미 |
| --- | --- |
| `accepted`, `running` | 접수 또는 시작이 기록됐다. `running`은 마지막 영속 상태다. |
| `finished` | 워커의 한 실행 호출이 종료됐다. `result.code`와 `result.body`에서 성공, 열린 체크포인트, 실패를 확인한다. 마지막 attempt의 `artifact_status`는 각 증거의 제공, 부재, 크기 제한 초과 또는 읽기 실패를 표시한다. 256 KiB 이하의 읽을 수 있는 `native.json`, stdout, stderr, 최종 응답 파일 및 실행기가 관측한 정규화 답변 `answer`를 반환한다. 선택 증거를 읽지 못한 경우에도 검증한 원래 결과를 반환한다. |
| `execution_unknown`, `reason: record_missing` | 같은 ID에 대한 유효한 `missing` 응답. 실행 여부를 보류하고 최초 ID를 보존한다. |
| `ok: false` | 전송 실패·시간 초과, 워커 입력 거절(`remote_input_error`), 워커 일반 실패(`remote_failed`), 등록 경로 변경, 응답 형식·정체성 불일치 등을 원래 ID와 오류 사유로 반환한다. |

조회 종료 코드 0은 `accepted`, `running`, `finished`를 관측했다는 뜻이다. 4는 같은 ID의 접수 파일 부재, 1은 조회 실패, 2는 호출 또는 워커 입력 오류다. 예약 뒤 접수 파일이 없는 경우도 기록 부재로 회신하며 파일 읽기 오류와 잘못된 JSON은 실패로 보고한다. 작업의 원래 실행 결과는 `result.code`에 별도로 남는다. 제어자는 제한 시간 동안 SSH 응답을 전용 임시 파일로 회수하고 처리 후 정리한다. SSH 오류 본문에 포함하는 진단은 최대 64 KiB다. 워커 종료나 저장 실패 뒤 상태를 확인할 수 없으면 같은 ID에서 조사하거나 보류한다.

## 입력

최상위 키는 아래와 정확히 같아야 한다. 예외는 선택 키 `write_boundary` 하나다(「쓰기 경계 (선택)」). schema는 `task-executor-request/2` 그대로이고, 그 키가 없는 요청은 정규화한 요청에도 키가 생기지 않는다. 그래서 키가 생기기 전에 고정된 job도 같은 요청으로 재개된다. 경로는 절대경로다. `request_identity`는 null 이외의 JSON을 그대로 receipt.identity로 반환한다. 공개 프롬프트만 전달하고 비공개 평가 정답이나 비밀값은 넣지 않는다.

```json
{
  "schema": "task-executor-request/2",
  "request_identity": {"attempt_id": "caller-owned-id"},
  "comparison_key": "caller-owned-input-environment-profile-boundary",
  "executor_id": "native-executor",
  "evidence_mode": "observed",
  "workspace": "/absolute/worker/project",
  "prompt_file": "/absolute/public-prompt.txt",
  "provider": {
    "kind": "claude",
    "executable": "/absolute/claude",
    "start_argv": ["-p", "--model", "{model}", "--effort", "{effort}", "--tools", "Read", "--allowedTools", "Read", "--max-turns", "{max_turns}", "--output-format", "stream-json", "--verbose"],
    "resume_argv": ["-p", "--resume", "{session_id}", "--model", "{model}", "--effort", "{effort}", "--tools", "Read", "--allowedTools", "Read", "--max-turns", "{max_turns}", "--output-format", "stream-json", "--verbose"]
  },
  "profile": {
    "main_profile_id": "caller-profile",
    "sub_profile_id": "caller-profile",
    "cli": "claude",
    "model": "caller-selected-model",
    "effort": "high",
    "expected_primary_models": null
  },
  "budget": {
    "attempt_timeout_seconds": 300,
    "additional_capacity_attempts": 2,
    "backoff_seconds": 15,
    "burst_seconds": 1200,
    "max_turns": 12
  }
}
```

agy 요청은 provider 블록이 다르다. `start_argv`·`resume_argv`는 둘 다 필수다. 이 예시의 `--print-timeout`은 위 `attempt_timeout_seconds`(300)보다 짧다.

```json
"provider": {
  "kind": "agy",
  "executable": "/absolute/agy",
  "start_argv": ["-p", "{prompt}", "--model", "{model}", "--effort", "{effort}", "--output-format", "stream-json", "--settings", "/absolute/session-settings.json", "--print-timeout", "240s"],
  "resume_argv": ["-p", "{prompt}", "--conversation", "{session_id}", "--model", "{model}", "--effort", "{effort}", "--output-format", "stream-json", "--settings", "/absolute/session-settings.json", "--print-timeout", "240s"]
}
```

`evidence_mode`는 실제 관측이면 `observed`, 가짜 자식으로 프로토콜을 검사하면 `fixture`다. 이 선언만으로 실제 실행을 증명하지 않는다. main/sub profile ID는 같은 문자열이어야 하며 이름이 같다는 사실만으로 실제 sub 실행을 증명하지 않는다.

Claude 계열의 미지정 model/effort는 **명시적인 null**로 둔다. 그 항목의 placeholder와 literal 선택 flag도 양쪽 argv에서 뺀다. Codex는 명시적인 model/effort 문자열이 필요하다. `expected_primary_models`는 호출자가 실행 전에 고정한 정식 주 모델 이름의 비어 있지 않은 중복 없는 배열 또는 null이다. 요청 alias를 정식 이름이라고 추정하지 않는다. 알 수 없으면 null이며 정확한 프로필 일치를 주장하지 않는다.

`provider.kind: codex`는 start/resume argv를 생략할 수 있다. 기본은 `exec --json -m {model} -c model_reasoning_effort={effort_json} -o {final_file} -`와 `exec resume`에 같은 인자 및 `{session_id}`를 넣는 형태다. Claude와 agy는 두 배열을 모두 제공한다. 지원 placeholder는 `{model}`, `{effort}`, `{effort_json}`, `{session_id}`, `{final_file}`, `{max_turns}`, `{workspace}`, agy 전용 `{prompt}`다. `{max_turns}`가 있으면 budget.max_turns도 양의 정수여야 한다.

`provider.kind: agy`의 템플릿 규칙은 다음과 같다.

- `{prompt}`는 agy에서만 받는다. 시작·재개 템플릿 모두에 `-p`·`--print`·`--prompt` 바로 뒤의 독립 토큰으로 정확히 한 번 있어야 한다. 다른 kind의 `{prompt}`는 입력 오류다.
- 두 템플릿에 `--output-format stream-json`(또는 `--output-format=stream-json`)이 정확히 한 번 있어야 한다. 실행기가 읽는 agy 출력은 이것뿐이다.
- 공통 금지 토큰(bypass flag·`--last`)에 더해 `--continue`·`-c`(마지막 대화 재개), `--add-dir`(workspace 밖 쓰기 영역), `--remote-agent`·`--remote-control`(원격 실행), `-i`·`--prompt-interactive`(대화형)를 거부한다. 긴 플래그는 `=` 꼴도 거부한다.
- 실행기는 `{prompt}` 자리에 이번 attempt가 보낼 텍스트(시작 프롬프트, 재개 안내 + 프롬프트, 재개 안내 + 질문과 답 블록)를 넣고 stdin을 빈 채로 닫는다.
- 한 인자의 Linux 상한(128 KiB) 때문에 채운 텍스트는 100 000바이트(UTF-8)를 넘을 수 없다. `run`은 재개 안내 + 프롬프트가 넘으면 job 폴더를 만들기 전에 입력 오류(종료 2)로 거부한다. `resume --answer`는 재개 안내 + 질문과 답 블록이 넘으면 답을 고정하기 전에 거부한다. 그 job은 `input_required`로 남으므로 더 짧은 답을 보낼 수 있다.
- 프롬프트가 인자로 가므로 같은 머신의 프로세스 목록과 `launch.json`·`job.json`의 argv에 그대로 보인다. 공개 프롬프트만 넣고 비밀값을 넣지 않는다.
- agy의 미지정 model/effort도 Claude처럼 명시적인 null로 두고, 그 자리표시와 선택 flag를 양쪽 argv에서 뺀다. `profile.cli`는 비어 있지 않은 문자열이면 되고 실행기는 `provider.kind`와 대조하지 않는다.

재개 배열에서 native resume 동사/flag와 session placeholder만 빼면 시작 배열과 **토큰·순서·flag/value 연결이 동일**해야 한다. agy의 재개 꼴은 `--conversation {session_id}`·`--conversation={session_id}`와 기존 `--resume`·`-r`이다. 같은 요청·프롬프트·경로·프로필·권한을 유지한다. 답 재개도 요청과 프롬프트를 바꾸지 않는다. 불변 답 기록만 더해지며, 그 재개의 stdin(agy에서는 `{prompt}` 인자)은 재개 안내와 질문·답 원문 블록이다(원 프롬프트는 이미 native 세션에 있다). shell 문자열은 실행하지 않고 argv 배열과 stdin(agy는 `{prompt}` 인자)을 사용한다. 인증·환경·기존 native 설정은 상속하며 전역 설정은 수정하지 않는다. bypass flag·`--last`는 거부한다. 도구 제한은 전체 OS sandbox가 아니다. 실제 CLI 지원 인자는 설치본 help로 확인한다.

예산은 attempt_timeout_seconds ≥1, additional_capacity_attempts 0–10, backoff_seconds ≥0이며 burst_seconds는 attempt timeout + backoff보다 커야 한다. 이 설정은 자동 무제한 재시도를 만들지 않는다.

## 쓰기 경계 (선택)

요청 최상위의 선택 키 `write_boundary`는 workspace 상대 경로 접두어의 비어 있지 않은 배열이다. 절대경로, 역슬래시, 빈 조각·`.`·`..` 조각, 끝 `/`를 뺀 뒤의 중복은 거부한다. 접두어는 경로 조각 단위로 맞춘다. provider와 무관하며 `git` 실행 파일이 필요하다.

- 키가 있으면 workspace가 Git 작업 트리의 루트여야 한다. job 폴더가 workspace 안이면 Git이 무시하는 경로여야 한다. 실행기 자신의 파일이 워커의 쓰기로 세지지 않게 하기 위해서다. 어긋나면 job 폴더를 만들기 전에 입력 오류다. 재개에서 경계 값을 바꾸면 `changed_input`이다.
- 각 attempt 기동 전에 기준선을 `git.before.json`에, 종료 뒤 같은 값을 `git.after.json`에 남긴다.
  - `HEAD`(첫 커밋 전이면 null).
  - `git status --porcelain=v1 --untracked-files=all -z`.
  - `git stash create` 커밋 ID(추적 파일 변경이 없으면 빈 값).
  - 실제 인덱스의 사본(`GIT_INDEX_FILE`)으로 `git add -A` 뒤 `git write-tree`한 작업 트리의 트리 ID. 무시되지 않은 미추적 파일까지 담는다.
- 실제 인덱스·ref·작업 트리는 쓰지 않는다. Git은 저장소의 객체 DB에 객체만 더한다. 해시 manifest를 만들지 않는다.
- 바뀐 경로는 두 트리의 `git diff-tree -r --no-renames --name-only`다. 이동은 옛 경로와 새 경로 둘 다로 잡힌다. 경계 밖 경로가 있거나 HEAD가 움직였으면 attempt 결과는 `boundary_violation`(종료 실패)이다. 바뀐 것을 되돌리지 않는다.
- 경계 판정이 끝나면 `boundary.json`에 바뀐 경로, 경계 밖 경로, HEAD 이동, 전후 ID, 판정 시점에 워커의 프로세스 그룹이 남아 있었는지(`process_group_alive`)를 기록한다. 위반 상태에서 Git이 diff를 반환하면 `boundary.diff`(`git diff-tree -p --binary`)도 남긴다. `process_group_alive`는 근거일 뿐이며, 판정 뒤에 남은 프로세스가 쓴 것은 보지 못한다.
- 종료 뒤 Git 상태를 읽지 못하면 `boundary_unverified`(종료 실패)로 닫고, `boundary.json`에 실패 원인을 기록한다. 기준선을 읽지 못하면 아무것도 기동하지 않는다(`launch_failed`, `exit.json`의 `boundary_baseline_failed`).
- `boundary_violation`과 `boundary_unverified`는 종료 코드 1과 receipt `FAIL`로 닫힌다. 질문 중계·재개·capacity 재시도는 차단된다. 원시 stdout·stderr와 이미 생성된 최종 응답 파일을 보존한다. `native.json`에는 native 결과와 최종 판정을 따로 기록한다. v2의 필드는 `outcome`과 `classified_state`이고, v1의 필드는 `native_outcome`과 `result_state`다. Receipt에는 관측된 세션·모델·누적 거부 수를 반영한다.
- v2에서 경계 실패와 Codex 최종 응답 파일 읽기 오류가 겹치면, 확보한 이벤트를 최종 응답 파일 없이 다시 해석하고 그 읽기 오류를 `native.json`의 `errors`에 함께 남긴다. 경계 실패 뒤 `native.json` 쓰기가 실패하면 `job.json`의 해당 `attempts` 항목에 `native_write_error`를 남기고 종료 판정과 receipt `FAIL`을 저장한다.
- 답변을 실은 attempt에는 `answer_turn`을 기록한다. v2에서 native `capacity`가 경계 실패와 겹치면 고정 답변은 `answers_recorded`에만 포함한다.
- 한계: Git이 무시하는 경로의 쓰기와 HEAD 밖 ref의 변경은 보지 못한다. workspace가 지휘 프로젝트 자신이면 그 프로젝트가 Git에서 제외한 임시 폴더나 작업 기록이 여기에 든다. 워커 프롬프트에 그 임시 폴더나 작업 기록에 쓰지 말라고 적는다.

## 상태와 근거

`request.json`/`prompt.txt`는 불변, `job.json`은 관측 상태다. 각 `attempts/attempt-NNNN/`에 기동 전 `launch.json`, 기동 후 PID/start ticks `process.json`, `stdout.log`, `stderr.log`, 첫 종료의 `exit.json`, 해석의 `native.json`을 남긴다. session ID는 실제 native 결과에서 얻는다. `.lock`은 동시 실행을 배제하고 남은 lock은 자동 삭제하지 않는다. PID/start ticks와 원시 종료를 확인한다. Linux 밖에서는 PID 재사용 구분이 제한된다.

Codex capacity는 exit1·turn.failed·turn.completed 없음·모든 구조화 오류가 정확한 `Selected model is at capacity. Please try a different model.`(끝 마침표 없는 형태 포함)·유일한 같은 thread ID·열린 item 없음일 때만 인정한다. stderr·429·다른 문구를 capacity로 추정하지 않는다. backoff 뒤 같은 native 세션으로 이어가고 모델을 조용히 바꾸지 않는다. agy는 capacity를 추정하지 않는다. Claude의 실제 error_max_turns와 agy의 `print_timeout`은 성공으로 바꾸지 않고 열린 budget checkpoint로 반환한다. 오류/권한 거부/정체성 불일치/timeout/취소는 별도 상태다. `canceled`는 실행기가 중단 신호(SIGINT·SIGTERM·abort)를 받았다는 관측이며, 그것이 사용자 중지인지는 호출자가 기록한다. 취소는 대기와 기동 사이에도 적용하고 새 자식을 기동하지 않는다. 열린 item·실행 중 PID·기동/종료 불명 상태는 재실행하지 않는다.

**워커 질문.** native 성공 반환의 최종 텍스트만 본다. Claude는 result, agy는 `result.response`, Codex는 `-o` 파일을 보고, 그 파일이 없으면 마지막 `agent_message` item을 본다. 산문에서 질문을 추론하지 않는다. 줄 단위 JSON 객체 검사에 더해, 표식 문자열 tripwire를 둔다. 성공 반환이 아닌 실행의 질문 줄은 무시한다(그 실행은 이미 실패 상태다).
- 질문 id와 prompt가 **둘 다** `<…>` 자리표시자인 줄은 인용된 틀로 보고 무시한다(마지막 줄이면 무효).
- 질문이 하나이고, 비어 있지 않은 마지막 줄이며, `worker_status`가 정확히 `input-required`이고, `question.id`·`question.prompt`·`question.blocking`이 맞으면 상태는 `input_required`다. 이 상태는 열려 있으므로 receipt를 쓰지 않는다.
- 다음은 조용한 성공이 아니라 종료 실패 `invalid_question`이다. 질문 시도를 성공으로 놓치지 않는 쪽으로 읽는다.
  - 문자만 남겨 대소문자를 무시하면 `inputrequired`인데 철자가 정확히 `input-required`가 아닌 값(`input_required`·`INPUT-REQUIRED`·`input required` 등).
  - `worker_status`와 `question` 객체를 함께 가졌지만 상태가 다른 값인 줄. 상태 키가 변형(`workerStatus`·`worker-status`, 질문 옆의 `status`)이거나, 상태 키 없이 `prompt`를 가진 `question` 객체만 있는 줄도 여기에 든다.
  - 질문이 둘 이상인 경우.
  - 질문 줄이 마지막 줄이 아닌 경우. 다만 그 뒤의 단독 ```` ``` ```` 한 줄은 허용한다.
  - `question` 키가 `id`·`prompt`·`blocking` 셋이 아닌 경우, 또는 본문이 깨진 블록.
  - 마지막 줄의 자리표시자 틀.
  - 위 줄 단위 검사에 걸리지 않았어도 최종 텍스트에 input-required `worker_status` 표식이 남은 경우. 펜스·백틱·접두어·여러 줄 JSON이 여기에 해당한다.
- `resume --answer`는 정확한 키 `question_id`·`question`·`answer`·`answered_utc`·`source`를 받는다.
  - `question_id`는 대기 중인 질문의 ID와 같아야 한다. 호출자는 답이 그 질문에 해당하는지 뜻으로 확인한다. `question`은 비어 있지 않은 문자열이며, 실행기는 저장과 전달에 대기 중인 원문을 사용한다.
  - `source`는 `user`, `answered_utc`는 UTC여야 한다.
  - 하나라도 어긋나면 기동하지 않는다.
- 통과한 답은 `turns/NNNN/answer.json`으로 먼저 고정한다.
  - 고정은 임시 파일 뒤 배타적 링크로 원자적으로 한다. 고정 뒤 기록 전에 끊겨 같은 파일이 이미 있으면, 같은 내용은 채택하고 다른 내용이나 읽을 수 없는 파일은 거부한다. 덮어쓰지 않는다.
  - 재시도는 같은 답 파일을 그대로 다시 쓴다. 다른 답이 꼭 필요하면 `receipt --close-open`으로 job을 닫고 새 job으로 간다.
  - 질문 직후 답의 첫 전달은 대기 없이 기동한다. capacity로 실패한 뒤의 재전송은 일반 capacity backoff를 따른다.
- 그 답을 실은 attempt가 capacity로 끝나고 재개 가능한 상태로 남으면 답도 대기로 남는다. 그 뒤 `--answer` 없이 재개하면 원문을 다시 보낸다. 이때 `status`에는 `answer_recorded: true`가 나온다.
- 이미 답이 기록됐거나 답이 필요 없는 상태에 `--answer`를 주면 거부한다.

**receipt note.** `answers_recorded`(고정된 답 수)와 `answers_delivered`(native turn에 실제로 실린 답 수)를 따로 적는다. 종료까지 간 attempt가 하나라도 있으면 기동 실패로 끝난 job도 NOT_RUN이 아니라 FAIL이다.

**권한 거부.** 거부는 Claude와 agy가 보고한다. Codex 이벤트는 거부를 담지 않으므로 그 수는 `UNREPORTED`(null)이며 0으로 적지 않는다.
- agy의 거부는 `state: ERROR`이고 `tool_info.error.message`가 `permission check failed for `로 시작하는 도구 단계마다(`step_index`당 한 번) `{tool, parameters, message}` 하나다. 그런 단계가 없으면 `result.denied_actions`를, 그것도 없으면 stderr의 `auto-denied` 알림 줄을 거부로 센다. 한 곳에만 보고된 거부도 놓치지 않기 위해서다. 알림 줄은 늘 `soft_deny_notices`로 남는다.
- 거부 수는 job 전체의 누적이다.
- native 성공 반환으로 끝난 job에 누적 거부가 있으면 상태는 `returned_with_denials`다. receipt는 PASS이고, note에 누적 거부 수가 적힌다. attempt별 거부 목록은 `native.json`에 남는다.
- 거부된 동작은 실행되지 않았다. 업무에 필요했는지는 호출자가 판정한다.
- 성공 반환이 아닌 실행의 거부는 `permission_denied` 실패다.

Claude JSON wrapper와 stream-json을 해석한다. 주 모델 근거는 stream의 system.init.model과 main assistant.message.model이며 synthetic/child/payload는 제외한다. wrapper modelUsage는 누적·자식 포함 가능성이 있어 주 모델로 승격하지 않는다. Codex는 thread/turn의 top-level model만 사용한다. agy는 `init` 사건의 `model`(`agy.stream.init.model`)만 쓰고, usage·child 모델은 없다. 미보고는 UNVERIFIED/UNREPORTED, 기대가 없으면 NO_EXPECTATION이다. 보고된 주 모델이 고정 기대 집합을 벗어나면 MISMATCH다. effort는 관측하지 않으므로 요청값과 구분해 UNREPORTED로 둔다.

**agy 해석.** stream-json의 마지막 `result` 사건이 판정한다. 종료 코드만으로 판정하지 않는다.
- `init`(최상위)·모든 `step_update`·`result`의 `conversation_id`가 UUID 하나여야 하고, 재개면 기대 세션과 같아야 한다. 아니면 `session_unresolved`다. `tool_info` 안의 중첩 대화 ID는 읽지 않는다.
- `result`가 없거나 JSON 줄이 깨지면 `invalid_events`다.
- 명목 성공은 exit 0, `result.status: SUCCESS`, 비어 있지 않은 `response` 또는 `structured_output`이 모두 맞을 때다.
- 거부가 있으면 명목 성공일 때만 `native_success`(거부 기록 유지)이고, 아니면 `permission_denied`다. 빈 응답에 soft-deny 알림만 남은 경우가 여기에 든다.
- 거부가 없으면 `ERROR`이고 `finished_reason`이 `print_timeout`일 때 `budget_exhausted`(열린 체크포인트, 같은 conversation으로 재개)다. 그 밖의 `ERROR`는 `native_error`, 그 밖에 명목 성공이 아니면 `native_failure`다.
- `native.json`에는 `finished_reason`, `result.denied_actions`, `soft_deny_notices`가 남고, `result.error`는 `errors`에 남는다.

`receipt.json`은 한 번만 쓴다. status PASS는 native 반환 성공이며 업무 판정이 아니다. launch_failed 또는 기동 전 취소는 NOT_RUN, 다른 종료 실패는 FAIL이다. `boundary_violation`·`boundary_unverified`도 종료 실패(FAIL)다. 열린/불명 상태는 receipt를 자동 발행하지 않는다. 호출자가 근거와 이유를 갖고 종료하기로 결정했다면 `receipt --close-open NOT_RUN|FAIL --note <이유>`로 명시할 수 있다. 실행 중 프로세스를 중지하는 명령은 아니다.

공개 metric wall_ms는 실패·재시도·관측 backoff·local overhead를 포함한 실행 묶음별 실측 경과시간의 합이다. active native time과 backoff는 job.bursts에 따로 남기며 off-process 재개 사이의 미관측 공백은 합산하지 않는다. compute/cost/tokens는 신뢰할 계층별 근거가 없으므로 null이다. native 누적 사용량은 raw에 보존하고 호출별 비용으로 전환하지 않는다.

자체 fixture 검사: 전용 빈 임시 폴더를 TMPDIR로 지정해 `node --test <skill-dir>/scripts/checks/task_executor.test.mjs`. 가짜 agy 자식과 임시 Git 저장소로 agy 해석과 쓰기 경계도 검사한다. 실제 CLI·모델 가용성·재개·원격 실행은 별도로 관측한다. source는 Node 24+ API를 사용한다. 이 패키지의 자체 검사는 Node 24.15.0에서 통과했다. 자식 process group 밖의 외부 효과는 추적하지 않는다.
