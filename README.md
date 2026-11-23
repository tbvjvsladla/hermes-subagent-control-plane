# worker-agent-control

> **Codex 또는 Claude Code 지휘자가, 다른 프로젝트에서 이미 운영 중인 Claude Code·Codex CLI 워커를 실제로 호출하고 결과까지 대조하는 제어 스킬입니다.**
>
> 배포 버전 **1.5.0** · Linux/WSL · Codex·Claude Code 프로젝트 로컬 스킬

## 이 저장소의 세 브랜치

| 브랜치 | 지휘자 | 워커 | 내용 |
|---|---|---|---|
| `claude-code-control` | Hermes | Claude Code | 원본 v4.3.0. `claude -p` 호출과 검증 |
| `codex-cli-control` | Hermes | Codex CLI | 원본 v4.3.0. `codex exec` 호출과 검증 |
| `worker-agent-control` (이 브랜치) | Codex 또는 Claude Code | Claude Code(기본) 또는 Codex CLI(명시 선택) | 위 두 브랜치를 하나의 하네스 중립 스킬로 합쳐 이식·개정한 1.5.0 |

이 브랜치는 Hermes가 필요 없습니다. 스킬을 읽는 현재 하네스(Codex 또는 Claude Code)가 지휘자이고, 워커 CLI는 지휘자와 독립입니다. 같은 종류여도 됩니다. 원본과의 차이와 계보는 [references/adaptation.md](references/adaptation.md)에 있습니다.

## 무엇을 하나요

- **연결 확인(discovery)**: `scripts/discover.py`가 워커 루트에서 실제 CLI를 읽기 전용으로 한 번 실행합니다. 워커가 실제로 읽은 진입 지침·브랜치·목적을 JSON으로 받아 대조하고, Git 전후 상태를 비교해 `receipt.json`을 남깁니다. 이것은 연결 성공이지 본작업 완료가 아닙니다.
- **본작업 위임**: [실행·검증 계약](references/execution.md)에 따라 `claude -p` 또는 `codex exec`를 네이티브 구문으로 호출합니다. 권한은 워커 프로젝트와 사용자 정책을 그대로 따릅니다.
- **워커 질문 중계(1.5.0)**: 사람의 결정이 필요하면 워커가 마지막 줄에 질문 JSON을 남기고 멈춥니다. 지휘자는 질문을 원문 그대로 사용자에게 보이고, 답을 같은 native 세션으로 전합니다. 답은 그 질문에만 해당하며 승인 범위를 넓히지 않습니다.
- **중립 작업 실행기**: `scripts/task_executor.mjs`가 요청 하나를 같은 작업 디렉터리·native 세션으로 기동·조회·재개하고 원시 로그와 receipt를 남깁니다. 업무 정답이나 수용은 판정하지 않습니다. [task-executor.md](references/task-executor.md)
- **capacity 한정 재시도**: 사용자가 승인한 모델·effort 명시 Codex 실행에 한해, 실제 capacity 오류만 같은 세션으로 backoff 재시도합니다(`scripts/run_codex.py`).
- **선택적 쓰기 경계**: 코드 작성 워커의 작업 폴더 밖 쓰기를 막는 per-call Claude 훅입니다. 전체 OS 격리가 아닙니다. [builder-write-boundary.md](references/builder-write-boundary.md)

## 설치

지휘자가 될 프로젝트에 폴더째 넣습니다. 워커 프로젝트에는 설치하지 않습니다. 저장소의 기본 브랜치는 `claude-code-control`이므로 이 브랜치를 지정해 받습니다.

```bash
# Claude Code 지휘자 (Codex 지휘자는 .claude/skills 대신 .agents/skills)
git clone -b worker-agent-control --single-branch \
  https://github.com/tbvjvsladla/hermes-subagent-control-plane.git .claude/skills/worker-agent-control
rm -rf .claude/skills/worker-agent-control/.git   # 지휘 프로젝트의 Git에 스킬 파일로 넣을 때
```

두 하네스를 함께 쓰면 한쪽에 두고 다른 쪽은 심볼릭 링크로 연결합니다.

다음으로 설정 파일을 만듭니다. `config.json`은 실제 경로를 담으므로 로컬에만 둡니다(`.gitignore`에 있음).

```bash
cd <스킬 폴더>
cp config.example.json config.json
# workspace: 워커 프로젝트의 실제 Git 저장소 루트 (null이면 연결된 워커 없음)
# context_files: 워커 루트에 실제로 있는 진입 지침 경로
```

## 필요 환경

- Python 3.10+ (표준 라이브러리만 사용)
- Node.js 24+ (`task_executor.mjs`, 표준 모듈만 사용)
- 워커로 쓸 CLI: `claude`, `codex` 중 쓰는 것. 인증·모델 설정은 현재 사용자의 것을 그대로 상속하며, 스킬이 자격증명을 읽거나 복사하지 않습니다.

## 사용 예

```bash
# 연결 확인 (워커 밖의 새 출력 경로)
python3 <skill-dir>/scripts/discover.py --output-dir <지휘-프로젝트>/temp/worker-control/<새-attempt>
python3 <skill-dir>/scripts/discover.py --provider codex --output-dir <지휘-프로젝트>/temp/worker-control/<새-attempt>
```

지휘자에게는 이렇게 말하면 됩니다. "worker-agent-control로 연결된 워커에게 이 작업을 맡겨줘. 워커는 Codex로." 워커를 지정하지 않으면 Claude Code입니다.

## 자체 시험

실제 CLI·네트워크·모델을 부르지 않는 fixture 시험입니다.

```bash
mkdir -p /tmp/wac-test && TMPDIR=/tmp/wac-test node --test <skill-dir>/scripts/checks/task_executor.test.mjs
python3 -B <skill-dir>/scripts/selftest_run_codex.py
```

## 한계

- exit 0이나 워커의 완료 선언은 업무 완료가 아닙니다. 원본 로그·실제 파일·검사 결과로 대조해야 합니다.
- discovery의 Git 비교는 ignored 파일이나 CLI 사용자 영역 기록의 무변경까지 증명하지 않습니다.
- 실패했을 때 다른 CLI나 지휘자 직접 실행으로 조용히 대체하지 않습니다.

## 라이선스

MIT. 원저작자 표기는 [LICENSE](LICENSE)를 따릅니다.
