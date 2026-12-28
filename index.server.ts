import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { containerSettings } from "./shared/settings";
import { isValidImageReference } from "./shared/images";
import {
  applyContainerConfigRpc,
  approveImageDownloadRpc,
  cancelPreparationRpc,
  codexStatusRpc,
  confirmManagedActionRpc,
  containerDiskUsageRpc,
  containerOverviewRpc,
  containerStatusRpc,
  imageDownloadInfoRpc,
  prepareManagedActionRpc,
  projectImageContextRpc,
  rememberedProjectImagesRpc,
  sharedFolderSuggestionsRpc,
  prepareContainerTerminalRpc,
  setCodexEnabledRpc,
  setContainerEnabledRpc,
  setProjectImageRpc,
  updateContainerConfigRpc,
  validateSharedFoldersRpc,
} from "./shared/control";
import { CodexExecServer } from "./server/codex";
import { ContainerFolderStore } from "./server/container-folders";
import { DownloadStore } from "./server/downloads";
import { ProjectImageStore } from "./server/project-images";
import { ContainerManager } from "./server/container";
import { type ControlPaseo, WorkspaceControl } from "./server/control";
import { ContainerManagement } from "./server/manage";
import { DockerCli, findDockerPath } from "./server/docker";
import { providersFromConfig, registerHooks } from "./server/hooks";
import { writeLaunchScriptsSync } from "./server/scripts";

function resolvePaseoHome(): string {
  const configured = process.env.PASEO_HOME;
  if (!configured) return join(homedir(), ".paseo");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return resolve(configured);
}

// 0.22.3 does not pass dataDir to server entries yet; use it when present.
function resolveDataDir(server: PluginServerContext): string {
  const maybe = (server as unknown as { dataDir?: unknown }).dataDir;
  if (typeof maybe === "string" && maybe.trim()) return maybe;
  return join(resolvePaseoHome(), "plugin-data", "container-workspaces");
}

export default function contribute(server: PluginServerContext) {
  const dataDir = resolveDataDir(server);
  const scripts = writeLaunchScriptsSync(dataDir);
  const realDataDir = realpathSync(dataDir);
  const codexDir = join(realDataDir, "codex");
  mkdirSync(codexDir, { recursive: true });
  const failureDir = join(realDataDir, "failures");
  mkdirSync(failureDir, { recursive: true });
  const settingsHandle = server.registerSettings(containerSettings);

  const getSettings = async () => {
    const state = await settingsHandle.read();
    if (state.status !== "ready") {
      throw new Error(`Container Workspaces settings are invalid: ${state.error}`);
    }
    return state.values;
  };

  const dockerClients = new Map<string, DockerCli>();
  const getDocker = (settings: { dockerPath: string }) => {
    const dockerPath = findDockerPath(settings.dockerPath);
    let docker = dockerClients.get(dockerPath);
    if (!docker) {
      docker = new DockerCli(dockerPath);
      dockerClients.set(dockerPath, docker);
    }
    return docker;
  };

  const log = (message: string) => console.error(message);
  const projectImages = new ProjectImageStore({
    filePath: join(realDataDir, "project-images.json"),
    log,
  });
  const folders = new ContainerFolderStore({
    filePath: join(realDataDir, "container-folders.json"),
    log,
  });
  const downloads = new DownloadStore({
    filePath: join(realDataDir, "downloads.json"),
    log,
  });
  const manager = new ContainerManager({
    downloads,
    codexDir,
    paseoHome: resolvePaseoHome(),
    failureDir,
    log,
  });
  const codex = new CodexExecServer({ downloads, codexDir });
  // Missing on older hosts, which keep an RPC's connection open after its handler returns.
  const serverPaseo = (server as unknown as { paseo?: ControlPaseo }).paseo;
  const control = new WorkspaceControl({
    serverPaseo,
    manager,
    scripts,
    getSettings,
    getDocker,
    failureDir,
    projectImages,
    folders,
    downloads,
    paseoHome: resolvePaseoHome(),
    codex,
    log,
  });
  const management = new ContainerManagement({
    manager,
    control,
    getSettings,
    getDocker,
    paseoHome: resolvePaseoHome(),
    log,
  });
  const unregister = registerHooks(server, {
    manager,
    scripts,
    getSettings,
    getDocker,
    failureDir,
    projectImages,
    downloads,
    codex,
    log,
    control,
  });
  server.handle(containerStatusRpc, ({ workspaceId }, context) =>
    control.status(context.paseo as unknown as ControlPaseo, workspaceId),
  );
  server.handle(setContainerEnabledRpc, ({ workspaceId, enabled }, context) =>
    enabled
      ? control.requestTurnOn(context.paseo as unknown as ControlPaseo, workspaceId)
      : control.setEnabled(context.paseo as unknown as ControlPaseo, workspaceId, false),
  );
  server.handle(cancelPreparationRpc, ({ workspaceId }, context) =>
    control.cancelPreparation(context.paseo as unknown as ControlPaseo, workspaceId),
  );
  server.handle(prepareContainerTerminalRpc, ({ workspaceId }, context) =>
    control.prepareTerminal(context.paseo as unknown as ControlPaseo, workspaceId),
  );
  server.handle(updateContainerConfigRpc, ({ workspaceId, mode, overrides }, context) =>
    control.updateWorkspaceConfig(context.paseo as unknown as ControlPaseo, workspaceId, {
      ...(mode ? { mode } : {}),
      ...(overrides ? { overrides } : {}),
    }),
  );
  server.handle(applyContainerConfigRpc, ({ workspaceId, overrides }, context) =>
    control.applyConfigOverrides(
      context.paseo as unknown as ControlPaseo,
      workspaceId,
      overrides,
    ),
  );
  server.handle(setProjectImageRpc, async ({ projectId, image }, context) => {
    const trimmedImage = image?.trim() ?? "";
    if (trimmedImage && !isValidImageReference(trimmedImage)) {
      throw new Error(
        "That image name is not valid. Use a name such as maven:3-eclipse-temurin-21.",
      );
    }
    await projectImages.set(projectId, trimmedImage || null);
    return control.rememberedProjectImages(context.paseo as unknown as ControlPaseo);
  });
  server.handle(projectImageContextRpc, (input, context) =>
    control.projectImageContext(context.paseo as unknown as ControlPaseo, input),
  );
  server.handle(rememberedProjectImagesRpc, (_input, context) =>
    control.rememberedProjectImages(context.paseo as unknown as ControlPaseo),
  );
  server.handle(imageDownloadInfoRpc, ({ image }) => control.imageDownloadInfo(image));
  server.handle(approveImageDownloadRpc, async ({ image, workspaceId }, context) => {
    const trimmed = image.trim();
    if (!trimmed || !isValidImageReference(trimmed)) {
      throw new Error(
        "That image name is not valid. Use a name such as maven:3-eclipse-temurin-21.",
      );
    }
    await downloads.approveImage(trimmed);
    if (workspaceId) {
      await control.startApprovedDownload(
        context.paseo as unknown as ControlPaseo,
        workspaceId,
      );
    }
    return { image: trimmed, approved: true as const };
  });
  const providersFor = async (paseo: ControlPaseo) => {
    try {
      const configReply = await paseo.config.get();
      return providersFromConfig(configReply.config);
    } catch (error) {
      throw new Error(
        `Could not read provider configuration: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  server.handle(codexStatusRpc, async (_input, context) =>
    codex.status(
      await providersFor(context.paseo as unknown as ControlPaseo),
    ),
  );
  server.handle(setCodexEnabledRpc, async ({ enabled }, context) => {
    if (!enabled) {
      await downloads.setCodexEnabled(false);
      return codex.status(undefined);
    }
    const providers = await providersFor(context.paseo as unknown as ControlPaseo);
    await downloads.setCodexEnabled(true);
    await codex.startDownload(providers);
    return codex.status(providers);
  });
  server.handle(validateSharedFoldersRpc, ({ folders }) =>
    control.validateSharedFolders(folders),
  );
  server.handle(sharedFolderSuggestionsRpc, (_input, context) =>
    control.sharedFolderSuggestions(context.paseo as unknown as ControlPaseo),
  );
  server.handle(containerOverviewRpc, (_input, context) =>
    management.overview(context.paseo as unknown as ControlPaseo),
  );
  server.handle(containerDiskUsageRpc, () => management.diskUsage());
  server.handle(prepareManagedActionRpc, ({ targetId, action }, context) =>
    management.prepareAction(
      context.paseo as unknown as ControlPaseo,
      targetId,
      action,
    ),
  );
  server.handle(confirmManagedActionRpc, ({ targetId, action, token }, context) =>
    management.confirmAction(
      context.paseo as unknown as ControlPaseo,
      targetId,
      action,
      token,
    ),
  );

  return () => {
    unregister();
    control.dispose();
    manager.dispose();
    dockerClients.clear();
  };
}
