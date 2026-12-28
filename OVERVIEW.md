Container Workspaces runs the commands of a workspace in a Linux Docker container, while the agent stays on your computer with its own login and settings. A heavy test suite or build then has a memory and CPU limit, and projects can use tools you have not installed, such as Java or Go.

You turn it on per workspace, on the New workspace screen or with the Container button of an existing workspace. Workspaces where it is off are not affected.

A setting can start new workspaces with the container on. It applies to the New workspace screen. Agents are told that they can give a workspace they create a container, and about this setting, and they decide. Workspaces from the command line or a schedule, or made by Paseo itself for a new agent, start without a container unless asked.

## What runs in the container

- Shell commands of Claude Code, OpenCode and Codex agents
- Terminals that agents open, and the scripts, setup and teardown commands from `paseo.json`
- Terminals you open with **Container terminal** in the new tab menu. It shows an error while the container is off

The usual **Terminal** entry and terminal profiles open on your computer, outside the container and its limits.

Project files have the same paths in the container and on your computer. The agent process, its model traffic, its own file tools, hooks and MCP servers stay on your computer. Other agent providers are refused in a container workspace.

If the container cannot start, commands stop with an error instead of running on your computer. This holds while the plugin is running. If the plugin is disabled, fails to load or crashes, Paseo has no hook to call and new commands run on your computer. To prevent that, mark the plugin as Required in Settings > Plugins; the daemon then stops if the plugin fails. Paseo also runs `servicePorts.portScript` on your computer, not in the container.

## Setup

- macOS with Docker Desktop, or another Docker engine that the `docker` command can reach. Linux hosts have not been tested. Windows is not supported.
- Paseo 0.22.3 or newer.
- For Codex, the `codex` command on your computer, and Codex enabled in the plugin settings.

## Images and limits

Pick an image from a list with Node, Java with Maven or Gradle, Python, Go, Rust, .NET, PHP, Ruby, C++ and Debian, or enter another image name. The image needs `bash` and `setsid`; an image without them is refused. The plugin suggests one from file names in the project, such as `pom.xml`, and never applies it without you. It remembers your choice for new workspaces of the same project. A repository can also name an image or a Dockerfile in `.paseo/container.json`.

Each workspace has its own container, or uses one container shared by all projects in the folders you choose. Memory, CPU and process limits can be set for all containers or for one workspace. The settings page lists the plugin's containers and can stop, restart or delete them.

Turning a workspace's container off stops its container and keeps its files and home folder by default. In Settings > Plugins > Container Workspaces you can instead have it delete the container and its home folder when it is turned off. Turning it on again starts the kept container. A turn-on continues in the background if you close the popover, and you can cancel it while it is preparing. Archiving a workspace always deletes that workspace's own container and home folder, once teardown has had time to finish. If you undo the archive before then, both are kept. The shared container is never deleted automatically: when no active workspace uses it any more, it is stopped and kept, and only Delete in the settings page removes it.

## Removing the plugin

Removing the plugin does not delete what it created. First open Settings > Plugins > Container Workspaces and delete every container, which also removes its home folder, and clean up any leftovers. Then remove the plugin and delete its data folder, `plugin-data/container-workspaces` in the Paseo home folder (usually `~/.paseo`), which holds its choices and the downloaded Codex packages. Downloaded or built Docker images and the `paseo-container-workspaces` network stay in Docker until you remove them there.

## Downloads

Nothing is downloaded until you confirm it.

- **Docker images** come from the registry in the image name, such as Docker Hub or Microsoft's registry. Many take between 1 and 3 GB. A repository Dockerfile is built only after you confirm, because the build runs its instructions.
- **Codex for Linux** is optional. The Codex program for macOS cannot run in a Linux container, so enabling Codex downloads OpenAI's `@openai/codex` package for Linux from npm, in the same version as yours, and checks its integrity. It downloads again when your Codex version changes. A container switches to the new version once no agent is connected to the old one. It only runs commands in the container.

## Data and access

The plugin does not collect data or send it anywhere. It runs the `docker` command, stores its settings and choices in the Paseo home folder, and labels the containers and volumes it creates. Agents send prompts and command output to their providers as usual.

The whole workspace folder, or the whole git repository that contains it, is visible and writable in the container. If the workspace is in your home folder (or in a folder inside a git repository rooted at your home folder), everything in it is visible and writable in the container too, SSH keys included. No credentials, SSH agent or Docker socket are passed into the container, so pushing is done from your computer. Choose a workspace folder that holds only what the agent may access.

## Limitations

- This is not a security boundary. The agent still runs with your user permissions, and the container can change the project's files.
- Ports of services started in the container are not forwarded, and `devcontainer.json` is not read.
- Dependencies such as `node_modules` are built for one system and may need reinstalling after switching.
- The Codex connection listens on `127.0.0.1` without a password. Other programs on your computer can reach it.
