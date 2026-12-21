# aigentry runtime (오프라인 Rust 엔진)

JSON Lines 요청을 stdin 으로 받아 요청당 응답 한 줄을 stdout 으로 쓰는 오프라인
엔진. 자체 상태를 보유하지 않는다.

- **옵트인 전용**: 기본 경로에 연결되어 있지 않고 공개 배선도 없다.
- **설치 없음**: 이미 설치된 stable 컴파일러와 이미 채워진 캐시를 전제로 한다.
- **격리 픽스처 필요**: 합성 픽스처 위에서만 확인하며 실서비스·원격·실데이터 불요.

## 오프라인 빌드

```sh
export CARGO_HOME="$HOME/.cargo"   # 이미 채워져 있는 Cargo home 사용 권장
export CARGO_NET_OFFLINE=true
cargo build --release --locked --offline
```

> `.cargo-offline` 는 **배포물이 아니다.** 저장소는 캐시를 동봉하지도 내려받지도
> 않으며, 필요한 crate 가 **이미 캐시에 있어야** 빌드된다. 별도 캐시 디렉터리도
> 가능하나 기존에 채워진 Cargo home 사용을 권한다.

검증 도구 `cargo 1.94.0`. 같은 설정 2회 빌드 시 바이트 동일
(이 머신·이 Release 설정 한정, 일반적 재현성 주장 아님).

## 스모크 (version 1 입출력, 실측값)

실제로 실행한 명령 (파이프 입력):

```sh
printf '%s\n%s\n' \
  '{"version":1,"id":"q1","op":"ready","payload":{"tasks":[{"id":"a","completed":true,"verified":true},{"id":"b","deps":["a"]}]}}' \
  '{"version":1,"id":"q2","op":"handoff-next","payload":{"status":"claimed"}}' \
  | ./target/release/aigentry-runtime
```

관측 출력 (종료코드 0):

```json
{"id":"q1","result":{"kind":"ready","ready":["b"]},"version":1}
{"id":"q2","result":{"next":["executing","failed"]},"version":1}
```

`ready` 는 선행이 완료·검증된 항목만, `handoff-next` 는 전이표를 그대로 답한다.
모르는 상태는 거절하고, 깨진 JSON 줄은 오류로 응답하되 스트림을 끊지 않는다.

## 별도 독립 수용 검사 (POSIX, 다른 작업자 수행) — 런타임 루트에서 실행

```sh
AIGENTRY_ADAPTER_DIR="$PWD/adapter" node --test acceptance/default-abort.test.mjs
```

릴리스 수용 여부는 이 문서가 주장하지 않는다.
