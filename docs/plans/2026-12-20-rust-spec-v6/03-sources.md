# 공개 인터페이스 대조표

[기준선](01-baseline.md)의 참조 이름과 아래 저장소 상대 경로·기호를 함께 읽는다. Git 원천은 해당 참조의 파일을 열어 확인했다. WORK의 파일은 Git 미추적 작업본이다. 소스에 있는 조건은 정적 관찰이며 아래 시험을 실행했다는 의미가 없다. “이전 관찰”은 사용자가 전달한 격리 환경에 한한다.

## S1 · CLI (A06–08, B01–03·08, F01–05)

HUB `package.json`, `lib/registry.js` COMPONENTS·VERBS·EXIT, `lib/commands.js` 372–446, 451–558. @dmsdc-ai/aigentry 0.2.0은 Node >=20.11.0을 선언한다. bin/aigentry.js로 진입한다. CLI 라우트 표와 선택 서비스 Registry는 별개다.

| 요청 | 보존할 출력·처리 |
|---|---|
| 인자 없음, status, s | 정상 조회 완료 0. --json은 schema=aigentry.status/v1, version, platform, arch, port, components[], checks[]. 항목은 name/package/required/installed/version/source/onPath/supported/range/platformNote. |
| doctor | schema=aigentry.doctor/v1, version, platform, arch, port, exitCode, checks[]. 필수 missing 또는 broken이면 1, 그 외 필수 unknown이면 7, 나머지 0. --timeout 범위 1–60000 ms, 범위 밖 2. |
| help, -h, --help, version, -v, --version | 기존 구문·별칭·출력 채널. 새 동작을 구형 공개 명령으로 표시하지 않는다. |
| start, restart | start 기본 telepty, restart는 명시적 서비스. --workspace는 orchestrator만, --yes는 telepty만. Orchestrator의 별도 확인을 생략하지 않는다. |
| 하위 명령 | aterm, telepty, devkit, brain, deliberation install/doctor, orchestrator, logger. 독립 bin이 없는 토론 서버와 CLI 미설치를 구별한다. |

종료 코드 0 성공, 1 실패, 2 사용 오류, 3 미설치, 4 거부, 5 소유자 조치, 6 OS 미지원, 7 판정 불가. 하위 명령의 종료값과 지원 신호 전달을 따로 검사한다. SIGINT에 대응하는 130은 모든 명령에 강제하지 않는다. 번들 선언은 aterm ^0.2.14, Telepty ^0.8.5, Devkit ^0.1.14, Brain ^0.3.1, Deliberation ^0.0.47이다. 실제 설치판은 lock 또는 설치 표본으로 별도 고정한다.

## S2 · SDK, Orchestrator, inventory (B05, C07·10, D01, F06·07)

- ORC `package.json` bin은 aigentry-orchestrator → bin/init/cli.mjs. main/types는 session/persistence, exports는 ./gate, ./session/persistence, ./session/boot-adapter. dependencies에는 선언된 로깅 패키지 ^0.2.0과 계약 정의 패키지 ^1.0.0이 있고, 이는 Hub의 독립 CLI 설치 여부와 별개다.
- ORC `bin/init/cli.mjs` 170–171, 295–317. 최소 Telepty 0.11.1, allow-create-v1·inject-bound-v1, viewer_detach=nondeleting-v1. init 탐지와 실제 부팅·바쁜 세션 전달 검사가 동일하다고 가정하지 않는다.
- ORC `bin/init/native-capture.mjs` fail, `bin/init/manifest.mjs` 66, `bin/request-capture-inventory.mjs` 1–55. --root 절대 경로 필수. 선택 --package-root 절대 경로와 --limit. 설치 루트에서 dist/src/request-capture/inventory-cli.js의 runInventory를 찾는다. 잘못된 인자는 invalid_invocation, import 실패는 module_unavailable, schema_version=1, 종료 2. 주석상 완료 0·부분/사용 불가 3. 빈 폴더 invalid_store 3은 이전 관찰이다. 기존 복사 목록만으로 생성 경로 실행을 보장하지 않는다.
- 로깅 패키지의 공개 API를 그 소스에서 확인했다. emit(event,opts?)는 동기 void, query(opts?)는 동기 {rows, matched, scanned}, receive(opts)는 Promise<ReceiveResult>. QueryOptions는 baseDir, emitter, kind, role, since, until, jqFilter, limit, now. NDJSON 읽기와 CLI 출력을 별도 비교한다.

## S3 · MCP

- PTY `mcp-server/index.mjs` 126,158,200,223. telepty_list_sessions는 빈 입력, telepty_session_status는 session_id, telepty_diagnose_session은 target·machine_id와 선택 session_epoch·inject_id·tcp_probe·process_state, telepty_inject_session은 session_id·text와 선택 from·no_enter. 목록이 없을 때 텍스트 결과와 오류를 구분한다. status의 접두사 검색은 정확한 쓰기 대상 확인 근거로 쓸 수 없다.
- Brain HEAD의 MCP 서버. brain_save_session_context(project_id,last_session,선택 문맥 필드), brain_get_session_context(project_id), brain_list_projects. project_id 길이 1–512, last_session은 ISO 시각 설명을 가진 문자열이다. 저장은 saved,entry_id,project_id를 포함한 텍스트 JSON, 미발견은 found=false. Brain의 계약 정의에서 get은 structured_payload.data, list는 last_session=e.updated. Brain의 프로필 형식에 평문 대체 경고가 있다.
- Deliberation HEAD `index.js` 970–1186,1322–1399. deliberation_speaker_candidates → deliberation_confirm_speakers → deliberation_start. 선택 확인 토큰과 목록 일치가 필요한 경로, 최소 참여자 및 브라우저 선택 조건을 버전별로 기록한다.
- Telesession은 로컬 HEAD 없음. `package.json`의 0.1.0 초안은 . 및 ./mcp와 telesession-mcp 하나를 선언한다. 기존 조사에서 본 0.3.0의 telesession-mcp, telesession-relay-tick, telesession-ledger-prune, telesession-tunnel-child와 도구 6개는 배포 원본 재확인 전 별도 미확인 행이다. 초기화 원문, 전체 tools/list 스키마, 오류/취소 지원은 설치판별 CH가 필요하다.

## S4 · Workbench HTTP (B07, C02, F08·09, G05)

WORK `apps/server/main.mjs` 12–34,59,85–180, `http.mjs` 106–150, `store-api.mjs` 48–59,144–190,305–393, `sessions.mjs` 40–63,263–317을 대조했다. 아래는 일반 서버 기준이다. desktopCheck 및 관리 모드, sync 미설정은 별도 표본이다.

| 표본 | 소스에서 읽은 계약과 검증할 관찰값 |
|---|---|
| HTTP-01 | GET /api/terminal은 해당 서버의 터미널 관측. 잘못된 출처·site 힌트를 거부한다. |
| HTTP-02 | GET 또는 HEAD /api/state. GET 결과 schemaVersion=1, slots, records, 미해결 conflicts, sessions, hosts, devices, capabilities, storeId. HEAD는 본문 없음. desktop 전용 추가 필드를 분리한다. |
| HTTP-03 | GET 또는 HEAD /api/session-state. sessions, hosts, capabilities. 기능 부재 시 빈 목록과 sessions=false, 허구 세션 없음. |
| HTTP-04 | POST /api/change의 최상위 필드는 changeId, source=current 또는 legacy, kind=task 또는 note, id, base(신규 0), body. task 본문은 title,project,status(todo/doing/review/done),priority(high/mid/low),note. note는 title,project,body,tags,선택 taskId. 응답은 receipt와 conflict. 구형 base에 의한 자료 충돌과 같은 changeId의 다른 요청(409)을 구분한다. |
| HTTP-05 | POST /api/resolve는 변경 필드에 slot을 더한다. 대상의 source·kind·id 불일치나 이미 해결한 슬롯에 다른 해결을 시도하면 409. 같은 해결 재전송은 기존 기록을 대조한다. |
| HTTP-06 | POST /api/sync는 활성화된 동기화 처리기가 있을 때만 처리한다. 비활성 일반 라우터는 미등록 경로 처리. 승인되지 않은 장치에 전송하지 않는다. |
| HTTP-07 | POST /api/session의 action=create는 taskId·role·cli 필수, sessionId 금지. delegate는 sessionId와 taskId, pause/resume/approve/stop은 sessionId 필수. host는 선택. 추가 필드나 잘못된 ID를 거부한다. 선택 모듈 부재 시 503이라는 주석은 해당 조합에서 실측한다. |
| HTTP-08 | 비loopback peer는 HTTP 처리 전 연결 종료. Host 부재 400, 지정 포트의 127.0.0.1·localhost·[::1] 이외 authority 421. 기본 포트 80만 포트 생략 가능. 이름 허용과 실제 IPv6 바인딩을 혼동하지 않는다. |
| HTTP-09 | 일반 변경 요청은 일치하는 Origin, X-Aigentry 값 1, 제공된 경우 same-origin 또는 none인 Sec-Fetch-Site, JSON 객체를 요구한다. 출처·변경 헤더 위반 403. 본문 파싱 실패와 분리한다. |
| HTTP-10 | 알 수 없는 일반 경로 404, 잘못된 메서드 405, 저장소 busy 503. 오류 JSON의 error 필드, HEAD 본문 예외, 연결 종료를 구분한다. 운영 큐를 쓰지 않는다. |

WORK `modules/tasks/store.mjs` 276–294, 542–617, 699–800. receipt는 changeId,source,kind,id,base,status,revision,head,slot,digest,durable,duplicate를 가진다. 신규 적용과 충돌, 동일 요청 재생을 구분한다. 저장소 내부 쓰기 전제와 실제 다중 프로세스 배타성은 독립 시험 대상이다.

## S5 · Telepty v0.11.4와 별도 제품 경계

PTY `package.json` 1–10, `cli.js` 4164–4169,4990,5141,5932 부근. telepty는 cli.js, telepty-install과 aigentry-telepty는 install.js, telepty-mcp는 mcp-server/index.mjs다. 설치기 별칭을 상태 조회용으로 실행하지 않는다. `src/routes/session-actions.js` 1541·2402, `session-records.js` 181에는 명시 대상·소유자 종료·신규 전용 등록 경로가 존재한다. 연결된 실제 데몬의 지원은 기능별 확인이 필요하다.

PTY `src/routes/coordination.js` 28–165. POST /api/handoff에 synthesis 필수, 선택 source_session_id·deliberation_id·auto_execute. 201로 handoff_id와 pending 반환. GET 목록은 status 필터, 개별 조회는 ID 지정. POST /:id/claim에 agent_session_id 필요. PATCH /:id는 status·message·result를 받는다. 생성·수신·인계 완료는 각기 다른 관측이다. 세부 시험은 D05를 따른다.

## S6 · 범위와 증거 공백

Devkit 로컬 `bin/aigentry-devkit.js` 29–57과 `lib/workspace-init.js`, Brain CLI, Deliberation install.js는 각 작업본의 근거다. 공급된 실제 npm 범위의 init·GUI·자동 업데이트·장치 연결 관찰을 여기에 덧씌우지 않는다. 기존 #1382 개선은 보류한다. 새 setup·run·gui·module·recovery 등은 제안 명칭이며 실제 공개 여부·기본값은 별도 결정 전 고정하지 않는다.
## S7 · Telepty의 결합 범위 보충

PTY package.json의 직접 dependencies 여덟 항목은 @modelcontextprotocol/sdk, cors, express, node-pty, prompts, ws, zod, @xterm/headless다. 이 목록에 Aigentry 패키지 직접 선언은 없다. 이것만으로 전이 의존·설정 공유·동적 호출·실제 설치 환경에서 런타임 의존 0을 입증할 수 없다. 반대 방향의 HUB 번들과 ORC의 기능 요구는 S1·S2에 존재한다.

PTY cli.js 528·2589·2659, install.js 275·281, src/bin-ownership.js 24, src/update-plan.js 52에는 기존 패키지명 식별·설치·갱신·삭제 안내의 결합이 있다. 이는 D07의 구·신 설치 경로 회귀 대상이다. PTY src/routes/coordination.js의 PATCH 표는 pending에서 claimed, claimed에서 executing 또는 failed, executing에서 completed 또는 failed를 허용한다. 이전 VM의 실제 설치판과 이 태그가 같다는 증거는 없다. Aigentry 없이 구동하는 추가 시험은 독립성을 평가할 선택안이다.

## S8 · 이전 사용자 관찰과 재검증 분기

| 전달된 조건 | 관찰 | 추론하지 않는 사항과 후속 판정 |
|---|---|---|
| macOS 격리 local/CI | 허브 help·status, Telepty 일회성 shell 입력과 화면·정리, 합성 Brain append/query 성공. npm 없는 PATH에서 토론 설치 실패 메시지와 완료 문구 동시 표시. 재시도 후 doctor·MCP 초기화 성공 | 기본 글로벌 설치와 실제 AI 토론 성공, 최초 실패 exit 미확인. F04·E08에서 분리 |
| 같은 계열의 일회성 GUI | Devkit scaffold dry-run 및 workspace-init 호출 시 GUI가 열림. 별도 aterm 호출에서 시험 포트 43761과 달리 실제 홈 설정 경로·기본 13848 연결 및 401 로그 | 파일 접근·잔존 영향·원인 미확인. 환경 변수 교체만으로 격리하지 않는다. F05·F08을 별도 OS에서만 확인 |
| 미초기화 Brain 0.3.1 | 평문 대체 경고. 별도 setup --help에서 설정·MCP 등록과 gh 설치 시도, brew 부재, 사용자 중단 | 실제 저장 포맷·정상 setup과 설치 실패 여부 분리. E05·F03 |
| Ubuntu 24.04 arm64 VM | Node 24.24.0·gh 2.108.0·CI unset·foreground에서 N 이후 약 3분 대기, 로컬 키·offline 표시와 추가 대기 뒤 npm 0. 번들 5/5와 PATH 전부 x, hub telepty --help 0. aterm native 생략. 첫 brain list에서 업데이트·setup 재표시 | 기본 모드·다른 플랫폼·장치 연결 성공 미확인. A06·B03·E02·F01–04 |
| 같은 VM 합성 자료 | 저장 last_session 2020-01-02T03:04:05Z, 목록 2026-12-20T12:01:03.195Z. 다음 저장에서 생략 필드 사라짐. handoff claim 뒤 completed·in_progress 거부 | 목록 의미·전체 교체 계약·전이판 확인 전 결함 판정 보류. E03·E04·D05 |
| VM의 Devkit 조회 | profiles 0. status 중 npm exec, registry GET·audit POST와 캐시 처리 관찰. 중단 130 | 임시 설치 완료·정상 종료 여부 미확인. A07·B03·E2E15에서 자식·쓰기·외부 요청을 따로 판정 |

이전 결과를 이번 문서 작성 중의 실행 결과로 합산하지 않는다.
