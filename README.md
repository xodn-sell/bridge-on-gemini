# Gemini ↔ AGY Bridge (`gemini-agy-bridge`)

**Gemini(웹/데스크톱 앱 Ultra·Pro 구독)에서 추론·탐색·설계를 처리하고, 로컬 Antigravity CLI(`agy`)에는 실제 코드 제작·실행만 위임**해 `agy` 토큰을 크게 절약하는 Streamable HTTP MCP 브릿지입니다.

![Benchmark Preview](media/preview.png)

> 🎬 **모션그래픽 소개 영상 (16:9 · 1080p 60fps)**: [`media/gemini-agy-bridge-launch.mp4`](media/gemini-agy-bridge-launch.mp4)
> 📱 **릴스 / 쇼츠 세로 영상 (9:16 · 1080×1920 60fps)**: [`media/gemini-agy-bridge-reels.mp4`](media/gemini-agy-bridge-reels.mp4)

- **탐색·설계(`pack_context`, `repo_tree`, `read_file`, `search_code`, `git_status_diff`)**: `agy` 토큰 **0** 소비
- **제작·실행(`agy_exec`, `agy_resume`)**: 확정된 패치 명세만 로컬 `agy`에 단발 위임
- **크로스 플랫폼**: Windows / macOS / Linux 자동 감지 (`agy` 경로 탐지 + `cloudflared` 자동 다운로드)

---

## 빠른 시작 (AI에게 바로 설치 맡기기)

직접 명령어를 치지 않고, 사용 중인 코딩 AI(`agy`, Claude Code, Codex, Cursor 등)에게 아래 문장만 보내면 됩니다:

```text
https://github.com/xodn-sell/gemini-agy-bridge 이 저장소 클론하고 내 PC에 설치·설정해 줘.
```

### 직접 설치 (3단계)

### 사전 준비
- [Node.js 20+](https://nodejs.org/)
- [Antigravity CLI (`agy`)](https://antigravity.google/) 설치 및 로그인 완료
- `gemini.google.com` 커넥터(`맞춤 앱 만들기`) 사용 가능한 Google 계정

### 1단계: 설치 및 초기 설정
```bash
git clone https://github.com/xodn-sell/gemini-agy-bridge.git
cd gemini-agy-bridge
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
3. [GEMINI_RULES.md](GEMINI_RULES.md)의 시스템 지침을 **Gemini Gems** 또는 **Gemini 요청 사항**에 붙여넣기
4. Gemini 웹 또는 데스크톱 앱(`Alt+G`)에서 `@Gemini Agy Bridge`를 호출해 사용

---

## 제공되는 MCP 도구 (8종)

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

---

## 성능 검증 및 오픈소스 벤치마크 (`promptfoo` + End-to-End 실측)
직접 벤치마크를 재현하려면:
```bash
npm test                                  # 로컬 MCP 서버 & pack_context 자가 테스트
node bench/run-honest-e2e.mjs             # 추론+제작 총 시간 포함 End-to-End 실측
npm run bench                             # promptfoo 기반 단독 agy vs 브릿지 비교
```

3개 실전 태스크(총 27개 자동 테스트, 실제 2단계 핸드오프) **End-to-End 실측 요약**:
- **정확도**: **27/27 (100% 그대로 유지)** (동일 `high` 조건)
- **AGY 출력 사용량**: **-53.9%** (`19,203 → 8,854`, 복잡한 캐시 구현 과제 단독 **-69.2%**)
- **전체 작업 시간 (Planner 추론 + AGY 제작 전부 합산)**: **8분 30초 → 6분 48초 (-19.9%)**
- 상세 운영 규칙과 주의사항은 [GEMINI_RULES.md](GEMINI_RULES.md)를 참고하세요.
