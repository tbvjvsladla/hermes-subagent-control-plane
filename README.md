# worker-agent-control

> **Claude Code · Codex CLI · Antigravity CLI(`agy`) 3종 이너 하네스가 오케스트레이터와 워커로 서로 독립적으로 결합해, 실제 CLI 호출·난이도 예산 배분·체크포인트 재호출·결과 대조를 수행하는 하네스 중립 제어 스킬입니다.**
>
> 배포 버전 **2.0.0** · Linux/WSL · Node 24+ (zero-deps TypeScript) + Python 3.10+ 하위 호환 · Claude Code · Codex CLI · Antigravity CLI 프로젝트 로컬 스킬

## 3×3 이너 하네스 애그노스틱 오케스트레이터–워커 패턴

이 브랜치(`worker-agent-control`)는 Hermes가 필요 없습니다. 스킬을 설치한 지휘 프로젝트의 현재 이너 하네스(**Claude Code**, **Codex CLI**, **Antigravity CLI**)가 오케스트레이터가 되고, 연결된 대상 프로젝트의 기존 CLI(**Claude Code** 기본, 명시 시 **Codex CLI** 또는 **Antigravity CLI**)를 워커로 호출합니다. 지휘자와 워커는 서로 독립이며 같은 종류여도 됩니다(3×3 = 9개 전 조합 지원).

![3×3 이너 하네스 애그노스틱 오케스트레이터–워커 패턴: Claude Code, Codex CLI, Antigravity CLI가 지휘자이자 워커로 독립 결합하며 worker-agent-control v2.0.0이 호출과 원시 근거 회수를 중계합니다.](assets/orchestrator-worker-matrix.svg)

### 이 저장소의 세 브랜치

| 브랜치 | 지휘자 | 워커 | 내용 |
|---|---|---|---|
| `worker-agent-control` (이 브랜치) | **Claude Code · Codex CLI · Antigravity CLI(`agy`)** | Claude Code(기본), Codex CLI 또는 Antigravity CLI(명시 선택) | 3×3 하네스 중립 통합 **v2.0.0** (TS 공통 추상화 계층 + 3종 어댑터 + 비차단 소프트 가드레일) |
| `claude-code-control` | Hermes | Claude Code | 레거시 원본 v4.3.0. `claude -p` 호출과 검증 |
| `codex-cli-control` | Hermes | Codex CLI | 레거시 원본 v4.3.0. `codex exec` 호출과 검증 |

원본과의 차이와 계보는 [references/adaptation.md](references/adaptation.md)에 있습니다.

---

## v2.0.0 공통 추상화 계층과 3종 이너 하네스 어댑터 패턴

`scripts/cli.ts`는 **Node 24+ 네이티브 TypeScript(외부 런타임 의존성 0, 빌드 단계 없음)**로 실행됩니다. 하네스 중립 정책·상태 머신을 공통 추상화 계층(`scripts/src/core/`)에 두고, CLI별 플래그·스트림 형식·예산 단위·권한 거부 보고의 차이는 3종 어댑터(`scripts/src/adapters/{claude,codex,agy}.ts`)에 격리합니다.

![v2.0.0 공통 추상화 계층과 3종 이너 하네스 어댑터 패턴: 통합 CLI 아래 core 정책 엔진 6개 모듈이 위치하고 ProviderAdapter 레지스트리를 통해 Claude, Codex, AGY 어댑터가 연결됩니다.](assets/core-adapter-architecture.svg)

### 공통 기능 레이어 (`scripts/src/core/`)의 책임

| 모듈 | 역할 | 핵심 계약 |
|---|---|---|
| `grades.ts` | **난이도 × 예산표 엔진** | `S/L0~L4` 등급별 제어 패턴(`handshake`, `bounded`, `background_watch`, `relay_hitl`)과 Provider별 초기 예산을 배분하고, 소진·타임아웃 시 `1.5×` 상향 권고(`scope ⊥ budget`, 축소 금지). 권장 하한: Claude `>=6 turns`, AGY `>=60s`(콜드 스타트 실측 반영), Codex `>=120s`. |
| `guardrail.ts` | **비차단 소프트 가드레일** | 재호출을 정상 운용으로 보고 횟수·예산 조정 때문에 거부하지 않습니다. 모든 체크포인트와 `soft_resume_limit`(기본 5회) 도달·초과 시 `continuation_guidance`에 무한 호출 점검 지침과 상향 예산을 회신합니다. |
| `config.ts` | **단일·다중 워커 프로필 라우팅** | `workers` 프로필의 workspace·provider·진입 지침을 검증하고, 미등록 이름·프로필 덮어쓰기를 실행 전에 차단합니다. |
| `discover.ts` | **읽기 전용 연결 확인 + 난이도 합승** | 워커 루트에서 실제 CLI를 읽기 전용으로 1회 호출하고 Git 전후 비교로 `receipt.json`을 남깁니다. `--task-summary`를 주면 추가 왕복 없이 `grade_recommended`와 `recommended_budget`을 합승 반환합니다. |
| `executor.ts` | **작업 실행 · 재개 · 질문 중계** | `run`/`resume`/`status`/`receipt`를 수행하며, `resume --budget-override` 예산 조정과 불변 감사 로그(`budget_adjustments[]`), 세션 보존 `timeout_checkpoint`(exit 75), 원자적 질문 답 고정(`--answer`)을 제공합니다. |
| `git_boundary.ts` | **provider 중립 쓰기 경계 대조** | 선택 키 `write_boundary` 지정 시 attempt 전후 Git 트리를 대조해 경계 밖 쓰기·HEAD 이동을 최우선 실패(`boundary_violation`, `boundary.diff` 기록)로 판정합니다. |

### 3종 이너 하네스 어댑터 (`scripts/src/adapters/`)

| 어댑터 | 예산 knob (권장 하한) | 동일 세션 재개 | 프롬프트 전달 | 권한 거부 보고 | Capacity 자동 재시도 |
|---|---|---|---|---|---|
| `claude.ts` (`ClaudeAdapter`) | `--max-turns` (`≥6`) | `--resume <session_id>` | `stdin` | `permission_denials` | 미지원 (추정 금지) |
| `codex.ts` (`CodexAdapter`) | 외부 wall-timeout (`≥120s`) | `exec resume <thread_id>` | `stdin` | `UNREPORTED` (`null`) | **지원** (정확한 구조화 2문구만 backoff) |
| `agy.ts` (`AgyAdapter`) | `--print-timeout` (`≥60s`) | `--conversation <uuid>` | `argv` (`≤100KB`) | stream-json + stderr `auto-denied` | 미지원 (추정 금지) |

새 4번째 하네스를 추가할 때는 `ProviderAdapter`를 구현해 `scripts/src/adapters/registry.ts`에 등록하면 되며 코어 수정은 0줄입니다. 미지원 기능은 `ProviderCapabilities`와 `unsupportedKnobs`로 정직하게 보고합니다.

---

## 실행 워크플로우와 비차단 소프트 가드레일

![실행 워크플로우 · 체크포인트 재호출 · 비차단 소프트 가드레일: 연결 확인과 예산 배분 후 본작업을 실행하고, 열린 체크포인트(exit 75)에서는 비차단 가드레일이 추가 지침과 상향 예산을 회신해 동일 native 세션으로 재호출합니다.](assets/execution-guardrail-workflow.svg)

- **종료 코드 규약**: `0` 네이티브 반환(`permission_denials` 확인) · `75` 열린 체크포인트(`input_required`, `budget_exhausted`, `timeout_checkpoint`, `capacity_deferred`) · `1` 종료 실패(`boundary_violation` 최우선) · `2` 입력/변경 오류 · `3` 중복/lock/종료됨 거절 · `4` 실행 중 프로세스 잔존.
- **하위 호환 유지**: 기존 `scripts/discover.py`, `scripts/run_codex.py`, `scripts/task_executor.mjs`와 회귀 테스트 113건을 그대로 유지합니다. Claude Code 코드 작성 워커용 per-call 훅(`builder_write_guard.py`) 안내는 [builder-write-boundary.md](references/builder-write-boundary.md)에 있습니다.

---

## 설치

지휘자가 될 프로젝트에 폴더째 넣습니다. 워커 프로젝트에는 설치하지 않습니다.

```bash
# Codex CLI · Antigravity CLI 지휘자는 .agents/skills, Claude Code 지휘자는 .claude/skills
git clone -b worker-agent-control --single-branch \
  https://github.com/tbvjvsladla/hermes-subagent-control-plane.git .agents/skills/worker-agent-control
rm -rf .agents/skills/worker-agent-control/.git   # 지휘 프로젝트의 Git에 스킬 파일로 넣을 때
```

여러 하네스를 함께 쓰면 정본 폴더 한 곳에 두고 `.agents/skills/`(Codex · Antigravity CLI 공유)와 `.claude/skills/`(Claude Code)에 심볼릭 링크로 연결합니다.

다음으로 로컬 설정 파일을 만듭니다(`config.json`은 `.gitignore`에 의해 Git 제외).

```bash
cd <스킬 폴더>
cp config.example.json config.json
```

## 필요 환경

- **Node.js 24+**: `scripts/cli.ts`, `scripts/src/**/*.ts`, `scripts/task_executor.mjs` (외부 의존성 0)
- **Python 3.10+**: 하위 호환 `discover.py`, `run_codex.py`, `builder_write_guard.py` (표준 라이브러리만 사용)
- **Git**: 연결 확인 전후 비교, 실행기 `write_boundary`
- **워커 CLI**: `claude`, `codex`, `agy` 중 사용하는 것 (현재 사용자의 인증·설정을 상속하며 자격증명을 읽거나 복사하지 않음)

## 사용 예

```bash
# 1. 등록된 어댑터 capability 및 Provider별 난이도 예산표 확인
node <skill-dir>/scripts/cli.ts adapters
node <skill-dir>/scripts/cli.ts budget --provider agy --grade L1

# 2. 읽기 전용 연결 확인 + 선택적 난이도 합승 (워커 밖 새 출력 경로)
node <skill-dir>/scripts/cli.ts discover --provider agy --model <모델 ID> --effort low \
  --task-summary "Update one file under allowed/ and verify" \
  --output-dir <워커 밖 새 경로>

# 3. 본작업 기동 및 예산 증액 재개 (비차단 continuation_guidance 반환)
node <skill-dir>/scripts/cli.ts run <새-job-dir> --request <request.json>
node <skill-dir>/scripts/cli.ts resume <같은-job-dir> --request <같은-request.json> \
  --budget-override '{"print_timeout_seconds":90,"attempt_timeout_seconds":150,"burst_seconds":300}'

# 4. 워커 질문 중계 후 사용자 답 전달 재개
node <skill-dir>/scripts/cli.ts resume <같은-job-dir> --request <같은-request.json> \
  --answer <answer.json>
```

상세 계약은 [SKILL.md](SKILL.md), [references/execution.md](references/execution.md), [references/task-executor.md](references/task-executor.md)를 참고합니다.

## 자체 시험

실제 CLI·네트워크·모델을 부르지 않는 오프라인 fixture 시험입니다(총 122건).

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
