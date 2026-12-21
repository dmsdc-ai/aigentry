# 구현 원장 — task 1384 · v6 Rust 통합 (1·2차 체크포인트)

본 문서는 아카이브 기록의 **유일한 정정판**이다. 전체 단계 완료나 릴리스
수용을 주장하지 않으며, 이후 게이트와 검토(review)는 별도 절차다. 모든 작업은
오프라인·로컬·합성 데이터로 수행되었고 기존 CLI/MCP/SDK/HTTP 의미는 변경하지
않았다.

**산출물의 지위**: 비공개·미배포 프로토타입이다. 배포된 적이 없고 공개
동결된 적도 없다. 아래의 어떤 결함 기록도 공개 제품의 결함을 뜻하지 않는다.

## 1. 기준점

- P0 기준: Aigentry `f959b29` (dirty 257, untracked 포함), Telepty `67463584`
  (dirty 13, untracked 포함), 사설 아카이브 `rust75-1220` (`preserved/`,
  `baseline.json`, 역할별 `Evidence.md` 포함).
- `#1382`는 **일시정지 상태 유지** — 해당 파일 무변경. 신규 공개 이름 없음,
  의존성 제거 없음, 패키징 없음, 기본값 변경 없음.
- 컨트롤러 Codex. Codex 워커의 workspace 라우팅 탐색이 과업 수신 전에 실패하여
  CLI 작업은 Claude Opus 5로 수행. 과금 사용량 미검증. 외부 스캔 미실행.

## 2. 재현 가능한 오프라인 명령

전제: 격리된 사설 스테이징 입력(`$STAGE`)이 필요하다. 보존된 소스·픽스처·
벤더 캐시를 세션 전용 디렉터리로 받아 두어야 하며, **기존 캐시에 복사해 넣지
않는다**. 캐시는 읽기 전용 원본에서 세션 로컬 `CARGO_HOME`으로만 전개한다.

```sh
export PATH="$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:$PATH"
export CARGO_HOME="$PWD/.cargo-offline" CARGO_NET_OFFLINE=true
export CARGO_TARGET_DIR="$PWD/.build"

cargo build --offline --locked          # 먼저 빌드
cargo test  --offline --locked          # 통합 회귀
cargo fmt --all --check
cargo clippy --offline --all-targets

AIGENTRY_HUB_FIXTURE="$STAGE/hub" \
AIGENTRY_RUNTIME_BIN="$CARGO_TARGET_DIR/debug/aigentry-runtime" \
  node --test adapter/*.test.mjs
AIGENTRY_STDIO_FIXTURE="$STAGE/stdio" node --test compat/stdio/*.test.mjs
sh compat/run.sh "$STAGE"
```

도구: rustc/cargo 1.94.0, edition 2021, Node v26.13.0. 직접 의존성은 캐시에
있던 `serde_json = "=1.0.149"`(arbitrary_precision) 하나뿐이다. 경로는 사설
이므로 모두 변수로 적는다.

## 3. 1차 체크포인트 실측 (서로 다른 묶음 — 합산 금지)

| 묶음 | 결과 | 비고 |
|---|---|---|
| Rust 1차 통합 회귀 | **155 passed, 0 failed** | lib 124 + routes 13 + wire 18 |
| compat 적합성 묶음 | **233 passed, 0 failed** (2회 반복 동일) | Node, 픽스처 구동 |
| MCP stdio 특성화 | **9 passed, 0 failed** | 선언은 존재하나 캐시 실물(SDK 1.29.0 / Zod 3.25.76)이 선언과 불일치하여 분리 유지 |

세 수치는 서로 다른 대상이며 하나의 총계로 묶거나 이후 게이트로 투사하지 않는다.

## 4. Red → Green → Refactor (실제 실패 사유와 건수)

| 범위 | Red (불변 입력) | 대표 실패 사유 | Green |
|---|---|---|---|
| 전송(core) | `FAILED. 9 passed; 8 failed` | 테스트 로컬 와이어 케이스 `c04` 미종결 마지막 줄이 성공으로 정착 | 17 → 리팩터 후 18 passed |
| 통합(join) | `FAILED. 0 passed; 13 failed` | 12건 `unknown_op`, 1건 실제 버퍼링 결함(B06) | 13 passed, 총 155 |
| 문맥(E06) | `FAILED. 1 passed; 19 failed` | 열거된 20 사례 중 19건 미구현 | 20 → 21 passed |
| 진단(A06·A08·B03) | 1 → 14 → 2 실패의 3회 Red | 설치 상태가 버전 불일치를 가림(A06 독립성 위반) | 26 passed |
| 게이트(I04–I07) | `FAILED. 4 passed; 26 failed` | 판정/개선율 규칙 부재 | 30 passed |
| 작업(C01·C03) | `FAILED. 9 passed; 6 failed` | 수명주기 전이 규칙 부재 | 15 passed |
| 스냅샷(G01·G09) | 4주기(3/3/6/1 실패) | 꼬리 절단·본문 다이제스트 불일치 미검출 | 32 passed |
| 이름(D07) | 35 중 9 실패 + CLI 13 중 4 실패 | 계획 산출 규칙·argv 처리 | 35/6/13 모두 pass |
| compat | 222 중 2 실패 + 이식성 7 중 5 실패 | 레이아웃 결합 import, 픽스처 쓰기, 절대경로 | 233 passed |
| 어댑터 | 4 미충족 사례 | 자식 수명주기 공백 | 4 fixed |

주: 전송(core)의 `c04`는 **테스트 로컬 식별자**이며 기능 ID C04(자원·파일
소유권 배정)와 무관하다.

**대리(surrogate) Red와 실제 회귀의 구분**

- D07의 최초 CLI 실행(6/6 실패)은 모듈 부재로 인한 import 실패이므로 Red로
  **계수하지 않았다**.
- 복구 4차에서 실패한 한 건은 기대값 오류로 제외했다. 행위(behavioral) Red가
  아니므로 결함 증거로 쓰지 않는다.
- 대리 게이트와 D07 계획기 결과는 내부 프로토타입 관찰일 뿐, 공개 제품 결함의
  증거가 아니다.
- join의 B06 버퍼링 실패는 이 비공개 프로토타입 코드의 실제 결함이다.
- CH(특성화)는 Red가 아니라 원본 관찰이며 별도로 기록된다(core
  A02/A03/A08/B06-CH, MCP B04-CH, compat A03-CH, name 22 CH 사례).

전 범위를 합친 전역 백분율은 산출하지 않는다. 게이트 판정은 범위별 분자/분모가
실측된 경우에만 그 범위 안에서 기술한다(§5). 모든 수치는 역할별
`Evidence.md`의 로그에 대응한다.

## 5. 2차 체크포인트 — 실제 명령과 증거

세 범위 모두 불변 입력, 오프라인, 로컬 실행이다. 각 수치는 해당 범위의
`Evidence.md`와 `logs/`에 대응한다.

**브리지(어댑터 ⇄ 실제 엔진) — 27/27**

```sh
cargo build --manifest-path engine/Cargo.toml --locked --offline
AIGENTRY_HUB_FIXTURE="$STAGE/hub" \
AIGENTRY_RUNTIME_BIN="$CARGO_TARGET_DIR/debug/aigentry-runtime" \
  node --test adapter/
```

- `node --test adapter/runtime.test.mjs` (env 미설정) → 실패: 이름 없는 대상은
  특성화하지 않는다. 실제 스테이징 트리 지정 시 22/22 통과.
- Red: `adapter/engine.test.mjs`의 `D1:` 3건 → `tests 5, pass 2, fail 3`.
- Green: `encodeFrame`만 최소 수정(비인코딩 값·멤버를 기존
  `fail('invalid_argument')` 경로로 거부) → `tests 5, pass 5, fail 0`.
- 회귀: `node --test adapter/` → **tests 27, pass 27, fail 0**.
- 범위 게이트: 실측 미충족 계약 사례 **2/2 수정**(① 비인코딩 값이 `undefined`
  리터럴 줄로 방출, ② 유효 프레임에서 비인코딩 멤버 조용히 누락).

**전송(D01/D05) — 19/19, legacy 대 strict**

```sh
cd baseline && rustc --edition 2021 --test -o ./transport_tests_bin transport_tests.rs && ./transport_tests_bin
rustc --test --edition 2021 -o ./tmp-bin src/transport.rs && ./tmp-bin
rustc --edition 2021 --crate-type lib src/transport.rs
```

- Red(스테이징 기준선, `logs/baseline-red.log`): 12 passed, **6 failed**.
- 단일 `patch` 진입점에서는 17 passed / 1 failed에서 상한(5/6 = 83.3 %)에
  걸렸다. `logs/conflict-probe.log`가 그 실험이며, 두 테스트가 동일 호출
  (`pending -> claimed`)에 200과 409를 각각 요구하는 모순이 원인이었다.
- 진입점을 `patch_legacy`(기존 외부 경로 전부, 200 유지)와 `patch`(신규 로컬
  opt-in strict, 409)로 분리 → `logs/green.log` **19 passed, 0 failed,
  0 ignored**. 기대값은 하나도 바꾸지 않았고 원본 18개 테스트 이름이 모두 남아
  있다. 외부 경로는 Telepty v0.11.4 동작을 그대로 재현한다.
- 범위 게이트: 실측 미충족 6/6.

**소유권(C04·H06) — 13/13**

```sh
rustc --test --edition 2021 src/ownership.rs -o bin/own && ./bin/own
rustc --edition 2021 --crate-type lib src/ownership.rs -o bin/own.rlib
```

- 분모는 `in/C.md` §C04와 `in/H.md` §H06에서 재계수한 13개 계약 사례(CH 제외).
- Red(`logs/01-red.log`): `FAILED. 2 passed; 11 failed` — 통과한 2건은 전부
  허용하는 순진한 스케줄러의 행복 경로이며 수정 건수로 세지 않는다.
- Green·Refactor(`logs/02-green.log`, `03-refactor.log`): 각각 13 passed,
  0 failed.
- 범위 게이트: 실측 미충족 **11/11**, 표 전체 13/13.
- C04-CH(모델 한도·실사용·경합 원인)와 H06-CH(권한)는 **관측 불가·미검증**으로
  남는다. 용량은 호출자가 지정하며 기본값을 만들지 않는다.

## 6. P0–P10 × 75개 기능 ID 대응

단계 배정은 추적표 `11-trace.md`를 그대로 따른다(계약 `02-contracts.md`,
원천 `03-sources.md`, 대상별 변형 `13-execution.md`). 아래 "이번 실적"은
구현을 주장하는 항목과 특성화(CH)·부분(partial)을 구분해 적는다.

| 단계 | 기능 ID | 이번 실적 | 미착수 |
|---|---|---|---|
| P0 | A01 | A01 **부분** — 원천·보존 목록 확보 | A01 완결 |
| P1 | A02,A03,A08,B01,B04,B05,B06,I01 | A02·A03·A08·B06 전송 계약 동결, B01 진입점 어댑터(부분), B04 MCP 특성화 9 pass(선언 존재, 캐시 실물 SDK 1.29.0/Zod 3.25.76이 선언과 불일치하여 분리), B05 CH 표본만, I01 재현 빌드 규칙 | B05 구현, I01 완결 |
| P2 | A04–A07,B02,B03,C01,C02,G01 | B03 진단, A06 진단 **부분**, C01 일부, G01 저장소 읽기 | A04,A05,A07,B02,C02 |
| P3 | D01–D05,D07 | D01 역량 판정, D05 legacy/strict 분리, D07 계획기(로컬) | D02,D03,D04 |
| P4 | C03–C10,D06 | C03 계획, C04 소유권 배정 모듈(독립 인메모리), D06 **미검증**(구현도 CH 결과도 주장하지 않음) | C05,C06,C07,C08,C09,C10,D06 |
| P5 | E01–E09,G08 | E06 문맥 선택 | E01–E05,E07,E08,E09,G08 |
| P6 | B07,B08,F01–F10,I02,I03 | 없음. `#1382`와 겹치는 UX 작업(F02·F08·F09·F10, B08)은 **중단(보류)**, 그와 무관한 HTTP 경계(B07), 패키징(I02·I03·F01), 릴리스 경로(F04)는 **미검증** | B07,B08,F01–F10,I02,I03 |
| P7 | G02–G09 | G02,G03,G06,G09 특성화·무결성, G07은 **CH만**(다운그레이드 구현 없음) | G04,G05,G08 |
| P8 | H01–H07 | H06 역할·도구 제약을 소유권 모듈에서 부분 반영 | H01–H05,H07 |
| P9 | I04,I05,I06 | I04·I05·I06 판정 연산자(로컬 규칙) | 실측 성능/사용량 데이터 |
| P10 | I07 | I07 후보 판정 규칙(로컬) | 실제 릴리스 판정 |

C02·C09에 대한 구현은 주장하지 않으며, D06은 구현·특성화 모두 **미검증**이다.
SDK(B05)는 CH 표본 관찰뿐이고 HTTP(B07)는 미검증이다. 착수/미착수 ID의 전역 집계는 싣지 않는다. UX·E2E 연결은
추적표의 역색인(UX01–UX12, E2E01–E2E15)을 그대로 따른다.

## 7. 남은 공백 (완료로 주장하지 않음)

- **보안 스캔 차단**: 허용된 오프라인 스캐너가 없고 외부 업로드 미승인 →
  신규 Rust 코드 미스캔, 허용 스캐너 확보 시까지 보류.
- **프로세스 수준 실행 없음**: 제품 앱 미실행. 브리지 범위에서만 엔진
  바이너리를 stdin/stdout으로 구동했고, 그 밖의 파이프 검증은 빌더 몫이다.
  B06-R는 **부분**이다. 실제 비정상 종료 시 종결 프레임이 없는 경로만 남아
  있고 그 부분은 보류·미검증이다.
- **배압/흐름 제어**는 호출자 측에 남김.
- WORK 측 `schemaVersion:1` 봉투는 문서 관찰만 존재(에미터 미보존).
- 소유권 모듈은 파일시스템·권한·에이전트 실행을 하지 않는다. 격리 증명은
  호출자 주장의 기록일 뿐 검증되지 않는다.
- 전송 범위에는 `lib.rs`/`Cargo.toml` 편입이 없다. 크레이트 소유자 몫.
- D01/D05, C04/H06, A04, C01 경계·브리지 이후의 변경은 **별도 웨이브**이며
  이후 단계의 검증은 분리해 수행한다.
- 검토(review)와 독립 테스트는 별도 절차이며 본 문서로 대체되지 않는다.

## 최종 조합과 한계

### M1 (독립 검토 must-fix) — 증거와 수정

- **증거(Red).** `plan`이 다른 모든 면에서 유효하되 `cancelled` 키가 없으면
  `src/precheck.rs:159`의 `plan["cancelled"]` 인덱싱이
  `panicked … no entry found for key`로 터졌다. `cancelled`가 불리언이 아닌
  경우(`"true"`, `1`, `null`, `{}`)는 조용히 "취소 아님"으로 통과해
  `status: "ready"` 계획을 돌려줬다.
- **수정(Green).** 저장된 계획은 `cancelled`를 **불리언으로 보유**해야 하며,
  없거나 다른 타입이면 인덱싱 이전에 `precheck/stored-plan-malformed`로
  거부한다. 다른 경로의 동작은 그대로다.
- **검증.** 공개 경로 `route("precheck", …)` 및 `serve` 순차 프레임
  (잘못된 계획 → 유효한 echo)으로 확인했다. 오류는 한 프레임으로 나가고
  **스트림은 끊기지 않는다**.
- **S4.** 목적지 변경과 소스 관측 변경이 동시에 발생하고 대상 능력이 그대로일
  때, if-else가 두 번째 사유를 덮어쓰던 문제를 고쳤다. 이제 두 블로커를
  `source → destination` 고정 순서로 **모두** 보고한다. 취소 우선순위는
  유지되며(취소는 단독 블로커) 기존 테스트는 약화되지 않았다.

### 한계 (현 조합에서 보증하지 않는 것)

- **S1/S2 모듈(roots), ownership, strict D05, tasks 생애주기는 라이브러리
  전용**이다. 기본 공개 배선(public wiring)은 없다.
- `handoff-next`는 **읽기 전용**이며, `ready`만 배선되어 있다.
- **D05 재생(replay) 중복 제거는 식별자가 있는 메시지에 한정**한다. 상태가
  결합된 재생은 거부될 수 있다.
- **legacy와 strict의 소유권 의미는 다르다**(`PATCH_CONFERS_OWNERSHIP`
  = false). 두 경로를 서로의 대체물로 읽어서는 안 된다.
- **라이브 마이그레이션은 없다.** 계획은 쓰기를 승인하지 않으며
  (`writeAuthorized: false`), `estimatedBytes`는 미정(null)이다.
- **A04와 C01은 구현된 부분집합**이며, 활성 세션 청구(active session claim)는
  없다.
- 외부 Snyk 업로드는 승인되지 않았다. 허용된 오프라인 스캐너가 생기기 전까지
  스캔은 **보류(blocked)** 상태다.
- 검토와 독립 테스트는 별도 절차이며, 본 문서는 릴리스 수용을 주장하지 않는다.
