# RUST-QA — 독립 재검증 (M1/S4 수정 후)

로컬 오프라인 환경 전용 기록. 후보 소스는 수정하지 않고 그대로 복사해 검증함.
네트워크·서비스·실데이터·자격증명 없음. 입력값은 전부 더미.

## 환경

- 설치된 stable Rust: `cargo 1.94.0 (85eff7c80 2026-01-15)`
- 공통 환경변수:
  - `CARGO_HOME="$PWD/.cargo-offline"` (스테이징된 캐시 복사본)
  - `CARGO_NET_OFFLINE=true`

## 실행 명령과 결과

`CARGO_TARGET_DIR="$PWD/.build"` 기준:

| 명령 | 결과 |
| --- | --- |
| `cargo fmt --all --check` | exit 0, 출력 0바이트 |
| `cargo test --locked --offline` | exit 0, **256 passed / 0 failed** |
| `cargo clippy --offline --locked --all-targets -- -D warnings` | exit 0, 경고 없음 |

테스트 256건 내역 (타깃별): 210 + 7 + 8 + 13 + 18, 그 외 2개 타깃 0건.
기대치 256과 일치.

누락으로 지목됐던 계약 케이스는 모두 존재하며 통과:

- `precheck::tests::a_stored_cancelled_plan_cannot_silently_resume`
- `precheck::tests::g04_r_a_cancelled_plan_grants_no_start`
- `gates::tests::i05_r_cancelled_samples_are_partial_and_kept`
- `roots::tests::a_cancelled_request_produces_no_plan_and_touches_nothing`
- `m1_a_stored_plan_without_cancelled_is_malformed`
- `m1_a_stored_plan_with_a_nonboolean_cancelled_is_malformed`
- `m1_a_malformed_stored_plan_does_not_end_the_stream`
- `diagnostics::tests::malformed_payload_is_an_error`
- `precheck::tests::a_missing_source_or_destination_identity_is_malformed`

## 릴리스 빌드 2회 (서로 다른 타깃 디렉터리)

```
CARGO_TARGET_DIR="$PWD/.one" cargo build --release --locked --offline   # exit 0
CARGO_TARGET_DIR="$PWD/.two" cargo build --release --locked --offline   # exit 0
```

SHA256 (두 산출물 동일, `cmp`도 바이트 동일):

```
8b0429dbcadaf8d9f6e84d684cd7bbd5488158b8cf594fc2e2920cd78c0c311a  .one/release/<bin>
8b0429dbcadaf8d9f6e84d684cd7bbd5488158b8cf594fc2e2920cd78c0c311a  .two/release/<bin>
```

**범위 제한**: 이 동일성은 *이 머신의 이 Release 설정 2회 빌드*에 한정된다.
다른 독립 테스터는 더 이른 252개 테스트 컷의 Debug 빌드에서 서로 다른 결과를
측정했으므로, 재현성에 대한 일반적 주장은 하지 않는다.

## 빌드된 바이너리 실제 구동 (JSON Lines, stdin→stdout)

요청 6줄을 그대로 흘려보낸 관측 출력:

```
{"id":"q1","result":{"kind":"ready","ready":["b"]},"version":1}
{"id":"q2","result":{"next":["executing","failed"]},"version":1}
{"error":"unknown_status","id":"q3","version":1}
{"id":"q4","result":{"hello":"dummy"},"version":1}
{"error":"invalid_json","id":null,"version":1}
{"id":"q5","result":{"after":"malformed"},"version":1}
```

프로세스 종료코드 0. 관측 사실:

- `ready`: 완료·검증된 선행 1건이 있는 더미 플랜에서 착수 가능 항목만 `["b"]`로
  내놓고, 아직 막힌 항목은 포함하지 않음.
- `handoff-next`: 전이표를 그대로 응답. 모르는 상태는 지어내지 않고
  `unknown_status`로 거절.
- 깨진 JSON 한 줄은 `invalid_json` + `id:null`로 응답되고 **스트림을 끊지 않음**
  — 뒤따르는 정상 요청이 그대로 처리됨.

## 남은 공백

- 보안 스캐너: 외부 업로드 미승인이라 스캔은 **보류**(허용된 오프라인 스캐너 필요).
- 서비스/등록/배포 경로는 범위 밖이며 검증하지 않음.
- 릴리스 수용 판정 아님. 리뷰는 별도.
- 로그 원본은 `logs/` 에 분리 보관.
