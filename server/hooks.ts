import { realpath } from "node:fs/promises";
import { basename, resolve as resolvePath } from "node:path";
import type { PluginLaunchWrap, PluginServerContext } from "@getpaseo/plugin/server";
import {
  CONTAINER_METADATA_KEY,
  ENABLED_METADATA_KEY,
  UNTRUSTED_METADATA_KEY,
  EXPLICIT_DEFAULT_IMAGE_METADATA_KEY,
  parseContainerOverrides,
  parseWorkspaceContainerConfig,
} from "../shared/settings";
import { collectEnvNames } from "../shared/control";
import {
  failureFilePath,
  repositoryHasContainerFile,
  repositoryRootFor,
  type ContainerWorkspace,
} from "./container";
import {
  WorkspaceControl,
  isInGitWorktree,
  terminalMarkerFromRequest,
  type ControlDeps,
  type ControlManager,
  type ControlPaseo,
} from "./control";

export { collectEnvNames };

export const SYSTEM_PROMPT_NOTE =
  "Commands run in a Linux container that sees only the workspace. Host credentials and tools like gh are not available, so pushing and gh are left to the user. Write scripts inside the workspace, not in a temporary folder.";

// Agents can create workspaces with Paseo's tool, and the metadata turns the container on.
const CONTAINER_FACTS = `Commands there run in Linux, without host credentials or tools like gh. No image is needed; the default is used.`;
export const CREATE_WORKSPACE_NOTE = `When creating a workspace with Paseo tools, you may give it a container with metadata {"${ENABLED_METADATA_KEY}": true}, worth it for heavy tests or builds. ${CONTAINER_FACTS}`;
/** For the "Enable by default" setting. */
export const CREATE_WORKSPACE_DEFAULT_NOTE = `When creating a workspace with Paseo tools, turn on its container unless there is a reason not to: metadata {"${ENABLED_METADATA_KEY}": true}. It matters most for heavy tests or builds. ${CONTAINER_FACTS}`;

export const SUPPORTED_HARNESSES = ["claude", "opencode", "codex"] as const;
export type Harness = (typeof SUPPORTED_HARNESSES)[number];

export const AGENT_SHELL_ENV_NAMES = [
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_WORKSPACE_ID",
  "CLAUDECODE",
] as const;

export type HookPaseo = ControlPaseo;
export type ContainerOperations = ControlManager;

export interface HooksDeps extends ControlDeps {
  control?: WorkspaceControl;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function terminalDirectoryTitle(cwd: string): string {
  const title = (basename(cwd) || cwd || "Container").replace(/[\x00-\x1f\x7f]/g, " ").trim();
  return title || "Container";
}

export function resolveHarness(
  provider: string,
  providers: Record<string, unknown> | undefined,
): Harness {
  const seen = new Set<string>();
  let current = provider;
  while (true) {
    if (seen.has(current)) {
      throw new Error(`Provider "${provider}" has a circular extends chain.`);
    }
    seen.add(current);
    if ((SUPPORTED_HARNESSES as readonly string[]).includes(current)) {
      return current as Harness;
    }
    const entry = providers?.[current];
    const extendsValue =
      typeof entry === "object" && entry !== null
        ? (entry as Record<string, unknown>).extends
        : undefined;
    if (typeof extendsValue === "string" && extendsValue.trim()) {
      current = extendsValue.trim();
      continue;
    }
    throw new Error(
      `Container Workspaces does not support provider "${provider}" (${current}). Supported harnesses are Claude Code, OpenCode and Codex.`,
    );
  }
}

export function providersFromConfig(config: unknown): Record<string, unknown> | undefined {
  if (typeof config !== "object" || config === null) return undefined;
  const record = config as Record<string, unknown>;
  const direct = record.providers;
  if (typeof direct === "object" && direct !== null && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  const agents = record.agents;
  if (typeof agents === "object" && agents !== null && !Array.isArray(agents)) {
    const nested = (agents as Record<string, unknown>).providers;
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>;
    }
  }
  return undefined;
}

function mergeOpenCodeConfig(existing: string | undefined, shell: string): string {
  if (!existing || existing.trim() === "") {
    return JSON.stringify({ shell });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch (error) {
    throw new Error(
      `OPENCODE_CONFIG_CONTENT is not valid JSON; cannot set the container shell: ${errorMessage(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("OPENCODE_CONFIG_CONTENT must be a JSON object to set the container shell.");
  }
  return JSON.stringify({ ...(parsed as Record<string, unknown>), shell });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function registerHooks(server: PluginServerContext, deps: HooksDeps): () => void {
  const log = deps.log ?? ((message: string) => console.error(message));
  const control = deps.control ?? new WorkspaceControl(deps);
  const ownsControl = !deps.control;

  async function realPathOrSelf(path: string): Promise<string> {
    try {
      return await realpath(path);
    } catch {
      return path;
    }
  }

  /** The launch's instructions with our notes; unchanged when there is nothing to add. */
  async function promptWithNotes(
    request: {
      background?: boolean;
      capabilities?: { appendSystemPrompt?: boolean };
      appendSystemPrompt?: string[];
    },
    notes: string[],
  ): Promise<string[] | undefined> {
    if (!request.capabilities?.appendSystemPrompt) return request.appendSystemPrompt;
    if (!request.background) {
      try {
        const { enabledByDefault } = await deps.getSettings();
        notes.push(enabledByDefault ? CREATE_WORKSPACE_DEFAULT_NOTE : CREATE_WORKSPACE_NOTE);
      } catch (error) {
        log(`Could not read settings to tell the agent about containers: ${errorMessage(error)}`);
      }
    }
    if (notes.length === 0) return request.appendSystemPrompt;
    return [...(request.appendSystemPrompt ?? []), ...notes];
  }

  const removeHooks = [
    server.addHook("workspace.create.before", async ({ request }, context) => {
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberPaseo(paseo);
      const requestRecord = request as unknown as Record<string, unknown>;
      const metadata =
        typeof requestRecord.metadata === "object" &&
        requestRecord.metadata !== null &&
        !Array.isArray(requestRecord.metadata)
          ? (requestRecord.metadata as Record<string, unknown>)
          : {};
      if (!isContainerEnabledWorkspace(metadata)) return undefined;
      let settings;
      try {
        settings = await deps.getSettings();
      } catch (error) {
        log(
          `Could not read settings to apply a remembered image: ${errorMessage(error)}`,
        );
        return undefined;
      }
      const config = parseWorkspaceContainerConfig(metadata);
      if (config.image) return undefined;
      if ((config.mode ?? settings.defaultMode ?? "own") !== "own") return undefined;
      const source =
        typeof requestRecord.source === "object" && requestRecord.source !== null
          ? (requestRecord.source as Record<string, unknown>)
          : {};
      if (metadata[EXPLICIT_DEFAULT_IMAGE_METADATA_KEY] === true) return undefined;
      const rememberedImages = (await deps.projectImages?.list()) ?? {};
      if (Object.keys(rememberedImages).length === 0) return undefined;
      const text = (value: unknown) =>
        typeof value === "string" && value.trim() ? value.trim() : null;
      let path = text(source.path) ?? text(source.cwd);
      let projectId = text(source.projectId);
      if (!path || !projectId) {
        // The CLI, agents and some app flows send only a folder, so find its project.
        try {
          const projects = (await paseo.projects?.list())?.projects ?? [];
          const folders = path ? [resolvePath(path), await repositoryRootFor(path)] : [];
          const match = projects.find((project) => {
            const id = project.projectId ?? project.id;
            if (projectId) return id === projectId;
            return (
              typeof project.projectRootPath === "string" &&
              folders.includes(project.projectRootPath)
            );
          });
          projectId ??= text(match?.projectId) ?? text(match?.id);
          path ??= text(match?.projectRootPath);
        } catch (error) {
          log(`Could not find the project to apply a remembered image: ${errorMessage(error)}`);
        }
      }
      const remembered = projectId ? rememberedImages[projectId] : undefined;
      if (!remembered) return undefined;
      if (!path) return undefined;
      try {
        if (await repositoryHasContainerFile(path)) return undefined;
      } catch (error) {
        log(
          `Could not check for a repository container file to apply a remembered image: ${errorMessage(error)}`,
        );
        return undefined;
      }
      const rawContainer = metadata[CONTAINER_METADATA_KEY];
      const container =
        typeof rawContainer === "object" &&
        rawContainer !== null &&
        !Array.isArray(rawContainer)
          ? { ...(rawContainer as Record<string, unknown>) }
          : {};
      container.image = remembered;
      return {
        ...request,
        metadata: { ...metadata, [CONTAINER_METADATA_KEY]: container } as typeof request.metadata,
      };
    }),

    server.addHook("workspace.create.after", async ({ workspace }, context) => {
      if (!isContainerEnabledWorkspace(workspace.metadata)) return;
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      let effectiveMetadata = workspace.metadata ?? {};
      const config = parseWorkspaceContainerConfig(workspace.metadata);
      if (!config.mode || (workspace.untrusted && config.mode !== "own")) {
        let mode = "own";
        try {
          const settings = await deps.getSettings();
          mode = workspace.untrusted ? "own" : settings.defaultMode ?? "own";
        } catch {
          mode = "own";
        }
        const value = { ...parseContainerOverrides(config), mode };
        try {
          await paseo.workspaces.ref(workspace.id).setMetadata({
            [CONTAINER_METADATA_KEY]: value,
          });
          effectiveMetadata = { ...effectiveMetadata, [CONTAINER_METADATA_KEY]: value };
        } catch (error) {
          log(
            `Could not record container mode for workspace ${workspace.id}: ${errorMessage(error)}`,
          );
        }
      }
      if (workspace.projectId && deps.projectImages) {
        const configuration = parseWorkspaceContainerConfig(effectiveMetadata);
        let mode = configuration.mode;
        if (!mode) {
          try {
            mode = (await deps.getSettings()).defaultMode;
          } catch {
            mode = "own";
          }
        }
        if (mode === "own") {
          let imageToRemember: string | null | undefined;
          if (effectiveMetadata[EXPLICIT_DEFAULT_IMAGE_METADATA_KEY] === true) {
            imageToRemember = null;
          } else if (configuration.image) {
            imageToRemember = configuration.image;
          }
          if (imageToRemember !== undefined) {
            try {
              await deps.projectImages.set(workspace.projectId, imageToRemember);
            } catch (error) {
              log(
                `Could not update the remembered image for project ${workspace.projectId}: ${errorMessage(error)}`,
              );
            }
          }
        }
      }
      control.remember(workspace.id, workspace.cwd, workspace.untrusted, true, effectiveMetadata);
      if (
        workspace.untrusted &&
        workspace.metadata?.[UNTRUSTED_METADATA_KEY] !== true
      ) {
        void paseo.workspaces
          .ref(workspace.id)
          .setMetadata({ [UNTRUSTED_METADATA_KEY]: true })
          .catch((error) => {
            log(
              `Could not record untrusted state for workspace ${workspace.id}: ${errorMessage(error)}`,
            );
          });
      }
      control.startEnsure(
        {
          id: workspace.id,
          cwd: workspace.cwd,
          untrusted: workspace.untrusted,
          metadata: effectiveMetadata,
        },
        undefined,
        paseo,
      );
    }),

    server.addHook("workspace.archive.after", async ({ workspace }, context) => {
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      const prepared = await control.archiveWorkspace(paseo, workspace);
      if (!prepared.needsRemoval) return;
      const finished = control.finishArchive(paseo, prepared.workspace).catch((error) => {
        log(
          `Container Workspaces could not finish archiving ${workspace.id}: ${errorMessage(error)}`,
        );
      });
      // A teardown can outlast the hook, so in a worktree this carries on by itself.
      if (!(await isInGitWorktree(workspace.cwd))) await finished;
    }),

    server.addHook("agent.open.before", async ({ request }, context) => {
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      void control.maybeCleanupOrphans(paseo);
      if (request.purpose === "history") return undefined;
      const access = await control.resolveWorkspaceAccess(
        paseo,
        request.workspaceId,
        request.cwd,
      );
      if (!access.enabled) {
        if (
          request.workspaceId &&
          access.metadataKnown &&
          access.metadata &&
          Object.prototype.hasOwnProperty.call(access.metadata, ENABLED_METADATA_KEY)
        ) {
          control.markAgentSide(paseo, request.agentId, "host", { targetId: null });
        }
        const hostPrompt = await promptWithNotes(request, []);
        return hostPrompt === request.appendSystemPrompt
          ? undefined
          : { ...request, appendSystemPrompt: hostPrompt };
      }
      const workspaceId = access.workspaceId!;
      const workspace = access.workspace!;
      const settings = await deps.getSettings();
      const docker = deps.getDocker(settings);
      const target = await control.resolveTarget(paseo, workspace, settings);
      await control.assertTargetAccess(target, workspace);
      const ensurePromise = control.ensureWithLog(
        workspace,
        { settings, docker },
        paseo,
        { triggerAgentId: request.agentId },
      );
      const ensureResult: { value: { startedAt?: string | null } | null } = { value: null };
      void ensurePromise.then(
        (result) => {
          ensureResult.value = result;
        },
        () => {},
      );

      let providers: Record<string, unknown> | undefined;
      try {
        const configReply = await paseo.config.get();
        providers = providersFromConfig(configReply.config);
      } catch (error) {
        throw new Error(
          `Could not read provider configuration to resolve "${request.provider}": ${errorMessage(error)}`,
        );
      }
      const harness = resolveHarness(request.provider, providers);
      if (harness === "codex") {
        if (!deps.codex) {
          throw new Error("Container Workspaces Codex support is not configured.");
        }
        const codex = await withTimeout(
          deps.codex.prepare({
            workspace,
            containerName: target.containerName,
            docker,
            settings,
            providers,
            ensureContainer: async () => {
              const deadline = Date.now() + 10000;
              let settled: { done: boolean; ok?: boolean; error?: unknown } = { done: false };
              void ensurePromise.then(
                () => {
                  settled = { done: true, ok: true };
                },
                (error) => {
                  settled = { done: true, ok: false, error };
                },
              );
              while (true) {
                if (settled.done) {
                  if (settled.ok) return;
                  throw settled.error;
                }
                if (deps.manager.isDownloadingContainer?.(target.containerName)) {
                  throw new Error(
                    "The image for this container is still downloading. Open the Codex agent again when the download ends.",
                  );
                }
                if (Date.now() >= deadline) {
                  if (deps.manager.isDownloadingContainer?.(target.containerName)) {
                    throw new Error(
                      "The image for this container is still downloading. Open the Codex agent again when the download ends.",
                    );
                  }
                  throw new Error(
                    `Container ${target.containerName} is still being prepared; try opening the Codex agent again in a moment.`,
                  );
                }
                await sleep(100);
              }
            },
          }),
          25000,
          "Codex setup is still in progress; try opening the agent again in a moment.",
        );
        control.markAgentSide(paseo, request.agentId, "container", {
          targetId: target.id,
          provider: harness,
          ...(ensureResult.value?.startedAt !== undefined
            ? { startedAt: ensureResult.value.startedAt }
            : {}),
        });
        const codexAppend = await promptWithNotes(request, [SYSTEM_PROMPT_NOTE]);
        return {
          ...request,
          env: { ...request.env, CODEX_EXEC_SERVER_URL: codex.url },
          ...(codexAppend !== undefined ? { appendSystemPrompt: codexAppend } : {}),
        };
      }

      const envNames = [...AGENT_SHELL_ENV_NAMES];
      const internalEnv = {
        PASEO_CW_DOCKER: docker.dockerPath,
        PASEO_CW_CONTAINER: target.containerName,
        PASEO_CW_WORKSPACE: workspaceId,
        PASEO_CW_HARNESS: harness,
        PASEO_CW_ENV_NAMES: envNames.join("\n"),
        PASEO_CW_FAILURE_FILE: failureFilePath(deps.failureDir, target.containerName),
      };
      let env: Record<string, string>;
      if (harness === "claude") {
        env = {
          ...request.env,
          ...internalEnv,
          CLAUDE_CODE_SHELL: deps.scripts.bash,
        };
      } else {
        env = {
          ...request.env,
          ...internalEnv,
          OPENCODE_CONFIG_CONTENT: mergeOpenCodeConfig(
            request.env.OPENCODE_CONFIG_CONTENT,
            deps.scripts.bash,
          ),
        };
      }
      control.markAgentSide(paseo, request.agentId, "container", {
        targetId: target.id,
        provider: harness,
      });

      const appendSystemPrompt = await promptWithNotes(request, [SYSTEM_PROMPT_NOTE]);
      return {
        ...request,
        env,
        ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
      };
    }),

    server.addHook("terminal.create.before", async ({ request }, context) => {
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      void control.maybeCleanupOrphans(paseo);
      if (terminalMarkerFromRequest(request) !== null) {
        const wrapped = await control.handleContainerTerminalRequest(paseo, {
          workspaceId: request.workspaceId,
          cwd: request.cwd,
          command: request.command,
          args: request.args,
          env: request.env,
        });
        return { ...request, env: wrapped.env, wrap: wrapped.wrap };
      }
      // The user's own terminals open on the host; "Container terminal" is the way in.
      // Terminals opened by agents and paseo.json scripts stay in the container.
      if (request.source === "client") return undefined;
      const access = await control.resolveWorkspaceAccess(
        paseo,
        request.workspaceId,
        request.cwd,
      );
      if (!access.enabled) return undefined;
      const workspaceId = access.workspaceId!;
      const workspace = access.workspace!;
      const settings = await deps.getSettings();
      const docker = deps.getDocker(settings);
      const target = await control.resolveTarget(paseo, workspace, settings);
      await control.assertTargetAccess(target, workspace);
      control.startEnsure(workspace, { settings, docker }, paseo);
      const cwd = await realPathOrSelf(request.cwd);
      const envNames = collectEnvNames(request.env);
      const wrap: PluginLaunchWrap = [
        deps.scripts.terminal,
        docker.dockerPath,
        target.containerName,
        workspaceId,
        cwd,
        String(envNames.length),
        ...envNames,
      ];
      return {
        ...request,
        env: {
          ...request.env,
          PASEO_CW_FAILURE_FILE: failureFilePath(deps.failureDir, target.containerName),
          PASEO_CW_TERMINAL_TITLE: terminalDirectoryTitle(cwd),
        },
        wrap,
      };
    }),

    server.addHook("command.run.before", async ({ request }, context) => {
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      if (request.purpose !== "teardown") void control.maybeCleanupOrphans(paseo);
      // The port script of a service runs on the host. The 0.22.3 types do not list it yet.
      if ((request.purpose as string) === "port") return undefined;
      const access = await control.resolveWorkspaceAccess(
        paseo,
        request.workspaceId,
        request.cwd,
        request.purpose,
      );
      if (!access.enabled) return undefined;
      if (request.purpose !== "setup" && request.purpose !== "teardown") {
        throw new Error(`Container Workspaces does not support command purpose "${request.purpose}".`);
      }
      const workspaceId = access.workspaceId!;
      const workspace = access.workspace!;
      const settings = await deps.getSettings();
      const docker = deps.getDocker(settings);
      const target = await control.resolveTarget(paseo, workspace, settings);
      await control.assertTargetAccess(target, workspace);
      control.startEnsure(workspace, { settings, docker }, paseo);
      const cwd = await realPathOrSelf(request.cwd);
      const envNames = collectEnvNames(request.env);
      const wrap: PluginLaunchWrap = [
        deps.scripts.command,
        docker.dockerPath,
        target.containerName,
        workspaceId,
        cwd,
        String(envNames.length),
        ...envNames,
      ];
      return {
        ...request,
        env: {
          ...request.env,
          PASEO_CW_FAILURE_FILE: failureFilePath(deps.failureDir, target.containerName),
        },
        wrap,
      };
    }),

    server.addHook("agent.close.after", async ({ agent }, context) => {
      control.turnEnded(agent.id);
      if (!agent.workspaceId) return;
      control.rememberHookPaseo(context.paseo as unknown as ControlPaseo);
      control.retryDeferredRemovalForWorkspace(
        context.paseo as unknown as ControlPaseo,
        agent.workspaceId,
      );
    }),

    server.addHook("agent.archive.after", async ({ agent }, context) => {
      control.turnEnded(agent.id);
      if (!agent.workspaceId) return;
      control.rememberHookPaseo(context.paseo as unknown as ControlPaseo);
      control.retryDeferredRemovalForWorkspace(
        context.paseo as unknown as ControlPaseo,
        agent.workspaceId,
      );
    }),

    server.addHook("agent.turn.before", async ({ agent }, context) => {
      // Before the first await, so that the launch below already sees the turn.
      control.turnStarted(agent.id);
      if (!agent.workspaceId) return;
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      try {
        const access = await control.resolveWorkspaceAccess(
          paseo,
          agent.workspaceId,
          agent.cwd,
        );
        if (!access.enabled || !access.workspace) return;
        control.startEnsure(access.workspace, undefined, paseo);
      } catch (error) {
        log(
          `Could not prepare the container before agent ${agent.id}'s turn: ${errorMessage(error)}`,
        );
      }
    }),

    server.addHook("agent.turn.after", async ({ agent }, context) => {
      control.turnEnded(agent.id);
      if (!agent.workspaceId) return;
      const paseo = context.paseo as unknown as ControlPaseo;
      control.rememberHookPaseo(paseo);
      control.retryDeferredRemovalForWorkspace(paseo, agent.workspaceId);
      await control.reconcileAgent(paseo, agent.id, agent.workspaceId).catch((error) => {
        log(
          `Could not move agent ${agent.id} after its turn: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      control.retryDeferredRemovalForWorkspace(paseo, agent.workspaceId);
    }),
  ];

  return () => {
    for (const remove of removeHooks) remove();
    if (ownsControl) control.dispose();
  };
}

function isContainerEnabledWorkspace(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.[ENABLED_METADATA_KEY] === true;
}
