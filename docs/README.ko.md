<div align="center">

<img src="https://raw.githubusercontent.com/dmsdc-ai/aigentry/v0.3.0-next.0/apps/web/icon.svg" width="72" height="72" alt="에이전트리 로고">

# Aigentry

[English](../README.md) · **한국어** · [npm](https://www.npmjs.com/package/@dmsdc-ai/aigentry) · [MIT 라이선스](../LICENSE)

여러 터미널에서 쓰는 AI 작업 도구를 한 번에 설치하고 `aigentry` 명령 하나로 점검하고 실행합니다.

[버전 고르기](#버전-고르기) · [첫 확인](#설치-후-첫-확인) · [동작 방식](#동작-방식) · [명령](#명령-한눈에-보기) · [문제 해결](#문제-해결)

</div>

<p align="center">
<a href="#첫-세션-연결해-보기"><img src="visuals/sessions.ko.svg" width="32%" alt="첫 세션 연결하기. 안정 버전이나 미리보기의 명령으로 AI 세션을 연결합니다."></a>
<a href="#미리보기에서-작업과-노트-쓰기"><img src="visuals/notes.ko.svg" width="32%" alt="작업과 노트 쓰기. macOS나 Linux에서 미리보기의 웹 화면을 엽니다."></a>
<a href="#one-ui로-역할-나누기-연습하기"><img src="visuals/practice.ko.svg" width="32%" alt="설치 없이 연습하기. AI 계정 없이 One UI 모의 예제를 오프라인으로 해 봅니다."></a>
</p>

예를 들어 한 터미널의 AI가 일을 나누고 다른 터미널의 AI가 결과를 검토하게 하고 싶을 때 쓸 수 있습니다. 에이전트리는 두 세션을 연결하는 telepty와 관련 도구를 설치하고 상태를 점검합니다.

One UI 연습은 지어낸 예시로 진행되며 에이전트리 설치나 AI 로그인이 필요 없습니다.

## 버전 고르기

[Node.js](https://nodejs.org/) 20.11.0 이상과 npm이 필요합니다. 아래 버전은 2026년 12월 31일 기준입니다.

| | 안정 버전(`latest`) | 미리보기(`next`) |
| --- | --- | --- |
| 번호 | [0.2.0](https://www.npmjs.com/package/@dmsdc-ai/aigentry/v/0.2.0) | [0.3.0-next.0](https://www.npmjs.com/package/@dmsdc-ai/aigentry/v/0.3.0-next.0) |
| 할 수 있는 일 | 구성 요소 설치, 상태 점검, telepty 시작과 재시작 | 안정 버전의 기능과 로컬 웹 화면, 호환성 점검, 로컬 엔진 |
| 이럴 때 | 처음 설치할 때 | macOS나 Linux에서 작업과 노트 화면을 시험할 때. 이 화면은 네이티브 Windows에서 쓸 수 없습니다 |

> **telepty를 이미 쓰고 있다면 설치하기 전에 작업을 저장하세요.** 일반 설치는 함께 들어오는 패키지의 설치 스크립트도 실행합니다. 그중 telepty 0.8.5는 다른 버전의 telepty가 실행 중이면 멈추고 자기 버전으로 다시 켜려고 합니다. 이때 열려 있던 세션이 끝날 수 있으니 중단해도 되는 시간에 설치하세요. 스크립트를 건너뛰는 방법은 설치 명령 아래에 있습니다.

안정 버전과 미리보기 중 하나만 골라 설치하세요.

**안정 버전**

```bash
npm i -g @dmsdc-ai/aigentry@latest
```

**미리보기**

```bash
npm i -g @dmsdc-ai/aigentry@next
```

두 버전은 같은 `aigentry` 명령을 쓰므로 나중에 설치한 버전이 앞의 버전을 대신합니다.

`@next`는 새 미리보기가 나오면 다른 버전을 가리킵니다. 이 안내와 같은 버전을 계속 쓰려면 번호를 적으세요.

```bash
npm i -g @dmsdc-ai/aigentry@0.3.0-next.0
```

미리보기의 도움말과 오류 메시지에는 태그가 없는 `npm i -g @dmsdc-ai/aigentry`가 나올 때가 있습니다. 그대로 실행하면 안정 버전이 설치되니 `@next`나 번호를 붙여서 실행하세요.

<details>
<summary><b>설치 스크립트가 하는 일과 건너뛰는 방법</b></summary>

에이전트리 패키지 자체에는 설치 스크립트가 없습니다. 함께 설치되는 aterm, telepty, devkit, brain에는 `postinstall` 스크립트가 있습니다. 바꾸는 내용은 도구마다 다르며, 예를 들어 brain은 AI 프로그램에 MCP 서버를 등록할 수 있습니다.

스크립트를 실행하지 않으려면 `--ignore-scripts`를 붙이세요.

```bash
npm i -g --ignore-scripts @dmsdc-ai/aigentry@next
```

이렇게 설치하면 telepty 재시작과 각 도구의 설치 준비를 모두 건너뜁니다. 릴리스 검사도 이 방법으로 설치했지만 [확인 범위](#릴리스-확인-범위)가 좁습니다. 건너뛴 준비를 직접 해야 하는 구성 요소가 있을 수 있습니다.

</details>

<details>
<summary><b>미리보기에서 안정 버전으로 돌아가기</b></summary>

여기서는 npm으로 에이전트리의 버전만 바꿉니다. npm 자체의 버전은 그대로입니다. 에이전트리 버전을 바꿔도 저장한 데이터는 예전 상태로 돌아가지 않습니다. 안정 버전에는 작업과 노트를 여는 기능도 없습니다. 웹 화면을 썼다면 아래 순서로 데이터부터 복사하세요. macOS와 Linux 기준입니다.

1. 평소 쓰던 브라우저에서 같은 주소로 화면을 열고 **동기화**로 갑니다. 대기열에 `대기 중인 변경이 없습니다`가 보이는지, 남은 **충돌**이 없는지 확인합니다.
2. `aigentry serve`를 실행한 터미널에서 Ctrl+C를 눌러 서버를 끕니다.
3. 데이터 폴더 전체를 본인만 볼 수 있는 새 폴더에 복사합니다.

```bash
mkdir -m 700 ~/aigentry-backup && cp -Rp ~/aigentry-demo ~/aigentry-backup/
```

`aigentry-backup`이 이미 있으면 복사하지 않고 멈춥니다. 이때는 `aigentry-backup-2`처럼 아직 없는 이름을 정해서 위 명령의 두 곳과 아래 비교 명령에 똑같이 쓰세요. 원본과 예전 백업 폴더는 그대로 두세요. 복사가 끝나면 원본과 비교합니다.

```bash
diff -r ~/aigentry-demo ~/aigentry-backup/aigentry-demo
```

아무것도 나오지 않으면 파일 내용이 같습니다. 이제 안정 버전을 설치하고 번호를 확인합니다. 설치할 때 telepty가 다시 켜질 수 있다는 점은 여기서도 같습니다.

```bash
npm i -g @dmsdc-ai/aigentry@latest
aigentry --version
```

`0.2.0`이 나오면 끝입니다. 저장한 작업을 다시 보려면 미리보기를 설치하고 원래 폴더로 `serve`를 실행하세요. 브라우저에만 남은 보존본은 폴더 복사본에 들어 있지 않습니다.

</details>

## 설치 후 첫 확인

아래 명령은 상태를 읽기만 합니다. 서비스를 켜거나 설정을 바꾸지 않습니다.

```bash
aigentry --version
aigentry status --json
aigentry doctor --json
```

- `--version`은 설치한 버전 번호를 보여 줍니다.
- `status`의 `schema`는 `aigentry.status/v1`입니다. 빠진 구성 요소가 있어도 종료 코드는 0입니다.
- `doctor`의 `schema`는 `aigentry.doctor/v1`이고 점검 결과는 `exitCode`에 담깁니다.

| `doctor` 종료 코드 | 뜻 |
| --- | --- |
| 0 | 필수 항목에 문제가 없습니다. |
| 1 | 빠졌거나 고장 난 필수 항목이 있습니다. |
| 7 | 판단할 수 없는 필수 항목이 있습니다. |

**`telepty.daemon`이 `stopped`로 나와도 괜찮습니다.** telepty를 아직 켜지 않았다는 뜻이고, 이것만으로 `doctor`가 실패하지는 않습니다.

### 첫 세션 연결해 보기

세션은 터미널에서 실행 중인 AI 프로그램 하나를 말합니다. 연결이 필요할 때만 해 보세요. 이 예제에는 설치와 로그인을 마친 Claude Code가 필요하며, 사용량에 따라 AI 서비스 요금이 나올 수 있습니다. 믿을 수 있는 컴퓨터와 프로젝트 폴더에서 실행하고 비밀번호나 키는 입력하지 마세요.

**telepty 버전부터 확인하세요.** 이 예제는 0.8.5 이상 0.9.0 미만에서만 진행합니다. `aigentry doctor`에서 `component.telepty.version`이 `broken`이나 `unknown`이면 여기서 멈추세요.

**Tailscale을 쓴다면 네트워크 범위도 확인하세요.** [telepty 0.8.5 안내](https://www.npmjs.com/package/@dmsdc-ai/aigentry-telepty/v/0.8.5)에 따르면 이 버전은 기본 자동 모드로 켜질 때 Tailscale을 감지합니다. 이때 Tailscale 접근 규칙이 허용한 다른 기기는 별도의 telepty 토큰 없이도 서비스에 연결할 수 있습니다. 공유 네트워크라면 켜기 전에 Tailscale 접근 규칙과 telepty 설정을 살펴보세요. 이 컴퓨터에서만 쓰려면 telepty를 켜기 전에 `TELEPTY_NO_TAILNET_AUTO=1`을 설정합니다. 이 내용은 telepty에만 해당하며, 뒤에 나오는 작업과 노트 화면은 `127.0.0.1`에서만 열립니다.

![첫 번째 터미널에서 telepty를 켜고 Claude Code를 reviewer로 열면 두 번째 터미널의 세션 목록에 같은 reviewer가 나옵니다.](visuals/terminals.ko.svg)

첫 번째 터미널에서 telepty를 켜고 Claude Code를 `reviewer`라는 이름으로 엽니다.

```bash
aigentry start
aigentry telepty allow --id reviewer claude
```

두 번째 터미널에서 목록을 봅니다.

```bash
aigentry telepty list
```

목록에 `reviewer`가 보이면 telepty에 등록된 것입니다. 목록을 본다고 해서 프롬프트가 전송되지는 않습니다. 앞의 점검 명령과 달리 이 예제는 읽기 전용이 아닙니다. `start`는 백그라운드 서비스를 켜고 `allow`는 AI 프로그램을 실행합니다. `list`는 telepty가 직접 처리하며, 서비스가 꺼져 있거나 오래된 버전이면 telepty가 서비스를 켜거나 다시 시작할 수 있습니다. 연습이 끝나면 첫 번째 터미널에서 Claude Code를 평소처럼 종료하세요.

telepty는 계속 실행됩니다. 끄려면 `aigentry telepty daemon stop`을 쓰는데, `telepty spawn`으로 만든 세션도 함께 끝나므로 먼저 목록을 확인하세요. 세션에 글을 보내는 방법은 [telepty 0.8.5 안내](https://www.npmjs.com/package/@dmsdc-ai/aigentry-telepty/v/0.8.5)에 있습니다.

<details>
<summary><b>어떤 telepty가 실행되나요</b></summary>

두 버전 모두 telepty `^0.8.5`를 요구합니다. 0.8.5 이상 0.9.0 미만이라는 뜻입니다.

에이전트리는 `PATH`에 있는 telepty를 먼저 고르고, 없을 때 함께 설치된 사본을 씁니다. 따로 설치한 0.11.x가 `PATH`에 있으면 `aigentry start`는 그 사본을 실행하지 않고 거절하며, `doctor`는 1로 끝납니다. 함께 설치된 사본으로 바꿔 실행하지도 않습니다. `aigentry telepty`는 버전 범위를 검사하지 않고 `PATH`의 사본을 실행하므로, 목록이 나온다고 해서 지원하는 버전인 것은 아닙니다.

에이전트리만 설치했다면 `telepty`라고 입력했을 때 명령을 찾지 못할 수 있습니다. 이 안내처럼 앞에 `aigentry`를 붙이세요.

</details>

## 미리보기에서 작업과 노트 쓰기

`aigentry serve`는 작업과 노트를 관리하는 한국어 웹 화면을 내 컴퓨터에서 엽니다. **0.3.0-next.0을 설치한 macOS와 Linux용 안내입니다.**

**1. 본인만 볼 수 있는 새 폴더를 만듭니다.**

```bash
mkdir -m 700 ~/aigentry-demo
```

이미 있는 이름이라는 오류가 나오면 다른 이름으로 만들고 아래 명령의 경로도 바꾸세요. 폴더는 본인 소유이고 권한이 700이어야 하며, 경로 중간에 심볼릭 링크가 없어야 합니다.

**2. 실행 계획을 확인합니다.**

```bash
aigentry serve --data ~/aigentry-demo --port 4310 --dry-run
```

`nothing was started`가 보이면 옵션과 폴더의 기본 조건이 맞는 것입니다. 권한 700, 경로 중간의 링크, 포트 사용 여부는 이 단계에서 확인하지 않으므로 실제 실행은 실패할 수 있습니다.

**3. 서버를 켜고 화면을 엽니다.**

```bash
aigentry serve --data ~/aigentry-demo --port 4310
```

터미널은 그대로 두고 브라우저에서 <http://127.0.0.1:4310>을 직접 여세요.

**4. 작업을 하나 저장해 봅니다.**

1. **작업대**에서 **새 작업**을 누릅니다.
2. **식별자**에 `first-task`를, **제목**에 `첫 작업`을 적습니다. 식별자는 영문 소문자, 숫자, 하이픈으로 적습니다. 제목이 한글뿐이면 자동으로 채워지지 않습니다.
3. **만들기**를 누르고 `first-task 저장됨`이 나오는지 봅니다.
4. 페이지를 새로고침해도 작업이 남아 있으면 성공입니다.

![식별자 first-task와 제목 첫 작업으로 만든 작업이 저장됨이면 데이터 폴더에, 대기열이면 아직 브라우저에만 있습니다.](visuals/workbench.ko.svg)

간단하게 줄인 예시입니다.

`저장됨` 대신 **대기열**이라고 나오면 변경 내용이 아직 브라우저에만 있는 상태입니다. 서버가 켜져 있는지 확인하고 **동기화**에서 **지금 동기화**를 누르세요.

**5. 다 썼으면 터미널에서 Ctrl+C를 누릅니다.**

저장된 기록은 `~/aigentry-demo/store`에 있습니다. 3번 명령을 다시 실행하면 이어서 쓸 수 있습니다. 대기열은 브라우저가 주소별로 따로 보관하므로 다음에도 같은 브라우저에서 같은 주소와 포트를 쓰세요. 노트는 **지식**에서 **새 노트**로 만듭니다.

**알아둘 점**

- 이 컴퓨터에서만 열립니다. 같은 와이파이의 휴대전화나 다른 컴퓨터에서는 접속할 수 없습니다.
- AI 세션을 만들거나 연결하지 않습니다. **세션** 화면에는 `세션 이용 불가`가 나옵니다.
- 기기 간 동기화를 켜는 옵션이 없습니다. 화면의 **동기화**는 브라우저와 이 서버 사이의 저장을 뜻합니다.

<details>
<summary><b>Windows에서는 왜 안 되나요</b></summary>

저장 코드가 폴더 주인을 확인할 때 `process.getuid()`를 조건 없이 부르는데, Windows용 Node.js에는 이 함수가 없습니다. 그래서 네이티브 Windows에서는 `--dry-run`이 통과해도 서버가 시작하지 못합니다. 코드를 읽고 확인한 내용이며 Windows에서 직접 실행한 기록은 없습니다.

릴리스의 설치 검사에서는 이 화면을 실행하지 않았고, WSL에서 확인한 기록도 없습니다. Windows에서는 [첫 확인](#설치-후-첫-확인)과 [One UI 연습](#one-ui로-역할-나누기-연습하기)을 써 보세요.

</details>

## One UI로 역할 나누기 연습하기

One UI 306은 AI 세션을 팀으로 묶고 일을 맡기는 과정을 연습하는 한국어 웹 페이지입니다. 에이전트리를 설치하지 않아도 되고, 내려받은 뒤에는 인터넷 연결도 필요 없습니다. **화면에 나오는 기기, 세션, 사용량, AI 응답은 모두 지어낸 예시입니다.**

### 내려받아 열기

1. [One UI 306 HTML 파일](https://raw.githubusercontent.com/dmsdc-ai/aigentry/v0.3.0-next.0/examples/one-ui/Aigentry-One-UI-306.html) 링크를 마우스 오른쪽 버튼으로 눌러 파일로 저장합니다. 링크를 그냥 누르면 소스 코드가 보입니다.
2. 터미널에서 파일을 저장한 폴더로 이동해 SHA-256 값을 확인합니다. macOS에서는 아래 명령을 씁니다.

```bash
shasum -a 256 Aigentry-One-UI-306.html
```

3. 아래 값과 같으면 데스크톱 브라우저에서 파일을 엽니다. 다르면 열지 말고 다시 받으세요.

```text
d63dbd178061c73f6d3ce9c8b8304fd56aeb1388e7f0055fa6e019b9a62ba1a4
```

Linux에서는 `sha256sum Aigentry-One-UI-306.html`을, Windows PowerShell에서는 `Get-FileHash Aigentry-One-UI-306.html -Algorithm SHA256`을 씁니다. PowerShell은 같은 값을 대문자로 보여 줍니다. 원본 값은 태그에 고정된 [SHA256SUMS](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/SHA256SUMS)에도 있습니다. 브라우저는 WebAssembly를 지원해야 합니다.

### 주간 브리핑 맡겨 보기

내가 총괄에게 요청하면 총괄이 조사와 작성에 일을 나눠 지시하고, 두 결과를 모아 나에게 보고하는 연습입니다.

![왼쪽의 총괄 Codex에서 실선 상자인 조사 Gemini와 점선 상자인 작성 Claude로 화살표가 이어지는 모의 배치도입니다.](visuals/weekly.png)

연결을 확정하기 전의 오프라인 모의 배치도이며 실제 AI 연결은 없습니다. 실선 상자는 이미 있는 세션이고 점선 상자는 새 세션을 만들 자리입니다.

1. 파일을 열면 **주간 브리핑 작성** 예제가 나옵니다. 총괄 Codex, 조사 Gemini, 작성 Claude로 정해진 역할은 그대로 둡니다.
2. 역할마다 **지시 입력**을 누르고 아래 문장을 넣은 뒤 **지시 적용**을 누릅니다. 역할 목록이 보이지 않으면 **지시 작성**을 누르세요.

| 역할 | 넣어 볼 지시 |
| --- | --- |
| 총괄 | 조사와 작성을 나눠 맡기고 두 결과를 모아 보고해 주세요 |
| 조사 | 이번 주에 소개할 동네 행사 세 가지를 예시로 정리해 주세요 |
| 작성 | 행사 세 가지를 소개하는 글을 다섯 문장으로 써 주세요 |

3. **기기별 연결 검토**를 누릅니다. 처음 상태에서는 기존 세션 2개를 다시 쓰고 새 세션 1개를 만든다고 나옵니다.
4. **연결 확정**을 누릅니다. 선택한 점선 상자가 실선으로 바뀌며, 지시는 아직 전달되지 않습니다.
5. **작업 시작**을 누릅니다. 총괄이 받은 요청과 배정 내용을 읽고 **배정 승인**을 누릅니다.
6. 조사와 작성에서 **모의 완료**를 한 번씩 누릅니다. 결과 보고가 0/2에서 1/2, 2/2로 늘고 총괄에 **종합 보고 완료**가 나옵니다.
7. 실선 상자를 눌러 **프롬프트 기록**을 엽니다. 각 역할이 받은 지시를 볼 수 있습니다.

![배정 직후 0/2였던 보고가 하나씩 돌아와 1/2, 2/2로 늘고 총괄이 나에게 종합 보고를 합니다.](visuals/report.ko.svg)

2/2가 되면 총괄이 두 모의 결과를 하나로 합쳐 나에게 보고합니다.

처음부터 다시 하려면 페이지를 새로고침하세요.

<details>
<summary><b>화면 표시와 크기 조절</b></summary>

| 표시나 동작 | 뜻 |
| --- | --- |
| 실선 상자 | 이미 있는 세션입니다. 누르면 프롬프트 기록이 열립니다. |
| 점선 상자 | 새 세션을 만들 수 있는 자리입니다. 누르면 이유가 보입니다. |
| 모서리 끌기, Alt와 휠, `+`와 `-` | 선택한 상자의 크기를 바꿉니다. 모바일에서는 상자를 길게 누릅니다. |
| `0`, Esc | `0`은 원래 크기로 되돌리고 Esc는 크기 조절을 취소합니다. |
| Shift와 클릭 | 상자를 여러 개 고릅니다. |

</details>

**연습 페이지의 한계**

- 실제 AI를 부르거나 다른 기기에 작업을 보내지 않습니다. 실제 계정, 비밀번호, 개인 정보를 넣지 마세요.
- 바꾼 상자 크기만 이 브라우저에 남습니다. 새로고침하거나 탭을 닫으면 지시와 실습 기록은 사라집니다.
- 터미널 실습 버튼이 보여도 필요한 파일은 들어 있지 않습니다.

자세한 설명은 [One UI 안내](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/README.md)에 있습니다.

## 동작 방식

`aigentry`는 여러 도구를 설치하고 찾아서 실행하는 입구입니다. 실제 일은 아래 구성 요소가 나눠 맡습니다.

| 함께 설치되는 도구 | 맡는 일 | 참고 |
| --- | --- | --- |
| [telepty](https://github.com/dmsdc-ai/aigentry-telepty) | 터미널 세션 사이의 전달과 연결 | `aigentry start`로 직접 켭니다. Windows는 베타 |
| [brain](https://www.npmjs.com/package/@dmsdc-ai/aigentry-brain) | 세션이 바뀌어도 이어지는 기억 | Windows에 알려진 결함 |
| [deliberation](https://github.com/dmsdc-ai/aigentry-deliberation) | 여러 AI의 의견을 모으는 토론 | Windows는 확인 전 |
| [devkit](https://github.com/dmsdc-ai/aigentry-devkit) | AI 개발 환경 설치와 기본 파일 구성 | Windows는 확인 전 |
| [aterm](https://www.npmjs.com/package/@dmsdc-ai/aterm) | 터미널 앱 실행 | 선택 요소. Apple Silicon Mac 전용이며 미리보기에서는 보관 상태 |

brain과 deliberation은 AI 프로그램에 기능을 더하는 MCP 서버입니다. deliberation 서버는 따로 켜지 않아도 AI 프로그램이 필요할 때 실행합니다.

[orchestrator](https://github.com/dmsdc-ai/aigentry-orchestrator)와 logger는 함께 설치되지 않는 선택 요소입니다. Claude Code, Codex, Gemini CLI 같은 AI 프로그램도 따로 설치하고 로그인해야 합니다. 이용 요금은 각 서비스의 기준을 따릅니다.

내 컴퓨터에 설치된 버전은 `aigentry status`에서 확인하세요. [ecosystem.json](../ecosystem.json)은 예전에 정리한 기록이라 지금 버전과 다를 수 있습니다.

### 총괄과 작업자로 일하는 순서

1. 프로젝트 폴더를 정하고 작업에 필요한 배경을 문서로 적어 둡니다.
2. `aigentry start`로 telepty를 켭니다.
3. 터미널마다 역할 이름을 붙여 AI 프로그램을 엽니다.
4. 총괄에게 목표를 알려 주고, 작업자에게 나눠 줄 지시를 확인합니다.
5. 총괄이 작업자의 보고를 모으면 직접 결과를 검토합니다.

작업자가 총괄과 나눈 대화를 볼 수 있다고 생각하지 말고, 필요한 배경을 지시에 함께 적으세요. 목표, 범위, 완료 기준, 보고 방법도 알려 주면 좋습니다. 아래는 `reviewer`에게 파일을 고치지 않는 검토를 맡기는 예시입니다.

```text
목표  처음 설치하는 사람이 헷갈릴 만한 단계를 하나 찾아 주세요.
범위  README.md의 설치 안내를 읽기만 하고 파일은 고치지 마세요.
완료  헷갈리는 이유와 바꿔 쓸 문장을 구체적으로 제안해 주세요.
보고  막히면 추측하지 말고 무엇이 필요한지 알려 주세요.
```

### 내 컴퓨터와 네트워크

- `aigentry serve`는 `127.0.0.1`에서만 열립니다. Tailscale을 설치해도 다른 기기에 공개되지 않습니다.
- 에이전트리는 이 컴퓨터의 3848번 포트에서 telepty를 확인합니다. 다른 컴퓨터의 세션을 연결하는 일은 telepty의 기능입니다. 연결하기 전에 [telepty 0.8.5 안내](https://www.npmjs.com/package/@dmsdc-ai/aigentry-telepty/v/0.8.5)에서 인증과 신뢰 범위를 읽으세요.

### telepty를 다시 시작하기 전에

```bash
aigentry restart telepty
```

`telepty spawn`으로 만든 세션은 재시작할 때 끝납니다. `telepty allow`로 연 세션은 재시작한 뒤 다시 연결됩니다. 에이전트리는 끝날 세션을 보여 주고 계속할지 묻습니다. 작업을 저장한 뒤에 답하세요.

| 재시작하지 않는 경우 | 종료 코드 |
| --- | --- |
| 질문에 동의하지 않았거나, 물어볼 터미널도 `--yes`도 없음 | 4 |
| telepty 세션이나 에이전트리 작업자 세션 안에서 실행함 | 4 |
| 관리자 권한이 필요한 시스템 서비스임. 실행할 명령만 보여 줌 | 5 |
| 서비스의 상태나 포트를 확인할 수 없음, 또는 다른 재시작이 진행 중임 | 1 |

세션 안에서 거절하는 기능은 실수를 줄이는 장치입니다. 모든 AI 프로그램을 알아보지 못하며 보안 기능도 아닙니다. `UNCONFIRMED`가 나오면 재시작 결과를 확인하지 못한 것이니 `aigentry doctor`로 상태를 보세요.

<details>
<summary><b>launchd나 systemd로 telepty를 관리하는 경우</b></summary>

telepty를 관리하는 서비스가 있으면 `start`와 `restart`는 그 서비스에 실행을 맡깁니다. 서비스가 쓰는 포트를 알 수 없으면 아무것도 켜거나 끄지 않습니다.

- 포트는 launchd plist나 systemd 유닛 파일에서 읽습니다. 유닛 파일에 `EnvironmentFile=`이 있거나 내용이 있는 `.d` 폴더가 있으면 포트를 알 수 없는 것으로 봅니다.
- 에이전트리는 `--port`, `TELEPTY_PORT`, 기본값 3848 순서로 포트를 정합니다. `--port`는 그 명령에만 적용되고 다음에 실행하는 `aigentry telepty`에는 전달되지 않습니다. 다른 포트를 쓰려면 함께 쓰는 모든 도구와 터미널의 설정을 같은 포트로 맞추세요.
- `aigentry telepty daemon stop`으로 꺼도 관리 서비스가 다시 켤 수 있습니다.
- 네이티브 Windows에서는 `start`와 `restart`가 telepty 예약 작업을 조회하고, 기본 포트 3848일 때만 그 작업을 사용합니다. `status`와 `doctor`는 예약 작업을 조회하지 않습니다. `serve`가 Windows에서 시작하지 못하는 문제와는 관계가 없습니다.

</details>

<details>
<summary><b>이미 만든 총괄 작업 공간 시작하기</b></summary>

`aigentry start orchestrator`는 준비된 제어 작업 공간을 현재 터미널에서 시작합니다. 앞의 예제를 해 보는 데에는 필요하지 않습니다.

orchestrator는 따로 설치하는 내부용 세션 조율 도구입니다. npm에 공개되어 있지만 일반 사용자를 위한 별도 제품은 아닙니다. 설치 방법은 [npm의 orchestrator 안내](https://www.npmjs.com/package/@dmsdc-ai/aigentry-orchestrator)를 따르세요. 2026년 12월 31일 기준 0.2.9의 안내는 최신 telepty를 권하지만 `aigentry start`는 `^0.8.5`만 받습니다. 두 안내를 한 컴퓨터에서 함께 따르는 구성은 확인되지 않았습니다.

`aigentry-orchestrator init`은 설정에 `defaults`가 없으면 AI의 권한 확인을 생략하는 `--permission-mode bypassPermissions`를 기본값으로 적습니다. 원하지 않으면 시작하기 전에 `~/.aigentry/config.json`에서 바꾸세요.

`aigentry start orchestrator`에는 아래 조건이 필요합니다.

- macOS나 Linux이고, 사람이 입력할 수 있는 터미널입니다.
- `PATH`에 `aigentry-orchestrator`가 있습니다.
- 지원 범위의 telepty가 실행 중이고 인증할 수 있습니다.
- 작업 공간에 `bin/orchestrator-boot.sh`가 있습니다.

작업 공간은 `--workspace 경로`, `AIGENTRY_CONTROL_WORKSPACE`, `~/aigentry/_orchestrator` 순서로 찾습니다. 총괄이 이미 실행 중이면 `start`는 거절합니다. `aigentry restart orchestrator`는 총괄을 바꾸기 전에 `YES`를 입력하라고 묻습니다.

</details>

## 명령 한눈에 보기

기본 명령과 옵션은 `aigentry help`에서, 미리보기의 웹 화면 사용법은 `aigentry help serve`에서 볼 수 있습니다. 로컬 엔진은 이 도움말 목록에 나오지 않으므로 `aigentry runtime --help`로 따로 확인하세요.

### 두 버전에서 모두 쓰는 명령

| 명령 | 하는 일과 영향 |
| --- | --- |
| `aigentry status` | 구성 요소와 telepty 상태를 읽습니다. |
| `aigentry doctor` | 필수 항목을 점검합니다. 바꾸는 것은 없습니다. |
| `aigentry start` | telepty를 백그라운드에서 켭니다. 이미 켜져 있으면 그대로 둡니다. |
| `aigentry restart telepty` | telepty를 다시 시작합니다. 일부 세션이 끝날 수 있습니다. |
| `aigentry start orchestrator` | 준비된 총괄 작업 공간을 현재 터미널에서 시작합니다. |
| `aigentry <구성 요소> [인자]` | 그 도구의 명령을 그대로 실행합니다. 인자가 없으면 설명만 보여 줍니다. |

구성 요소를 거쳐 실행한 명령의 영향은 그 도구에 따라 다릅니다. `aigentry brain`은 인자 없이 실행하면 설명만 보여 주지만, 인자를 붙인 일부 명령은 brain을 업데이트할 수 있습니다. `aigentry-devkit`을 인자 없이 직접 실행하면 설정이 시작되지만 `aigentry devkit`은 설명만 보여 줍니다. deliberation에서는 `aigentry deliberation doctor`와 `aigentry deliberation install`을 쓸 수 있습니다. `stop`, `repair`, `--all`은 두 버전 모두 없습니다.

### 0.3.0-next.0에서 추가된 명령

| 명령 | 하는 일과 영향 |
| --- | --- |
| `aigentry serve` | 작업과 노트 화면을 엽니다. `--data`와 `--port`가 모두 필요하고 지정한 폴더에 기록합니다. |
| `aigentry compat` | 설치된 구성 요소를 지원 범위와 비교합니다. 바꾸는 것은 없습니다. |
| `aigentry status --terminal` | 지금 쓰는 터미널의 종류를 보여 줍니다. |
| `aigentry preflight` | 로컬 설치를 진행할 수 있는지 점검합니다. 바꾸는 것은 없습니다. |
| `aigentry install`, `aigentry update` | 로컬 파일로 설치할 계획을 보여 줍니다. `--apply`를 붙일 때만 기록합니다. |
| `aigentry rollback` | 적용한 로컬 설치 목록을 보거나 하나를 되돌립니다. |
| `aigentry runtime` | 패키지에 든 엔진에 요청 하나를 보냅니다. |

<details>
<summary><b>로컬 파일로 설치하고 되돌리기</b></summary>

평소 설치에는 `npm i -g`를 쓰세요. 아래 명령은 직접 준비한 폴더의 파일만 다루며 아무것도 내려받지 않습니다.

1. `aigentry preflight --prefix DIR --artifacts DIR`로 진행할 수 있는지 봅니다.
2. `aigentry install --prefix DIR --artifacts DIR`로 계획을 읽습니다. 이미 설치한 폴더라면 `install` 대신 `update`를 씁니다.
3. 계획이 맞을 때만 같은 명령에 `--apply`를 붙입니다. 막힌 항목이 있으면 표시된 이유부터 해결하세요.
4. `aigentry rollback --prefix DIR --list`로 적용한 목록을 보고, `--list` 대신 `--transaction ID`를 써서 하나를 되돌립니다.

`--prefix`에는 이미 있는 본인 소유 폴더의 실제 경로를 적습니다. 경로 어디에도 심볼릭 링크가 없어야 합니다. `--artifacts`에는 `index.json`과 설치 파일을 준비한 폴더를 적습니다. 입력 없이 실행한 `aigentry preflight`는 판단할 자료가 없어서 7로 끝나며, 설치가 고장 났다는 뜻은 아닙니다.

`aigentry rollback`은 `--apply`로 적용한 로컬 설치만 되돌립니다. npm으로 설치한 버전과 `serve`에 저장한 데이터에는 영향을 주지 않습니다.

</details>

<details>
<summary><b>배경 정보, 기기 동기화, 백업 명령</b></summary>

- **배경 정보 고르기** `aigentry context select --project P --role R --items FILE`은 작업자에게 보낼 정보와 고른 이유를 보여 줍니다. 실제로 보내지는 않습니다. `FILE`은 `.json` 파일이어야 하고 선택은 로컬 엔진이 맡습니다. 거절하면 4, 판단할 수 없으면 7로 끝납니다. 이름이 바뀔 수 있는 임시 명령입니다.
- **동기화 기록 보기** `aigentry sync --store DIR`과 `aigentry devices --store DIR`은 기록을 읽고 개수만 요약합니다. 동기화를 시작하지 않습니다.
- **동기화 작업 하나 실행하기** `aigentry peer`에는 `enqueue`, `status`, `once`, `serve`, `retained` 중 하나와 `--dir DIR`이 필요합니다. `DIR`은 절대 경로로 적습니다. 종료 코드 75는 기록이 끝까지 반영됐는지 확실하지 않다는 뜻입니다.
- **저장소 백업** `aigentry backup SOURCE NEW_DIRECTORY --window TEXT --source-slots N --source-bytes N`은 세 옵션이 모두 필요합니다. 먼저 원본에 쓰는 프로그램을 모두 멈추고, 그때 직접 기록한 슬롯 수와 바이트 수를 적습니다. 복원할 때는 `--restore`를 붙입니다. 7로 끝나면 새 폴더에 사본이 있더라도 확인되지 않은 상태이므로 백업으로 믿지 마세요.

</details>

<details>
<summary><b>로컬 엔진에 요청 하나 보내기</b></summary>

미리보기 패키지에는 Rust로 만든 엔진이 들어 있습니다. macOS arm64, Linux arm64, Linux x64, Windows x64에서는 컴파일러 없이 쓸 수 있습니다. Linux에는 glibc 2.35 이상이 필요합니다. Intel Mac, Windows ARM, Alpine처럼 glibc가 없는 Linux용 엔진은 없습니다. 상태 점검, telepty 시작, `serve`는 이 엔진을 쓰지 않고 Node.js로 동작합니다.

먼저 도움말에서 쓸 수 있는 작업을 확인하세요.

```bash
aigentry runtime --help
```

요청을 보내려면 엔진 실행 파일의 SHA-256 값이 필요합니다. `npm root -g`가 보여 주는 폴더 아래 `@dmsdc-ai/aigentry/runtime/engines/index.json`을 열고 내 운영체제와 CPU에 맞는 항목의 `sha256`을 찾으세요. npm 패키지 파일의 값은 여기에 쓸 수 없습니다.

작업 `t1`을 지금 시작할 수 있는지 묻는 예시입니다. macOS와 Linux에서 쓸 수 있습니다. `ENGINE_SHA256`은 자리 표시이므로 앞에서 찾은 내 컴퓨터용 엔진의 64자리 값으로 바꿔서 실행하세요.

```bash
echo '{"tasks":[{"id":"t1","status":"pending","deps":[]}]}' | aigentry runtime ready --sha256 ENGINE_SHA256
```

[엔진 명령 안내](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/runtime/CLI.md)에 적힌 응답은 `{"kind":"ready","ready":["t1"]}`입니다. 답만 계산하고 작업을 실행하지는 않습니다.

SHA-256 값은 파일이 바뀌지 않았는지 확인하는 용도이며 안전성을 보증하지 않습니다. 소스 저장소에는 엔진이 들어 있지 않으므로 [오프라인 엔진 안내](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/runtime/OFFLINE.md)에 따라 직접 빌드하고 그 파일의 값을 씁니다.

</details>

<details>
<summary><b>종료 코드</b></summary>

- **0** 정상, **1** 실패하거나 막힘, **2** 사용법 오류, **3** 설치되지 않음
- **4** 실행을 거절함, **5** 관리자가 직접 할 일이 있음, **6** 지원하지 않는 운영체제, **7** 판단할 수 없음

구성 요소의 명령을 실행하면 그 프로그램의 종료 코드를 그대로 돌려줍니다. 직전 명령의 코드는 macOS와 Linux에서 `echo $?`, PowerShell에서 `$LASTEXITCODE`로 봅니다.

</details>

## 문제 해결

먼저 `aigentry --version`과 `aigentry doctor`를 실행하세요. `doctor`는 알려진 해결 방법을 항목 아래에 보여 줍니다. 미리보기를 쓴다면 태그 없는 재설치 명령에 `@next`를 붙이세요.

### 설치와 상태 점검

| 이렇게 보이면 | 이렇게 하세요 |
| --- | --- |
| `command not found` | 터미널을 새로 여세요. 그래도 같으면 `npm prefix -g`가 보여 주는 폴더의 `bin`이 `PATH`에 있는지 확인하세요. Windows에서는 그 폴더 자체가 있어야 합니다. |
| 설치 중 `EACCES` | npm 전역 폴더가 본인 소유가 아닙니다. `sudo`로 설치하지 말고 본인 계정에 설치한 Node.js를 쓰세요. |
| `Unknown command: serve` | 안정 버전이 실행되고 있습니다. `@next`로 설치한 뒤 버전을 확인하세요. |
| `meta.path`가 `shadowed` | 이름이 같은 다른 `aigentry`가 먼저 실행됩니다. `PATH`의 순서를 확인하세요. |
| `component.telepty.version`이 `broken` | `PATH`의 telepty가 0.8.5 이상 0.9.0 미만인지 확인하세요. 0.11.x도 범위 밖입니다. 버전을 바꾸면 세션이 끝날 수 있고 그 버전이 필요한 다른 도구도 영향을 받으니, 작업을 저장하고 전환할 시간을 정하세요. |
| `doctor`가 7로 끝남 | `unknown`으로 나온 필수 항목의 이름과 이유를 읽으세요. `telepty.daemon`이라면 표시된 포트를 telepty가 쓰는지 확인하고, 원인을 찾은 뒤 다시 실행하세요. 요청마다 1.5초 제한이 있어서 `--timeout`을 늘려도 거의 달라지지 않습니다. |
| `telepty.auth`가 `broken` | telepty를 켠 환경과 지금 터미널의 인증 설정이 맞지 않습니다. [telepty 0.8.5 안내](https://www.npmjs.com/package/@dmsdc-ai/aigentry-telepty/v/0.8.5)에서 설정 방법을 확인하고 토큰 값은 공개하지 마세요. |

### 작업과 노트 화면

| 이렇게 보이면 | 이렇게 하세요 |
| --- | --- |
| `the --data directory does not exist`<br>`data root must be private` | 폴더가 없거나 다른 사용자도 열 수 있습니다. `mkdir -m 700`으로 새 폴더를 만들어 쓰세요. |
| `symlink`가 들어간 오류 | 링크를 거치지 않는 실제 경로를 쓰세요. 그 폴더에서 `pwd -P`를 실행하면 나옵니다. |
| `has a foreign owner` | 폴더나 설치된 파일이 다른 사용자 소유입니다. 본인 계정으로 설치한 에이전트리와 본인이 만든 폴더를 쓰세요. |
| 포트를 이미 쓴다는 오류 | 다른 터미널에서 `serve`가 실행 중인지 확인하세요. 처음 쓰는 폴더라면 1024부터 65535 사이의 다른 포트를 골라도 됩니다. |
| `식별자를 입력하세요` | `first-task`처럼 영문 소문자, 숫자, 하이픈으로 적으세요. |

### One UI와 엔진

| 이렇게 보이면 | 이렇게 하세요 |
| --- | --- |
| 브라우저에 소스 코드가 보임 | 링크를 파일로 저장한 뒤 이름이 `.html`로 끝나는지 확인하고 여세요. |
| `runtime`에서 `digest_mismatch` | 지금 설치된 버전의 `index.json`에서 내 환경에 맞는 값을 다시 확인하세요. |

## 릴리스 확인 범위

0.3.0-next.0은 [릴리스 기록 52773782371](https://github.com/dmsdc-ai/aigentry/actions/runs/52773782371)에서 배포했습니다. macOS arm64, Linux arm64, Linux x64, Windows x64에 `--ignore-scripts`로 설치해서 버전, 도움말, `status --json`, 엔진의 응답 하나를 확인했습니다.

이 설치 검사에서는 `serve` 화면을 실행하지 않았습니다. 의존 패키지의 설치 스크립트, 실제 AI 계정, 여러 기기의 연결도 이 설치 검사에 들어 있지 않습니다. 엔진 파일에는 운영체제용 코드 서명이 없습니다.

같은 릴리스의 [사용 흐름 검사](https://github.com/dmsdc-ai/aigentry/actions/runs/52773782371/job/163701148583)는 Linux에서 시나리오 90개를 다뤘습니다. 85개가 통과했고 실패하거나 막힌 항목은 없었습니다. 나머지 5개는 `not reachable`로 기록되어 확인하지 못했습니다.

**큰 정수를 저장했다면** 확인할 점이 있습니다. ±9007199254740991을 넘는 정수는 이전 버전에서 반올림되어 저장되었을 수 있습니다. 미리보기는 이런 기록을 읽을 수 있지만 새 변경은 거절할 수 있습니다. 큰 번호는 글자로 적고 저장된 원본 파일을 직접 고치지 마세요. 자세한 내용은 [릴리스 안내](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/tools/release/README.md)에 있습니다.

<details>
<summary><b>이 안내의 근거가 되는 코드</b></summary>

- 명령과 구성 요소 [lib/registry.js](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/lib/registry.js)
- 상태 점검 [lib/commands.js](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/lib/commands.js)
- telepty 시작과 재시작 [lib/telepty.js](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/lib/telepty.js)
- 작업과 노트 저장 [apps/server/store-api.mjs](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/apps/server/store-api.mjs)
- 로컬 설치 [modules/installer/index.mjs](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/modules/installer/index.mjs)
- 릴리스 설치 검사 [tools/release/check-install.mjs](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/tools/release/check-install.mjs)

안정 버전의 명령 목록은 이 저장소의 [lib/registry.js](../lib/registry.js)에 있습니다.

</details>

## 기여하기

`aigentry` CLI와 이 안내에 관한 버그나 제안은 [이슈](https://github.com/dmsdc-ai/aigentry/issues)에 남겨 주세요. 구성 요소의 문제는 각 모듈의 안내에 적힌 방법으로 알려 주세요. 운영체제, `aigentry --version` 결과, 실행한 명령, 오류를 함께 적고 토큰과 개인 경로는 지워 주세요. 참여 방법은 [CONTRIBUTING.md](../CONTRIBUTING.md)에, 보안 문제를 알리는 방법은 [SECURITY.md](../SECURITY.md)에 있습니다.

영어 `README.md`는 [README.tmpl.md](../README.tmpl.md)에서 만듭니다. 원본을 고친 뒤 저장소 루트에서 아래 명령을 실행하세요.

```bash
node scripts/gen-readme.mjs
node scripts/gen-readme.mjs --check
```

한국어 `docs/README.ko.md`는 생성 대상이 아니므로 직접 고칩니다. 설치 명령이나 버전이 바뀌면 두 문서를 함께 맞춰 주세요.

## 라이선스

에이전트리는 [MIT 라이선스](../LICENSE)를 따르고, 함께 설치되는 구성 요소에는 각자의 라이선스가 적용됩니다. `@dmsdc-ai/aterm`은 [ecosystem.json](../ecosystem.json)에 `UNLICENSED`로 기록되어 있습니다. One UI 예제에는 별도의 [라이선스](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/LICENSE)와 [외부 코드 고지](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/THIRD_PARTY_NOTICES)가 있습니다.

브랜드 색상은 [브랜드 안내](../brand/README.md)에 있습니다.
