<div align="center">

<img src="https://raw.githubusercontent.com/dmsdc-ai/aigentry/v0.3.0-next.0/apps/web/icon.svg" width="72" height="72" alt="Aigentry icon">

# Aigentry

**English** · [한국어](docs/README.ko.md) · [npm](https://www.npmjs.com/package/@dmsdc-ai/aigentry) · [MIT](LICENSE)

One command for AI coding sessions that work together.

[Choose a version](#choose-a-version) · [Quickstart](#quickstart) · [How it works](#how-it-works) · [Troubleshooting](#troubleshooting)

</div>

<p align="center">
<a href="#optional-first-session"><img src="docs/visuals/sessions.en.svg" width="32%" alt="Optional first session. Open a real AI session in your terminal with the stable or preview version."></a>
<a href="#try-the-preview-web-ui"><img src="docs/visuals/notes.en.svg" width="32%" alt="Preview web UI. Keep tasks and notes on your own macOS or Linux computer."></a>
<a href="#practice-with-one-ui-306"><img src="docs/visuals/practice.en.svg" width="32%" alt="Practice with One UI 306. Try a simulated team offline without installation or an AI account."></a>
</p>

Aigentry is for people who already use an AI client in the terminal and want to split work between sessions. For example, one Claude Code session can coordinate a change while another reviews it, each in its own terminal. Offline practice is simulated and needs no AI sign-in and no Aigentry installation.

## Choose a version

These were the published versions on 2026-12-31. Both need [Node.js](https://nodejs.org/) 20.11.0 or newer and npm.

| | Stable | Preview |
| --- | --- | --- |
| Version | [0.2.0](https://www.npmjs.com/package/@dmsdc-ai/aigentry/v/0.2.0) | [0.3.0-next.0](https://www.npmjs.com/package/@dmsdc-ai/aigentry/v/0.3.0-next.0) |
| npm tag | `latest` | `next` |
| Includes | Health checks, starting telepty, launching an orchestrator | The same, plus a local web UI and installs from local files |
| Choose it for | The version npm installs by default | Features that may still change |
| Source | This branch | [Tag `v0.3.0-next.0`](https://github.com/dmsdc-ai/aigentry/tree/v0.3.0-next.0) |

### Before you install

> **Are AI sessions running on this computer?** Save your work and plan some downtime first. A normal install can run setup scripts of the packages it brings along. If the script of telepty 0.8.5 runs during a global install, it may restart a running telepty service of a different version. Sessions that depend on that service can then end.

- **Which scripts run.** Aigentry has none of its own, but telepty, brain, devkit and aterm [each have one](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/tools/release/README.md#install-scripts).
- **Installing without them.** The release checks used npm's `--ignore-scripts`, which skips the setup scripts of all packages. A component that needs its script may then be incomplete.
- **AI accounts.** You install your AI client and sign in yourself. Its provider may charge you.

### Install

Choose only one of these three commands.

Stable

```sh
npm i -g @dmsdc-ai/aigentry@latest
```

Preview

```sh
npm i -g @dmsdc-ai/aigentry@next
```

Exactly this preview, even after `next` moves on

```sh
npm i -g @dmsdc-ai/aigentry@0.3.0-next.0
```

The version you install last replaces the other. Some preview messages suggest reinstalling without a tag, which would install stable. Add `@next` or the exact version to stay on the preview.

<details>
<summary>Going back to stable</summary>

npm changes the program and leaves your data where it is. Stable 0.2.0 has no web UI and cannot show tasks or notes from the preview.

1. Open the web UI at the same address in the same browser. On the `동기화` (Sync) page, wait until nothing is queued and settle every `충돌` (Conflict).
2. Press Ctrl+C in the terminal that runs `aigentry serve`.
3. Copy the whole data folder to a new place. This example for macOS and Linux keeps the permissions and stops if the new name is taken.

   ```sh
   mkdir -m 700 "$HOME/aigentry-demo-copy" &&
     cp -pR "$HOME/aigentry-demo/." "$HOME/aigentry-demo-copy/"
   ```

4. Read [Before you install](#before-you-install) again, then install `@dmsdc-ai/aigentry@latest`.

Keep both folders. To see the data again, start the preview with the original folder.

</details>

## Quickstart

These commands work in both versions and only read. They start and repair nothing.

```sh
aigentry --version
aigentry status --json
aigentry doctor --json
```

- `--version` prints `0.2.0` or `0.3.0-next.0`.
- `status --json` prints one `aigentry.status/v1` document and ends with 0 even when a component is missing.
- `doctor --json` prints one `aigentry.doctor/v1` document. It ends with 0 when no required check failed, 1 when one failed and 7 when one could not be decided.

Leave out `--json` for an easier list. On a new computer `telepty.daemon` is normally `stopped`, which does not make `doctor` fail.

### Optional first session

telepty is the background service that connects terminal sessions. This example opens Claude Code through it. Use a computer you trust, with Claude Code installed and signed in. Continue only if `aigentry doctor` does not mark telepty as `incompatible`.

> **Is this computer on Tailscale?** telepty 0.8.5 can automatically make its service reachable from other devices that your tailnet allows. According to its guide, devices allowed by your Tailscale access rules need no separate telepty token in this default mode. Before you start it on a shared network, review your Tailscale access rules and the [telepty 0.8.5 guide](https://www.npmjs.com/package/@dmsdc-ai/aigentry-telepty/v/0.8.5). For local use only, the guide documents `TELEPTY_NO_TAILNET_AUTO=1`, which has to be set before telepty starts. The web UI for tasks and notes is separate from this.

![Terminal 1 starts telepty and opens Claude Code as reviewer. Terminal 2 lists the same reviewer session.](docs/visuals/terminals.en.svg)

1. Start the service. If a healthy one is running, nothing changes.

   ```sh
   aigentry start
   ```

2. Open Claude Code as a session named `reviewer`.

   ```sh
   aigentry telepty allow --id reviewer claude
   ```

3. In another terminal, list the sessions.

   ```sh
   aigentry telepty list
   ```

Claude Code opens in the first terminal, and `reviewer` appears in the list, along with sessions from any other computer you registered with telepty. Keep passwords and keys out of the session. You do not need the orchestrator for this.

Commands that begin with `aigentry telepty` are not read-only. telepty may start or restart its local service when it finds it missing or outdated.

### If telepty is already installed

Aigentry uses the copy of a component on your `PATH` first and its own bundled copy second. Both versions need telepty `^0.8.5`, which means 0.8.5 or a later 0.8 release.

A separately installed telepty 0.11.x is outside that range. `doctor` then reports it as `incompatible`, and `aigentry start` refuses to run it. `aigentry telepty` forwards your command without checking the range, so a list of sessions does not show that this copy is compatible. Find out which copy your sessions depend on before you change either one. The install checks of the release did not cover two telepty versions side by side.

## Try the preview web UI

> **Preview on macOS and Linux only.** The server always asks for a POSIX user ID with `process.getuid`, so it cannot start on native Windows. The dry run does not reveal this. The install checks of the release did not launch the web UI and did not cover WSL.

`aigentry serve` runs a workbench for tasks and notes on your own computer. Its screens are in Korean, with the meaning given here in English. Install Aigentry as your normal user, without `sudo`.

1. Create a new folder for the data.

   ```sh
   mkdir -m 700 "$HOME/aigentry-demo"
   ```

   The folder must belong to you, and mode 0700 means that only you can open it. No part of its path may be a symbolic link, which rules out `/tmp` on macOS. If the name is taken, choose a new one.

2. Check the settings without starting anything.

   ```sh
   aigentry serve --data "$HOME/aigentry-demo" --port 4310 --dry-run
   ```

   You should see `plan only (nothing was started)`. A wrong folder mode, a link higher up in the path or a busy port only shows up in the next step.

3. Start the server and leave this terminal open.

   ```sh
   aigentry serve --data "$HOME/aigentry-demo" --port 4310
   ```

4. Open <http://127.0.0.1:4310> yourself in a browser on the same computer.
5. On `작업대` (Workbench), choose `새 작업` (New task). Enter a new `식별자` (ID) such as `weekly-brief`, using lowercase letters, digits and hyphens. Enter `Weekly brief` as the `제목` (Title) and press `만들기` (Create). If the ID is already in use, choose another one. Wait for the message with `저장됨` (Saved).
6. Reload the page. The task should still be there.
7. Press Ctrl+C in the terminal to stop. Use the same folder, port and browser address when you continue.

![The sample task weekly-brief is either saved in the data folder (저장됨) or queued only in this browser (대기열).](docs/visuals/workbench.en.svg)

Simplified example with the Korean labels you will see on the page.

### Where your work is kept

| Label | Where the change is |
| --- | --- |
| `저장됨` (Saved) | In the `store` folder inside your data folder |
| `대기열` (Queued) | Only in this browser, for example because the server was not reachable |

A copy of the data folder misses queued changes. To send them, start the server with the same folder and open the same address in the same browser. `localhost` counts as a different address. The `동기화` (Sync) page shows what is still queued or in conflict. Check it before you copy the folder or change versions.

The server listens on this computer only. It neither connects your devices nor runs AI sessions, so the `세션` (Sessions) page says `세션 이용 불가` (Sessions unavailable).

## Practice with One UI 306

One UI 306 is an offline page for practicing how to hand work to a team of AI sessions.

> **Everything here is simulated.** The page contacts no AI and sends no work to a real computer. Never enter passwords, keys or private text.

1. Open the [raw HTML file](https://raw.githubusercontent.com/dmsdc-ai/aigentry/v0.3.0-next.0/examples/one-ui/Aigentry-One-UI-306.html) and save it from the browser as `Aigentry-One-UI-306.html`. It is about 10 MB and appears as source text until you save it.
2. Before you open the saved file, compare its SHA-256 with this value from the pinned [SHA256SUMS](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/SHA256SUMS) file. If they differ, do not open it. The [guide](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/README.md) has the commands for macOS, Linux and Windows.

   ```text
   d63dbd178061c73f6d3ce9c8b8304fd56aeb1388e7f0055fa6e019b9a62ba1a4
   ```

3. Open the file in a desktop browser that supports WebAssembly. The page and its guide are in Korean.

### Complete the weekly brief

The page opens this example automatically, with the heading `주간 브리핑 작성` (Write the weekly brief) and three preset roles. Keep them as they are.

![Coordinator Codex points to Gemini for research and Claude for writing. Claude is dashed, the other two are solid.](docs/visuals/weekly.png)

This diagram, labeled `직접 연결` (Direct connection), shows the offline simulation before you confirm the connections. No real AI is connected. `지시 입력 필요` means that an instruction is needed, and the role table has the role names in English.

A solid box is a `기존 세션` (existing session) in the example. A dashed box is a `추천 자리` (suggested slot) for a new session, and selecting it shows why it fits.

1. If you do not see the list of roles, choose `지시 작성` (Write instructions). For each role, choose `지시 입력` (Enter instruction), type one line and choose `지시 적용` (Apply instruction).

   | Role | Example instruction |
   | --- | --- |
   | `총괄` Codex (Coordinator) | Combine both results into one short brief |
   | `조사` Gemini (Research) | List three public events from this week |
   | `작성` Claude (Writing) | Draft five plain sentences for the team |

2. Choose `기기별 연결 검토` (Review connections by device). You should see two existing sessions and one new one.
3. Choose `연결 확정` (Confirm connections). The selected dashed box becomes solid. No work has been sent yet.
4. Choose `작업 시작` (Start work), read the coordinator's request and choose `배정 승인` (Approve assignment).
5. Choose `모의 완료` (Simulate completion) once for each worker. The count goes from 0/2 to 1/2 and then 2/2, and the coordinator shows `종합 보고 완료` (Combined report complete).
6. Select a solid box to open `프롬프트 기록` (Prompt history) and read what that session received.

![Simulated reports arrive one at a time. The count goes from 0/2 to 1/2 and 2/2, then you get one combined report.](docs/visuals/report.en.svg)

The coordinator turns your goal into instructions for both workers, then combines their results into one summary for you.

To resize a box, select it and drag a corner, turn the mouse wheel while holding Alt (Option on a Mac) or press `+` and `-`. `0` restores the size. Shift+Click selects several boxes. The browser keeps only the box sizes, so instructions and history disappear when you reload or close the page. The terminal exercise that the page mentions is not included.

## How it works

The `aigentry` command is a small hub. It finds and checks the components, which are separate packages, and passes your request to the right one.

### Ecosystem

| Component | What it does | How you get it |
| --- | --- | --- |
| [telepty](https://github.com/dmsdc-ai/aigentry-telepty) | Connects terminal sessions and carries prompts between them | With Aigentry |
| [brain](https://www.npmjs.com/package/@dmsdc-ai/aigentry-brain) | Keeps shared memory for AI clients through MCP | With Aigentry |
| [deliberation](https://github.com/dmsdc-ai/aigentry-deliberation) | Lets several AI models debate through MCP | With Aigentry |
| [devkit](https://github.com/dmsdc-ai/aigentry-devkit) | Sets up an AI development environment | With Aigentry |
| [aterm](https://www.npmjs.com/package/@dmsdc-ai/aterm) | Terminal app for Macs with Apple silicon | With Aigentry, optional to use, archived in the preview |
| [orchestrator](https://github.com/dmsdc-ai/aigentry-orchestrator) | Internal tool that coordinates work between sessions | Separately, from npm |
| logger | Records telemetry | Separately, as `aigentry-logger` on your `PATH` |

MCP (Model Context Protocol) is a standard way for AI clients to use tools from other programs. An installed component is not necessarily running or connected to your AI client.

`aigentry <component> [arguments]` runs the component itself with all its effects. Some brain commands may update brain. Without arguments you only see help.

macOS and Linux are the main targets. On Windows, `aigentry status` labels telepty as beta, reports a known defect in brain and marks deliberation and devkit as not measured.

### Splitting work between sessions

Give each session one role, such as coordinating, writing or reviewing. Tell it the goal, the files it may change, its limits and how to report back. The [telepty 0.8.5 guide](https://www.npmjs.com/package/@dmsdc-ai/aigentry-telepty/v/0.8.5) explains how sessions exchange prompts.

The web UI, `status` and `doctor` talk only to services on this computer. `doctor` may send your telepty token to the local service and never prints it. telepty has its own network configuration on Tailscale. Read the guide for your telepty version before you allow sessions or connect devices. That configuration does not expose the web UI, which stays on 127.0.0.1.

### Restarting telepty

`aigentry restart telepty` lists the sessions that will end and asks before it continues. Sessions opened with `telepty allow` reconnect. All others end, including those made with `telepty spawn`.

Scripts need `--yes`, and all other checks still apply. If the result is `UNCONFIRMED`, run `aigentry doctor` before you try again, because the service may already have restarted.

<details>
<summary>Refused restarts and system services</summary>

Exit code 4 means that you did not confirm, or that you were inside a telepty session or a marked Aigentry worker session. With 5, a system service runs telepty and you run the printed `sudo` command yourself.

If launchd, systemd or a Windows task manages telepty, Aigentry asks it to start the service, but only if it uses the port you asked for. If that port cannot be read with certainty, nothing is started or restarted.

- A systemd unit is unclear if it uses `EnvironmentFile=`, has files in its `.d` folder or sets the port in an unusual way.
- The Windows task counts only for port 3848. `status` and `doctor` do not query it.

To stop telepty, use `aigentry telepty daemon stop`. A service manager may start it again.

</details>

### Orchestrator launch (macOS / Linux)

The orchestrator is an internal coordination tool that is published on npm and installed separately. It is optional, and none of the examples above need it. It has its own [setup guide on npm](https://www.npmjs.com/package/@dmsdc-ai/aigentry-orchestrator). For version 0.2.9 that guide asks for the latest telepty, which is outside the range this hub accepts. Do not mix the two sets of instructions, because a newer standalone setup may not work through this hub.

> **Check the permission defaults first.** According to the 0.2.9 guide, `aigentry-orchestrator init` can set flags that skip AI permission prompts if no defaults have been configured. Review `defaults.cli_flags` in `~/.aigentry/config.json` before you start.

With a prepared control workspace and a running telepty in the supported range, this command launches the orchestrator in your current terminal.

```sh
aigentry start orchestrator
```

<details>
<summary>Workspace choice, exit codes and restart</summary>

Aigentry runs `bin/orchestrator-boot.sh` from the workspace in `--workspace PATH`, else `AIGENTRY_CONTROL_WORKSPACE`, else `~/aigentry/_orchestrator`. It never assumes the current folder.

| Exit code | Why it did not launch |
| --- | --- |
| 1 | It is already running, its state is unclear or the workspace is not valid |
| 3 | The package, the workspace or `bash` is missing |
| 4 | The terminal is not interactive, or you are inside a telepty session or a marked Aigentry worker session |
| 6 | Native Windows is not supported |

After that, the exit code comes from the workspace script. `aigentry restart orchestrator` replaces a running orchestrator once you type `YES`. The session check does not recognize every AI client. It prevents accidents and is not a security boundary.

</details>

### Command reference

<details>
<summary>Commands in both versions</summary>

| Command | Effect |
| --- | --- |
| `aigentry status [--json]` | Reads versions and service state |
| `aigentry doctor [--json] [--timeout MS]` | Also checks what needs your telepty token. The limit is 10000 ms unless you set up to 60000 |
| `aigentry start [telepty\|orchestrator]` | Starts telepty unless you name the orchestrator |
| `aigentry restart telepty\|orchestrator` | Restarts what you name |
| `aigentry help [command\|component]` | Prints help |

`--port N` selects another telepty port for that one command only. Without it, Aigentry uses `TELEPTY_PORT` or 3848. The option does not set the port for later commands such as `aigentry telepty list`, so a different port needs the same setting in every terminal and tool. There is no `stop`, `repair` or `--all`.

Exit codes are 0 for success, 1 for failed or blocked, 2 for wrong usage, 3 for not installed, 4 for refused, 5 for an administrator step, 6 for an unsupported system and 7 for undecided. Components return their own codes.

</details>

<details>
<summary>Commands in preview 0.3.0-next.0 only</summary>

| Command | Effect |
| --- | --- |
| `aigentry serve --data DIR --port N [--dry-run] [--json]` | Runs the web UI and writes to the data folder. Ports 1024 to 65535 |
| `aigentry status --terminal` | Shows your kind of terminal |
| `aigentry compat [--json]` | Compares components with the supported ranges. Read-only |
| `aigentry preflight [--prefix DIR] [--artifacts DIR]` | Checks whether a local install could proceed. Read-only |
| `aigentry install --prefix DIR --artifacts DIR` | Plans a local install. Writes only with `--apply` |
| `aigentry update --prefix DIR --artifacts DIR` | Plans a local update. Writes only with `--apply` |
| `aigentry rollback --prefix DIR --list` | Lists applied local installs. `--transaction ID` in place of `--list` reverts one |
| `aigentry context select --project P --role R --items FILE` | Shows which context from your file would be sent and why. Sends nothing |
| `aigentry sync --store DIR` | Counts entries in a sync journal. Does not sync |
| `aigentry devices --store DIR` | Counts devices in a sync journal. Connects nothing |
| `aigentry peer <operation> --dir DIR` | Runs one operation of an existing device-sync setup and may write. `DIR` must be an absolute path |
| `aigentry backup SOURCE NEW_DIRECTORY --window TEXT --source-slots N --source-bytes N` | Copies a store. With `--restore` it restores one |
| `aigentry runtime --help` | Explains the optional engine command |

Without its two folders, `preflight` ends with 7 even on a healthy computer. Use `doctor` for a first health check. This guide leaves out `--force`, which overrides a blocked check.

</details>

<details>
<summary>Local installs, rollback and backup (preview)</summary>

`preflight`, `install` and `update` use two folders that you prepare. `--prefix` is where the components go. It must exist, belong to you, be writable and have no symbolic link in its path. `--artifacts` holds the packages and an `index.json` that lists them. Nothing is downloaded. Read the plan, then repeat `install` or `update` with `--apply`. `preflight` only checks and does not accept that option.

`aigentry rollback` undoes one applied local install or update. It changes neither the Aigentry version that npm installed nor your data. For the version use [npm](#install), and for tasks and notes use your own copy of the data folder.

`aigentry backup` needs all three values shown above. Record them yourself while nothing writes to the store. `NEW_DIRECTORY` must not exist yet. After exit code 7, do not rely on the copy, because it was not confirmed.

</details>

<details>
<summary>The optional Rust engine (preview)</summary>

The `aigentry` command still runs on Node.js. The preview adds a ready-built engine for Macs with Apple silicon, Windows on x64, and Linux on x64 and arm64 with glibc 2.35 or newer. Intel Macs have none.

`aigentry runtime` sends it one JSON request and needs the SHA-256 of the engine file for your system. Find it in `@dmsdc-ai/aigentry/runtime/engines/index.json` below the folder that `npm root -g` prints. The checksum of the npm package does not work here.

This example for macOS and Linux asks which tasks are ready. Replace `ENGINE_SHA256` with your value.

```sh
echo '{"tasks":[{"id":"t1","status":"pending","deps":[]}]}' | aigentry runtime ready --sha256 ENGINE_SHA256
```

The answer looks like this.

```json
{"kind":"ready","ready":["t1"]}
```

`aigentry runtime --help` lists the other operations. A matching checksum shows only that the file is the expected one. The engines are not code-signed. To build one, see the [offline build notes](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/runtime/OFFLINE.md) in Korean.

</details>

<details>
<summary>Older ecosystem snapshot</summary>

This table comes from [ecosystem.json](ecosystem.json), last checked on 2026-07-26. It shows neither current versions nor what npm will install. It still lists the orchestrator as unpublished, although that package has since appeared on npm. The accepted ranges are in [package.json](package.json).

| Module | Package | Version | Role | Maturity |
| --- | --- | --- | --- | --- |
| **telepty** | `@dmsdc-ai/aigentry-telepty` | 0.7.1 | Cross-terminal / cross-machine prompt transport (PTY daemon) | Shipping |
| **brain** | `@dmsdc-ai/aigentry-brain` | 0.3.1 | Persistent cross-session memory (MCP server) | Early |
| **deliberation** | `@dmsdc-ai/aigentry-deliberation` | 0.0.47 | Multi-AI structured debate + synthesis (MCP server) | Early |
| **devkit** | `@dmsdc-ai/aigentry-devkit` | 0.1.14 | Installer/scaffold for the AI dev environment | Early |
| **aterm** | `@dmsdc-ai/aterm` | 0.2.14 | Terminal launcher with native session IPC | Early |
| **orchestrator** | *(unpublished)* | — | Control tower that drives sessions via telepty | Internal |

> Licenses: all MIT except `@dmsdc-ai/aterm` (UNLICENSED).

</details>

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `aigentry` is not found | Put npm's global command folder on your `PATH` |
| `meta.path` is `shadowed` | Another `aigentry` comes first on your `PATH`. Put npm's folder ahead of it |
| npm stops with `EACCES` | Use a Node.js installation or npm prefix that your user owns |
| `node.engine` is `broken` | Install Node.js 20.11.0 or newer |
| `Unknown command: serve` | You have stable 0.2.0. [Install](#install) the preview |
| `telepty.auth` is `broken` | The token was missing or not accepted. Follow the advice that `doctor` prints |
| A component is `incompatible` | The copy on your `PATH` is outside the supported range. [Read this first](#if-telepty-is-already-installed) |
| A version is marked `skew` | Two versions differ. This is a notice, not a failure |
| `doctor` ends with 7 | Read the lines marked `?`, wait a moment and run it again |
| Another program uses the telepty port | Choose a different port and set it in every terminal and tool. `--port` covers one command only |
| `serve` refuses the data folder or reports `has a foreign owner` | Use a [new folder](#try-the-preview-web-ui) and an installation that belong to your user |
| `serve` stops right away | Read the message above it. If the port is busy, use another one. The new address has its own queue |
| The page opens although the server is stopped | The browser shows a stored copy. New changes wait in its queue |

## Release scope

The preview was published on 2026-12-31. [Release run 52773782371](https://github.com/dmsdc-ai/aigentry/actions/runs/52773782371) installed the package before and after publishing on macOS arm64, Linux arm64, Linux x64 and Windows x64.

- Each copy answered questions about its version, help and status, and its engine answered one request.
- All these installs used `--ignore-scripts`. A normal install with dependency scripts was not checked.
- A [test job of the same run](https://github.com/dmsdc-ai/aigentry/actions/runs/52773782371/job/163701148583) reports 90 user scenarios. 85 passed, none failed or was blocked, and 5 could not be reached.
- This record does not certify your computer, your AI accounts or work between real devices.

**Large numbers.** Earlier releases may have rounded whole numbers beyond ±9007199254740991. The preview can read such records but may refuse to save changes to them. Enter exact digits as text. Before you switch a local release, read the [release notes](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/tools/release/README.md#what-users-should-know).

Preview code for [commands](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/lib/registry.js) · [serve](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/lib/serve.js) · [the local server](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/apps/server/main.mjs) · [local installs](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/modules/installer/index.mjs)

## Contributing

Report problems with the `aigentry` command or this guide in [GitHub Issues](https://github.com/dmsdc-ai/aigentry/issues) and include the output of `aigentry doctor`. Report problems with a component as that component's own instructions describe. Remove tokens and personal paths first. For security reports read [SECURITY.md](SECURITY.md), and otherwise [CONTRIBUTING.md](CONTRIBUTING.md).

The English README is generated. Edit [README.tmpl.md](README.tmpl.md), then create the page and check it.

```sh
node scripts/gen-readme.mjs
node scripts/gen-readme.mjs --check
```

Commit the template and `README.md` together. Update the [Korean guide](docs/README.ko.md) by hand in the same pull request.

## License

Aigentry is available under the [MIT License](LICENSE). The published `@dmsdc-ai/aterm` package is an exception and is marked `UNLICENSED` in [ecosystem.json](ecosystem.json). One UI 306 has its own [license](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/LICENSE) and [third-party notices](https://github.com/dmsdc-ai/aigentry/blob/v0.3.0-next.0/examples/one-ui/THIRD_PARTY_NOTICES). The [brand guide](brand/README.md) describes colors and type.
