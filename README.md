# Container Workspaces

A Paseo plugin that runs each opted-in workspace's commands in an own or shared Linux Docker container while agents stay on the host.

Read [OVERVIEW.md](OVERVIEW.md) for what it does, requirements and limits, and [docs/DESIGN.md](docs/DESIGN.md) for the design.

## Install

```sh
paseo plugin add git:KiraPC/paseo-container-workspaces
```

Requires Docker and Paseo 0.22.3 or newer. Tested on macOS with Docker Desktop. Linux hosts have not been tested, and native Windows is not supported; see the [roadmap](#roadmap).

## What it does

- Claude Code and OpenCode use a wrapper script as their shell; commands run in the container with `setsid`, a process tag, stdin forwarding and exit code propagation.
- Codex runs `codex exec-server` in the container and connects through `CODEX_EXEC_SERVER_URL`. After a Codex update, the server in a container is replaced at the next launch that finds no agent connected to it.
- Container terminals, terminals opened by agents, and `paseo.json` scripts, setup and teardown commands are wrapped the same way. Terminals the user opens with Terminal or a profile stay on the host. Container terminals load a zsh or bash snippet that reports finished commands to Paseo with OSC 633.
- Containers use the image's own `PATH` followed by `/var/tmp/.local/bin`, keep it in login shells without overwriting user `PATH` additions, and clear image entrypoints. Existing containers with the old fixed `PATH` are recreated once when idle.
- `workspace.archive.after` deletes the archived workspace's own container and home volume after worktree teardown has finished, even when its switch is off, it uses the shared container, or the container is stopped. A workspace whose archive is undone before that keeps everything. The shared container is never deleted automatically. Orphaned own containers and volumes are removed for workspaces that no longer exist or are archived when cleanup runs on the first safe hook; Paseo 0.22.3 does not expose the workspace list to the server entry at startup. If the workspace list cannot be read, is incomplete or is unexpectedly empty, nothing is removed, and a cleanup that failed, for example because Docker was not running, runs again later.
- The promise that commands stop instead of running on your computer holds while the plugin is running. If it is disabled, fails to load or crashes, new commands run on your computer. Mark the plugin as Required in Settings > Plugins so the daemon stops if it fails. Paseo also runs `servicePorts.portScript` on the host, not in the container.
- An image needs `bash`, `setsid` and `sh`; it is checked before a container is created or replaced. A broken `.paseo/container.json`, or a change that Docker refuses, keeps the working container and shows why, and a container whose setup was interrupted is replaced.
- The folders of workspaces with Container on are kept in `container-folders.json` in the plugin data folder, so teardown still runs in the container after an archive and a plugin restart.
- The plugin is not a security boundary. See OVERVIEW.md.

## Settings

The settings screen starts with a Containers section listing this Paseo home's own and shared containers, their state, memory/CPU use, disk use and what is using them. Kept containers of switched-off workspaces show `Stopped · workspace is off` and keep Delete available. It can stop, restart, delete or clean up leftovers after an inline confirmation, with a manual Refresh button and 5-second polling while the page is visible. Stop is refused while a Codex agent is open because Paseo cannot close its container connection; Restart and Delete reopen Codex agents. Delete also works for the shared container when no active workspace uses it; the shared container is only ever removed by Delete, never by turning off, archiving or startup cleanup. Leftovers are own containers and home volumes whose workspace is archived or gone. Below it, the screen stores the default image, memory, CPU and process limits, Docker CLI path, default mode (Own container or Shared container), whether new workspaces start with the container on (see below), and what happens when a container is turned off (stop it and keep its files by default, or delete it and its home folder). It also configures the shared container: its folders (with one-press suggestions from known project folders), image and overrides, and lists images remembered per project with a Remove action that applies immediately. Remembered images are stored in a JSON file in the plugin data folder. Image fields use the catalog picker with the same list as the workspace popover. Everything can be edited, cleared and saved there with field validation and saved/failed feedback.

## Images

The "start with the container on" default applies to the New workspace screen. Agents are told about it, and that Paseo's workspace tool can turn a container on, and decide for the workspaces they create. Workspaces from the CLI or a schedule, or made by Paseo itself for a new agent, start without a container unless asked.

The picker on the New workspace screen and the popover offers a catalog of Node, Java (Maven and Gradle), Python, Go, Rust, .NET, PHP, Ruby, C++ and Debian images, with a project suggestion detected from root file names (`pom.xml`, `build.gradle`, `go.mod`, `Cargo.toml`, `*.csproj`, `package.json` and others). A suggestion is never applied without the user. For own containers, the order is workspace choice, then `.paseo/container.json`, then the default; a chosen image is also remembered for the project and applied when that project's next workspace is created on the New workspace screen or by the CLI (not by an agent's workspace tool), while choosing Default forgets it.

Downloading an image that is not on the machine happens in the background. The popover, terminal panel and launch scripts show `Downloading image...` or `Downloading image: N of M layers` (the layer counts are read from `docker pull` output; when they cannot be read the text is shown without numbers), `Building image...` and `Starting container...` instead of timing out, Docker image errors are shown as plain sentences, and a failed repository Dockerfile build reports the last lines of its build output. Turning on an existing workspace is run by the server: it returns quickly, keeps the switch off while the container is prepared, keeps going if the popover is closed, and turns the switch on when ready; while off, the button becomes Cancel, which aborts the download or build when no other workspace needs it, leaves the switch off and removes anything half-made. A failed turn-on leaves the switch off and shows its error in the popover until the next attempt. A workspace that is already on keeps `Turn off container` working during a download and turning it off aborts the preparation. A new workspace created with Container on stays on from the start, and its launches wait with the same progress shown. Codex agents need a running container, so opening one during a first download asks to try again when the download ends.

## Download approvals

Pulling a Docker image that is not on the machine, building a repository Dockerfile, and downloading the Linux Codex package from npm require the user's approval. Approvals are stored in `downloads.json` in the plugin data folder and are written only by the plugin's RPC handlers from a button press; metadata, settings and repository files cannot approve them. A missing, unreadable or invalid file means no approvals.

The Container popover shows what will be downloaded or built, its registry and size, and turns its main button into `Download image`, `Download and turn on`, `Build image` or `Build and turn on`; while the popover settings have an unsaved image or container choice, it is `Save settings` first. For a missing image, the New workspace screen shows `Allow download`, which approves without starting a download. Codex has an `Enable Codex in containers` control in settings, including downloading and failure states; disabling removes the approval without removing files or touching running containers. Approved images are tracked per image reference or built Dockerfile tag, and Codex approval covers the current and later host versions.

An image that would recreate a container is prepared before the old container is stopped or removed, and the old container also stays when approval is missing or a pull or build fails. Refused launches fail closed in the container wrapper scripts and agent errors with a message saying how to approve the download.

## Limits

- Images built from a repository Dockerfile are not removed automatically, and only a change to the Dockerfile itself triggers a rebuild.
- The shared container's files and home folder are kept when no workspace uses it any more; remove it with Delete in the settings page.
- Turning off or changing mode uses the turn-off setting at that moment; startup recovery always stops kept containers of active workspaces and never deletes them, even if you later choose Delete.
- The plugin is not a security boundary. See OVERVIEW.md.

## Roadmap

No dates yet.

- **Linux hosts:** test and fix what is needed. Nothing blocks them today, but they have never been tried.
- **Windows through WSL:** test with Paseo and the agents running inside WSL, where the plugin sees a Linux host.
- **Native Windows:** needs path translation between the host and the container (they share the same paths today), launch scripts for Windows shells, and another way to choose the container user.

## Development

```sh
npm install
npm run typecheck
npm test
npm run test:docker
```

`test:docker` runs the launch scripts against one real container with `--memory 1g`, removes the container, volume and any network it created, and needs a working Docker CLI and Python 3 for the pty test.
