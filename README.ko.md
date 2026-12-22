[English](README.md) | **한국어**

# Bridge on Gemini (`bridge-on-gemini`)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-xodn-sell-bridge-on-gemini-980c57e8/badge.svg)](https://www.tensorblock.co/mcp/servers/github-xodn-sell-bridge-on-gemini-980c57e8)

[![MCP](https://img.shields.io/badge/MCP-Compatible-111827)](https://modelcontextprotocol.io/)
[![Agents](https://img.shields.io/badge/Works%20with-Claude%20Code%20%7C%20Codex%20%7C%20agy-2563EB)](#빠른-시작-agy--claude-code--codex-어디서든)
[![SWE-bench Tokens](https://img.shields.io/badge/SWE--bench%20Tokens-56.9%25%20Saved-16A34A)](#성능-검증-및-오픈소스-벤치마크-실제-chrome-geminigooglecomapp--공식-swe-bench-lite-20건)
[![SWE-bench Speed](https://img.shields.io/badge/Wall%20Time-2.20%C3%97%20Faster-0EA5E9)](#성능-검증-및-오픈소스-벤치마크-실제-chrome-geminigooglecomapp--공식-swe-bench-lite-20건)
[![Node](https://img.shields.io/badge/Node.js-20%2B-339933)](https://nodejs.org/)
[![Glama MCP Server](https://glama.ai/mcp/servers/xodn-sell/bridge-on-gemini/badges/score.svg)](https://glama.ai/mcp/servers/xodn-sell/bridge-on-gemini)

**Claude Code · Codex · `agy` 토큰을 코드베이스 탐색에 태우지 마세요.**
이미 로그인된 Chrome의 **Gemini(Google AI Pro·Ultra 구독)**에게 코드 탐색·설계·원인 분석을 맡기고, 로컬 코딩 에이전트는 실제 코드 수정과 검증만 수행하게 하는 MCP 브릿지입니다. 세 에이전트 모두 `/bridge <질문>` 한 줄로 씁니다(Codex는 `$bridge`).

> 옛 이름은 `gemini-agy-bridge`(Gemini ↔ AGY Bridge)입니다.

| 지표 *(공식 SWE-bench Lite 20건 · 실제 Chrome · 동일 `high`)* | 단독 (`agy`) | 브릿지 연결 | 변화 |
| :--- | :---: | :---: | :---: |
| **공식 `pytest` 정확도** | 16 / 20 (80.0%) | **16 / 20 (80.0%)** | **정확도 손실 0%** *(Flask 5063 브릿지 통과)* |
| **에이전트 출력 토큰** *(18쌍)* | 674,362 | **290,896** | **`-56.9%`** (`2.32×` 효율) |
| **누적 컨텍스트** *(18쌍)* | 38.32M | **12.21M** | **`-68.1%`** (`3.14×` 효율) |
| **총 소요시간** *(Chrome 추론 + 로컬 실행)* | 222분 53초 | **101분 13초** | **`-54.6%`** (`2.20×` 빠름 · 20/20 전 건 단축) |

<sub>실제 Chrome <code>gemini.google.com/app</code> × <code>agy</code> 기준 End-to-End 실측(<a href="BENCHMARK.ko.md">20건 전체 표 및 재현 스크립트</a>). 같은 MCP 서버·<code>/bridge</code> 스킬을 Claude Code·Codex·<code>agy</code> 모두에서 동일하게 사용합니다.</sub>

![Bridge on Gemini Preview](media/bridge-on-gemini-preview.png)

> 📱 **릴스 / 쇼츠 세로 영상 (9:16 · 1080×1920 30fps · 36.4초 · 음성 포함)**: [`media/bridge-on-gemini-reels-v10.mp4`](media/bridge-on-gemini-reels-v10.mp4)

- **0토큰 탐색·설계 (`pack_context`, `repo_tree`, `read_file`, `search_code`, `git_status_diff`)**: 로컬 에이전트 토큰 **0** 소비로 레포 분석 (Claude Code · Codex · `agy` 공통)
- **단발 제작·실행 (`agy_exec`, `agy_resume`)**: 선택 양방향 모드에서 확정된 패치 명세만 로컬 `agy`에 바로 위임
- **Gemini 자체 모델·도구 연동**: 코딩 에이전트 안에서 **Deep Research**·**Canvas**·특정 Gemini 모델 직접 호출
- **크로스 플랫폼**: Windows / macOS / Linux 자동 감지 (`agy` 경로 탐지 + `cloudflared` 자동 다운로드)

---

## 빠른 시작 (agy · Claude Code · Codex 어디서든)

직접 명령어를 치지 않고, 쓰는 에이전트에게 아래 문장만 보내면 저장소 안의 [`AGENTS.md`](AGENTS.md)를 읽고 **설치된 에이전트마다 전역 MCP(`gemini-planner`) + `/bridge` 스킬**을 한 번에 등록합니다:

```text
https://github.com/xodn-sell/bridge-on-gemini 이 저장소 보고 내 PC에 설치하고 적용해 줘.
```

| 에이전트 | 등록 위치 | 부르는 법 |
| :--- | :--- | :--- |
| `agy` | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/skills/bridge` | 치지 않아도 설계·분석 작업이면 자동 |
| Claude Code | `claude mcp add -s user`, `~/.claude/skills/bridge` | `/bridge` 한 번 → 그 세션 동안 계속 켜짐 |
| Codex | `~/.codex/config.toml`, `~/.agents/skills/bridge` | `$bridge` 한 번 → 그 세션 동안 계속 켜짐 |

질문 하나만 보내려면 `/bridge <질문>`, 이 세션에서 끄려면 `/bridge off`, 브릿지 프로그램까지 끄려면 `/bridge stop`입니다.

> - **기존 Chrome 그대로 연결 · 공식 보안 승인 (새 크롬 창·재로그인·쿠키 탈취 없음!)**:
>   - **① Chrome 144+ 네이티브 연결 (권장 · 확장 설치 불필요)**: 이미 로그인된 기존 Chrome에서 `chrome://inspect/#remote-debugging` → **원격 디버깅 사용** 체크 1회만으로 연결됩니다. 브릿지 서버가 keepalive로 연결을 유지합니다. Chrome은 공식 보안 정책상 새 연결마다 묻기 때문에, **연결이 끊길 때마다(Chrome이나 브릿지 서버를 다시 시작했을 때 등) "원격 디버깅 허용" 1클릭**이 다시 필요합니다. 끊기면 브릿지가 허용 창을 스스로 한 번 다시 띄우므로, 다음 질문을 기다리지 않고 보일 때 눌러 두면 됩니다.
>   - **② 내장 확장 1회 로드 (선택 · 재시작해도 클릭 0번)**: Chrome 143 이하이거나 재시작 시 1클릭조차 없애고 싶다면, 기존 Chrome의 `chrome://extensions` → 개발자 모드 → **`extension/` 폴더**를 1회 로드하면 영구 자동 연결됩니다. *(소비자용 웹 UI 연동은 개인 실험용 워크플로우입니다.)*
> - **비효율 6구간 자동 제외(OFF)**: 1~2줄 수정·3회 초과 디버깅·이미 읽은 파일·로컬 미디어/브라우저·민감 파일·대규모 반복 편집은 매번 끄지 않아도 로컬 `agy` 단독으로 직행합니다.
> - **양방향 지원 (선택)**: 반대로 Gemini 웹/데스크톱 앱(`Alt+G`)에서 로컬 `agy`를 부르고 싶을 때는 `npm run apply -- --with-http --open`으로 HTTPS MCP 커넥터도 함께 켤 수 있습니다.
> - **대기열 모드 (자동 · Gemini의 HTTPS 커넥터가 브릿지에 한 번 접속한 뒤부터, 그 전에는 Chrome으로 질문)**: 에이전트의 질문을 Gemini가 커넥터 도구(`wait_for_question` → `submit_answer`)로 직접 받아 답합니다. 화면 글자를 읽어 오지 않아 빠릅니다. 실측(2026-12-05): 루프가 돌고 있으면 2~3초, 꺼져 있으면 브릿지가 새 채팅에 `@Gemini Agy Bridge 시작 <세션 코드>`를 대신 입력해 약 11초.
>   - **작업(세션)마다 Gemini 채팅 따로 (대기열 모드·Chrome 네이티브 연결 모두)**: 에이전트 세션(창) 하나마다 Gemini 채팅과 백그라운드 탭이 하나씩 붙어 동시에 돕니다. 같은 세션의 이어지는 질문은 같은 채팅으로 가서 앞 내용을 기억하고, 관계없는 일은 `new_chat: true`로 새 채팅을 엽니다. 10분 동안 질문이 없으면 그 탭은 닫고, 다음 질문 때 같은 채팅을 다시 엽니다. 대기열 모드 실측: 세션 2개 동시 질문 11.4초·17.2초(둘 다 정답), 이어 묻기 3.3초. 처음 한 번 Gemini가 묻는 `submit_answer` 허용 창에서 **항상 허용**을 누르면 그 뒤로는 손댈 것이 없고, 실패하면 기존 Chrome 방식으로 자동 전환됩니다.
> - **취소하면 Gemini도 멈춤**: 에이전트가 질문을 취소하면(MCP 취소 신호) 브릿지가 Gemini의 중지 버튼을 누릅니다. 아직 차례를 기다리던 질문은 보내지 않습니다.

### 설치 후 확인 / 켜기 / 끄기
- **전체 상태 한 번에 점검**: `npm run status` (또는 `agy`에서 `/bridge status` — MCP 등록 · Chrome · 로컬 서버 · 외부 터널까지 전부 확인)
- **수동 테스트**: `npm run ask-gemini -- --workspace "." --prompt "이 프로젝트 구조 요약해 줘"`
- **끄기**: 이 세션에서만 끄기는 `/bridge off`, 브릿지 프로그램까지 끄기는 `/bridge stop` (또는 `Ctrl+C`)

### Gemini 자체 모델·도구 쓰기 (Deep Research · Canvas · 이미지 …)
에이전트에게 "브릿지로 **딥리서치** 해 줘", "**Neon**한테 물어봐"처럼 Gemini의 모델이나 도구를 이름으로 말하면, 브릿지가 Gemini 입력창의 모델 선택기·도구 메뉴에서 그 항목을 고른 뒤 질문을 보냅니다.

| 하고 싶은 것 | 에이전트에서 | 터미널에서 |
|---|---|---|
| 모델 지정 | `ask_gemini_planner({ question, model: "Neon" })` | `npm run ask-gemini -- --model neon --prompt "…"` |
| 그 모델의 사고 수준 지정 | `thinking_level: "high"` 추가 (`low` · `medium` · `high`) | `--thinking high` 추가 |
| 고를 수 있는 모델 보기 (질문은 보내지 않음) | `check_gemini_options({})` | `npm run ask-gemini -- --check` |
| 도구 지정 | `ask_gemini_planner({ question, tool: "Canvas" })` | `npm run ask-gemini -- --tool canvas --prompt "…"` |
| Deep Research | `tool: "Deep Research"` 또는 `deep_research: true` | `npm run ask-gemini -- --deep-research --prompt "…"` |

- **이름은 지금 메뉴에 보이는 것 그대로**: 메뉴 글자의 일부면 되고("딥리서치", "캔버스", "카본"도 통함), 없는 이름이면 지금 고를 수 있는 목록을 오류로 돌려줍니다. 모델·도구가 바뀌어도 코드를 고칠 필요가 없습니다.
- **모델은 그 질문에만**: Gemini는 마지막에 고른 모델을 다음 채팅에도 계속 쓰므로, 질문을 보낸 직후 원래 모델로 되돌립니다.
- **Deep Research**: 계획 카드의 '연구 시작'까지 브릿지가 누릅니다. 에이전트에서는 작업 번호를 바로 받고, `get_gemini_research({ job_id })`로 진행 상황과 보고서·출처 링크를 받습니다(5~30분). 그만두려면 `cancel_gemini_research({ job_id })`를 씁니다. 터미널 명령은 보고서가 나올 때까지 기다립니다. 이미지·동영상·음악은 Gemini 채팅 주소를 돌려줍니다.
- **기다리는 동안 다른 세션은 그대로**: Gemini가 답하는 동안 다른 세션의 질문을 막지 않습니다. 모델·도구 질문은 그 세션의 채팅에서 이어지고, Deep Research만 채팅과 탭을 따로 써서 그동안 같은 세션에서도 계속 물어볼 수 있습니다.
- **조건**: 기존 Chrome 연결(원격 디버깅)에서만 됩니다. 대기열 모드·확장 프로그램 방식은 메뉴를 누를 수 없습니다. 화면 확인은 2026-12 한국어 Gemini 웹 기준입니다.

### 직접 설치 (3단계)

### 사전 준비
- [Node.js 20+](https://nodejs.org/)
- [Antigravity CLI (`agy`)](https://antigravity.google/) 설치 및 로그인 완료
- `gemini.google.com` 커넥터(`맞춤 앱 만들기`) 사용 가능한 Google 계정

### 1단계: 설치 및 초기 설정
```bash
git clone https://github.com/xodn-sell/bridge-on-gemini.git
cd bridge-on-gemini
npm install
npm run setup
```
- `agy` 경로를 자동 탐색하고, OS에 맞는 `cloudflared`를 `bin/`에 자동 설치합니다.
- 작업할 프로젝트 폴더를 추가하려면:
```bash
npm run setup -- --add-workspace "/path/to/your/project"
```

### 2단계: 브릿지 실행 (HTTPS MCP URL 자동 발급)
```bash
npm run bridge
# 또는 Windows PowerShell: .\start-bridge.ps1
# 또는 macOS/Linux: ./start-bridge.sh
```
실행 시 터미널에 아래와 같은 전용 HTTPS MCP URL이 출력됩니다:
```text
https://<random>.trycloudflare.com/mcp/<secretToken>
```

> **고정 도메인 사용(선택)**: 매번 바뀌는 무료 Quick Tunnel 대신 Cloudflare Named Tunnel을 쓰려면:
> ```bash
> npm run bridge -- --tunnel-token <YOUR_CLOUDFLARE_TUNNEL_TOKEN>
> ```

### 3단계: Gemini 커넥터 등록 & 규칙 적용
1. [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) 접속 → **맞춤 앱 만들기** 클릭
2. 2단계에서 발급된 `https://.../mcp/<secretToken>` URL 붙여넣기 → **다음** → 동의 체크 → **연결** → **연결(저장)**
3. [GEMINI_RULES.ko.md](GEMINI_RULES.ko.md)의 시스템 지침을 **Gemini Gems** 또는 **Gemini 요청 사항**에 붙여넣기
4. Gemini 웹 또는 데스크톱 앱(`Alt+G`)에서 `@Gemini Agy Bridge`를 호출해 사용

---

## 제공되는 MCP 도구 (10종)

| 도구 | AGY 토큰 | 역할 |
| :--- | :---: | :--- |
| **`pack_context`** | **0** | **(권장 첫 호출)** 트리 + 핵심 소스 파일(줄번호 포함) + `git status/diff`를 한 번에 묶어 반환 |
| `repo_tree` | 0 | 폴더 트리 조회 |
| `read_file` | 0 | 특정 파일/줄 범위 읽기 |
| `search_code` | 0 | 텍스트/정규식 검색 |
| `git_status_diff` | 0 | `git status` 및 `git diff` 확인 |
| `agy_exec` | 소비 | 확정된 패치 명세를 로컬 `agy --print`로 실행 (토큰 사용량·`conversation_id` 반환) |
| `agy_resume` | 소비 | 이전 `conversation_id`를 이어서 빠른 후속 수정 |
| `bridge_stats` | 0 | 누적 0토큰 읽기 횟수 vs `agy` 호출 횟수·토큰 통계 확인 |
| `wait_for_question` | 0 | (대기열 모드) 로컬 `agy`가 보낸 다음 질문을 받음 (한 번에 최대 20초 대기) |
| `submit_answer` | 0 | (대기열 모드) 답을 로컬 `agy`에 돌려주고 이어서 다음 질문을 받음 |

---

## 성능 검증 및 오픈소스 벤치마크 (실제 Chrome `gemini.google.com/app` · 공식 SWE-bench Lite 20건)
직접 벤치마크를 재현하려면:
```bash
npm test                                  # 로컬 MCP 서버 & pack_context 자가 테스트
node bench/run-real-chrome-20.mjs         # 실제 Chrome gemini.google.com/app · 공식 SWE-bench Lite 20건 실측
node bench/run-honest-e2e.mjs             # 5과제(47테스트) End-to-End 실측
```

### 메인 실측: 실제 Chrome `gemini.google.com/app` × 공식 SWE-bench Lite 20건 (동일 모델 · 동일 `--effort high`)

시뮬레이션 없이 **실제 로그인된 Chrome `gemini.google.com/app`** (`via=chrome-native-autoconnect`)으로 3개 오픈소스(`mwaskom/seaborn` 3건 · `pallets/flask` 1건 · `sympy/sympy` 16건, 83~1,610 `.py` 파일)의 공식 버그 20건을 풀고 **숨겨진 공식 `pytest`**로 채점했습니다.

| 지표 (20건 · 토큰 완주 18쌍) | `Antigravity만` (`high`) | `실제 Chrome 브릿지` (`high`) | 변화 |
| :--- | :---: | :---: | :---: |
| **정확도 (공식 `pytest`)** | **16 / 20 (80.0%)** | **16 / 20 (80.0%)** | **100% 동일** *(Flask 5063 단독 실패→브릿지 통과)* |
| **AGY 출력 토큰** | `674,362` | **`290,896`** | **`-56.9%` (효율 2.32×)** |
| **AGY 누적 컨텍스트** | `38,321,844` | **`12,209,578`** | **`-68.1%` (효율 3.14×)** |
| **총 소요시간 (Chrome 추론+제작 합산)** | `222분 53초` (13,373.4s) | **`101분 13초` (6,073.4s)** | **`-54.6%` (2.20× 빠름 · 20/20 전 건 단축)** |
| **Chrome 연동 성공률** | — | **20 / 20 (100%)** | 오류 0건 · 평균 40.1초 · 추가 클릭 0회 |

- **보조 검증 (소규모 1~8파일, 무제한 완주)**:
  - **1~3파일 실전 5과제 (47개 자동 테스트)**: 정확도 **`47/47 → 47/47 (100%)`**, AGY 출력 토큰 **`-55.9%`**, 총 시간 **`-2.1%`**
  - **8파일 멀티폴더 커머스 (`low` 선택 옵션)**: 정확도 **`10/10` 동일**, AGY 출력 토큰 **`-61.8%`**, 총 시간 **`-23.6%`**
- 20건 전체 상세 표·개별 편차·한계는 [**BENCHMARK.ko.md**](BENCHMARK.ko.md), 운영 규칙은 [**GEMINI_RULES.ko.md**](GEMINI_RULES.ko.md)를 참고하세요.

## 라이선스

소스는 공개하지만 오픈소스 라이선스는 아닙니다. 전문은 [LICENSE](LICENSE)에 있습니다.

- **해도 되는 것**: 내려받아 설치·실행하기, 본인(또는 소속 조직 안)에서 쓰려고 고치기, 수정 제안(PR)을 보내려고 GitHub에서 포크하기
- **허락 없이 안 되는 것**: 원본이나 고친 판을 다른 저장소·패키지·사이트에 다시 올리기, 판매하거나 유료 서비스로 제공하기, 저작권 표시를 지우거나 자기가 만든 것처럼 내놓기
