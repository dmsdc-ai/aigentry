# FINAL-NODE-QA — 최종 독립 게이트

사인오프 대상 후보는 `../in/s5cut` (이전 `s5a` 대체). 로컬 오프라인 전용,
코드 수정 없음, 스테이징 합성 픽스처만 사용. 이전 로그는 모두 보존.
이 문서는 Node 쪽 최종 대체 보고서이며, Rust 측 기록은 `RUST-QA.md` 참조.

- Node `v26.13.0`
- 어댑터 백엔드: 실제 검증된 Rust 릴리스 바이너리
- 릴리스 바이너리 SHA256
  `8b0429dbcadaf8d9f6e84d684cd7bbd5488158b8cf594fc2e2920cd78c0c311a`
  (이전 2회 빌드 바이트 동일 확인분과 같은 해시)

## 집계

| 구간 | tests | pass | fail | skipped | cancelled | exit |
| --- | --- | --- | --- | --- | --- | --- |
| `s5cut/*.test.mjs` (HUB 픽스처) | 54 | 54 | 0 | 0 | 0 | 0 |
| `compat/run.sh` | 233 | 233 | 0 | 0 | 0 | 0 |
| `compat/stdio/*.test.mjs` | 9 | 9 | 0 | 0 | 0 | 0 |

합계 **296 tests / 296 pass / 0 fail / 0 skipped / 0 cancelled / 0 todo**.

`telepty-plan.mjs` (pty 매니페스트 대상): exit 0, `actions: []`, `blocked: []`.

s5cut 은 이전 s5a 대비 테스트 54건(기존 47건)으로, 해당 구간에서 7건 증가.

## 버전 주의사항 (해소되지 않음)

매니페스트 선언과 실제 스테이징 설치본이 다름 — 이번에도 동일하게 확인됨:

| 패키지 | 선언 (`pty`/`ptymcp`) | 스테이징 설치본 |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | `^1.32.0` | **1.29.0** |
| `zod` | `^4.6.6` | **3.25.76** |

둘 다 선언 범위를 벗어나며 zod 는 **메이저 차이**(4 → 3). 따라서 stdio 통과
결과는 선언된 조합이 아니라 스테이징된 하위 버전 조합에서 측정된 값이다.
선언 버전에서의 동작은 이번 게이트 범위 밖이며 별도 검증이 필요하다.

## 남은 공백

- 보안 스캔 **보류**: 외부 업로드 미승인, 허용된 오프라인 스캐너 필요.
- 위 버전 불일치는 미해소.
- 합성 픽스처 한정. 실서비스·원격·설치 경로 미검증.
- **릴리스 수용 판정 아님.** 리뷰는 별도.
- 로그: `logs/final-s5cut.tap`, `logs/final-compat.log`,
  `logs/final-stdio.tap`, `logs/final-telepty-plan.log`,
  `logs/final-binary-sha256.txt` (이전 로그와 분리 보존).
