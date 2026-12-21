# Rust 재검토 (task 1384, r75rereview-1) — 정적 검토

판정: **ACCEPT** (검토 범위: M1 저장 계획 `cancelled` 존재/타입 검증, 스트림 회귀,
S4 소스+목적지 동시 변경, IMPLEMENTATION.md 최종 한계).
실행·빌드·테스트·수정 없음. 모든 근거는 정적 라인 인용.

## 1. M1 — 저장 계획 `cancelled` 누락 패닉 (이전 지적) : 해소

- `src/precheck.rs:155-157` — 인덱싱 **이전에**
  `matches!(plan.get("cancelled"), Some(Value::Bool(_)))` 로 존재+불리언을 함께
  요구하고, 불일치 시 `precheck/stored-plan-malformed` 반환.
- 실제 읽기는 `src/precheck.rs:163-166` 의 `plan["cancelled"]` 로, 위 검사를
  통과한 뒤에만 도달한다. 따라서 `Map` 인덱싱의
  `no entry found for key` 패닉 경로는 **닫혔다**.
- 비불리언(`"true"`, `1`, `null`, `{}`)이 조용히 "취소 아님"으로 통과하던
  경로도 동일 검사로 차단된다(`Value::Null` 역시 `Some(Value::Null)` 이므로
  `matches!` 불일치 → 거부).
- 같은 블록의 다른 인덱싱 대상도 선행 존재 검사가 있다:
  `sourceBinding`/`targetSupport` (`:145-147`), `destination` (`:148-150`) →
  `:187`, `:198`, `:208` 의 인덱싱은 모두 안전하다.
- 남은 패닉 후보 없음: `snapshot["bytes"]`, `snapshot["records"]`,
  `snapshot["history"]`, `snapshot["conflicts"]` (`:260`, `:277`, `:293`)는
  검증기 통과 이후에만 쓰이며, `src/snapshot.rs:517-519` 의
  `keys_exactly(top, &TOP_KEYS)`(`TOP_KEYS` = `src/snapshot.rs:34-43`)가
  해당 키의 존재를 보장한다.

## 2. 테스트 커버리지 — `tests/precheck.rs`

- `tests/precheck.rs:101-114` — `cancelled` 키 제거 → `stored-plan-malformed`.
  공개 경로 `aigentry_runtime::route` 사용이라 모듈 내부 호출이 아니다.
- `tests/precheck.rs:119-132` — 비불리언 4종(`"true"`, `1`, `null`, `{}`)을
  루프로 모두 거부 확인. 위 1항의 코드 분기와 정확히 대응한다.
- 모듈 내 기존 취소 의미 테스트(`src/precheck.rs:490-504`,
  `:676-684`)는 약화되지 않았다(취소는 단독 블로커 유지, `:179-181`).

## 3. 스트림 회귀 (오류 프레임 1개, 스트림 유지)

- `tests/precheck.rs:137-172` — 잘못된 저장 계획 프레임(id `a`) 다음에 유효한
  `echo`(id `b`)를 보내고, 응답 2줄·`lines[0].error` =
  `precheck/stored-plan-malformed`·`lines[1].result` 정상을 단언.
- 구현 측 근거: `src/wire.rs:112-118` 에서 dispatch 의 `Err(category)` 는
  `write_frame` 으로 나가고 루프는 계속되며, `:121` 에서만 `flush` 한다.
  즉 핸들러 오류가 serve 루프를 종료시키지 않는다는 주장은 코드와 일치한다.
- 배선 확인: `src/lib.rs:39` (`"precheck" => precheck::dispatch`), `:19`
  (`pub use wire::serve`). 테스트가 쓰는 공개 표면이 실제 표면이다.

## 4. S4 — 소스·목적지 동시 변경

- 구현: `src/precheck.rs:185-202`. 소스 바인딩 변경 검사와 목적지 검사가
  **독립된 두 개의 `if`** 로 분리되어, 소스 블로커가 목적지 블로커를 덮지
  않는다. 순서는 소스 → 목적지로 결정적이다(`:191`, `:201`).
- `destination == source` 와 "목적지가 계획과 다름"은 `if/else if`(`:193-202`)
  로 상호 배타 — 동일 목적지가 두 사유로 중복 보고되지 않는다. 타당하다.
- 취소 우선순위 유지: `:178-181` 에서 취소면 단독 블로커이고 소스/목적지
  검사는 `else` 로 건너뛴다.
- 테스트: `tests/precheck.rs:179-196` — EMPTY 스냅샷(소스 관측 이동) +
  목적지 `root-synthetic-c` 변경, 능력은 불변. 블로커 배열이 정확히
  `[source-binding-changed…, destination-changed…]` 순서로 단언된다.
  능력 불변이므로 `:205-237` 의 2차 블록은 `blockers` 가 비어있지 않아
  실행되지 않아 두 개로 확정된다 — 단언이 과소·과대하지 않다.

## 5. IMPLEMENTATION.md 최종 한계

- M1 절(“증거(Red)/수정(Green)/검증”)과 S4 절의 서술은 위 1~4의 코드·테스트와
  내용상 일치한다. 과장된 수용 주장은 없다.
- 한계 절의 핵심 항목이 코드와 부합:
  - roots/ownership/strict D05/tasks 생애주기 **라이브러리 전용** →
    `src/lib.rs:31-41` 의 op 표에 `roots`/`ownership`/`legacy` op 없음,
    `tasks` 는 `"ready"` 만 배선. `handoff-next` 는 읽기 전용(`src/lib.rs:53-62`).
  - 라이브 마이그레이션 없음 → `writeAuthorized: false` 고정
    (`src/precheck.rs:266`), `estimatedBytes: null`(`:263`).
  - Snyk 외부 업로드 미승인·오프라인 스캐너 부재로 스캔 **보류** 표기 유지 —
    본 검토도 스캔을 수행하지 않았다(정적 읽기만).
- 릴리스 수용을 주장하지 않는다는 문구가 유지되어 있어 범위 표기가 적절하다.

## 6. 지적 사항 (비차단, 수정 요구 아님)

1. **문서 라인 참조 노후**: IMPLEMENTATION.md 의 M1 증거가
   `src/precheck.rs:159` 의 `plan["cancelled"]` 패닉을 인용하나, 수정 후
   파일에서 해당 인덱싱은 `:166` 이다. Red 시점 파일 기준 표기로 읽히지만,
   재현 추적 시 혼동 가능 — 표기만의 문제.
2. **저장 계획 필드 타입 미검증**: `sourceBinding`/`destination`/
   `targetSupport` 는 존재만 확인하고 타입은 보지 않는다(`:145-150`).
   패닉은 없고 불일치 시 보수적으로 블로커가 되므로 안전 측 실패지만,
   "형식 오류"와 "변경됨"이 같은 블로커로 합쳐져 보고된다. 향후 과제.
3. S5(JS)는 본 검토에서 전면 제외했다.

## 7. 수행하지 않은 것

빌드·`cargo` 실행·테스트 실행·코드 수정·스캔·업로드 없음.
입력은 재검토 입력 세트 내 `fixed/src/precheck.rs`, `fixed/tests/precheck.rs`,
`fixed/src/wire.rs`, `fixed/src/lib.rs`, `fixed/src/snapshot.rs`,
`fixed/IMPLEMENTATION.md` 만 읽었다.
