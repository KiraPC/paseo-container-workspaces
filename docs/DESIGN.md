# Container Workspaces: design

Run each workspace's commands in its own container, while the agents stay on the host.

The agent process, its login and its model traffic stay on the host. Agent shell commands, container terminals and `paseo.json` setup run in a Linux container with hard memory and CPU limits. This protects the host from runaway commands. It is **not** a security boundary: agents still edit files on the host, and the container can write the workspace and its git directory.

## Verified before writing this (2026-12-25, Paseo 0.22.3, macOS, Docker Desktop)

Tested with the CLIs directly, not through Paseo:

| Harness | Hook-up | Result |
|---|---|---|
| Claude Code 2.1.355 | env `CLAUDE_CODE_SHELL` = absolute path of a script named `bash` | Works. Hooks and MCP servers are not routed through it |
| OpenCode 1.19.6 | env `OPENCODE_CONFIG_CONTENT` = `{"shell":"<same script>"}` | Works |
| Codex 0.174.0 | env `CODEX_EXEC_SERVER_URL` = `ws://127.0.0.1:<port>` of `codex exec-server` in the container | Works, file edits included. Unreachable server: Codex refuses to run commands |

- Claude Code calls the shell as `bash -c [-l] <script>`. Three kinds of script arrive:
  - `env`, and one containing `claude-code-snapshot-started`. These read the host shell's setup and must run on the host (`/bin/bash`).
  - The command. It ends with `pwd -P >| /tmp/claude-XXXX-cwd`; Claude reads that file **on the host**, so copy it back from the container after the command.
- Killing the `docker exec` client does not kill the process in the container. Tag the command with a unique env var, run it under `setsid -w`, and on TERM/INT/HUP kill every container process that carries the tag.
- A command started with `&` in the script gets `/dev/null` as stdin. Pass stdin explicitly (`<&0`).
- Claude Code puts a guard for `rm` first on PATH from `~/.claude/rm-guard`. Mount that folder read-only at the same path, or the guard silently disappears.
- Paseo learns that a `paseo.json` script finished from `OSC 633 ; D ; <exit code>`, printed by a zsh snippet. In a wrapped shell nothing prints it, so the script stays "running" and cannot be started again. Loading an equivalent snippet in the container's shell fixes it. Verified for zsh and for bash (a DEBUG trap that records a command ran, plus PROMPT_COMMAND).
- `docker exec` adds about 70 ms per command.

## Rules

1. **Fail closed.** In a container workspace a command never falls back to the host. No container, Docker down, unknown harness or unknown input: refuse with a message that says what to do.
2. **Opt-in per workspace**, stored in workspace metadata under `container-workspaces.enabled`. Workspaces without it are untouched: hooks return `undefined` for them, except that an agent is told how to create a workspace with a container (see Hooks).
3. **Every waiting hook returns in a few seconds.** Paseo's limit is 30 s and an image can take minutes to pull. Hooks start the container in the background; the launch scripts wait for it (up to 90 s, then exit with "still being prepared"; while an image is pulling or building they wait up to 30 min and print the progress in `progress: <message>` from the progress file). `agent.turn.before` starts the same background ensure for enabled workspaces only, and returns without waiting; it never starts a kept container of a workspace that is off.
4. **Only touch containers with our labels** (`dev.paseo.container-workspaces=1` and `.workspace=<id>`). Never list, stop or remove others, and never prune.
5. A repository can choose its image, not its limits or mounts.

## Container

- Name `paseo-cw-<short hash of workspace id>`. `--init`, `--memory` with equal `--memory-swap`, `--cpus`, `--pids-limit`, `sleep infinity` as command, no restart policy.
- Runs as the host user's uid:gid, with a writable home in a named volume. The uid has no passwd entry in most images, so set `HOME`, `USER` and a sane `PATH`.
- Mounts, each at the **same absolute real path** as on the host (resolve symlinks: `/tmp` is `/private/tmp` on macOS):
  - the git top level of the workspace directory, or the directory itself outside git, read-write;
  - for a worktree, the repository's common git directory, read-write;
  - `~/.claude/rm-guard`, read-only, when it exists.
  - Nothing else: no home folder, no SSH agent, no Docker socket, no credentials.
- A container is complete only when the setup after `docker run` ended: until then `failures/<name>.setup` exists. A failed or timed-out `docker run` or setup removes what it created (never a home volume that existed before), and a container still marked, for example after a plugin crash, is replaced on the next launch.
- Network: one shared bridge `paseo-container-workspaces` with inter-container communication off.
- Lifecycle: `ensure(workspace)` is idempotent and single-flight per workspace. It creates, starts or, when image or limits changed, recreates. Call it from every hook. `workspace.archive.after` always deletes that workspace's own container and home volume, even when its switch is off, it now uses Shared, or the container is stopped. An archive can be undone, so Paseo is asked again inside the lock, right before anything is stopped or deleted, also on a retry: a workspace that is active again keeps everything and its pending delete is cancelled; when Paseo cannot answer, nothing is deleted and it is tried again later. In a git worktree the delete waits for the folder to go, at most 5 minutes. When the folder stays (a worktree Paseo does not own, or a very long teardown) the container goes after the 5 minutes, and the saved folder is kept until an hour after the archive so that a late teardown command cannot run on the host. The shared container is never deleted automatically: when no active workspace uses it any more, it is stopped and kept, and only Delete in the settings page removes it. On the first hook after a plugin start, remove our own containers and volumes whose workspace is archived or gone, and restore the planned stops; never remove the shared container. "Archived or gone" needs positive evidence: the whole workspace list, every page, read once, plus a `refresh()` right before removing that does not report it active. If the list cannot be read or is incomplete, remove nothing. An empty list removes nothing either, except for a workspace whose archive the plugin recorded. A workspace with a saved folder is handled like a fresh archive, so a teardown that was running across a plugin reload keeps its container. A failed cleanup runs again on a later hook, after a delay that grows from 5 to 60 seconds.

## Settings and repository file

Settings (`defineSettings`): `image` (default `mcr.microsoft.com/devcontainers/javascript-node:24`), `memory` (default `3g`), `cpus` (default `2`), `pidsLimit` (default `512`), `dockerPath` (default: autodetect, including `/Applications/Docker.app/Contents/Resources/bin/docker`), `enabledByDefault` (default off), `defaultMode` (default `own`), `turnOffBehavior` (`"stop"` default: stop and keep files; `"delete"`: delete the own container and home folder when turned off), and `shared: { folders, image?, memory?, cpus?, pidsLimit? }` (folders default empty). It has a schema default so saved settings from earlier versions still load.

Optional `container.json` in `.paseo/`: `{ "image": "..." }` or `{ "dockerfile": "path" }`, relative and inside the repository. Ignored for untrusted workspaces. Anything else in it is an error.

The image needs `bash`, `setsid` and `sh`, which the launch scripts run. It is checked in a throwaway container before any container is created or replaced: an image without one of them is refused with a message, and a working container is kept. `git` is expected by agents but no script needs it, so its absence is only logged. A container that already has no `bash` counts as not in use, so it can be replaced or stopped.

## Hooks

| Hook | In a container workspace |
|---|---|
| `workspace.create.after` | start `ensure` in the background |
| `agent.open.before` | set the harness env, append a short system prompt note when the provider supports it. `purpose: "history"`: do nothing |
| `terminal.create.before` | `wrap` with the terminal script; a terminal the user opens (`source: "client"`) is left on the host unless it is a "Container terminal" |
| `command.run.before` | `wrap` with the command script for `setup` and `teardown`; `port` (the `servicePorts.portScript` of a service, from 0.22.5) is left on the host without looking for a workspace; any other purpose is refused |
| `workspace.archive.after` | remove container and volume |

- **Paseo connections:** an RPC's `context.paseo` stops working when its handler returns (enforced from 0.22.5). Everything that outlives the request (turn-on, retry timers, deferred stops, orphan cleanup) uses `server.paseo`; a hook's `context.paseo` is that same connection. 0.22.3 may not pass it, and does not expire the caller's either.
- **Finding the workspace of a launch:** Paseo stops reporting a workspace once it is archived, and runs its teardown after that. The plugin saves the folder of every workspace with Container on in `container-folders.json` (removed when the switch goes off; after an archive when the worktree folder is gone, or an hour later if it stays; kept, with the time of the archive, until then). A launch without a workspace id, or for a workspace Paseo no longer reports, belongs to the innermost listed, known or saved workspace that contains its folder. When the workspace list cannot be read and nothing places the folder, refuse. On archive, a folder anywhere inside a git worktree waits for the worktree to be deleted. The archive notice records whether the switch was on before anything else is awaited, so that a teardown asked at the same moment stays on the host for a switched-off workspace, also after a plugin restart and with Docker down.
- **Resolving the harness:** custom providers extend a built-in one (for example a profile that extends `claude`). Resolve through provider configuration, not by name. A harness outside claude, opencode, codex: throw a clear error.
- `OPENCODE_CONFIG_CONTENT` may already hold configuration: merge `shell` into it.
- **Creating containerised workspaces:** Paseo's `create_workspace` tool takes metadata, so an agent can turn the container on; `agent.open.before` appends a short note saying so to every interactive agent that accepts `appendSystemPrompt`, in a container or not, never to a `background` agent or a `history` open. With "Enable by default" on, the note says to turn it on unless there is a reason not to. It is skipped when the settings cannot be read, and costs no Docker call. It does not name the image key: an image an agent picks would need the user's approval to download and would become the project's remembered image.
- **What "Enable by default" covers:** the New workspace screen. Agents are told about it and decide. Workspaces from the CLI or a schedule, or made by Paseo itself for a new agent, start without a container unless asked.
- **System prompt note:** commands run in a Linux container that sees only the workspace; host credentials are not there, so pushing and `gh` are left to the user; scripts must be written inside the workspace, not in a temp folder.
- Wrapped commands receive Paseo's added environment (`PASEO_*` and the rest of `request.env`): forward those names to the container, never the daemon's whole environment.
- The terminal script ignores the host shell path Paseo passes after the wrap, picks zsh or bash in the container, and loads the script-finished snippet after the user's own rc file.

## Codex

- `codex exec-server` runs in the container on a fixed port, published on `127.0.0.1` with a random host port, read back with `docker port` at each open (it changes when the container restarts). After a launch starts or creates the container, the idle Codex agents of every workspace that uses it are reopened.
- The binary is the npm package `@openai/codex@<host codex version>-linux-<arch>`, downloaded once per version into the plugin's data folder, checked against the registry's `dist.integrity`, and mounted read-only. Start the server only when a Codex agent opens. After a Codex update on the host, the next Codex launch replaces a running server of the old version only when nothing is connected to its port. While an agent is connected the old server stays, and the new agent uses it too: the port is published when the container is created, so two versions cannot run side by side, and a restart would cut off a turn.
- `CODEX_EXEC_SERVER_URL` cannot carry a token, so any local process on the host can reach that port. Document it.

## Undocumented Paseo behaviour the plugin still depends on

Features should rest only on the plugin reference and types. These places do not yet:

| Dependency | What breaks if Paseo changes it |
|---|---|
| Without `server.paseo` (unreleased), background work uses a hook's or request's connection | Turn-on, retries and stops fail |
| Without `server.dataDir` (unreleased), the data folder path is built with the default plugin id | Two installations with different ids share one folder |
| A workspace `refresh()` that returns `null` means archived; one that returns a record with neither `archivedAt` nor `archivingAt` means active (again) | A workspace hidden for another reason loses its container and home folder |
| The workspace list with `includeInternal` and `includeBackground` holds every workspace that is not archived | Startup cleanup removes an active container. The check with `refresh()` is not independent: in 0.22.5 both use the same filter, which also hides a workspace whose project is archived or that is still being created |
| A deleted folder means teardown is over, and 5 minutes are enough for it | A longer teardown loses its container |
| A `.git` file in the folder or a parent means Paseo runs teardown and deletes the folder | Worktrees Paseo does not own wait 5 minutes for nothing |
| `worktrees.root` is read from `<PASEO_HOME>/config.json` | Shared containers mount the wrong folder |
| `PASEO_HOME` is worked out from the environment | Containers get another home label: the plugin refuses its own containers, so commands stop, and the cleanup no longer sees them |
| The shape of the provider settings (`providers` or `agents.providers`, `extends`) | Custom providers are refused |
| `OSC 633` tells Paseo that a script ended | Scripts look as if they run forever |
| A "Container terminal" is recognised by its command text and a ticket in its arguments | The button opens an ordinary host terminal |
| The script `lifecycle` value `running` means in use | A container may stop while a script runs; the process check still protects it |
| Paseo closes a terminal when its process ends | The "Press Enter" message of a refused terminal is pointless |
| The command purpose `port`, which is documented but not released | A service's port script is refused or left on the host |

The plugin also relies on undocumented details of the harnesses: Claude Code running the script in `CLAUDE_CODE_SHELL` as `bash -c [-l]`, its setup commands (`env`, the `claude-code-snapshot-started` text), its working folder file and its `~/.claude/rm-guard` folder; OpenCode taking `shell` from `OPENCODE_CONFIG_CONTENT`; Codex using `CODEX_EXEC_SERVER_URL` and `codex exec-server`.

## Not in the first version

Repository `devcontainer.json`, port forwarding for services, dependency folders in volumes, `git push` from the container, other harnesses, Windows, container logs and rebuild screens.

## Existing workspaces and container terminals

Two separate things, kept apart on purpose:

| | Workspace switch | Container terminal |
|---|---|---|
| Where | "Container" header button of a workspace | Entry in the workspace "+" menu (a workspace panel) |
| Effect | Agents, the terminals they open, scripts, setup and teardown go to the container | Only that terminal goes to the container |
| Stored | `container-workspaces.enabled` metadata | Nothing in the workspace |

- **Plain "New terminal" and terminal profiles open on the host,** also when the switch is on (`source: "client"`, which includes the CLI and SDK). Terminals an agent opens and `paseo.json` scripts follow the switch. The popover and the Containers list count only terminals in the container, by their launch tag. "Container terminal" opens in the container, which it creates when needed. When the switch is off it shows an error with a Retry button and starts nothing; Paseo cannot hide the entry per workspace.
- **Metadata is the only source of truth for the switch.** In-memory state is a cache and must not keep a workspace enabled after it was turned off, nor turn one off because a lookup failed. Unknown still fails closed.
- **Turning on** is owned by the server. Pressing Turn on (or approving a download for `startApprovedDownload`) registers one pending turn-on per workspace in `WorkspaceControl`, returns quickly, prepares the container in the background without holding the target lock, and when ready runs the existing enable path once: it records the effective mode explicitly in `container-workspaces.container`, sets the switch on, and reopens idle agents whose side or target differs. Pressing twice joins the same turn-on. Status exposes `turningOn` and `turnOnError`; during preparation it also shows the current state (`Downloading image: 7 of 12 layers`, `Downloading image...` when layer counts cannot be read from `docker pull` output, `Building image...`, `Starting container...`). When it is ready the switch turns on and idle agents move. If preparation fails, the switch stays off, the error stays in `turnOnError` until the next attempt, and nothing is left running for that off workspace. New workspaces also record their mode at creation; an already-enabled workspace without a stored mode stays `own`. A new workspace created with Container on stays on from the start (its commands must never run on the host); its launches wait and the same progress is shown. Running agents are never interrupted: they move when their current work ends, and the UI says so. Archive, turning off and plugin dispose end a pending turn-on. Two workspaces turning on the shared container are independent: cancelling one does not cancel the other's preparation and never stops the shared container while another workspace still wants it.
- **Cancelling preparation.** Cancel belongs only to a pending turn-on of a workspace that is off; calling it for a workspace that is on does nothing and returns the status. While an off workspace is turning on, the main button is Cancel (a progress line shows the state). Cancelling removes that workspace's pending turn-on, leaves the switch off, clears the progress file, aborts an in-flight `docker pull`/`docker build` when no other pending turn-on or enabled shared workspace still needs it, and removes only the container or volume created by that preparation; a kept container from before is left as it was. Docker calls accept an abort signal that kills the child; cancellation, target removal and plugin dispose abort active preparations, and a failed preparation cleans up any container it created. An ensure that finishes after a cancellation cleans up and throws instead of reporting success. A launch or a new turn-on that finds a cancelled preparation waits for it to end and then starts a new preparation, never reporting success without a container. A plugin restart loses the in-memory progress and leaves the switch off because metadata is written only when the container is ready.
- **Turning off** stores the change and reopens idle agents, ends any pending turn-on, and aborts an active preparation (unless another workspace still wants the shared container). Once nothing uses the container any more (processes in it, agents still running in it, a pending terminal preparation) it stops it and keeps the container and its home folder, or deletes the own container and home folder when `turnOffBehavior` is `delete`. The shared container is always stopped and kept, whatever the setting. Host terminals and scripts do not block stopping or removal. Project files are never touched. The confirmation names what is still open. Turning on again starts the kept container, or recreates it with the home volume kept when the configuration changed. When the workspace is on, the popover's main button stays `Turn off container` and works while an image is downloading or a container is being prepared; progress stays in the text line above it.
- **Agents left on the old side are visible.** Idle agents, and agents in `error` (the last turn failed), are reopened on the new side. The button says how many agents still have to move. Agents record the container target they opened in (`container-workspaces.agent-target`); agents from before this key with side `container` belong to the workspace's own container. A different target counts like a different side for pending counts, idle reloads, turn-end reconciliation and per-target usage.
- **Dependencies are the user's call.** The confirmation says that installed dependencies such as `node_modules` were built for the other system and may need a reinstall. The plugin deletes nothing.
- **A container of a workspace that is off,** kept after turning it off, is removed on archive like any other. A container counts as in use while one of its terminals is open.

## Choosing the container and its limits

A workspace uses one of two containers:

| Mode | Used by | Identity | Limits |
|---|---|---|---|
| `own` (default) | One workspace | The workspace id | Its own |
| `shared` | Every workspace of any project that picks it | One per Paseo home | One set, split between all of them |

There is exactly one shared container per Paseo home. Everything that runs in it can read and write the files of every project under the shared folders, shares one home volume, one image and one network namespace (two projects cannot listen on the same port). The UI says so where the mode is chosen. Projects that need separation use `own`.

**Where values are stored**

| What | Where | Edited in |
|---|---|---|
| Defaults: mode, image, memory, CPUs, process limit | Plugin settings | Settings > Plugins |
| A workspace's mode and its own container's overrides | Workspace metadata `container-workspaces.container` | New workspace, header popover |
| The shared container: overrides and folders | Plugin settings (`shared`) | Settings > Plugins; overrides also in the header popover of any workspace using it |

**Precedence.** Image: value chosen in the UI, then `.paseo/container.json`, then the default. Memory, CPUs and process limit: value chosen in the UI, then the default. The repository file can never set limits. The UI shows the effective value and where it comes from, and an override can be cleared.

**Shared mounts.** Mounts are fixed when a container is created, so they cannot follow the projects that join later. The shared container mounts:
- the folders listed in the setting `shared.folders` (for example `~/workspace`), at the same path;
- the whole Paseo worktrees root: `worktrees.root` from `<PASEO_HOME>/config.json`, or `<PASEO_HOME>/worktrees`;
- the read-only rm-guard and Codex folders, as for `own`.

The list never depends on which workspaces use the container. A folder must exist, and cannot be `/`, the user's home, a parent of the home, or a folder that contains or is inside the Paseo home (the worktrees root is added separately). Nested folders are collapsed into the outer one. Folders are created never, only the worktrees root is, and only when a container is created.

A workspace can use the shared container only if its directory, its git top level and its git common directory are all inside those mounts; otherwise git inside the container would see a broken or partial repository. If not, the mode is unavailable for that workspace, with a message naming the folder to add. One such workspace never blocks the others. Changing the folders is a mount change: pending until the container is unused. Untrusted workspaces always use `own`.

**Identifying a target and validating access are separate.** Resolving a workspace's target (id, mode, container and volume names) never validates folders or builds a layout, so it cannot fail because the shared folders were replaced, deleted or left empty. Access is validated only when something is about to be created or run in the container: opening an agent, creating a terminal, running a command or script, `ensure`, preparing a terminal or switch, turning the container on, or switching to `shared`. Those launches fail closed with the access error and never fall back to the host. Turning off, switching to `own`, archiving, deferred removal, retirement and status only identify the target; they never build a spec or layout, so leaving and stopping a shared workspace still works after its folder is gone, including stopping the archived workspace's tagged processes (turning off never kills running work: the container waits for it) and removing the shared container and volume after the last member leaves. Status reports the workspace's real mode, target and container name, with the access reason as an error instead of falling back to `own`.

**The image of the shared container** comes from the shared override or the default image. `.paseo/container.json` is ignored for it: one project must not choose the image of the others.

**Applying changes**
- Memory and CPUs: `docker update` on the running container, no recreation, nothing restarted. Docker does not refuse memory below current use, so before lowering memory on a running container the plugin reads its present memory use and keeps a 10% margin below the new limit. If use is above that margin or cannot be read, the old memory limit stays, CPUs and the process limit still apply at once, and the memory change stays pending with the reason shown ("uses 1.4 GB, the new limit is 1 GB: stop some work or restart the container") until it fits. If Docker refuses an update, the old limits stay and the refusal is shown as a pending change. The process limit is applied the same way if Docker supports it.
- A change that cannot be applied never stops a container that works. When our labelled container exists, a refused image, a failed pull or build, a refused limit, a `docker run` or setup that fails for any reason, an invalid `.paseo/container.json` or a missing Dockerfile keeps that container with its old configuration (starting it if it was stopped), returns the reason as a pending change shown in the popover, and writes no failure file. Fail closed only when there is no usable container of ours, or keeping the old one would be unsafe: the target or its folders are no longer valid, or the label check fails. The launch scripts follow the same rule: they look at the container first and use a running one even when a failure file exists (one slow `docker inspect` can write it). The file counts when the container is not running, or has the line `unsafe: yes`, which the plugin writes for the two unsafe cases; a container whose setup is unfinished (`.setup` marker) is never used.
- Replacing a container: the old one is renamed to `<name>-previous` and removed only when the new one is set up. If creating it fails or is cancelled, the old one gets its name back and the reason is shown as pending; the same refused change is not tried again for a minute. A plugin crash halfway is repaired by the next launch or by the startup cleanup, and removing a workspace's container removes a `-previous` one too.
- Image, Dockerfile, mounts or mode: need another container. While the current one is in use the change is stored as pending and applied when nothing uses it. A pending image rebuild recreates the container but keeps its home volume, and idle agents do not hold it back; Codex agents are reopened after any recreation because their published URL changes. The UI says what is waiting and for whom.
- A Codex agent in a turn also counts as using the container, although its exec-server counts as an idle process: replacing it would change the port in the middle of the turn. The plugin asks only when an exec-server is running there, looks at the agents of every workspace of the target, and counts a turn from `agent.turn.before`, because Paseo may not list the agent as running yet. If the agents cannot be read, the container is kept. A turn that starts after the replacement has begun still loses its connection: a hook cannot hold a turn back.
- Limits are not part of the fingerprint that decides whether a container must be recreated.

**Lifetime.** The shared container is never deleted automatically, whatever `turnOffBehavior` says: archiving or switching off one workspace leaves it alone for the other members, and leaves their processes alone. When no active workspace uses it any more it is stopped and its files and home folder are kept; only Delete in the settings page removes it, and Delete also works when no active workspace uses it. Switching off or archiving a member kills only the processes tagged for that workspace in the shared container (`paseo-cw-<kind>-<workspaceId>-`), never another member's processes. Archiving a workspace always deletes its own container and home volume, even when the workspace now uses Shared, its switch is off, or its container is stopped. Recovery after a restart compares every managed container with what active enabled workspaces resolve to now, always stops (never deletes) stale own containers of active workspaces — `turnOffBehavior` applies only at the moment of turning off or changing mode — stops the shared container when no active workspace uses it and keeps it, and keeps terminal-only containers until archive. Kept containers of active switched-off workspaces are not leftovers.

**Memory budget.** The UI shows Docker's total memory and the sum of the limits of running plugin containers, and warns when the sum is higher. It is a warning, not a block.

**Configuration UI.** Everything can be configured from the UI without editing files or presetting values. Settings > Plugins > Container Workspaces edits and saves every default (image, memory, CPUs, process limit, Docker path, default mode, enable by default) and every shared-container setting (folders, image, memory, CPUs, process limit); shared overrides can be cleared, and validation errors appear next to each field with visible saved or failed feedback. Shared folders start empty and are edited one row at a time (add/remove, `~` accepted). The folder field offers one-press suggestions computed from the parent folders of projects Paseo already knows, with how many projects each covers, and never adds a suggestion automatically. When Shared is unavailable for a workspace, the header popover shows the reason and a button that opens this plugin's settings screen; New workspace does not offer Shared while no shared folders are set. All controls work on a phone-width (`layout.compact`) layout.

## Managing containers

Settings > Plugins > Container Workspaces has a **Containers** section listing everything the plugin created for this Paseo home. It never lists, reads or changes anything else on the Docker host.

**Ownership.** Only resources with our label *and* this Paseo home's label. The client sends a target id, never a Docker name; the server resolves it again and checks the labels (`assertOurLabels`) immediately before acting.

**Each entry shows**
- Title: workspace and project name, or "Shared container" with the workspaces that use it.
- State: running, stopped, or changes pending. A kept container whose active own workspace is switched off reads `Stopped · workspace is off` (or `Running · workspace is off` while it waits for work to end) and keeps Delete available. The shared container with no active workspace reads `No active workspace` and keeps Delete available.
- Memory and CPU in use against the limit (`docker stats --no-stream`, one call for all our containers), and disk used by the writable layer and the home volume. Disk is slow to compute: load it separately, on opening the page and on manual refresh only.
- What is using it: agents, terminals, scripts and other processes.

Above the list: the sum of the running limits against Docker's total memory. Leftovers are own containers and home volumes whose workspace is archived or gone; they are in their own group. A kept container of an active switched-off workspace and the shared container (even with no active workspace) are not leftovers.

**Actions**

| Action | Effect |
|---|---|
| Stop | `docker stop`. Keeps the container, its home and the workspace switch. The next command, terminal or agent starts it again. |
| Restart | Stop, then start, under one lock. |
| Delete | Turns the container option off for every active workspace that resolves to it, moves their idle agents to the host, then removes container and home volume. Works for the shared container even when no active workspace uses it, and is the only action that deletes the shared container. Project files are untouched. |
| Clean up | Removes leftovers only, each one checked again right before removal. |

**Rules**
- Every action takes the target's lock, so it cannot race a deferred removal or a pending change, and waits for a launch in progress. Launches themselves never take the lock: a lock holder reopens Codex agents, and opening one waits for its launch.
- A lock holder never waits for a download or build: the preparation carries on without the lock and the rest of the work follows when it ends, so Turn off is never queued behind it. Actions in the settings page wait for a launch in progress before taking the lock.
- Actions are two-step. The first call returns what would be interrupted and for whom, plus a token for that exact state. The second call sends the token. If the impact has grown since, nothing happens and the new impact is shown. An idle target still needs confirmation for Delete and Clean up, not for Stop and Restart.
- If usage cannot be read, say so and treat the target as in use. Never report it as idle.
- Stop must stay stopped: a pending change, a status read, an open settings page or a retry never starts a stopped container. Pending changes wait and are applied on its next real start.
- Delete is fail closed. If the switch of any workspace cannot be turned off, nothing is removed and the error names the workspace. Agents still running are interrupted only after confirmation, and end on the host side, never pointing at a removed container.
- A Codex agent keeps a connection URL whose port changes on every start. After Stop, Restart or Delete it must not be left with a dead URL: reopen it after Restart and Delete. For Stop, close its idle runtime so that its next message reopens it. If Paseo offers no way to do that, refuse Stop while a Codex agent is open and say why.
- Leftovers never include a target when the workspace list could not be read completely.

**Refresh.** Poll every 5 seconds only while the page is mounted and visible, one request at a time. No polling on the server. The Containers section loads on mount, has a manual Refresh button, and loads disk use separately on mount and on manual refresh only.

**Implementation decisions.**
- The overview lists resources grouped by target id. Own targets with an active workspace are in the main list; own targets whose workspace is archived or gone are in Leftovers. The shared target is always in the main list, even with no active workspace. Each leftover row has its own Clean up action. Clean up is only for leftovers; Delete is for every main-list target (including the shared container with no active workspace).
- Memory and CPU come from one `docker stats --no-stream` call for all managed containers; stopped containers show zero use with their stored limits. Disk use is separate: writable layer from `docker ps --size` for our labelled containers, and home folder size by running a short-lived, read-only `du` helper with `--pull never` against the target image (or the default image), so the host is not scanned.
- Stop, Restart and Delete wait on the target lock and also wait for any in-flight `ensure` on that target, including one whose terminal preparation already returned "preparing".
- Delete verifies every member workspace can be refreshed and disables idle agents through the normal `setEnabled(false)` path first. Running agents are interrupted only after confirmation by reloading them to the host before removal; a failed switch or agent move aborts without removing the container or home folder. When a switch cannot be turned off, earlier switch changes are rolled back; when a later step fails, the switches stay off, the container stops once nothing uses it, and Delete can be pressed again.
- Paseo's plugin API has no way to close an idle Codex runtime. Therefore Stop is refused while any Codex agent is open, with a message saying why; the row disables Stop and shows the reason. Restart reloads open Codex agents after starting the container so they get the new port. Delete reloads every open agent to the host before removing the container.

## Choosing the image

Goal: pick a Java (or Python, Go...) image from a list while creating a workspace, or later from the Container button, without knowing image names.

### Image PATH (bug to fix first)

`CONTAINER_PATH` replaces the PATH of the image, so `java`, `go`, `cargo`, `ruby` and Python tools are not found: their images keep them in folders such as `/opt/java/openjdk/bin`. Checked on the real images.

- After `ensureImage`, read `Config.Env` with `docker image inspect` and pass the image's own PATH followed by `/var/tmp/.local/bin`. Fall back to `CONTAINER_PATH` when the image has no PATH. Pass it at `docker run`, so every `docker exec` inherits it.
- PATH depends on the image, so keep it out of the fingerprint computed before the image is available; but containers created with the old fixed PATH must be recreated once. Bump a constant version in the fingerprint. Recreation follows the existing "pending changes" rules: never while the container is in use.
- Login shells re-read `/etc/profile`, which resets PATH on Debian. Terminals, scripts and agent commands must all keep the image PATH. Same for the Codex exec server. Terminal rc files source the path file before the user's `.bashrc`/`.zshrc`, so user PATH additions survive. Profile files (`~/.bash_profile`, `~/.profile`, `~/.zprofile`) are written only when absent, so lines later appended by installers survive recreation.
- Clear the image entrypoint (`--entrypoint`), since `maven` and `gradle` images have one that expects root or runs setup. Keep `--init` and `sleep infinity`.
- After creation, add the host user to `/etc/passwd` when its UID is missing, so `whoami`, the prompt and tools that read the user's home work. Best effort: a failure does not block the container.

### Catalog

`shared/images.ts`, plain data: `{ id, label, image, detect }`. Tags below exist and publish arm64.

| Label | Image |
|---|---|
| Node 24 | `mcr.microsoft.com/devcontainers/javascript-node:24` |
| Java 25, 21, 17 + Maven | `maven:3-eclipse-temurin-<version>` |
| Java 25, 21 + Gradle | `gradle:9-jdk<version>` |
| Java 17 + Gradle | `gradle:8-jdk17` |
| Python 3.14 | `mcr.microsoft.com/devcontainers/python:3.14` |
| Go 1.27 | `mcr.microsoft.com/devcontainers/go:1.27` |
| Rust | `mcr.microsoft.com/devcontainers/rust:1` |
| .NET 10 | `mcr.microsoft.com/devcontainers/dotnet:10.0` |
| PHP 8.5 | `mcr.microsoft.com/devcontainers/php:8.5` |
| Ruby 4.0 | `mcr.microsoft.com/devcontainers/ruby:4.0` |
| C++ | `mcr.microsoft.com/devcontainers/cpp:trixie` |
| Debian, no language | `mcr.microsoft.com/devcontainers/base:trixie` |

`mcr.microsoft.com/devcontainers/java` is left out: it has neither Maven nor Gradle.

### Detection

By file name in the project root only, never by content: `pom.xml` or `mvnw` → Java 21 + Maven; `build.gradle`, `build.gradle.kts`, `settings.gradle`, `settings.gradle.kts` or `gradlew` → Java 21 + Gradle; `go.mod` → Go; `Cargo.toml` → Rust; `*.sln`, `*.slnx`, `*.csproj` → .NET; `composer.json` → PHP; `Gemfile` → Ruby; `pyproject.toml`, `requirements.txt`, `setup.py` → Python; `CMakeLists.txt` → C++; `package.json` → Node, last, because many projects have one only for tooling. First match wins. A match is a **suggestion**: it is shown first in the list with the file that caused it, and never applied without the user.

### Remembered per project

- Remembered images live in a JSON file in the plugin data folder (`project-images.json`, beside `failures`), not in plugin settings. Changes are written atomically (temp file + rename) through one server-side queue. A missing file means no remembered images. An unreadable or invalid file is logged and treated as empty without being overwritten; the next user change moves it to `.bak` before writing the new file.
- Picking an image for an own container remembers it for that project; choosing "Default" forgets it. `workspace.create.after` writes this (and the explicit-default marker) so the New workspace screen remembers only after the workspace exists. The set RPC writes the store and returns the new list; the popover and the settings page call it directly.
- It is applied **only when a workspace is created**, by copying it into the workspace's own image override. Changing it never changes existing workspaces. `workspace.create.before` covers creations from the CLI too (not those of an agent's `create_workspace` tool, for which 0.22.5 does not run the hook), when the container is on, the mode is own, no image was chosen, the explicit-default marker is absent and the repository has no `.paseo/container.json`. When the request has no project ID, the project is found from the folder or its repository root.
- The settings page lists remembered images by project name, each with Remove; Remove acts immediately and is not part of the saved settings draft.

Order for an own container: workspace choice → repository file → default. The remembered image becomes a workspace choice at creation.

### Interface

- **New workspace:** an "Image" `Combobox` after Container, shown only for "Own container". With no choice it reads what will really be used and why, for example `Node 24 (default)`, `Java 21 + Maven (last used)`, `From repository`. When nothing was chosen and detection disagrees with it, append the suggestion: `Node 24 · Java found`.
- **List:** suggestion first, then Default, then the catalog. Typing filters it by word starts in the label; every word must match the start of a word, and if no label matches it falls back to a substring of the image name. Text that is a valid image reference and not a catalog entry adds `Use "<text>"` last.
- **Container popover → Settings:** the same list replaces the free text field for own containers. The shared container keeps one image for all projects; its field in the settings page and the default Image field get the same list. Plain React Native, usable at 390 px.
- The popover shows the current image and where it comes from, and the detected suggestion, without opening Settings. A change that is waiting says what will change and that closing the container terminals applies it.
- A terminal opened after a change made outside the popover, such as a new default image, can still start in the old container; the change is applied when that terminal closes.
- Show catalog labels wherever an image is shown, with the full name as secondary text.
- An untrusted workspace may use a workspace choice made by the user, never the repository file.

### First download

These images are 1 to 2.5 GB and hooks have 30 seconds. Selecting an image that is not on the machine must work: the popover, terminal and launch scripts show `Downloading image...` or `Downloading image: N of M layers` (layer counts come from `docker pull` output; if they cannot be read, the text is shown without numbers), `Building image...` while a Dockerfile builds and `Starting container...` while a container starts or is created. The download continues in the background, the progress file uses `progress: <message>` so launch scripts wait and print updates, and nothing times out with a raw error (pulls and builds are also exempt from the Docker call timeout, so a long build is not cut off at 90 seconds). Check each path: New workspace with a first prompt (Claude, Codex, OpenCode), turning on, applying a change, the container terminal. Turning on is a server-owned pending turn-on: it keeps the switch off until the container is ready, continues even if the popover closes, and can be cancelled while off (cancelling aborts the pull or build when no other workspace needs it, leaves the switch off and removes anything half-made). If the workspace is already on, the main button stays `Turn off container` during preparation; pressing it aborts the preparation. For Codex, which needs a running container to open, fail with a clear message to retry when the download ends, unless waiting is possible. A wrong image name shows Docker's reason in plain words. A failed build of a repository Dockerfile reports the last lines of the build output instead of the image download message.

## Asking before downloads

The Paseo plugin store requires explicit confirmation before a plugin downloads or installs software. Declining must leave nothing downloaded. Three things download or build:

1. pulling a Docker image that is not on the machine;
2. building a repository Dockerfile (it runs repository code and may pull base images);
3. the Linux Codex package from npm.

### Rule

The checks sit at the only two places that download, `ensureImage` and `ensureCodexBinary`, not in the callers. Without an approval they throw a typed `DownloadNotApprovedError` and make no network request: no `docker pull`, no `docker build`, no npm metadata request. An image already on the machine, or a Codex package already extracted, needs no approval.

A container that would be recreated is not stopped or removed before its new image is available. This covers missing approval and also a failed pull or build: the old container stays, the change stays pending, and the error is shown. It is not retried in a loop without approval.

### Approvals

`plugin-data/container-workspaces/downloads.json`, same store rules as `project-images.json` (one queue, atomic writes, broken file treated as no approvals and moved to `.bak` on the next change).

- Images: one approval per image reference. For a Dockerfile: per built image tag, so a changed Dockerfile asks again.
- Codex: one approval for the Linux package matching the host Codex version, including later versions. The confirmation text says so.
- Only an RPC called by a user's press writes an approval. Hooks, agents, repository files, workspace metadata, settings values and the "Enable by default" switch never do. Choosing an image in a list is not an approval by itself.

### Interface

- **Container popover:** when the effective image is missing and not approved, show what will be downloaded, from where (registry host, Docker Hub when the reference has none) and that it can take a few GB. The main button becomes `Download and turn on`; when the container is already on, `Download image`. For a Dockerfile: `Build and turn on` / `Build image`, saying that it runs the repository's Dockerfile. Pressing it approves and starts. While the settings draft picks another image or container than the saved one, the main button is `Save settings` instead, so the download on offer is always for what is selected. `Turn off container` stays available. This also applies to the shared container.
- **New workspace:** when Container is on and the image is missing and not approved, show an `Allow download` control after Image; the image list already shows the full reference. Pressing it approves only; nothing downloads until the workspace is created. If the user creates the workspace without it, the workspace is created and its launches fail closed with the message below.
- **Codex:** a "Codex" section in the settings page with `Enable Codex in containers`. The text says: it downloads OpenAI's Linux version of Codex from npm (`@openai/codex`), the same version as on this computer, and again whenever that version changes; it only runs commands in the container; model and login stay on the host. States: not enabled, enabled, downloading, failed with reason. `Disable` removes the approval and says that downloaded files stay until removed; it does not touch running containers. The Container popover shows the same request when the workspace has a Codex agent and Codex is not enabled.
- **Messages when a launch is refused,** in the terminal, scripts, and agent errors: `Image "<image>" is not on this machine. Open the Container button in this workspace and press Download image.` and `Codex in containers is not enabled. Open Settings > Plugins > Container Workspaces and press Enable Codex.` A refused launch never falls back to the host. A terminal that cannot start stays open until Enter is pressed, because Paseo closes it when its process ends. An existing container with an older image keeps working until the new image is approved.
- After an approval from the popover, a waiting download starts without another action.

### Upgrade

Containers that already exist keep working: their image is on the machine. A Codex package that is already extracted keeps working for that version; a new version asks.
