# worker-agent-control

> **Claude Code·Codex CLI·Antigravity CLI(`agy`) 지휘자가, 다른 프로젝트에서 이미 운영 중인 Claude Code·Codex CLI·Antigravity CLI 워커를 실제로 호출하고 결과까지 대조하는 하네스 중립 제어 스킬입니다.**
>
> 배포 버전 **2.0.0** · Linux/WSL · Node 24+ (zero-deps TypeScript) + Python 3.10+ 하위 호환 · Claude Code·Codex CLI·Antigravity CLI 프로젝트 로컬 스킬

## 이 저장소의 세 브랜치

| 브랜치 | 지휘자 | 워커 | 내용 |
|---|---|---|---|
| `claude-code-control` | Hermes | Claude Code | 원본 v4.3.0. `claude -p` 호출과 검증 |
| `codex-cli-control` | Hermes | Codex CLI | 원본 v4.3.0. `codex exec` 호출과 검증 |
| `worker-agent-control` (이 브랜치) | **Claude Code, Codex CLI 또는 Antigravity CLI(`agy`)** | Claude Code(기본), Codex CLI 또는 Antigravity CLI(명시 선택) | 위 두 브랜치를 하나의 하네스 중립 스킬로 통합·개정한 **2.0.0** (3×3 오케스트레이터–워커, TS 공통 추상화 + 3종 어댑터) |

이 브랜치는 Hermes가 필요 없습니다. 스킬을 읽는 현재 이너 하네스(Claude Code, Codex CLI 또는 Antigravity CLI)가 지휘자이고, 워커 CLI는 지휘자와 독립입니다. 같은 종류여도 됩니다. 원본과의 차이와 계보는 [references/adaptation.md](references/adaptation.md)에 있습니다.

## 아키텍처 (v2.0.0: 공통 추상화 계층 + 3종 어댑터 패턴)

`scripts/cli.ts`는 Node 24+ 네이티브 TypeScript(외부 의존성 0, 빌드 단계 없음)로 동작하며, 하네스 중립 정책 코어와 3종 이너 하네스 어댑터를 분리합니다.

- **공통 코어 (`scripts/src/core/`)**:
  - `grades.ts`: 난이도 등급(`S`, `L0`~`L4`) → Provider별 초기 예산표(`allocateBudget`) 및 예산 소진·타임아웃 시 `1.5×` 상향 계산(`scaleBudgetForReinvocation`, `scope ⊥ budget` 축소 금지, 권장 하한: Claude `>=6 turns`, AGY `>=60s`, Codex `>=120s`).
  - `guardrail.ts`: **비차단 소프트 가드레일(`continuation_guidance`)**. 재호출은 정상 운용으로 보고 횟수·예산 조정 때문에 거부하지 않으며, 모든 체크포인트와 `soft_resume_limit`(기본 5회) 도달·초과 시 무한 호출 점검용 추가 지침과 권장 상향 예산을 회신합니다.
  - `discover.ts`: 읽기 전용 연결 확인 + 선택적 `--task-summary` 난이도 합승 핸드셰이크(`grade_recommended`·`planned_steps`·`needs_hitl`·`rationale` → `recommended_budget` 자동 계산, 추가 왕복 0회).
  - `executor.ts`: 작업 기동(`run`)·재개(`resume`)·조회(`status`)·영수증(`receipt`). `resume --budget-override`로 예산 조정을 허용하고 `budget_adjustments[]`에 불변 감사 기록을 남깁니다. 세션 관측 후 시간 초과는 재개 가능한 `timeout_checkpoint`(exit 75)로 보존합니다.
  - `git_boundary.ts`: provider 중립 사후 Git `write_boundary` 대조(`boundary.json`, `boundary.diff`, HEAD 이동·외부 경로 위반 시 `boundary_violation`).
- **3종 이너 하네스 어댑터 (`scripts/src/adapters/`)**:
  - `claude.ts`: `claude -p`, `--max-turns`, `--resume`, JSON/stream-json 파싱, `permission_denials`.
  - `codex.ts`: `codex exec --json`, `exec resume`, 정확한 구조화 capacity 2종만 backoff 자동 재시도, 거부 미보고(`UNREPORTED`).
  - `agy.ts`: `agy -p`, `--conversation`, `--print-timeout`, `--settings` 세션 deny, `init.model` 관측, 미관측 capacity 추정 금지.
  - `registry.ts`: 단일 어댑터 레지스트리(새 하네스 추가 시 코어 수정 0줄).
- **하위 호환 스크립트 유지**: 기존 `scripts/discover.py`, `scripts/run_codex.py`, `scripts/task_executor.mjs` 및 회귀 테스트 113건을 그대로 보존합니다.

## 주요 기능 요약

- **연결 확인 + 난이도 합승(discovery)**: `node <skill-dir>/scripts/cli.ts discover`(또는 하위 호환 `scripts/discover.py`)가 워커 루트에서 실제 CLI를 읽기 전용으로 1회 실행하고 Git 전후 비교로 `receipt.json`을 남깁니다. `--task-summary`를 주면 `grade_recommended`와 `recommended_budget`을 함께 반환합니다.
- **여러 워커 프로필**: 설정의 `workers` 객체에 이름별 workspace·provider·진입 지침을 두고 `--worker <이름>`으로 명시 선택합니다. 첫 워커를 자동 선택하지 않으며 프로필과 다른 `--provider`·`--workspace`는 실행 전에 거부합니다.
- **본작업 위임·재개·예산 증액**: [실행·검증 계약](references/execution.md)과 [중립 작업 실행기](references/task-executor.md)에 따라 `claude -p`, `codex exec`, `agy -p`를 호출합니다. 재개는 확인한 native 세션 ID로 하며(`--resume`, `exec resume`, `--conversation`), `cli.ts resume --budget-override`로 예산 증액 재호출과 감사 기록이 가능합니다.
- **워커 질문 중계**: 사람의 결정이 필요하면 워커가 마지막 줄에 질문 JSON을 남기고 멈춥니다(`input_required`, exit 75). 지휘자는 질문 원문을 사용자에게 보이고, 답을 불변 파일로 고정한 뒤 같은 native 세션으로 전합니다(`--answer`).
- **선택적 쓰기 경계**: `write_boundary`(provider 중립 사후 Git 대조)와 별도로 Claude Code 코드 작성 워커용 per-call 훅(`builder_write_guard.py`)을 제공합니다. [builder-write-boundary.md](references/builder-write-boundary.md)

## 설치

지휘자가 될 프로젝트에 폴더째 넣습니다. 워커 프로젝트에는 설치하지 않습니다. 저장소의 기본 브랜치는 `claude-code-control`이므로 이 브랜치를 지정해 받습니다.

```bash
# Claude Code 지휘자는 .claude/skills, Codex CLI·Antigravity CLI 지휘자는 .agents/skills
git clone -b worker-agent-control --single-branch \
  https://github.com/tbvjvsladla/hermes-subagent-control-plane.git .agents/skills/worker-agent-control
rm -rf .agents/skills/worker-agent-control/.git   # 지휘 프로젝트의 Git에 스킬 파일로 넣을 때
```

여러 하네스를 함께 쓰면 정본 폴더 한 곳에 두고 `.agents/skills/`(Codex·Antigravity CLI 공유)와 `.claude/skills/`(Claude Code)에 심볼릭 링크로 연결합니다.

다음으로 로컬 설정 파일을 만듭니다(`config.json`은 Git 제외).

```bash
cd <스킬 폴더>
cp config.example.json config.json
```

## 필요 환경

- Node.js 24+ (`scripts/cli.ts`, `scripts/src/**/*.ts`, `scripts/task_executor.mjs`, 외부 의존성 0)
- Python 3.10+ (하위 호환 `discover.py`·`run_codex.py`·`builder_write_guard.py`, 표준 라이브러리만 사용)
- Git (연결 확인 전후 비교, 실행기 `write_boundary`)
- 워커 CLI: `claude`, `codex`, `agy` 중 사용하는 것(현재 사용자 인증·설정 상속, 자격증명 복사·출력 없음)

## 사용 예

```bash
# 어댑터 목록 및 Provider별 난이도 예산표 조회
node <skill-dir>/scripts/cli.ts adapters
node <skill-dir>/scripts/cli.ts budget --provider agy --grade L1

# 연결 확인 + 선택적 난이도 합승 (워커 밖 새 출력 경로)
node <skill-dir>/scripts/cli.ts discover --provider agy --model <모델 ID> --effort low \
  --task-summary "Update one file under allowed/" --output-dir <워커 밖 새 경로>

# 본작업 실행 및 예산 증액 재개 (비차단 continuation_guidance 반환)
node <skill-dir>/scripts/cli.ts run <새-job-dir> --request <request.json>
node <skill-dir>/scripts/cli.ts resume <같은-job-dir> --request <같은-request.json> \
  --budget-override '{"print_timeout_seconds":90,"attempt_timeout_seconds":150,"burst_seconds":300}'
```

## 자체 시험

실제 CLI·네트워크·모델을 부르지 않는 fixture 시험입니다.

```bash
T=$(mktemp -d) && TMPDIR=$T node --test <skill-dir>/scripts/checks/wac_v2.test.ts
T=$(mktemp -d) && TMPDIR=$T node --test <skill-dir>/scripts/checks/task_executor.test.mjs
python3 -B <skill-dir>/scripts/selftest_discover.py
python3 -B <skill-dir>/scripts/selftest_run_codex.py
```

## 한계

- exit 0이나 워커의 완료 선언은 업무 완료가 아닙니다. 원본 로그·실제 파일·검사 결과로 대조해야 합니다.
- discovery의 Git 비교와 `write_boundary`는 Git이 무시하는 경로와 CLI 사용자 영역 기록의 변경은 보지 못합니다. `write_boundary`는 사후 대조이며 되돌리지 않습니다.
- agy의 거부는 세션 설정의 deny 규칙이지 OS 격리가 아닙니다.
- `claude`·`agy`에는 미관측 capacity 자동 재시도를 추정 적용하지 않습니다.
- 실패했을 때 다른 CLI나 지휘자 직접 실행으로 조용히 대체하지 않습니다.

## 라이선스

MIT. 원저작자 표기는 [LICENSE](LICENSE)를 따릅니다.
