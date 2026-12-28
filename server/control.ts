import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve as resolvePath, sep } from "node:path";
import {
  AGENT_CONTAINER_STARTED_METADATA_KEY,
  AGENT_PROVIDER_METADATA_KEY,
  AGENT_SIDE_METADATA_KEY,
  AGENT_TARGET_METADATA_KEY,
  CONTAINER_METADATA_KEY,
  ENABLED_METADATA_KEY,
  UNTRUSTED_METADATA_KEY,
  countPendingAgents,
  agentMatchesSwitch,
  agentProviderFromMetadata,
  agentContainerStartedAtFromMetadata,
  effectiveAgentSide,
  effectiveAgentTarget,
  effectiveContainerMode,
  isContainerEnabled,
  parseContainerOverrides,
  parseWorkspaceContainerConfig,
  sharedFolderSuggestions as computeSharedFolderSuggestions,
  applyContainerOverridesPatch,
  containerOverridesValidationError,
  type ContainerOverridesPatch,
  type AgentSide,
  type ContainerMode,
  type ContainerOverrides,
  type ContainerSettingsValues,
} from "../shared/settings";
import { detectImage, imageRegistryHost } from "../shared/images";
import {
  CONTAINER_OFF_TERMINAL_MESSAGE,
  CONTAINER_TERMINAL_COMMAND,
  CONTAINER_TERMINAL_TITLE,
  collectEnvNames,
  type ContainerStatus,
} from "../shared/control";
import {
  DOWNLOADING_IMAGE_MESSAGE,
  PreparationCancelledError,
  assertSharedWorkspaceInMounts,
  buildTargetSpec,
  failureMessageFromContent,
  isDownloadingContent,
  progressMessageFromContent,
  configuredWorktreesRoot,
  defaultPaseoHome,
  failureFilePath,
  isIdleContainerProcess,
  countContainerTerminals,
  listContainerProcesses,
  paseoHomeLabel,
  readRepositoryImage,
  repositoryHasContainerFile,
  resolveContainerTarget,
  resolveTargetLayout,
  resolveTargetSettings,
  targetOverrides,
  validateSharedFolders as validateSharedFoldersOnDisk,
  type ContainerContext,
  type ContainerTarget,
  type ContainerWorkspace,
  type EnsureResult,
  type PreparationState,
  type WorkspaceLookupResult,
} from "./container";
import type { CodexRuntime } from "./codex";
import type { ContainerFolder, ContainerFolderStore } from "./container-folders";
import {
  isDownloadNotApprovedError,
  type DownloadApprovalsSource,
} from "./downloads";
import type { ProjectImageStore } from "./project-images";
import type { DockerCli } from "./docker";
import type { LaunchScriptPaths } from "./scripts";

export interface ControlAgentRecord {
  id: string;
  workspaceId?: string | null;
  provider?: string | null;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  backgroundWork?: { count?: number } | null;
  activeTurn?: unknown | null;
  archivedAt?: string | null;
  metadata?: Record<string, unknown> | null;
  cwd?: string | null;
}

export interface ControlScriptRecord {
  lifecycle?: string;
  scriptName?: string;
  type?: string;
}

export interface ControlWorkspaceRecord {
  metadata?: Record<string, unknown> | null;
  workspaceDirectory?: string | null;
  directory?: string | null;
  scripts?: ControlScriptRecord[];
  archivingAt?: string | null;
  archivedAt?: string | null;
  projectId?: string | null;
  projectRootPath?: string | null;
  projectDisplayName?: string | null;
  projectCustomName?: string | null;
  name?: string | null;
  title?: string | null;
  workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
  worktreeSlug?: string | null;
}

export interface ControlWorkspaceEntry {
  id: string;
  workspaceDirectory?: string;
  directory?: string;
  metadata?: Record<string, unknown> | null;
  archivingAt?: string | null;
  archivedAt?: string | null;
  projectId?: string | null;
  projectRootPath?: string | null;
  projectDisplayName?: string | null;
  projectCustomName?: string | null;
  name?: string | null;
  title?: string | null;
  workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
  worktreeSlug?: string | null;
  scripts?: ControlScriptRecord[];
}

export interface ControlPaseo {
  projects?: {
    list(): Promise<{
      projects: Array<{
        id?: string | null;
        projectId?: string | null;
        projectRootPath?: string | null;
        projectDisplayName?: string | null;
        projectCustomName?: string | null;
      }>;
    }>;
  };
  config: {
    get(): Promise<{ config?: unknown } & Record<string, unknown>>;
  };
  workspaces: {
    list(options?: {
      includeBackground?: boolean;
      filter?: {
        query?: string;
        projectId?: string;
        includeInternal?: boolean;
        includeBackground?: boolean;
      };
      page?: { limit?: number; cursor?: string };
    }): Promise<{
      entries: ControlWorkspaceEntry[];
      pageInfo: { hasMore: boolean; nextCursor?: string | null };
    }>;
    ref(workspaceId: string): {
      refresh(): Promise<ControlWorkspaceRecord | null>;
      setMetadata(patch: Record<string, unknown>): Promise<void>;
    };
  };
  agents?: {
    list(options?: {
      filter?: { workspaceId?: string; includeArchived?: boolean };
      page?: { limit?: number; cursor?: string };
    }): Promise<{
      entries: Array<{ agent: ControlAgentRecord }>;
      pageInfo?: { hasMore: boolean; nextCursor?: string | null };
    }>;
    ref(agentId: string): {
      refresh(): Promise<{ agent: ControlAgentRecord } | null>;
      reload(): Promise<{ agent: ControlAgentRecord } | null>;
      setMetadata(patch: Record<string, unknown>): Promise<void>;
    };
  };
}

export interface ControlManager {
  ensure(workspace: ContainerWorkspace, context: ContainerContext): Promise<EnsureResult>;
  ensureTarget?(target: ContainerTarget, context: ContainerContext): Promise<EnsureResult>;
  remove(workspaceId: string, docker: DockerCli): Promise<unknown>;
  removeTarget?(target: ContainerTarget, docker: DockerCli): Promise<unknown>;
  removeContainerOnly?(target: ContainerTarget, docker: DockerCli): Promise<void>;
  stopTarget?(target: ContainerTarget, docker: DockerCli): Promise<void>;
  killWorkspaceProcesses?(
    target: ContainerTarget,
    workspaceId: string,
    docker: DockerCli,
  ): Promise<void>;
  cleanupOrphans(
    lookupWorkspace: (workspaceId: string) => Promise<WorkspaceLookupResult>,
    docker: DockerCli,
    lookupShared?: () => Promise<WorkspaceLookupResult>,
  ): Promise<unknown>;
  hasManagedContainer(workspaceId: string, docker: DockerCli): Promise<boolean>;
  hasManagedContainerForTarget?(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<boolean>;
  containerState?(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<{ exists: boolean; running: boolean }>;
  containerStartedAt?(target: ContainerTarget, docker: DockerCli): Promise<string | null>;
  isDownloadingContainer?(containerName: string): boolean;
  listManagedWorkspaceIds?(docker: DockerCli): Promise<string[]>;
  listManagedTargets?(docker: DockerCli): Promise<
    Array<{
      containerName: string;
      targetId: string;
      mode: ContainerMode;
      workspaceId: string;
      home: string;
    }>
  >;
  applyTargetLimits?(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    docker: DockerCli,
  ): Promise<{ updated: boolean; pendingReason?: string }>;
  pendingChanges?(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    docker: DockerCli,
  ): Promise<string[]>;
  pendingReason?(targetId: string): string | null;
  preparation?(targetId: string): PreparationState | null;
  cancelPreparation?(target: ContainerTarget): Promise<void>;
  cancelAllPreparations?(): void;
  memoryBudget?(docker: DockerCli): Promise<{
    totalBytes: number | null;
    usedBytes: number;
    overBudget: boolean;
  }>;
}

export interface ControlDeps {
  manager: ControlManager;
  scripts: LaunchScriptPaths;
  getSettings(): Promise<ContainerSettingsValues>;
  getDocker(settings: ContainerSettingsValues): DockerCli;
  failureDir: string;
  projectImages?: ProjectImageStore;
  folders?: ContainerFolderStore;
  downloads?: DownloadApprovalsSource;
  paseoHome?: string;
  codex?: CodexRuntime;
  /** The plugin's own Paseo connection, on hosts that provide it. It never expires. */
  serverPaseo?: ControlPaseo;
  log?: (message: string) => void;
  removalRetryMs?: number;
  removalRetryMaxMs?: number;
  prepareWaitMs?: number;
  terminalGraceMs?: number;
  markerTtlMs?: number;
  worktreeArchivePollMs?: number;
  /** How long after an archive a teardown is given before its container is removed. */
  worktreeArchiveTimeoutMs?: number;
}

interface KnownWorkspace {
  cwd: string;
  untrusted: boolean;
  enabled?: boolean;
  projectId?: string | null;
  projectRootPath?: string | null;
  projectDisplayName?: string | null;
  projectCustomName?: string | null;
  name?: string | null;
  title?: string | null;
  workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
  worktreeSlug?: string | null;
  scripts?: ControlScriptRecord[];
  metadata?: Record<string, unknown>;
}

export interface WorkspaceAccess {
  workspaceId: string | null;
  enabled: boolean;
  workspace?: ContainerWorkspace;
  metadata?: Record<string, unknown>;
  metadataKnown: boolean;
  scripts: ControlScriptRecord[];
}

export interface TerminalMarkerWrap {
  workspaceId: string;
  env: Record<string, string>;
  wrap: [string, ...string[]];
}

interface DeferredRemoval {
  workspaceId: string;
  target: ContainerTarget;
  timer?: ReturnType<typeof setTimeout>;
  paseo?: ControlPaseo;
  nextDelayMs?: number;
  lastLoggedError?: string;
  force?: boolean;
  retire?: boolean;
  stopOnly?: boolean;
}

interface TerminalMarker {
  workspaceId: string;
  expiresAt: number;
}

interface PendingApply {
  workspaceId: string;
  target: ContainerTarget;
  timer?: ReturnType<typeof setTimeout>;
  paseo?: ControlPaseo;
  nextDelayMs?: number;
  lastLoggedError?: string;
}

interface PendingTurnOn {
  workspaceId: string;
  target: ContainerTarget;
  cancelled: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Between turns, so it can be reopened. An agent whose last turn failed stays in "error". */
function isAtRest(status: ControlAgentRecord["status"]): boolean {
  return status === "idle" || status === "error";
}

function isCodexProvider(provider: string | null | undefined): boolean {
  return (
    provider === "codex" ||
    provider === "codex-app-server" ||
    (typeof provider === "string" && provider.includes("codex"))
  );
}

/** The harness type saved when the agent opened wins over a custom provider name. */
export function agentProviderType(agent: {
  provider?: string | null;
  metadata?: Record<string, unknown> | null;
}): string | null {
  return agentProviderFromMetadata(agent.metadata) ?? agent.provider ?? null;
}

export interface TargetUsageDetails {
  processes: number;
  agents: Array<{
    id: string;
    workspaceId: string | null;
    provider: string;
    status: ControlAgentRecord["status"];
    running: boolean;
    codex: boolean;
  }>;
  /** Terminals open in the container; terminals on the host are not counted. */
  terminals: number;
  terminalsByWorkspace: Record<string, number>;
  pendingTerminals: number;
}

export interface TargetUsageResult {
  inUse: boolean;
  reasons: string[];
  errors: string[];
  details: TargetUsageDetails;
}

export function terminalMarkerFromRequest(request: {
  command?: string | null;
  args?: readonly string[];
}): string | null {
  if (request.command !== CONTAINER_TERMINAL_COMMAND) return null;
  return request.args?.[0] ?? "";
}

/** True also for a folder below the worktree root: a project in `repo/packages/app`. */
export async function isInGitWorktree(cwd: string): Promise<boolean> {
  let folder = resolvePath(cwd);
  while (true) {
    try {
      return (await lstat(resolvePath(folder, ".git"))).isFile();
    } catch {
      if (dirname(folder) === folder) return false;
      folder = dirname(folder);
    }
  }
}

export class WorkspaceControl {
  private readonly deps: ControlDeps;
  private readonly log: (message: string) => void;
  private readonly known = new Map<string, KnownWorkspace>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly deferredRemovals = new Map<string, DeferredRemoval>();
  private readonly pendingApplies = new Map<string, PendingApply>();
  private readonly turnOns = new Map<string, PendingTurnOn>();
  private readonly turnOnErrors = new Map<string, string>();
  private readonly terminalMarkers = new Map<string, TerminalMarker>();
  private readonly terminalGrace = new Map<string, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** The latest archive of each workspace; an older wait for its teardown gives up. */
  private readonly archiveWaits = new Map<string, symbol>();
  private readonly worktreePollMs: number;
  private readonly worktreeTimeoutMs: number;
  private readonly turns = new Set<string>();
  private readonly removalRetryMs: number;
  private readonly removalRetryMaxMs: number;
  private readonly prepareWaitMs: number;
  private readonly terminalGraceMs: number;
  private readonly markerTtlMs: number;
  private readonly paseoHome: string;
  private readonly paseoHomeHash: string;
  private lastPaseo?: ControlPaseo;
  private hookPaseo?: ControlPaseo;
  private aborted = false;
  private cleanupDone = false;
  private cleanupRunning = false;
  private cleanupDelayMs = 0;
  private cleanupRetryAt = 0;

  constructor(deps: ControlDeps) {
    this.deps = deps;
    this.log = deps.log ?? ((message) => console.error(message));
    this.removalRetryMs = deps.removalRetryMs ?? 5000;
    this.removalRetryMaxMs = Math.max(
      this.removalRetryMs,
      deps.removalRetryMaxMs ?? 60000,
    );
    this.prepareWaitMs = deps.prepareWaitMs ?? 10000;
    this.terminalGraceMs = deps.terminalGraceMs ?? 30000;
    this.markerTtlMs = deps.markerTtlMs ?? 60000;
    this.worktreePollMs = deps.worktreeArchivePollMs ?? 250;
    this.worktreeTimeoutMs = deps.worktreeArchiveTimeoutMs ?? 5 * 60 * 1000;
    this.paseoHome = deps.paseoHome ?? defaultPaseoHome();
    this.paseoHomeHash = paseoHomeLabel(this.paseoHome);
  }

  dispose(): void {
    this.aborted = true;
    for (const entry of this.turnOns.values()) {
      entry.cancelled = true;
    }
    this.turnOns.clear();
    this.turnOnErrors.clear();
    this.deps.manager.cancelAllPreparations?.();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const entry of this.deferredRemovals.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.deferredRemovals.clear();
    for (const entry of this.pendingApplies.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pendingApplies.clear();
    this.terminalMarkers.clear();
    this.terminalGrace.clear();
  }

  private purgeExpired(now = Date.now()): void {
    for (const [marker, entry] of this.terminalMarkers) {
      if (entry.expiresAt <= now) this.terminalMarkers.delete(marker);
    }
    for (const [targetId, expiresAt] of this.terminalGrace) {
      if (expiresAt <= now) this.terminalGrace.delete(targetId);
    }
  }

  rememberPaseo(paseo: ControlPaseo): void {
    this.lastPaseo = paseo;
  }

  rememberHookPaseo(paseo: ControlPaseo): void {
    this.hookPaseo = paseo;
    this.lastPaseo = paseo;
  }

  /**
   * For work that outlives a request: an RPC's `context.paseo` stops working when its handler
   * returns. Hooks already receive the plugin's own connection.
   */
  private backgroundPaseo(): ControlPaseo | undefined {
    return this.deps.serverPaseo ?? this.hookPaseo ?? this.lastPaseo;
  }

  remember(
    workspaceId: string,
    cwd: string,
    untrusted: boolean,
    enabled?: boolean,
    metadata?: Record<string, unknown>,
    details?: Partial<ContainerWorkspace>,
  ): void {
    const previous = this.known.get(workspaceId);
    const nextCwd = cwd || previous?.cwd || "";
    const nextEnabled = enabled === undefined ? previous?.enabled : enabled;
    const nextUntrusted =
      previous?.untrusted === true || untrusted || metadata?.[UNTRUSTED_METADATA_KEY] === true;
    this.known.set(workspaceId, {
      cwd: nextCwd,
      untrusted: nextUntrusted,
      enabled: nextEnabled,
      projectId: details?.projectId ?? previous?.projectId ?? null,
      projectRootPath: details?.projectRootPath ?? previous?.projectRootPath ?? null,
      projectDisplayName: details?.projectDisplayName ?? previous?.projectDisplayName ?? null,
      projectCustomName: details?.projectCustomName ?? previous?.projectCustomName ?? null,
      name: details?.name ?? previous?.name ?? null,
      title: details?.title ?? previous?.title ?? null,
      workspaceKind: details?.workspaceKind ?? previous?.workspaceKind ?? null,
      worktreeSlug: details?.worktreeSlug ?? previous?.worktreeSlug ?? null,
      scripts: details?.scripts ?? previous?.scripts,
      metadata: details?.metadata ?? metadata ?? previous?.metadata,
    });
    if (nextEnabled !== undefined) {
      const config = this.known.get(workspaceId)?.metadata?.[CONTAINER_METADATA_KEY];
      const folder = { cwd: nextCwd, config, untrusted: nextUntrusted };
      void this.deps.folders
        ?.set(workspaceId, nextEnabled && nextCwd ? folder : null)
        .catch((error) => {
          this.log(`Could not save the folder of workspace ${workspaceId}: ${errorMessage(error)}`);
        });
    }
  }

  private forget(workspaceId: string): void {
    this.known.delete(workspaceId);
  }

  /** An archived workspace has no teardown left: its folder must stop claiming commands. */
  async forgetFolder(workspaceId: string): Promise<void> {
    this.forget(workspaceId);
    await this.deps.folders?.set(workspaceId, null);
  }

  private workspaceFromFields(
    workspaceId: string,
    cwd: string,
    untrusted: boolean,
    metadata: Record<string, unknown>,
    details?: {
      projectId?: string | null;
      projectRootPath?: string | null;
      projectDisplayName?: string | null;
      projectCustomName?: string | null;
      name?: string | null;
      title?: string | null;
      workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
      worktreeSlug?: string | null;
      scripts?: ControlScriptRecord[];
    },
  ): ContainerWorkspace {
    const previous = this.known.get(workspaceId);
    return {
      id: workspaceId,
      cwd: cwd || previous?.cwd || "",
      untrusted,
      projectId: details?.projectId ?? previous?.projectId ?? null,
      projectRootPath: details?.projectRootPath ?? previous?.projectRootPath ?? null,
      projectDisplayName: details?.projectDisplayName ?? previous?.projectDisplayName ?? null,
      projectCustomName: details?.projectCustomName ?? previous?.projectCustomName ?? null,
      name: details?.name ?? previous?.name ?? null,
      title: details?.title ?? previous?.title ?? null,
      workspaceKind: details?.workspaceKind ?? previous?.workspaceKind ?? null,
      worktreeSlug: details?.worktreeSlug ?? previous?.worktreeSlug ?? null,
      scripts: details?.scripts ?? previous?.scripts,
      metadata,
    };
  }

  private workspaceFromCached(
    workspaceId: string,
    fallbackCwd = "",
  ): ContainerWorkspace | undefined {
    const cached = this.known.get(workspaceId);
    if (!cached) return undefined;
    return this.workspaceFromFields(
      workspaceId,
      cached.cwd || fallbackCwd,
      cached.untrusted,
      cached.metadata ?? {},
      cached,
    );
  }

  private workspaceFromRecord(
    workspaceId: string,
    record: ControlWorkspaceRecord,
    fallbackCwd = "",
  ): ContainerWorkspace {
    const previous = this.known.get(workspaceId);
    const cwd = record.workspaceDirectory || record.directory || previous?.cwd || fallbackCwd;
    const metadata = record.metadata ?? {};
    const untrusted =
      previous?.untrusted === true || metadata[UNTRUSTED_METADATA_KEY] === true;
    return this.workspaceFromFields(workspaceId, cwd, untrusted, metadata, {
      projectId: record.projectId,
      projectRootPath: record.projectRootPath,
      projectDisplayName: record.projectDisplayName,
      projectCustomName: record.projectCustomName,
      name: record.name,
      title: record.title,
      workspaceKind: record.workspaceKind,
      worktreeSlug: record.worktreeSlug,
      scripts: record.scripts,
    });
  }

  private entryToWorkspace(entry: ControlWorkspaceEntry): ContainerWorkspace {
    const cwd = entry.workspaceDirectory || entry.directory || "";
    const metadata = entry.metadata ?? {};
    return {
      id: entry.id,
      cwd,
      untrusted: metadata[UNTRUSTED_METADATA_KEY] === true,
      projectId: entry.projectId ?? null,
      projectRootPath: entry.projectRootPath ?? null,
      projectDisplayName: entry.projectDisplayName ?? null,
      projectCustomName: entry.projectCustomName ?? null,
      name: entry.name ?? null,
      title: entry.title ?? null,
      workspaceKind: entry.workspaceKind ?? null,
      worktreeSlug: entry.worktreeSlug ?? null,
      scripts: entry.scripts,
      metadata,
    };
  }

  private async listActiveWorkspaces(paseo: ControlPaseo): Promise<ContainerWorkspace[]> {
    return (await this.listWorkspaces(paseo))
      .filter((entry) => !entry.archivedAt && !entry.archivingAt)
      .map((entry) => this.entryToWorkspace(entry));
  }

  /** Every page of the workspace list; throws rather than return a part of it. */
  private async listWorkspaces(paseo: ControlPaseo): Promise<ControlWorkspaceEntry[]> {
    const entries: ControlWorkspaceEntry[] = [];
    let cursor: string | undefined;
    do {
      const result = await paseo.workspaces.list({
        includeBackground: true,
        filter: { includeInternal: true, includeBackground: true },
        page: cursor ? { limit: 200, cursor } : { limit: 200 },
      });
      entries.push(...result.entries);
      const next = result.pageInfo?.hasMore ? result.pageInfo.nextCursor ?? undefined : undefined;
      if (result.pageInfo?.hasMore && !next) {
        throw new Error("Workspace list reported more pages without a cursor.");
      }
      cursor = next;
    } while (cursor);
    return entries;
  }

  private filterActiveSharedMembers(
    workspaces: ContainerWorkspace[],
    settings: ContainerSettingsValues,
  ): ContainerWorkspace[] {
    return workspaces.filter(
      (workspace) =>
        workspace.untrusted !== true &&
        effectiveContainerMode(
          parseWorkspaceContainerConfig(workspace.metadata ?? {}),
          settings,
          false,
          isContainerEnabled(workspace.metadata ?? {}),
        ) === "shared",
    );
  }

  private async activeSharedMembers(
    paseo: ControlPaseo,
    settings: ContainerSettingsValues,
  ): Promise<ContainerWorkspace[]> {
    return this.filterActiveSharedMembers(await this.listActiveWorkspaces(paseo), settings);
  }

  private async worktreesRootFor(): Promise<string> {
    const configured = await configuredWorktreesRoot(this.paseoHome);
    return configured ?? join(this.paseoHome, "worktrees");
  }

  async resolveTarget(
    _paseo: ControlPaseo,
    workspace: ContainerWorkspace,
    preloadedSettings?: ContainerSettingsValues,
  ): Promise<ContainerTarget> {
    const settings = preloadedSettings ?? (await this.deps.getSettings());
    const metadata = workspace.metadata ?? this.known.get(workspace.id)?.metadata ?? {};
    const current = this.workspaceFromFields(
      workspace.id,
      workspace.cwd,
      workspace.untrusted === true || metadata[UNTRUSTED_METADATA_KEY] === true,
      metadata,
      workspace,
    );
    const config = parseWorkspaceContainerConfig(metadata);
    const untrusted = current.untrusted === true;
    const enabled = isContainerEnabled(metadata);
    const mode = effectiveContainerMode(config, settings, untrusted, enabled);
    if (mode !== "shared") {
      return resolveContainerTarget(current, {
        settings,
        config,
        mode: "own",
        untrusted,
      });
    }
    const worktreesRoot = await this.worktreesRootFor();
    const shared = resolveContainerTarget(current, {
      settings,
      config,
      mode: "shared",
      untrusted: false,
      worktreesRoot,
      sharedFolders: settings.shared.folders,
      paseoHome: this.paseoHome,
      paseoHomeHash: this.paseoHomeHash,
    });
    return shared;
  }

  async assertTargetAccess(
    target: ContainerTarget,
    workspace: ContainerWorkspace,
  ): Promise<void> {
    await assertSharedWorkspaceInMounts(target, workspace);
  }

  async withTargetLock<T>(targetId: string, run: () => Promise<T>): Promise<T> {
    return this.withLock(targetId, run);
  }

  clearPendingApplyForTarget(targetId: string): void {
    this.clearPendingApply(targetId);
  }

  clearTargetRuntimeState(targetId: string): void {
    this.clearDeferredRemoval(targetId);
    this.clearPendingApply(targetId);
    this.terminalGrace.delete(targetId);
  }

  async listActiveWorkspacesForManagement(
    paseo: ControlPaseo,
  ): Promise<ContainerWorkspace[]> {
    return this.listActiveWorkspaces(paseo);
  }

  async evaluateUsageForManagement(
    paseo: ControlPaseo,
    target: ContainerTarget,
    options: {
      docker: DockerCli;
      containerRunning?: boolean;
      ignoreEnabledWorkspaceIds?: string[];
      ignoreWorkspaceUse?: boolean;
      activeWorkspaces?: ContainerWorkspace[];
      settings?: ContainerSettingsValues;
      agentUsage?: "all" | "running";
    },
  ): Promise<TargetUsageResult> {
    return this.evaluateUsage(paseo, target, options);
  }

  async listWorkspaceAgentsForManagement(
    paseo: ControlPaseo,
    workspaceId: string,
  ): Promise<ControlAgentRecord[]> {
    return this.listWorkspaceAgents(paseo, workspaceId);
  }

  private async reloadAgentForManagement(
    paseo: ControlPaseo,
    agentId: string,
    side: AgentSide,
    targetId: string | null,
    startedAt?: string | null,
  ): Promise<string[]> {
    if (!paseo.agents) return [];
    try {
      const fresh = (await paseo.agents.ref(agentId).refresh())?.agent ?? null;
      if (!fresh || fresh.archivedAt || fresh.status === "closed") return [];
      await paseo.agents.ref(agentId).reload();
      await paseo.agents.ref(agentId).setMetadata({
        [AGENT_SIDE_METADATA_KEY]: side,
        [AGENT_TARGET_METADATA_KEY]: side === "container" ? targetId : null,
        ...(side === "container"
          ? startedAt !== undefined
            ? { [AGENT_CONTAINER_STARTED_METADATA_KEY]: startedAt }
            : {}
          : { [AGENT_CONTAINER_STARTED_METADATA_KEY]: null }),
      });
      return [];
    } catch (error) {
      return [`Could not reopen agent ${agentId}: ${errorMessage(error)}`];
    }
  }

  async reopenCodexAgentsForManagement(
    paseo: ControlPaseo,
    target: ContainerTarget,
    startedAt?: string | null,
  ): Promise<string[]> {
    if (!paseo.agents) return [];
    const errors: string[] = [];
    const seen = new Set<string>();
    for (const workspace of target.workspaces) {
      let agents: ControlAgentRecord[];
      try {
        agents = await this.listWorkspaceAgents(paseo, workspace.id);
      } catch (error) {
        errors.push(`Could not list agents: ${errorMessage(error)}`);
        continue;
      }
      for (const agent of agents) {
        if (seen.has(agent.id)) continue;
        seen.add(agent.id);
        if (agent.archivedAt || agent.status === "closed") continue;
        const provider = agentProviderType(agent);
        if (!isCodexProvider(provider)) continue;
        if (effectiveAgentTarget(agent.metadata, workspace.id) !== target.id) continue;
        errors.push(
          ...(await this.reloadAgentForManagement(
            paseo,
            agent.id,
            "container",
            target.id,
            startedAt,
          )),
        );
      }
    }
    return errors;
  }

  async moveOpenAgentsToHostForManagement(
    paseo: ControlPaseo,
    workspaceIds: string[],
    targetId: string,
  ): Promise<string[]> {
    if (!paseo.agents) return [];
    const errors: string[] = [];
    const seen = new Set<string>();
    for (const workspaceId of [...new Set(workspaceIds)]) {
      let agents: ControlAgentRecord[];
      try {
        agents = await this.listWorkspaceAgents(paseo, workspaceId);
      } catch (error) {
        errors.push(`Could not list agents: ${errorMessage(error)}`);
        continue;
      }
      for (const agent of agents) {
        if (seen.has(agent.id)) continue;
        seen.add(agent.id);
        if (agent.archivedAt || agent.status === "closed") continue;
        if (effectiveAgentSide(agent.metadata) !== "container") continue;
        if (effectiveAgentTarget(agent.metadata, workspaceId) !== targetId) continue;
        errors.push(
          ...(await this.reloadAgentForManagement(paseo, agent.id, "host", null)),
        );
      }
    }
    return errors;
  }

  private async refreshTargetMembers(
    paseo: ControlPaseo,
    target: ContainerTarget,
    settings: ContainerSettingsValues,
  ): Promise<ContainerTarget> {
    if (target.mode !== "shared") return target;
    try {
      const members = await this.activeSharedMembers(paseo, settings);
      return { ...target, workspaces: members };
    } catch (error) {
      throw new Error(
        `Could not read workspaces for the shared container: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Never takes the target lock. Lock holders reopen Codex agents and wait for them, and
   * opening a Codex agent waits for this call: locking here would deadlock both.
   * The container manager already runs one launch per target at a time.
   */
  private async ensureTarget(
    target: ContainerTarget,
    context: ContainerContext,
    options: { triggerAgentId?: string; reopenCodexOnCreate?: boolean } = {},
  ): Promise<EnsureResult> {
    const launchWorkspace = target.workspaces[0];
    if (launchWorkspace) {
      await assertSharedWorkspaceInMounts(target, launchWorkspace);
    }
    let result: EnsureResult;
    if (this.deps.manager.ensureTarget) {
      result = await this.deps.manager.ensureTarget(target, {
        ...context,
        codexTurnRunning: () => this.codexTurnRunning(target, context.settings),
      });
    } else {
      const workspace = target.workspaces[0];
      if (!workspace) throw new Error(`Container target ${target.id} has no workspace.`);
      if (target.mode === "own") {
        result = await this.deps.manager.ensure(
          { id: workspace.id, cwd: workspace.cwd, untrusted: workspace.untrusted },
          context,
        );
      } else {
        result = await this.deps.manager.ensure(workspace, context);
      }
    }
    this.schedulePendingApplyIfNeeded(target, result);
    const shouldReopen =
      result.recreated ||
      result.started ||
      (options.reopenCodexOnCreate === true && result.created);
    if (shouldReopen) {
      const paseo = this.backgroundPaseo();
      if (paseo) {
        void this.reopenIdleCodexAgents(
          paseo,
          target,
          options.triggerAgentId,
          result.startedAt,
        ).catch((error) => {
          this.log(`Could not reopen Codex agents after container start: ${errorMessage(error)}`);
        });
      }
    }
    return result;
  }

  /** From `agent.turn.before`: Paseo may not list the agent as running yet. */
  turnStarted(agentId: string): void {
    this.turns.add(agentId);
  }

  turnEnded(agentId: string): void {
    this.turns.delete(agentId);
  }

  /** True when it cannot be told: the container is then kept. */
  private async codexTurnRunning(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
  ): Promise<boolean> {
    const paseo = this.backgroundPaseo();
    if (!paseo?.agents) return true;
    try {
      const { workspaces } = await this.refreshTargetMembers(paseo, target, settings);
      for (const { id } of workspaces) {
        for (const agent of await this.listWorkspaceAgents(paseo, id)) {
          if (agent.archivedAt || agent.status === "closed") continue;
          if (!isCodexProvider(agentProviderType(agent))) continue;
          if (effectiveAgentTarget(agent.metadata, id) !== target.id) continue;
          if (this.turns.has(agent.id) || agent.status === "running" || agent.activeTurn) {
            return true;
          }
        }
      }
      return false;
    } catch (error) {
      this.log(`Could not check for a Codex turn, keeping the container: ${errorMessage(error)}`);
      return true;
    }
  }

  private async removeTargetResource(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<unknown> {
    if (this.deps.manager.removeTarget) {
      return this.deps.manager.removeTarget(target, docker);
    }
    return this.deps.manager.remove(target.id, docker);
  }

  private async stopTargetResource(target: ContainerTarget, docker: DockerCli): Promise<void> {
    if (this.deps.manager.stopTarget) {
      await this.deps.manager.stopTarget(target, docker);
      return;
    }
    const result = await docker.run(["stop", target.containerName]);
    if (
      result.exitCode !== 0 &&
      !/no such (container|object)/i.test(result.stderr)
    ) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Could not stop ${target.containerName}: ${detail}`);
    }
  }

  private async containerState(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<{ exists: boolean; running: boolean }> {
    if (this.deps.manager.containerState) {
      return this.deps.manager.containerState(target, docker);
    }
    const workspace = target.workspaces[0];
    const exists = await this.deps.manager.hasManagedContainer(
      workspace?.id ?? target.id,
      docker,
    );
    return { exists, running: exists };
  }

  private async hasManagedTargetContainer(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<boolean> {
    if (this.deps.manager.hasManagedContainerForTarget) {
      return this.deps.manager.hasManagedContainerForTarget(target, docker);
    }
    if (target.mode === "shared") return false;
    return this.deps.manager.hasManagedContainer(target.workspaces[0]?.id ?? target.id, docker);
  }

  private schedulePendingApplyIfNeeded(target: ContainerTarget, result: EnsureResult): void {
    if (result.pending) {
      this.schedulePendingApply(target);
      return;
    }
    this.clearPendingApply(target.id);
  }

  ensureWithLog(
    workspace: ContainerWorkspace,
    preloaded?: ContainerContext,
    paseo?: ControlPaseo,
    options: { triggerAgentId?: string } = {},
  ): Promise<EnsureResult> {
    if (paseo) this.rememberPaseo(paseo);
    const promise = (async () => {
      const settings = preloaded?.settings ?? (await this.deps.getSettings());
      const target = paseo
        ? await this.resolveTarget(paseo, workspace, settings)
        : resolveContainerTarget(workspace, { settings });
      const context = preloaded ?? { settings, docker: this.deps.getDocker(settings) };
      return this.ensureTarget(target, context, options);
    })();
    void promise.catch((error) => {
      this.log(`Container Workspaces could not prepare workspace ${workspace.id}: ${errorMessage(error)}`);
    });
    return promise;
  }

  startEnsure(
    workspace: ContainerWorkspace,
    preloaded?: ContainerContext,
    paseo?: ControlPaseo,
  ): void {
    void this.ensureWithLog(workspace, preloaded, paseo).catch(() => {});
  }

  /** Runs on hooks until it succeeds once, waiting longer after each failure. */
  async maybeCleanupOrphans(paseo: ControlPaseo): Promise<void> {
    this.rememberPaseo(paseo);
    if (this.cleanupDone || this.cleanupRunning || Date.now() < this.cleanupRetryAt) return;
    this.cleanupRunning = true;
    void this.cleanupAfterStart(this.deps.serverPaseo ?? paseo)
      .then(
        () => {
          this.cleanupDone = true;
        },
        (error) => {
          this.cleanupDelayMs = Math.min(
            this.cleanupDelayMs * 2 || this.removalRetryMs,
            this.removalRetryMaxMs,
          );
          this.cleanupRetryAt = Date.now() + this.cleanupDelayMs;
          this.log(`Container Workspaces orphan cleanup failed: ${errorMessage(error)}`);
        },
      )
      .finally(() => {
        this.cleanupRunning = false;
      });
  }

  private async cleanupAfterStart(paseo: ControlPaseo): Promise<void> {
    const settings = await this.deps.getSettings();
    const docker = this.deps.getDocker(settings);
    const entries = await this.listWorkspaces(paseo);
    const isActive = (entry: ControlWorkspaceEntry) => !entry.archivedAt && !entry.archivingAt;
    const listed = new Map(entries.map((entry) => [entry.id, entry]));
    const saved = (await this.deps.folders?.list()) ?? {};
    // An empty list is more likely one that is not loaded yet than every workspace gone.
    let failure: unknown =
      entries.length === 0 ? new Error("Paseo listed no workspace.") : undefined;
    const isGone = (id: string) => {
      const entry = listed.get(id);
      if (entry) return !isActive(entry);
      // Unless the plugin saw it being archived.
      return entries.length > 0 || saved[id]?.archivedAt !== undefined;
    };

    await this.deps.manager.cleanupOrphans(
      async (id) => {
        // A saved folder means a teardown may still need the container: handled below.
        if (!isGone(id) || saved[id]) return { status: "active" };
        try {
          // The list was read once; an archive may have been undone since.
          const record = await paseo.workspaces.ref(id).refresh();
          if (record && !record.archivedAt && !record.archivingAt) return { status: "active" };
        } catch (error) {
          failure = error;
          throw error;
        }
        return { status: listed.has(id) ? "archived" : "missing" };
      },
      docker,
      async () => {
        const members = this.filterActiveSharedMembers(
          entries.filter(isActive).map((entry) => this.entryToWorkspace(entry)),
          settings,
        );
        return { status: members.length > 0 || entries.length === 0 ? "active" : "missing" };
      },
    );
    await this.resumeDeferredRemovals(paseo);

    for (const [id, folder] of Object.entries(saved)) {
      if (!isGone(id)) continue;
      // Stored once, so that plugin reloads do not extend the wait.
      const archivedAt = folder.archivedAt ?? Date.now();
      await this.deps.folders?.set(id, { ...folder, archivedAt });
      void this.finishArchive(paseo, this.savedAccess(id, folder).workspace!, archivedAt).catch(
        (error) => {
          this.log(`Container Workspaces could not finish archiving ${id}: ${errorMessage(error)}`);
        },
      );
    }
    if (failure) throw failure;
  }

  async resolveWorkspaceAccess(
    paseo: ControlPaseo,
    workspaceId: string | null,
    fallbackCwd: string,
    _purpose?: string,
  ): Promise<WorkspaceAccess> {
    this.rememberPaseo(paseo);
    if (workspaceId) {
      let record: ControlWorkspaceRecord | null = null;
      let lookupError: unknown;
      try {
        record = await paseo.workspaces.ref(workspaceId).refresh();
      } catch (error) {
        lookupError = error;
      }
      // Read after the lookup: an archive notice may have arrived in the meantime.
      const cached = this.known.get(workspaceId);
      if (record) {
        const workspace = this.workspaceFromRecord(workspaceId, record, fallbackCwd);
        const metadata = workspace.metadata ?? {};
        const untrusted = workspace.untrusted === true;
        const enabled = isContainerEnabled(metadata);
        this.remember(
          workspaceId,
          workspace.cwd,
          untrusted,
          enabled,
          metadata,
          workspace,
        );
        return {
          workspaceId: enabled ? workspaceId : null,
          enabled,
          workspace,
          metadata,
          metadataKnown: true,
          scripts: record.scripts ?? [],
        };
      }
      if (lookupError) {
        if (cached?.enabled === true) {
          return {
            workspaceId,
            enabled: true,
            workspace: this.workspaceFromCached(workspaceId, fallbackCwd),
            metadataKnown: false,
            scripts: [],
          };
        }
        if (cached?.enabled === false) {
          return {
            workspaceId: null,
            enabled: false,
            workspace: this.workspaceFromCached(workspaceId, fallbackCwd),
            metadataKnown: false,
            scripts: [],
          };
        }
        throw new Error(
          `Could not read the workspace settings for ${workspaceId}: ${errorMessage(lookupError)}`,
        );
      }
      if (cached?.enabled === true) {
        return {
          workspaceId,
          enabled: true,
          workspace: this.workspaceFromCached(workspaceId, fallbackCwd),
          metadataKnown: false,
          scripts: [],
        };
      }
      if (cached?.enabled === false) {
        return {
          workspaceId: null,
          enabled: false,
          workspace: this.workspaceFromCached(workspaceId, fallbackCwd),
          metadataKnown: false,
          scripts: [],
        };
      }
      const saved = (await this.deps.folders?.list())?.[workspaceId];
      if (saved) {
        return this.savedAccess(workspaceId, saved);
      }
      try {
        const settings = await this.deps.getSettings();
        const docker = this.deps.getDocker(settings);
        const candidate =
          this.workspaceFromCached(workspaceId, fallbackCwd) ?? {
            id: workspaceId,
            cwd: fallbackCwd,
            untrusted: false,
          };
        const target = resolveContainerTarget(candidate, { settings });
        if (
          await this.hasManagedTargetContainer(target, docker)
        ) {
          return {
            workspaceId,
            enabled: true,
            workspace: candidate,
            metadataKnown: false,
            scripts: [],
          };
        }
      } catch (error) {
        if (cached?.enabled === false) {
          return { workspaceId: null, enabled: false, metadataKnown: false, scripts: [] };
        }
        throw error;
      }
      return {
        workspaceId: null,
        enabled: false,
        workspace: this.workspaceFromCached(workspaceId, fallbackCwd),
        metadataKnown: false,
        scripts: [],
      };
    }
    if (fallbackCwd) return this.resolveFolderAccess(paseo, fallbackCwd);
    return { workspaceId: null, enabled: false, metadataKnown: false, scripts: [] };
  }

  private savedAccess(workspaceId: string, saved: ContainerFolder): WorkspaceAccess {
    const metadata = {
      [ENABLED_METADATA_KEY]: true,
      ...(saved.config ? { [CONTAINER_METADATA_KEY]: saved.config } : {}),
    };
    return {
      workspaceId,
      enabled: true,
      workspace: this.workspaceFromCached(workspaceId, saved.cwd) ?? {
        id: workspaceId,
        cwd: saved.cwd,
        untrusted: saved.untrusted === true,
        metadata,
      },
      metadataKnown: false,
      scripts: [],
    };
  }

  /**
   * A launch without a workspace id belongs to the innermost workspace that contains its
   * folder. Paseo's active workspaces count first, then those the plugin knows or saved, which
   * covers archived ones.
   */
  private async resolveFolderAccess(
    paseo: ControlPaseo,
    cwd: string,
  ): Promise<WorkspaceAccess> {
    const folder = await this.realPathOrSelf(resolvePath(cwd));
    type Candidate = { id: string; cwd: string; enabled: boolean; listed: boolean };
    const candidates = new Map<string, Candidate>();
    const saved = (await this.deps.folders?.list()) ?? {};
    for (const [id, entry] of Object.entries(saved)) {
      candidates.set(id, { id, cwd: entry.cwd, enabled: true, listed: false });
    }
    for (const [id, entry] of this.known) {
      if (entry.enabled === undefined) continue;
      candidates.set(id, { id, cwd: entry.cwd, enabled: entry.enabled, listed: false });
    }
    let listError: unknown;
    let active: ContainerWorkspace[] = [];
    try {
      active = await this.listActiveWorkspaces(paseo);
    } catch (error) {
      listError = error;
    }
    for (const workspace of active) {
      const enabled = isContainerEnabled(workspace.metadata ?? {});
      candidates.set(workspace.id, { id: workspace.id, cwd: workspace.cwd, enabled, listed: true });
    }
    let depth = 0;
    let matches: Candidate[] = [];
    for (const candidate of candidates.values()) {
      if (!candidate.cwd) continue;
      const root = await this.realPathOrSelf(resolvePath(candidate.cwd));
      const inside = relative(root, folder);
      if (inside === ".." || inside.startsWith(`..${sep}`) || root.length < depth) continue;
      if (root.length > depth) matches = [];
      depth = root.length;
      matches.push(candidate);
    }
    if (matches.some((match) => match.listed)) matches = matches.filter((match) => match.listed);
    const enabled = matches.filter((match) => match.enabled);
    if (enabled.length > 1) {
      throw new Error(
        `Multiple container workspaces share ${cwd}; cannot tell which workspace to use.`,
      );
    }
    const match = enabled[0];
    if (!match) {
      if (listError && matches.length === 0) {
        throw new Error(
          `Could not tell which workspace ${cwd} belongs to: ${errorMessage(listError)}`,
        );
      }
      return { workspaceId: null, enabled: false, metadataKnown: false, scripts: [] };
    }
    const listed = active.find((workspace) => workspace.id === match.id);
    if (listed) {
      this.remember(
        listed.id,
        listed.cwd,
        listed.untrusted === true,
        true,
        listed.metadata ?? undefined,
        listed,
      );
    } else if (!this.known.has(match.id)) {
      return this.savedAccess(match.id, saved[match.id]!);
    }
    return {
      workspaceId: match.id,
      enabled: true,
      workspace: listed ?? this.workspaceFromCached(match.id, match.cwd),
      metadataKnown: false,
      scripts: [],
    };
  }

  markAgentSide(
    paseo: ControlPaseo,
    agentId: string,
    side: AgentSide,
    options: { targetId?: string | null; provider?: string; startedAt?: string | null } = {},
  ): void {
    if (!paseo.agents) return;
    const patch: Record<string, unknown> = {
      [AGENT_SIDE_METADATA_KEY]: side,
      [AGENT_TARGET_METADATA_KEY]: side === "container" ? options.targetId ?? null : null,
    };
    if (side === "container") {
      if (options.startedAt !== undefined) {
        patch[AGENT_CONTAINER_STARTED_METADATA_KEY] = options.startedAt;
      }
    } else {
      patch[AGENT_CONTAINER_STARTED_METADATA_KEY] = null;
    }
    if (options.provider) patch[AGENT_PROVIDER_METADATA_KEY] = options.provider;
    void paseo.agents
      .ref(agentId)
      .setMetadata(patch)
      .catch((error) => {
        this.log(`Could not record agent side for ${agentId}: ${errorMessage(error)}`);
      });
  }

  private async listWorkspaceAgents(
    paseo: ControlPaseo,
    workspaceId: string,
  ): Promise<ControlAgentRecord[]> {
    if (!paseo.agents) return [];
    const agents: ControlAgentRecord[] = [];
    let cursor: string | undefined;
    do {
      const result = await paseo.agents.list({
        filter: { workspaceId, includeArchived: false },
        page: cursor ? { limit: 200, cursor } : { limit: 200 },
      });
      for (const entry of result.entries) agents.push(entry.agent);
      const pageInfo = result.pageInfo;
      if (!pageInfo?.hasMore) break;
      const next = pageInfo.nextCursor ?? undefined;
      if (!next) throw new Error("Agent list reported more pages without a cursor.");
      cursor = next;
    } while (cursor);
    return agents;
  }

  private async reloadAgentIfIdle(
    paseo: ControlPaseo,
    agentId: string,
    side: AgentSide,
    errors: string[],
    preloaded?: ControlAgentRecord | null,
    targetId?: string | null,
    startedAt?: string | null,
  ): Promise<boolean> {
    if (!paseo.agents) return false;
    let fresh: ControlAgentRecord | null = preloaded ?? null;
    if (preloaded === undefined) {
      try {
        fresh = (await paseo.agents.ref(agentId).refresh())?.agent ?? null;
      } catch (error) {
        errors.push(`Could not check agent ${agentId}: ${errorMessage(error)}`);
        return false;
      }
    }
    if (!fresh || fresh.archivedAt || !isAtRest(fresh.status)) return false;
    if ((fresh.backgroundWork?.count ?? 0) > 0 || fresh.activeTurn) return false;
    try {
      await paseo.agents.ref(agentId).reload();
    } catch (error) {
      errors.push(`Could not reopen agent ${agentId}: ${errorMessage(error)}`);
      return false;
    }
    try {
      await paseo.agents.ref(agentId).setMetadata({
        [AGENT_SIDE_METADATA_KEY]: side,
        [AGENT_TARGET_METADATA_KEY]: side === "container" ? targetId ?? null : null,
        ...(side === "container"
          ? startedAt !== undefined
            ? { [AGENT_CONTAINER_STARTED_METADATA_KEY]: startedAt }
            : {}
          : { [AGENT_CONTAINER_STARTED_METADATA_KEY]: null }),
      });
    } catch (error) {
      errors.push(`Could not record agent side for ${agentId}: ${errorMessage(error)}`);
    }
    return true;
  }

  private async reloadIdleAgents(
    paseo: ControlPaseo,
    workspaceId: string,
    side: AgentSide,
    errors: string[],
    targetId?: string | null,
  ): Promise<void> {
    if (!paseo.agents) return;
    let agents: ControlAgentRecord[];
    try {
      agents = await this.listWorkspaceAgents(paseo, workspaceId);
    } catch (error) {
      errors.push(`Could not list agents: ${errorMessage(error)}`);
      return;
    }
    for (const agent of agents) {
      if (agent.archivedAt || !isAtRest(agent.status)) continue;
      if ((agent.backgroundWork?.count ?? 0) > 0 || agent.activeTurn) continue;
      if (agentMatchesSwitch(agent.metadata, side === "container", targetId, workspaceId)) {
        continue;
      }
      await this.reloadAgentIfIdle(paseo, agent.id, side, errors, undefined, targetId);
    }
  }

  async reconcileAgent(
    paseo: ControlPaseo,
    agentId: string,
    workspaceId: string,
  ): Promise<void> {
    if (!paseo.agents) return;
    const previous = this.known.get(workspaceId);
    let record: ControlWorkspaceRecord | null = null;
    try {
      record = await paseo.workspaces.ref(workspaceId).refresh();
    } catch (error) {
      this.log(
        `Could not check workspace ${workspaceId} before moving agent ${agentId}: ${errorMessage(error)}`,
      );
      return;
    }
    if (!record) return;
    const workspace = this.workspaceFromRecord(workspaceId, record, previous?.cwd ?? "");
    const settings = await this.deps.getSettings();
    const target = await this.resolveTarget(paseo, workspace, settings);
    await this.withLock(target.id, async () => {
      let current: ControlWorkspaceRecord | null = null;
      try {
        current = await paseo.workspaces.ref(workspaceId).refresh();
      } catch (error) {
        this.log(
          `Could not check workspace ${workspaceId} before moving agent ${agentId}: ${errorMessage(error)}`,
        );
        return;
      }
      if (!current) return;
      const currentWorkspace = this.workspaceFromRecord(workspaceId, current, workspace.cwd);
      const metadata = currentWorkspace.metadata ?? {};
      const enabled = isContainerEnabled(metadata);
      const untrusted = currentWorkspace.untrusted === true;
      const cwd = currentWorkspace.cwd;
      this.remember(workspaceId, cwd, untrusted, enabled, metadata, currentWorkspace);
      const desired: AgentSide = enabled ? "container" : "host";
      let desiredTargetId: string | null = null;
      let desiredTarget: ContainerTarget | null = null;
      if (enabled) {
        try {
          desiredTarget = await this.resolveTarget(paseo, currentWorkspace, settings);
          desiredTargetId = desiredTarget.id;
        } catch (error) {
          this.log(
            `Could not resolve target for agent ${agentId}: ${errorMessage(error)}`,
          );
          return;
        }
      }
      let fresh: ControlAgentRecord | null = null;
      try {
        fresh = (await paseo.agents!.ref(agentId).refresh())?.agent ?? null;
      } catch (error) {
        this.log(
          `Could not check agent ${agentId} after its turn: ${errorMessage(error)}`,
        );
        return;
      }
      if (!fresh || fresh.archivedAt || fresh.status === "closed") return;
      if (agentMatchesSwitch(fresh.metadata, enabled, desiredTargetId, workspaceId)) {
        if (enabled && desiredTarget) {
          try {
            const docker = this.deps.getDocker(settings);
            await this.reopenCodexAgentAfterRestart(
              paseo,
              fresh,
              workspaceId,
              desiredTarget,
              docker,
            );
          } catch (error) {
            this.log(
              `Could not check the container start for agent ${agentId}: ${errorMessage(error)}`,
            );
          }
        }
        return;
      }
      const errors: string[] = [];
      if (
        !(await this.reloadAgentIfIdle(
          paseo,
          agentId,
          desired,
          errors,
          fresh,
          desiredTargetId,
        ))
      ) {
        // Running or busy agents move when their current work ends.
        for (const error of errors) this.log(error);
      }
    });
  }

  private async reconcileWorkspaceAgents(
    paseo: ControlPaseo,
    workspaceId: string,
    side: AgentSide,
    targetId?: string | null,
  ): Promise<void> {
    if (!paseo.agents) return;
    let agents: ControlAgentRecord[];
    try {
      agents = await this.listWorkspaceAgents(paseo, workspaceId);
    } catch (error) {
      this.log(`Could not list agents for workspace ${workspaceId}: ${errorMessage(error)}`);
      return;
    }
    for (const agent of agents) {
      if (agent.archivedAt || agent.status === "closed") continue;
      if (agentMatchesSwitch(agent.metadata, side === "container", targetId, workspaceId)) {
        continue;
      }
      const errors: string[] = [];
      await this.reloadAgentIfIdle(paseo, agent.id, side, errors, undefined, targetId);
      for (const error of errors) this.log(error);
    }
  }

  private async requireWorkspace(
    paseo: ControlPaseo,
    workspaceId: string,
    fallbackCwd = "",
  ): Promise<{
    workspace: ContainerWorkspace;
    metadata: Record<string, unknown>;
    scripts: ControlScriptRecord[];
  }> {
    const record = await paseo.workspaces.ref(workspaceId).refresh();
    if (!record) throw new Error(`Workspace ${workspaceId} was not found or is not active.`);
    const workspace = this.workspaceFromRecord(workspaceId, record, fallbackCwd);
    if (!workspace.cwd) throw new Error(`Workspace ${workspaceId} has no working directory.`);
    const metadata = workspace.metadata ?? {};
    const untrusted = workspace.untrusted === true;
    const enabled = isContainerEnabled(metadata);
    this.remember(workspaceId, workspace.cwd, untrusted, enabled, metadata, workspace);
    return {
      workspace,
      metadata,
      scripts: record.scripts ?? [],
    };
  }

  private async realPathOrSelf(path: string): Promise<string> {
    try {
      return await realpath(path);
    } catch {
      return path;
    }
  }

  private fallbackEffective(
    overrides: ContainerOverrides,
    settings: ContainerSettingsValues,
    mode: ContainerMode,
  ): ContainerStatus["effective"] {
    const overrideOrigin = mode === "shared" ? ("shared" as const) : ("workspace" as const);
    const memory = overrides.memory ?? settings.memory;
    const cpus = overrides.cpus ?? settings.cpus;
    const pidsLimit = overrides.pidsLimit ?? settings.pidsLimit;
    return {
      image: overrides.image ?? settings.image,
      imageOrigin: overrides.image ? overrideOrigin : "default",
      memory,
      memoryOrigin: overrides.memory ? overrideOrigin : "default",
      cpus,
      cpusOrigin: overrides.cpus !== undefined ? overrideOrigin : "default",
      pidsLimit,
      pidsOrigin: overrides.pidsLimit !== undefined ? overrideOrigin : "default",
    };
  }

  private async effectiveForTarget(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    untrusted: boolean,
  ): Promise<ContainerStatus["effective"]> {
    const layout = await resolveTargetLayout(target);
    const values = await resolveTargetSettings(target, settings, {
      repositoryRoot: layout.top,
      untrusted,
    });
    const overrideOrigin =
      target.mode === "shared" ? ("shared" as const) : ("workspace" as const);
    const origin = (value: "override" | "repository" | "default") =>
      value === "override" ? overrideOrigin : value;
    return {
      image: values.image,
      imageOrigin: origin(values.imageOrigin),
      memory: values.memory,
      memoryOrigin: origin(values.memoryOrigin),
      cpus: values.cpus,
      cpusOrigin: origin(values.cpusOrigin),
      pidsLimit: values.pidsLimit,
      pidsOrigin: origin(values.pidsOrigin),
    };
  }

  private async modeSettingsForWorkspace(
    workspace: ContainerWorkspace,
    settings: ContainerSettingsValues,
  ): Promise<ContainerStatus["modeSettings"]> {
    const metadata = workspace.metadata ?? {};
    const config = parseWorkspaceContainerConfig(metadata);
    const ownOverrides = parseContainerOverrides(config);
    let ownEffective: ContainerStatus["effective"];
    try {
      const ownWorkspace: ContainerWorkspace = {
        ...workspace,
        metadata: {
          ...metadata,
          [CONTAINER_METADATA_KEY]: { ...config, mode: "own" },
        },
      };
      const ownTarget = resolveContainerTarget(ownWorkspace, {
        settings,
        config: { ...config, mode: "own" },
        mode: "own",
        untrusted: workspace.untrusted === true,
      });
      ownEffective = await this.effectiveForTarget(
        ownTarget,
        settings,
        workspace.untrusted === true,
      );
    } catch {
      ownEffective = this.fallbackEffective(ownOverrides, settings, "own");
    }

    const sharedOverrides = parseContainerOverrides(settings.shared);
    let sharedAvailable = true;
    let unavailableReason: string | null = null;
    let sharedTarget: ContainerTarget | null = null;
    if (workspace.untrusted === true) {
      sharedAvailable = false;
      unavailableReason = "Untrusted workspaces always use the own container.";
    } else {
      try {
        const worktreesRoot = await this.worktreesRootFor();
        const sharedWorkspace: ContainerWorkspace = {
          ...workspace,
          metadata: {
            ...metadata,
            [CONTAINER_METADATA_KEY]: { ...config, mode: "shared" },
          },
        };
        sharedTarget = resolveContainerTarget(sharedWorkspace, {
          settings,
          config: { ...config, mode: "shared" },
          mode: "shared",
          untrusted: false,
          worktreesRoot,
          sharedFolders: settings.shared.folders,
          paseoHome: this.paseoHome,
          paseoHomeHash: this.paseoHomeHash,
        });
        await assertSharedWorkspaceInMounts(sharedTarget, workspace);
      } catch (error) {
        sharedAvailable = false;
        unavailableReason = errorMessage(error);
      }
    }
    let sharedEffective: ContainerStatus["effective"];
    if (sharedTarget && sharedAvailable) {
      try {
        sharedEffective = await this.effectiveForTarget(sharedTarget, settings, false);
      } catch (error) {
        sharedEffective = this.fallbackEffective(sharedOverrides, settings, "shared");
        sharedAvailable = false;
        unavailableReason = errorMessage(error);
      }
    } else {
      sharedEffective = this.fallbackEffective(sharedOverrides, settings, "shared");
    }
    return {
      own: { overrides: ownOverrides, effective: ownEffective },
      shared: {
        overrides: sharedOverrides,
        effective: sharedEffective,
        available: sharedAvailable,
        unavailableReason,
      },
    };
  }

  async sharedFolderSuggestions(
    paseo: ControlPaseo,
  ): Promise<{ suggestions: Array<{ path: string; label: string; projectCount: number }> }> {
    let roots: string[] = [];
    try {
      if (paseo.projects) {
        const result = await paseo.projects.list();
        roots = result.projects
          .map((project) => project.projectRootPath)
          .filter((root): root is string => typeof root === "string" && root.length > 0);
      }
    } catch {
      roots = [];
    }
    return {
      suggestions: computeSharedFolderSuggestions(roots, {
        homeDir: homedir(),
        paseoHome: this.paseoHome,
      }),
    };
  }

  async validateSharedFolders(
    folders: string[],
  ): Promise<{ folders: string[]; errors: string[] }> {
    return validateSharedFoldersOnDisk(folders, {
      paseoHome: this.paseoHome,
      homeDir: homedir(),
    });
  }

  private async listProjects(
    paseo: ControlPaseo,
  ): Promise<
    Array<{
      id: string | null;
      rootPath: string | null;
      displayName: string | null;
    }>
  > {
    try {
      const result = await paseo.projects?.list();
      return (result?.projects ?? []).map((project) => ({
        id: project.projectId ?? project.id ?? null,
        rootPath: project.projectRootPath ?? null,
        displayName:
          project.projectCustomName?.trim() ||
          project.projectDisplayName?.trim() ||
          (project.projectRootPath ? basename(project.projectRootPath) : null),
      }));
    } catch {
      return [];
    }
  }

  async projectImageContext(
    paseo: ControlPaseo,
    input: { projectId?: string | null; projectRootPath?: string | null },
  ): Promise<{
    projectId: string | null;
    projectName: string | null;
    projectRootPath: string | null;
    defaultImage: string;
    remembered: string | null;
    detected: { image: string; label: string; file: string } | null;
    repository:
      | { kind: "image"; image: string }
      | { kind: "dockerfile" }
      | null;
  }> {
    const settings = await this.deps.getSettings();
    const projectImages = (await this.deps.projectImages?.list()) ?? {};
    const projects = await this.listProjects(paseo);
    const projectId = input.projectId?.trim() || null;
    const match = projectId
      ? projects.find((project) => project.id === projectId)
      : undefined;
    const projectRootPath =
      input.projectRootPath?.trim() || match?.rootPath || null;
    let detected: { image: string; label: string; file: string } | null = null;
    if (projectRootPath) {
      try {
        const entries = await readdir(projectRootPath, { withFileTypes: true });
        const names = entries
          .filter((entry) => !entry.isDirectory())
          .map((entry) => entry.name);
        const hit = detectImage(names);
        if (hit) {
          detected = {
            image: hit.entry.image,
            label: hit.entry.label,
            file: hit.file,
          };
        }
      } catch {
        detected = null;
      }
    }
    let repository:
      | { kind: "image"; image: string }
      | { kind: "dockerfile" }
      | null = null;
    if (projectRootPath) {
      try {
        if (await repositoryHasContainerFile(projectRootPath)) {
          const repoImage = await readRepositoryImage(projectRootPath, false).catch(
            () => null,
          );
          repository =
            repoImage?.kind === "image"
              ? { kind: "image", image: repoImage.image }
              : { kind: "dockerfile" };
        }
      } catch {
        repository = null;
      }
    }
    return {
      projectId: projectId ?? match?.id ?? null,
      projectName: match?.displayName ?? projectId,
      projectRootPath,
      defaultImage: settings.image,
      remembered: projectId ? projectImages[projectId] ?? null : null,
      detected,
      repository,
    };
  }

  async rememberedProjectImages(
    paseo: ControlPaseo,
  ): Promise<{
    items: Array<{ projectId: string; projectName: string; image: string }>;
  }> {
    const projectImages = (await this.deps.projectImages?.list()) ?? {};
    const projects = await this.listProjects(paseo);
    const names = new Map(
      projects
        .filter((project): project is { id: string; rootPath: string | null; displayName: string | null } => project.id !== null)
        .map((project) => [project.id, project.displayName ?? project.id]),
    );
    return {
      items: Object.entries(projectImages)
        .map(([projectId, image]) => ({
          projectId,
          projectName: names.get(projectId) ?? projectId,
          image,
        }))
        .sort(
          (left, right) =>
            left.projectName.localeCompare(right.projectName) ||
            left.projectId.localeCompare(right.projectId),
        ),
    };
  }

  async imageDownloadInfo(image: string): Promise<{
    image: string;
    present: boolean;
    approved: boolean;
    registry: string;
    needsApproval: boolean;
  }> {
    const trimmed = image.trim();
    const settings = await this.deps.getSettings();
    const docker = this.deps.getDocker(settings);
    const inspect = await docker.run(["image", "inspect", trimmed]);
    const present = inspect.exitCode === 0;
    const approved = this.deps.downloads
      ? await this.deps.downloads.isImageApproved(trimmed)
      : false;
    return {
      image: trimmed,
      present,
      approved,
      registry: imageRegistryHost(trimmed),
      needsApproval: !present && !approved,
    };
  }

  async startApprovedDownload(paseo: ControlPaseo, workspaceId: string): Promise<void> {
    this.rememberPaseo(paseo);
    const current = await this.requireWorkspace(paseo, workspaceId);
    if (!isContainerEnabled(current.metadata)) {
      await this.requestTurnOn(paseo, workspaceId);
      return;
    }
    const settings = await this.deps.getSettings();
    const docker = this.deps.getDocker(settings);
    const target = await this.resolveTarget(paseo, current.workspace, settings);
    void this.ensureTarget(target, { settings, docker }).catch((error) => {
      this.log(
        `Could not start the approved download for workspace ${workspaceId}: ${errorMessage(error)}`,
      );
    });
  }

  async status(
    paseo: ControlPaseo,
    workspaceId: string,
    options: { errors?: string[]; record?: ControlWorkspaceRecord } = {},
  ): Promise<ContainerStatus> {
    this.rememberPaseo(paseo);
    void this.maybeCleanupOrphans(paseo);
    const errors = [...(options.errors ?? [])];
    const record =
      options.record ?? (await paseo.workspaces.ref(workspaceId).refresh());
    if (!record) throw new Error(`Workspace ${workspaceId} was not found or is not active.`);
    const workspace = this.workspaceFromRecord(workspaceId, record);
    const metadata = workspace.metadata ?? {};
    const untrusted = workspace.untrusted === true;
    const enabled = isContainerEnabled(metadata);
    this.remember(workspaceId, workspace.cwd, untrusted, enabled, metadata, workspace);
    let settings: ContainerSettingsValues;
    try {
      settings = await this.deps.getSettings();
    } catch (error) {
      throw new Error(`Could not read settings: ${errorMessage(error)}`);
    }
    let target: ContainerTarget;
    try {
      target = await this.resolveTarget(paseo, workspace, settings);
    } catch (error) {
      errors.push(errorMessage(error));
      const worktreesRoot = await this.worktreesRootFor().catch(() => null);
      target = resolveContainerTarget(workspace, {
        settings,
        untrusted,
        worktreesRoot,
        sharedFolders: settings.shared.folders,
        paseoHome: this.paseoHome,
        paseoHomeHash: this.paseoHomeHash,
      });
    }

    let containerExists = false;
    let containerRunning = false;
    let inUse = false;
    let inUseReasons: string[] = [];
    let agents: ControlAgentRecord[] = [];
    let openTerminals = 0;
    let downloadingImage =
      this.deps.manager.isDownloadingContainer?.(target.containerName) === true;
    let fileProgress: string | null = null;
    if (enabled) {
      try {
        const failureFile = failureFilePath(this.deps.failureDir, target.containerName);
        try {
          const content = await readFile(failureFile, "utf8");
          const progress = progressMessageFromContent(content);
          if (progress !== null) {
            fileProgress = progress;
            downloadingImage = isDownloadingContent(content);
          } else {
            const failureMessage = failureMessageFromContent(content);
            if (failureMessage && !errors.includes(failureMessage)) {
              errors.push(failureMessage);
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            // Failure information is best-effort.
          }
        }
      } catch {
        // Ignore unreadable failure files.
      }
    }
    const managerPreparation = this.deps.manager.preparation?.(target.id) ?? null;
    const preparation: ContainerStatus["preparation"] =
      managerPreparation ??
      (fileProgress !== null
        ? { message: fileProgress, cancellable: enabled === true }
        : null);
    if (
      preparation &&
      (preparation.message.startsWith("Downloading image") ||
        preparation.message.startsWith("Building image"))
    ) {
      downloadingImage = true;
    }
    try {
      const docker = this.deps.getDocker(settings);
      const state = await this.containerState(target, docker);
      containerExists = state.exists;
      containerRunning = state.running;
      try {
        agents = await this.listWorkspaceAgents(paseo, workspaceId);
      } catch (error) {
        errors.push(`Could not read agents: ${errorMessage(error)}`);
      }
      if (state.exists) {
        const usage = await this.evaluateUsage(paseo, target, {
          docker,
          containerRunning: state.running,
          ignoreEnabledWorkspaceIds: [workspaceId],
          settings,
        });
        inUse = usage.inUse;
        inUseReasons = usage.reasons;
        openTerminals = usage.details.terminalsByWorkspace[workspaceId] ?? 0;
        if (usage.errors.length > 0) errors.push(...usage.errors);
      }
    } catch (error) {
      errors.push(errorMessage(error));
    }

    const modeSettings = await this.modeSettingsForWorkspace(workspace, settings);
    if (
      target.mode === "shared" &&
      !modeSettings.shared.available &&
      modeSettings.shared.unavailableReason &&
      !errors.includes(modeSettings.shared.unavailableReason)
    ) {
      errors.push(modeSettings.shared.unavailableReason);
    }
    const effective = modeSettings[target.mode].effective;
    const overrides = {
      source: target.mode === "shared" ? ("shared" as const) : ("workspace" as const),
      values:
        target.mode === "shared"
          ? modeSettings.shared.overrides
          : modeSettings.own.overrides,
    };
    let pendingChanges: string[] = [];
    let pendingReason: string | null = null;
    let imageDownload: ContainerStatus["imageDownload"] = null;
    let codexEnabled = false;
    try {
      codexEnabled = (await this.deps.downloads?.isCodexEnabled()) ?? false;
    } catch {
      codexEnabled = false;
    }
    let memoryBudget: ContainerStatus["memoryBudget"] = {
      totalBytes: null,
      usedBytes: 0,
      overBudget: false,
    };
    try {
      const docker = this.deps.getDocker(settings);
      pendingReason = this.deps.manager.pendingReason?.(target.id) ?? null;
      if (this.deps.manager.pendingChanges) {
        pendingChanges = await this.deps.manager.pendingChanges(target, settings, docker);
      }
      imageDownload = await this.resolveImageDownloadRequirement(target, settings, docker);
      if (this.deps.manager.memoryBudget) {
        memoryBudget = await this.deps.manager.memoryBudget(docker);
      }
      if (containerExists && !containerRunning) {
        this.clearPendingApply(target.id);
      } else if (containerExists && containerRunning && pendingChanges.length > 0 && enabled) {
        if (imageDownload) {
          this.clearPendingApply(target.id);
        } else {
          this.schedulePendingApply(target);
        }
      }
    } catch {
      // Pending and budget information are best-effort display data.
    }

    const runningAgents = agents.filter(
      (agent) =>
        !agent.archivedAt &&
        agent.status !== "closed" &&
        (agent.status === "running" || agent.activeTurn != null),
    ).length;
    const runningScripts = (record.scripts ?? []).filter(
      (script) => script.lifecycle === "running",
    ).length;
    const codexAgentOpen = agents.some(
      (agent) =>
        !agent.archivedAt &&
        agent.status !== "closed" &&
        isCodexProvider(agentProviderType(agent)),
    );
    return {
      workspaceId,
      enabled,
      turningOn: this.turnOns.has(workspaceId),
      turnOnError: this.turnOnErrors.get(workspaceId) ?? null,
      containerTargetId: target.id,
      containerName: target.containerName,
      containerExists,
      containerRunning,
      pendingAgents: countPendingAgents(agents, enabled, target.id, workspaceId),
      runningAgents,
      openTerminals,
      runningScripts,
      inUse,
      inUseReasons,
      downloadingImage,
      imageDownload,
      codexAgentOpen,
      codexEnabled,
      errors,
      mode: target.mode,
      effective,
      overrides,
      modeSettings,
      pendingChanges,
      pendingReason,
      preparation,
      memoryBudget,
    };
  }

  private async targetWantedByEnabledWorkspace(
    paseo: ControlPaseo,
    target: ContainerTarget,
    settings: ContainerSettingsValues,
  ): Promise<boolean> {
    if (
      [...this.turnOns.values()].some(
        (entry) => !entry.cancelled && entry.target.id === target.id,
      )
    ) {
      return true;
    }
    if (target.mode === "shared") {
      try {
        const members = await this.activeSharedMembers(paseo, settings);
        return members.some((workspace) => isContainerEnabled(workspace.metadata ?? {}));
      } catch {
        return true;
      }
    }
    const workspaceId = target.workspaces[0]?.id ?? target.id;
    let record: ControlWorkspaceRecord | null = null;
    try {
      record = await paseo.workspaces.ref(workspaceId).refresh();
    } catch {
      return true;
    }
    if (!record || record.archivedAt || record.archivingAt) return false;
    if (!isContainerEnabled(record.metadata ?? {})) return false;
    const workspace = this.workspaceFromRecord(workspaceId, record);
    const mode = effectiveContainerMode(
      parseWorkspaceContainerConfig(workspace.metadata ?? {}),
      settings,
      workspace.untrusted === true,
      true,
    );
    const desiredId = mode === "shared" ? "shared" : workspace.id;
    return desiredId === target.id;
  }

  private async reopenIdleCodexAgents(
    paseo: ControlPaseo,
    target: ContainerTarget,
    excludeAgentId?: string,
    startedAt?: string | null,
  ): Promise<void> {
    if (!paseo.agents) return;
    let containerStart = startedAt;
    if (containerStart === undefined) {
      try {
        const docker = this.deps.getDocker(await this.deps.getSettings());
        containerStart = (await this.deps.manager.containerStartedAt?.(target, docker)) ?? null;
      } catch {
        containerStart = null;
      }
    }
    // A launch knows only its own workspace; a shared container may have several.
    let { workspaces } = target;
    try {
      ({ workspaces } = await this.refreshTargetMembers(paseo, target, await this.deps.getSettings()));
    } catch (error) {
      this.log(`Could not list agents after container recreation: ${errorMessage(error)}`);
    }
    const seen = new Set<string>();
    for (const workspace of workspaces) {
      let agents: ControlAgentRecord[];
      try {
        agents = await this.listWorkspaceAgents(paseo, workspace.id);
      } catch (error) {
        this.log(`Could not list agents after container recreation: ${errorMessage(error)}`);
        continue;
      }
      for (const agent of agents) {
        if (agent.id === excludeAgentId) continue;
        if (seen.has(agent.id)) continue;
        seen.add(agent.id);
        if (agent.archivedAt || !isAtRest(agent.status)) continue;
        if ((agent.backgroundWork?.count ?? 0) > 0 || agent.activeTurn) continue;
        const provider = agentProviderType(agent);
        if (!isCodexProvider(provider)) continue;
        if (effectiveAgentTarget(agent.metadata, workspace.id) !== target.id) continue;
        const errors: string[] = [];
        await this.reloadAgentIfIdle(
          paseo,
          agent.id,
          "container",
          errors,
          undefined,
          target.id,
          containerStart ?? null,
        );
        for (const error of errors) this.log(error);
      }
    }
  }

  private async reopenCodexAgentAfterRestart(
    paseo: ControlPaseo,
    agent: ControlAgentRecord,
    workspaceId: string,
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<void> {
    if (!isCodexProvider(agentProviderType(agent))) return;
    if (effectiveAgentSide(agent.metadata) !== "container") return;
    if (effectiveAgentTarget(agent.metadata, workspaceId) !== target.id) return;
    const startedAt = (await this.deps.manager.containerStartedAt?.(target, docker)) ?? null;
    if (!startedAt) return;
    const recorded = agentContainerStartedAtFromMetadata(agent.metadata);
    if (!recorded) {
      if (paseo.agents) {
        await paseo.agents
          .ref(agent.id)
          .setMetadata({ [AGENT_CONTAINER_STARTED_METADATA_KEY]: startedAt })
          .catch((error) => {
            this.log(`Could not record container start for agent ${agent.id}: ${errorMessage(error)}`);
          });
      }
      return;
    }
    if (recorded === startedAt) return;
    const errors: string[] = [];
    await this.reloadAgentIfIdle(
      paseo,
      agent.id,
      "container",
      errors,
      agent,
      target.id,
      startedAt,
    );
    for (const error of errors) this.log(error);
  }

  private async evaluateUsage(
    paseo: ControlPaseo,
    target: ContainerTarget,
    options: {
      docker: DockerCli;
      containerRunning?: boolean;
      ignoreEnabledWorkspaceIds?: string[];
      ignoreWorkspaceUse?: boolean;
      activeWorkspaces?: ContainerWorkspace[];
      settings?: ContainerSettingsValues;
      agentUsage?: "all" | "running";
    },
  ): Promise<TargetUsageResult> {
    const reasons: string[] = [];
    const errors: string[] = [];
    let unknown = false;
    let nonIdleProcesses = 0;
    let terminals = 0;
    const terminalsByWorkspace: Record<string, number> = {};
    const agentDetails: TargetUsageDetails["agents"] = [];
    const seenAgents = new Set<string>();
    const now = Date.now();
    this.purgeExpired(now);

    if (options.containerRunning !== false) {
      const processes = await listContainerProcesses(options.docker, target.containerName);
      if (processes === null) {
        reasons.push("could not inspect processes in the container");
        errors.push("Could not inspect processes in the container");
        unknown = true;
      } else {
        nonIdleProcesses = processes.filter(
          (process) => !isIdleContainerProcess(process.command),
        ).length;
        if (nonIdleProcesses > 0) {
          reasons.push("processes are running in the container");
        }
        terminals = countContainerTerminals(processes);
        for (const workspace of target.workspaces) {
          terminalsByWorkspace[workspace.id] = countContainerTerminals(processes, workspace.id);
        }
      }
    }

    const workspaceIds = target.workspaces.map((workspace) => workspace.id);
    let agentWorkspaceIds = workspaceIds;
    if (target.mode === "shared") {
      try {
        const activeWorkspaces =
          options.activeWorkspaces ?? (await this.listActiveWorkspaces(paseo));
        agentWorkspaceIds = [
          ...new Set([...workspaceIds, ...activeWorkspaces.map((member) => member.id)]),
        ];
      } catch (error) {
        errors.push(`Could not inspect agents: ${errorMessage(error)}`);
        reasons.push("could not inspect agents");
        unknown = true;
      }
    }
    const ignoredEnabled = new Set(options.ignoreEnabledWorkspaceIds ?? []);
    if (
      !options.ignoreWorkspaceUse &&
      target.mode === "shared" &&
      target.workspaces.some(
        (workspace) =>
          !ignoredEnabled.has(workspace.id) &&
          isContainerEnabled(workspace.metadata ?? {}) &&
          effectiveContainerMode(
            parseWorkspaceContainerConfig(workspace.metadata ?? {}),
            options.settings ?? { defaultMode: "own" },
            workspace.untrusted === true,
          ) === "shared",
      )
    ) {
      reasons.push("a workspace still uses this shared container");
    }
    for (const workspaceId of agentWorkspaceIds) {
      if (paseo.agents) {
        try {
          const agents = await this.listWorkspaceAgents(paseo, workspaceId);
          const containerAgents = agents.filter((agent) => {
            if (agent.archivedAt || agent.status === "closed") return false;
            if (effectiveAgentSide(agent.metadata) !== "container") return false;
            if (effectiveAgentTarget(agent.metadata, workspaceId) !== target.id) return false;
            if (
              options.agentUsage === "running" &&
              agent.status !== "running" &&
              agent.activeTurn == null
            ) {
              return false;
            }
            return true;
          });
          if (containerAgents.length > 0) {
            reasons.push(
              `${containerAgents.length} agent${containerAgents.length === 1 ? "" : "s"} open in the container`,
            );
            for (const agent of containerAgents) {
              if (seenAgents.has(agent.id)) continue;
              seenAgents.add(agent.id);
              const provider = agentProviderType(agent) ?? "";
              const running = agent.status === "running" || agent.activeTurn != null;
              agentDetails.push({
                id: agent.id,
                workspaceId: agent.workspaceId ?? workspaceId,
                provider,
                status: agent.status,
                running,
                codex: isCodexProvider(provider),
              });
            }
          }
        } catch (error) {
          reasons.push("could not inspect agents");
          errors.push(`Could not inspect agents: ${errorMessage(error)}`);
          unknown = true;
        }
      }
    }

    const pendingMarkers = [...this.terminalMarkers.values()].filter((marker) =>
      workspaceIds.includes(marker.workspaceId),
    ).length;
    if (pendingMarkers > 0) reasons.push("a container terminal is being prepared");
    const graceUntil = this.terminalGrace.get(target.id);
    const opening = graceUntil !== undefined && graceUntil > now;
    if (opening) {
      reasons.push("a container terminal is opening");
    }

    return {
      inUse: unknown || reasons.length > 0,
      reasons: [...new Set(reasons)],
      errors,
      details: {
        processes: nonIdleProcesses,
        agents: agentDetails,
        terminals,
        terminalsByWorkspace,
        pendingTerminals: pendingMarkers + (opening ? 1 : 0),
      },
    };
  }

  async cancelPreparation(
    paseo: ControlPaseo,
    workspaceId: string,
  ): Promise<ContainerStatus> {
    this.rememberPaseo(paseo);
    const current = await this.requireWorkspace(paseo, workspaceId);
    if (isContainerEnabled(current.metadata)) {
      return this.status(paseo, workspaceId);
    }
    const entry = this.turnOns.get(workspaceId);
    if (!entry) return this.status(paseo, workspaceId);
    entry.cancelled = true;
    this.turnOns.delete(workspaceId);
    const settings = await this.deps.getSettings().catch(() => null);
    if (!(await this.hasOtherTurnOnDemand(paseo, entry.target, workspaceId, settings))) {
      await this.deps.manager.cancelPreparation?.(entry.target).catch(() => {});
    }
    // The container may already have started: stop it once nothing uses or wants it.
    this.scheduleDeferredRemoval(paseo, workspaceId, entry.target, true);
    return this.status(paseo, workspaceId);
  }

  private async hasOtherTurnOnDemand(
    paseo: ControlPaseo,
    target: ContainerTarget,
    excludeWorkspaceId: string,
    settings: ContainerSettingsValues | null,
  ): Promise<boolean> {
    for (const entry of this.turnOns.values()) {
      if (
        entry.workspaceId !== excludeWorkspaceId &&
        !entry.cancelled &&
        entry.target.id === target.id
      ) {
        return true;
      }
    }
    if (target.mode === "shared") {
      if (!settings) return true;
      try {
        const members = await this.activeSharedMembers(paseo, settings);
        return members.some(
          (member) =>
            member.id !== excludeWorkspaceId && isContainerEnabled(member.metadata ?? {}),
        );
      } catch {
        return true;
      }
    }
    return false;
  }

  private async endPendingTurnOn(
    paseo: ControlPaseo,
    workspaceId: string,
    options: { clearError?: boolean } = {},
  ): Promise<void> {
    const entry = this.turnOns.get(workspaceId);
    if (entry) {
      entry.cancelled = true;
      this.turnOns.delete(workspaceId);
      const settings = await this.deps.getSettings().catch(() => null);
      if (!(await this.hasOtherTurnOnDemand(paseo, entry.target, workspaceId, settings))) {
        await this.deps.manager.cancelPreparation?.(entry.target).catch(() => {});
      }
    }
    if (options.clearError) this.turnOnErrors.delete(workspaceId);
  }

  private async abortPreparationIfUnwanted(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    settings: ContainerSettingsValues,
  ): Promise<void> {
    if (await this.hasOtherTurnOnDemand(paseo, target, workspaceId, settings)) return;
    await this.deps.manager.cancelPreparation?.(target).catch(() => {});
  }

  async requestTurnOn(
    paseo: ControlPaseo,
    workspaceId: string,
  ): Promise<ContainerStatus> {
    this.rememberPaseo(paseo);
    const settings = await this.deps.getSettings();
    const current = await this.requireWorkspace(paseo, workspaceId);
    this.turnOnErrors.delete(workspaceId);
    if (isContainerEnabled(current.metadata)) {
      return this.status(paseo, workspaceId);
    }
    if (this.turnOns.has(workspaceId)) {
      return this.status(paseo, workspaceId);
    }
    const target = await this.resolveTarget(paseo, current.workspace, settings);
    const entry: PendingTurnOn = { workspaceId, target, cancelled: false };
    this.turnOns.set(workspaceId, entry);
    void this.runTurnOn(this.deps.serverPaseo ?? paseo, entry).catch((error) => {
      if (!entry.cancelled && !this.aborted) {
        this.log(`Turn-on failed for workspace ${workspaceId}: ${errorMessage(error)}`);
      }
    });
    return this.status(paseo, workspaceId);
  }

  private async runTurnOn(paseo: ControlPaseo, entry: PendingTurnOn): Promise<void> {
    const { workspaceId } = entry;
    let target = entry.target;
    try {
      if (entry.cancelled || this.aborted || this.turnOns.get(workspaceId) !== entry) {
        return;
      }
      const settings = await this.deps.getSettings();
      const current = await this.requireWorkspace(paseo, workspaceId);
      if (entry.cancelled || this.aborted || this.turnOns.get(workspaceId) !== entry) {
        return;
      }
      if (isContainerEnabled(current.metadata)) {
        if (this.turnOns.get(workspaceId) === entry) this.turnOns.delete(workspaceId);
        return;
      }
      target = await this.resolveTarget(paseo, current.workspace, settings);
      entry.target = target;
      await this.assertTargetAccess(target, current.workspace);
      const docker = this.deps.getDocker(settings);
      if (entry.cancelled || this.aborted || this.turnOns.get(workspaceId) !== entry) {
        return;
      }
      const result = await this.ensureTarget(target, { settings, docker });
      if (entry.cancelled || this.aborted || this.turnOns.get(workspaceId) !== entry) {
        return;
      }
      const changed = await this.withLock(target.id, async () => {
        if (entry.cancelled || this.aborted || this.turnOns.get(workspaceId) !== entry) {
          return;
        }
        const refreshed = await this.requireWorkspace(paseo, workspaceId);
        if (isContainerEnabled(refreshed.metadata)) {
          if (this.turnOns.get(workspaceId) === entry) this.turnOns.delete(workspaceId);
          return;
        }
        const wanted = await this.resolveTarget(paseo, refreshed.workspace);
        // The choice changed meanwhile: prepare that one without holding the lock.
        if (wanted.containerName !== result.containerName) return true;
        await this.setEnabledLocked(paseo, workspaceId, true, { ensureResult: result });
        if (this.turnOns.get(workspaceId) === entry) this.turnOns.delete(workspaceId);
        this.turnOnErrors.delete(workspaceId);
      });
      if (changed) await this.runTurnOn(paseo, entry);
    } catch (error) {
      if (entry.cancelled || this.aborted || this.turnOns.get(workspaceId) !== entry) {
        return;
      }
      this.turnOns.delete(workspaceId);
      this.turnOnErrors.set(workspaceId, errorMessage(error));
      try {
        const settings = await this.deps.getSettings();
        const current = await this.requireWorkspace(paseo, workspaceId);
        if (!isContainerEnabled(current.metadata)) {
          const refreshedTarget = await this.resolveTarget(paseo, current.workspace, settings);
          await this.withLock(refreshedTarget.id, () =>
            this.removeTargetIfUnused(paseo, workspaceId, refreshedTarget, {
              archived: false,
              stopOnly: true,
            }),
          );
        }
      } catch {
        // The original turn-on error is what the user needs to see.
      }
      this.log(`Could not turn on workspace ${workspaceId}: ${errorMessage(error)}`);
    }
  }

  async setEnabled(
    paseo: ControlPaseo,
    workspaceId: string,
    enabled: boolean,
  ): Promise<ContainerStatus> {
    this.rememberPaseo(paseo);
    const initialSettings = await this.deps.getSettings();
    const initial = await this.requireWorkspace(paseo, workspaceId);
    const initialTarget = await this.resolveTarget(paseo, initial.workspace, initialSettings);
    return this.withLock(initialTarget.id, () =>
      this.setEnabledLocked(paseo, workspaceId, enabled),
    );
  }

  /** Caller must already hold the target lock. */
  async setEnabledUnderLock(
    paseo: ControlPaseo,
    workspaceId: string,
    enabled: boolean,
    options: { skipRemoval?: boolean; ensureResult?: EnsureResult } = {},
  ): Promise<ContainerStatus> {
    this.rememberPaseo(paseo);
    return this.setEnabledLocked(paseo, workspaceId, enabled, options);
  }

  private async setEnabledLocked(
    paseo: ControlPaseo,
    workspaceId: string,
    enabled: boolean,
    options: { skipRemoval?: boolean; ensureResult?: EnsureResult } = {},
  ): Promise<ContainerStatus> {
    const settings = await this.deps.getSettings();
    const docker = this.deps.getDocker(settings);
    if (!enabled) {
      await this.endPendingTurnOn(paseo, workspaceId);
    }
    const current = await this.requireWorkspace(paseo, workspaceId);
    const workspace = current.workspace;
    let target = await this.resolveTarget(paseo, workspace, settings);
    const errors: string[] = [];
    if (enabled) {
      const result =
        options.ensureResult && options.ensureResult.containerName === target.containerName
          ? options.ensureResult
          : await this.ensureTarget(target, { settings, docker });
      const nextConfig = parseContainerOverrides(parseWorkspaceContainerConfig(workspace.metadata));
      const metadataValue = this.workspaceConfigValue(target.mode, nextConfig);
      await paseo.workspaces.ref(workspaceId).setMetadata({
        [ENABLED_METADATA_KEY]: true,
        [CONTAINER_METADATA_KEY]: metadataValue,
      });
      const nextMetadata = {
        ...current.metadata,
        [ENABLED_METADATA_KEY]: true,
        ...(metadataValue ? { [CONTAINER_METADATA_KEY]: metadataValue } : {}),
      };
      const nextWorkspace = { ...workspace, metadata: nextMetadata };
      this.remember(
        workspaceId,
        workspace.cwd,
        workspace.untrusted === true,
        true,
        nextMetadata,
        nextWorkspace,
      );
      this.clearDeferredRemoval(target.id);
      this.schedulePendingApplyIfNeeded(target, result);
      await this.reloadIdleAgents(paseo, workspaceId, "container", errors, target.id);
    } else {
      await paseo.workspaces.ref(workspaceId).setMetadata({
        [ENABLED_METADATA_KEY]: false,
      });
      const refreshed = await this.requireWorkspace(paseo, workspaceId);
      const offWorkspace = refreshed.workspace;
      target = await this.resolveTarget(paseo, offWorkspace, settings);
      this.remember(
        workspaceId,
        offWorkspace.cwd,
        offWorkspace.untrusted === true,
        false,
        refreshed.metadata,
        offWorkspace,
      );
      await this.abortPreparationIfUnwanted(paseo, workspaceId, target, settings);
      await this.reloadIdleAgents(paseo, workspaceId, "host", errors, null);
      if (!options.skipRemoval) {
        const stopOnly =
          target.mode === "shared" || settings.turnOffBehavior !== "delete";
        const result = await this.removeTargetIfUnused(paseo, workspaceId, target, {
          archived: false,
          stopOnly,
        });
        errors.push(...result.errors);
      }
    }
    const record = await paseo.workspaces.ref(workspaceId).refresh();
    return this.status(paseo, workspaceId, {
      errors,
      ...(record ? { record } : {}),
    });
  }

  /** Stops the container now, or later when its last user is gone. Caller holds the lock. */
  async stopWhenUnusedUnderLock(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
  ): Promise<void> {
    await this.removeTargetIfUnused(paseo, workspaceId, target, { stopOnly: true });
  }

  private workspaceConfigValue(
    mode: ContainerMode | undefined,
    overrides: ContainerOverrides,
  ): Record<string, unknown> | null {
    const value: Record<string, unknown> = {};
    if (mode) value.mode = mode;
    if (overrides.image !== undefined) value.image = overrides.image;
    if (overrides.memory !== undefined) value.memory = overrides.memory;
    if (overrides.cpus !== undefined) value.cpus = overrides.cpus;
    if (overrides.pidsLimit !== undefined) value.pidsLimit = overrides.pidsLimit;
    return Object.keys(value).length > 0 ? value : null;
  }

  private configMetadata(
    metadata: Record<string, unknown>,
    mode: ContainerMode | undefined,
    overrides: ContainerOverrides,
  ): Record<string, unknown> {
    const next = { ...metadata };
    const value = this.workspaceConfigValue(mode, overrides);
    if (value === null) delete next[CONTAINER_METADATA_KEY];
    else next[CONTAINER_METADATA_KEY] = value;
    return next;
  }

  private scheduleRetirement(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    stopOnly = false,
  ): void {
    this.scheduleDeferredRemoval(paseo, workspaceId, target, stopOnly);
    const entry = this.deferredRemovals.get(target.id);
    if (entry) entry.retire = true;
  }

  async applyConfigOverrides(
    paseo: ControlPaseo,
    workspaceId: string,
    patch: ContainerOverridesPatch,
  ): Promise<{ applied: boolean }> {
    this.rememberPaseo(paseo);
    const initialSettings = await this.deps.getSettings();
    const initial = await this.requireWorkspace(paseo, workspaceId);
    const initialTarget = await this.resolveTarget(paseo, initial.workspace, initialSettings);
    return this.withLock(initialTarget.id, async () => {
      const settings = await this.deps.getSettings();
      const { workspace } = await this.requireWorkspace(paseo, workspaceId);
      const target = await this.resolveTarget(paseo, workspace, settings);
      const currentOverrides = targetOverrides(target, settings);
      const nextOverrides = applyContainerOverridesPatch(currentOverrides, patch);
      const validation = containerOverridesValidationError(nextOverrides);
      if (validation) throw new Error(validation);
      let candidateSettings = settings;
      let candidateTarget = target;
      if (target.mode === "shared") {
        candidateSettings = {
          ...settings,
          shared: { folders: settings.shared.folders, ...nextOverrides },
        };
        candidateTarget = { ...target };
      } else {
        const config = parseWorkspaceContainerConfig(workspace.metadata);
        const metadata = this.configMetadata(
          workspace.metadata ?? {},
          config.mode,
          nextOverrides,
        );
        candidateTarget = await this.resolveTarget(
          paseo,
          { ...workspace, metadata },
          settings,
        );
      }
      const docker = this.deps.getDocker(candidateSettings);
      if (this.deps.manager.applyTargetLimits) {
        await this.deps.manager.applyTargetLimits(
          candidateTarget,
          candidateSettings,
          docker,
        );
      } else {
        await buildTargetSpec(candidateTarget, candidateSettings);
      }
      return { applied: true };
    });
  }

  private async resolveImageDownloadRequirement(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    docker: DockerCli,
  ): Promise<{
    kind: "image" | "dockerfile";
    image: string;
    registry: string | null;
    dockerfile: string | null;
  } | null> {
    try {
      const layout = await resolveTargetLayout(target);
      const values = await resolveTargetSettings(target, settings, {
        repositoryRoot: layout.top,
        untrusted:
          target.mode === "shared" ? false : target.workspaces[0]?.untrusted === true,
      });
      const inspect = await docker.run(["image", "inspect", values.image]);
      if (inspect.exitCode === 0) return null;
      const approved = this.deps.downloads
        ? await this.deps.downloads.isImageApproved(values.image)
        : false;
      if (approved) return null;
      return {
        kind: values.build ? "dockerfile" : "image",
        image: values.image,
        registry: values.build ? null : imageRegistryHost(values.image),
        dockerfile: values.build?.dockerfile ?? null,
      };
    } catch {
      return null;
    }
  }

  async updateWorkspaceConfig(
    paseo: ControlPaseo,
    workspaceId: string,
    input: { mode?: ContainerMode; overrides?: ContainerOverridesPatch },
  ): Promise<ContainerStatus> {
    this.rememberPaseo(paseo);
    const initialSettings = await this.deps.getSettings();
    const initial = await this.requireWorkspace(paseo, workspaceId);
    const initialOldTarget = await this.resolveTarget(paseo, initial.workspace, initialSettings);
    const initialConfig = parseWorkspaceContainerConfig(initial.workspace.metadata);
    const initialNextOverrides = applyContainerOverridesPatch(
      parseContainerOverrides(initialConfig),
      input.overrides ?? {},
    );
    const initialNextMode = input.mode ?? initialConfig.mode;
    const initialMetadata = this.configMetadata(
      initial.workspace.metadata ?? {},
      initialNextMode,
      initialNextOverrides,
    );
    const initialCandidateTarget = await this.resolveTarget(
      paseo,
      { ...initial.workspace, metadata: initialMetadata },
      initialSettings,
    );
    return this.withLocks(
      [initialOldTarget.id, initialCandidateTarget.id],
      async () => {
        const settings = await this.deps.getSettings();
        const docker = this.deps.getDocker(settings);
        const { workspace } = await this.requireWorkspace(paseo, workspaceId);
        const oldConfig = parseWorkspaceContainerConfig(workspace.metadata);
        const oldOverrides = parseContainerOverrides(oldConfig);
        const nextOverrides = applyContainerOverridesPatch(
          oldOverrides,
          input.overrides ?? {},
        );
        const validation = containerOverridesValidationError(nextOverrides);
        if (validation) throw new Error(validation);
        const nextMode = input.mode ?? oldConfig.mode;
        if (nextMode === "shared" && workspace.untrusted === true) {
          throw new Error("Untrusted workspaces always use the own container.");
        }
        const oldTarget = await this.resolveTarget(paseo, workspace, settings);
        const enabledBefore = isContainerEnabled(workspace.metadata ?? {});
        const nextMetadata = this.configMetadata(
          workspace.metadata ?? {},
          nextMode ??
            (enabledBefore
              ? effectiveContainerMode(oldConfig, settings, workspace.untrusted === true, true)
              : undefined),
          nextOverrides,
        );
        const candidateWorkspace: ContainerWorkspace = {
          ...workspace,
          metadata: nextMetadata,
        };
        const candidateTarget = await this.resolveTarget(
          paseo,
          candidateWorkspace,
          settings,
        );
        const storedMode =
          nextMode ?? (enabledBefore ? candidateTarget.mode : undefined);
        const finalMetadata = this.configMetadata(
          workspace.metadata ?? {},
          storedMode,
          nextOverrides,
        );
        const finalWorkspace: ContainerWorkspace = {
          ...workspace,
          metadata: finalMetadata,
        };
        if (
          candidateTarget.mode === "shared" &&
          (oldTarget.mode !== "shared" ||
            (input.mode === "shared" && oldConfig.mode !== "shared"))
        ) {
          await this.assertTargetAccess(candidateTarget, candidateWorkspace);
        }
        let limitsApplied = false;
        if (
          candidateTarget.id === oldTarget.id &&
          candidateTarget.mode === "own" &&
          this.deps.manager.applyTargetLimits
        ) {
          const result = await this.deps.manager.applyTargetLimits(
            candidateTarget,
            settings,
            docker,
          );
          limitsApplied = result.updated;
        } else {
          await buildTargetSpec(candidateTarget, settings);
        }
        const value = this.workspaceConfigValue(storedMode, nextOverrides);
        try {
          await paseo.workspaces.ref(workspaceId).setMetadata({
            [CONTAINER_METADATA_KEY]: value,
          });
        } catch (error) {
          if (limitsApplied && this.deps.manager.applyTargetLimits) {
            await this.deps.manager
              .applyTargetLimits(oldTarget, settings, docker)
              .catch(() => {});
          }
          throw error;
        }
        const enabled = isContainerEnabled(finalMetadata);
        this.remember(
          workspaceId,
          workspace.cwd,
          workspace.untrusted === true,
          enabled,
          finalMetadata,
          finalWorkspace,
        );
        this.clearDeferredRemoval(candidateTarget.id);
        const errors: string[] = [];
        if (candidateTarget.id !== oldTarget.id) {
          if (enabled) {
            await this.abortPreparationIfUnwanted(paseo, workspaceId, oldTarget, settings);
            const { status, done } = await this.ensureWithWait(candidateTarget, settings, docker, {
              waitMs: Infinity,
            });
            if (status === "ready") {
              await this.reloadIdleAgents(
                paseo,
                workspaceId,
                "container",
                errors,
                candidateTarget.id,
              );
            } else {
              this.moveAgentsWhenPrepared(paseo, workspaceId, candidateTarget, done);
            }
          }
          this.scheduleRetirement(
            paseo,
            workspaceId,
            oldTarget,
            oldTarget.mode === "shared" || settings.turnOffBehavior !== "delete",
          );
        } else if (enabled) {
          try {
            const { done } = await this.ensureWithWait(candidateTarget, settings, docker, {
              waitMs: Infinity,
            });
            void done.catch((error) => {
              this.log(
                `Could not prepare container for workspace ${workspaceId}: ${errorMessage(error)}`,
              );
            });
          } catch (error) {
            // The status shows what needs approval.
            if (!isDownloadNotApprovedError(error)) throw error;
          }
        }
        return this.status(paseo, workspaceId, { errors });
      },
    );
  }

  /** Moves idle agents to a container that had to download first, if it is still wanted. */
  private moveAgentsWhenPrepared(
    requestPaseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    done: Promise<EnsureResult>,
  ): void {
    const paseo = this.deps.serverPaseo ?? requestPaseo;
    void done
      .then(() =>
        this.withLock(target.id, async () => {
          const { workspace, metadata } = await this.requireWorkspace(paseo, workspaceId);
          if (!isContainerEnabled(metadata)) return;
          if ((await this.resolveTarget(paseo, workspace)).id !== target.id) return;
          const errors: string[] = [];
          await this.reloadIdleAgents(paseo, workspaceId, "container", errors, target.id);
          for (const error of errors) this.log(error);
        }),
      )
      .catch((error) => {
        this.log(
          `Could not prepare container for workspace ${workspaceId}: ${errorMessage(error)}`,
        );
      });
  }

  private async withLocks<T>(keys: string[], run: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)].sort();
    const acquire = (index: number): Promise<T> => {
      if (index >= unique.length) return run();
      return this.withLock(unique[index]!, () => acquire(index + 1));
    };
    return acquire(0);
  }

  private async withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key);
    const execute = (async () => {
      if (previous) await previous.catch(() => {});
      return run();
    })();
    const tail = execute.then(
      () => {},
      () => {},
    );
    this.locks.set(key, tail);
    try {
      return await execute;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  private async removeTargetIfUnused(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    options: {
      archived?: boolean;
      ignoreEnabledWorkspaceIds?: string[];
      stopOnly?: boolean;
    } = {},
  ): Promise<{ removed: boolean; errors: string[]; stopped?: boolean }> {
    const errors: string[] = [];
    const stopOnly = options.stopOnly === true || target.mode === "shared";
    let settings: ContainerSettingsValues;
    let docker: DockerCli;
    try {
      settings = await this.deps.getSettings();
      docker = this.deps.getDocker(settings);
    } catch (error) {
      const message = errorMessage(error);
      errors.push(message);
      this.scheduleDeferredRemovalAfterError(
        paseo,
        workspaceId,
        target,
        `Could not prepare container removal for ${workspaceId}: ${message}`,
        false,
        stopOnly,
      );
      return { removed: false, errors };
    }
    if (await this.targetWantedByEnabledWorkspace(paseo, target, settings)) {
      this.clearDeferredRemoval(target.id);
      return { removed: false, errors };
    }
    let currentTarget = target;
    if (target.mode === "shared") {
      try {
        currentTarget = await this.refreshTargetMembers(paseo, target, settings);
      } catch (error) {
        const message = errorMessage(error);
        errors.push(message);
        this.scheduleDeferredRemovalAfterError(
          paseo,
          workspaceId,
          target,
          `Could not read shared workspaces for ${workspaceId}: ${message}`,
          false,
          stopOnly,
        );
        return { removed: false, errors };
      }
    }
    let state: { exists: boolean; running: boolean };
    try {
      state = await this.containerState(currentTarget, docker);
    } catch (error) {
      const message = errorMessage(error);
      errors.push(message);
      this.scheduleDeferredRemovalAfterError(
        paseo,
        workspaceId,
        currentTarget,
        `Could not inspect container for ${workspaceId}: ${message}`,
        false,
        stopOnly,
      );
      return { removed: false, errors };
    }
    if (state.exists) {
      const usage = await this.evaluateUsage(paseo, currentTarget, {
        docker,
        containerRunning: state.running,
        ignoreEnabledWorkspaceIds: options.ignoreEnabledWorkspaceIds,
        settings,
      });
      errors.push(...usage.errors);
      if (usage.errors.length > 0) {
        this.scheduleDeferredRemovalAfterError(
          paseo,
          workspaceId,
          target,
          `Could not inspect container use for ${workspaceId}: ${usage.errors.join("; ")}`,
          false,
          stopOnly,
        );
        return { removed: false, errors };
      }
      if (usage.inUse) {
        this.scheduleDeferredRemoval(paseo, workspaceId, currentTarget, stopOnly);
        return { removed: false, errors };
      }
    }
    if (stopOnly) {
      try {
        if (state.exists && state.running) {
          await this.stopTargetResource(currentTarget, docker);
        }
        this.clearDeferredRemoval(currentTarget.id);
        this.clearPendingApply(currentTarget.id);
        this.terminalGrace.delete(currentTarget.id);
        if (options.archived) this.forget(workspaceId);
        return { removed: false, stopped: state.exists && state.running, errors };
      } catch (error) {
        const message = errorMessage(error);
        errors.push(message);
        this.scheduleDeferredRemovalAfterError(
          paseo,
          workspaceId,
          currentTarget,
          `Could not stop container for ${workspaceId}: ${message}`,
          false,
          stopOnly,
        );
        return { removed: false, errors };
      }
    }
    try {
      await this.removeTargetResource(currentTarget, docker);
      this.clearDeferredRemoval(currentTarget.id);
      this.clearPendingApply(currentTarget.id);
      this.terminalGrace.delete(currentTarget.id);
      if (options.archived) this.forget(workspaceId);
      return { removed: true, errors };
    } catch (error) {
      const message = errorMessage(error);
      errors.push(message);
      this.scheduleDeferredRemovalAfterError(
        paseo,
        workspaceId,
        currentTarget,
        `Could not remove container for ${workspaceId}: ${message}`,
        false,
        stopOnly,
      );
      return { removed: false, errors };
    }
  }

  private scheduleDeferredRemoval(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    stopOnly = false,
  ): void {
    if (this.aborted) return;
    let entry = this.deferredRemovals.get(target.id);
    if (!entry) {
      entry = { workspaceId, target };
      this.deferredRemovals.set(target.id, entry);
    }
    entry.workspaceId = workspaceId;
    entry.target = target;
    entry.paseo = paseo;
    this.lastPaseo = paseo;
    entry.nextDelayMs = undefined;
    entry.lastLoggedError = undefined;
    entry.force = false;
    entry.stopOnly = stopOnly || target.mode === "shared";
    entry.retire = entry.retire === true;
    this.armDeferredRemoval(entry, this.removalRetryMs);
  }

  private scheduleDeferredRemovalAfterError(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    logLine: string,
    force = false,
    stopOnly = false,
  ): void {
    if (this.aborted) return;
    let entry = this.deferredRemovals.get(target.id);
    if (!entry) {
      entry = { workspaceId, target };
      this.deferredRemovals.set(target.id, entry);
    }
    entry.workspaceId = workspaceId;
    entry.target = target;
    entry.paseo = paseo;
    this.lastPaseo = paseo;
    if (force) entry.force = true;
    if (stopOnly || target.mode === "shared") entry.stopOnly = true;
    if (entry.lastLoggedError !== logLine) {
      this.log(logLine);
      entry.lastLoggedError = logLine;
    }
    const delay = Math.min(entry.nextDelayMs ?? this.removalRetryMs, this.removalRetryMaxMs);
    entry.nextDelayMs = Math.min(Math.max(delay * 2, this.removalRetryMs), this.removalRetryMaxMs);
    this.armDeferredRemoval(entry, delay);
  }

  private armDeferredRemoval(entry: DeferredRemoval, delayMs: number): void {
    if (this.aborted) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      this.timers.delete(entry.timer);
      entry.timer = undefined;
    }
    const targetId = entry.target.id;
    const workspaceId = entry.workspaceId;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (entry) entry.timer = undefined;
      void this.retryDeferredRemoval(targetId).catch((error) => {
        this.log(`Deferred container removal failed for ${workspaceId}: ${errorMessage(error)}`);
      });
    }, delayMs);
    this.timers.add(timer);
    entry.timer = timer;
  }

  private clearDeferredRemoval(targetId: string): void {
    const entry = this.deferredRemovals.get(targetId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      this.timers.delete(entry.timer);
    }
    this.deferredRemovals.delete(targetId);
  }

  private schedulePendingApply(target: ContainerTarget): void {
    if (this.aborted) return;
    const workspaceId =
      target.workspaces.find((workspace) => isContainerEnabled(workspace.metadata ?? {}))?.id ??
      target.workspaces[0]?.id;
    if (!workspaceId) return;
    let entry = this.pendingApplies.get(target.id);
    if (!entry) {
      entry = { workspaceId, target };
      this.pendingApplies.set(target.id, entry);
    }
    entry.workspaceId = workspaceId;
    entry.target = target;
    entry.paseo = this.backgroundPaseo() ?? entry.paseo;
    if (entry.timer) return;
    entry.nextDelayMs = undefined;
    entry.lastLoggedError = undefined;
    this.armPendingApply(entry, this.removalRetryMs);
  }

  private schedulePendingApplyAfterError(
    paseo: ControlPaseo,
    entry: PendingApply,
    logLine: string,
  ): void {
    if (this.aborted) return;
    entry.paseo = paseo;
    if (entry.lastLoggedError !== logLine) {
      this.log(logLine);
      entry.lastLoggedError = logLine;
    }
    const delay = Math.min(entry.nextDelayMs ?? this.removalRetryMs, this.removalRetryMaxMs);
    entry.nextDelayMs = Math.min(Math.max(delay * 2, this.removalRetryMs), this.removalRetryMaxMs);
    this.armPendingApply(entry, delay);
  }

  private armPendingApply(entry: PendingApply, delayMs: number): void {
    if (this.aborted) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      this.timers.delete(entry.timer);
      entry.timer = undefined;
    }
    const targetId = entry.target.id;
    const workspaceId = entry.workspaceId;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (entry) entry.timer = undefined;
      void this.retryPendingApply(targetId).catch((error) => {
        this.log(
          `Applying pending container change failed for ${workspaceId}: ${errorMessage(error)}`,
        );
      });
    }, delayMs);
    this.timers.add(timer);
    entry.timer = timer;
  }

  private clearPendingApply(targetId: string): void {
    const entry = this.pendingApplies.get(targetId);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      this.timers.delete(entry.timer);
    }
    this.pendingApplies.delete(targetId);
  }

  private async retryPendingApply(targetId: string): Promise<void> {
    if (this.aborted) return;
    const initial = this.pendingApplies.get(targetId);
    if (!initial) return;
    const paseo = this.backgroundPaseo() ?? initial.paseo;
    if (!paseo) return;
    await this.withLock(targetId, async () => {
      if (this.aborted) return;
      const current = this.pendingApplies.get(targetId);
      if (!current) return;
      let settings: ContainerSettingsValues;
      try {
        settings = await this.deps.getSettings();
      } catch (error) {
        this.schedulePendingApplyAfterError(
          paseo,
          current,
          `Could not read settings before applying pending container change: ${errorMessage(error)}`,
        );
        return;
      }
      let docker: DockerCli;
      try {
        docker = this.deps.getDocker(settings);
      } catch (error) {
        this.schedulePendingApplyAfterError(
          paseo,
          current,
          `Could not get Docker before applying pending container change: ${errorMessage(error)}`,
        );
        return;
      }
      let target = current.target;
      try {
        if (target.mode === "shared") {
          const active = await this.activeSharedMembers(paseo, settings);
          const anchor =
            active.find((workspace) => isContainerEnabled(workspace.metadata ?? {})) ??
            active.find((workspace) => workspace.id === current.workspaceId) ??
            active[0];
          if (!anchor) {
            this.clearPendingApply(targetId);
            return;
          }
          const resolved = await this.resolveTarget(paseo, anchor, settings);
          target = await this.refreshTargetMembers(paseo, resolved, settings);
        } else {
          const record = await paseo.workspaces.ref(current.workspaceId).refresh();
          if (!record || record.archivedAt || record.archivingAt) {
            this.clearPendingApply(targetId);
            return;
          }
          const workspace = this.workspaceFromRecord(current.workspaceId, record);
          if (!isContainerEnabled(workspace.metadata ?? {})) {
            this.clearPendingApply(targetId);
            return;
          }
          target = await this.resolveTarget(paseo, workspace, settings);
          if (target.id !== targetId) {
            this.clearPendingApply(targetId);
            return;
          }
        }
      } catch (error) {
        this.schedulePendingApplyAfterError(
          paseo,
          current,
          `Could not check workspace before applying pending container change: ${errorMessage(error)}`,
        );
        return;
      }
      let state: { exists: boolean; running: boolean };
      try {
        state = await this.containerState(target, docker);
      } catch (error) {
        this.schedulePendingApplyAfterError(
          paseo,
          current,
          `Could not inspect container before applying pending change: ${errorMessage(error)}`,
        );
        return;
      }
      if (!state.exists || !state.running) {
        this.clearPendingApply(targetId);
        return;
      }
      let changes: string[] | null = null;
      if (this.deps.manager.pendingChanges) {
        try {
          changes = await this.deps.manager.pendingChanges(target, settings, docker);
          if (changes.length === 0) {
            this.clearPendingApply(targetId);
            return;
          }
        } catch (error) {
          this.schedulePendingApplyAfterError(
            paseo,
            current,
            `Could not compare container configuration: ${errorMessage(error)}`,
          );
          return;
        }
      }
      const limitOnly =
        changes !== null &&
        changes.length > 0 &&
        changes.every(
          (change) =>
            change === "memory limit" ||
            change === "CPU limit" ||
            change === "process limit",
        );
      if (this.deps.manager.isDownloadingContainer?.(target.containerName)) {
        this.armPendingApply(current, this.removalRetryMs);
        return;
      }
      if (!limitOnly) {
        if (await this.resolveImageDownloadRequirement(target, settings, docker)) {
          this.clearPendingApply(targetId);
          return;
        }
        const usage = await this.evaluateUsage(paseo, target, {
          docker,
          containerRunning: state.running,
          ignoreEnabledWorkspaceIds: target.workspaces.map((workspace) => workspace.id),
          settings,
          agentUsage: "running",
        });
        if (usage.errors.length > 0 || usage.inUse) {
          current.nextDelayMs = undefined;
          current.lastLoggedError = undefined;
          this.armPendingApply(current, this.removalRetryMs);
          return;
        }
      }
      try {
        this.clearDeferredRemoval(target.id);
        this.terminalGrace.delete(target.id);
        const { done } = await this.ensureWithWait(target, settings, docker, {
          waitMs: Infinity,
          reopenCodexOnCreate: true,
        });
        // A download carries on without the lock; `ensureTarget` records what is still pending.
        void done.catch((error) => this.pendingApplyFailed(paseo, current, error));
      } catch (error) {
        this.pendingApplyFailed(paseo, current, error);
      }
    });
  }

  private pendingApplyFailed(paseo: ControlPaseo, entry: PendingApply, error: unknown): void {
    const targetId = entry.target.id;
    if (this.pendingApplies.get(targetId) !== entry) return;
    if (isDownloadNotApprovedError(error) || error instanceof PreparationCancelledError) {
      this.clearPendingApply(targetId);
      return;
    }
    this.schedulePendingApplyAfterError(
      paseo,
      entry,
      `Could not apply pending container change: ${errorMessage(error)}`,
    );
  }

  private async retryDeferredRemoval(targetId: string): Promise<void> {
    if (this.aborted) return;
    const entry = this.deferredRemovals.get(targetId);
    if (!entry) return;
    const paseo = this.backgroundPaseo() ?? entry.paseo;
    if (!paseo) return;
    await this.withLock(targetId, async () => {
      if (this.aborted) return;
      const current = this.deferredRemovals.get(targetId);
      if (!current) return;
      let record: ControlWorkspaceRecord | null = null;
      try {
        record = await paseo.workspaces.ref(current.workspaceId).refresh();
      } catch (error) {
        this.scheduleDeferredRemovalAfterError(
          paseo,
          current.workspaceId,
          current.target,
          `Could not check workspace ${current.workspaceId} before deferred removal: ${errorMessage(error)}`,
        );
        return;
      }
      if (
        !current.force &&
        !current.retire &&
        current.target.mode !== "shared" &&
        record &&
        !record.archivedAt &&
        !record.archivingAt &&
        isContainerEnabled(record.metadata ?? {})
      ) {
        this.clearDeferredRemoval(targetId);
        return;
      }
      let settings: ContainerSettingsValues;
      try {
        settings = await this.deps.getSettings();
      } catch (error) {
        this.scheduleDeferredRemovalAfterError(
          paseo,
          current.workspaceId,
          current.target,
          `Could not read settings before deferred removal for ${current.workspaceId}: ${errorMessage(error)}`,
          false,
          current.stopOnly === true,
        );
        return;
      }
      if (
        !current.force &&
        (await this.targetWantedByEnabledWorkspace(paseo, current.target, settings))
      ) {
        this.clearDeferredRemoval(targetId);
        return;
      }
      if (
        current.target.mode === "shared" &&
        (current.force || record === null || record.archivedAt || record.archivingAt)
      ) {
        await this.removeTargetIfUnused(paseo, current.workspaceId, current.target, {
          archived: false,
          stopOnly: true,
        });
        return;
      }
      if (current.force || record === null || record.archivedAt || record.archivingAt) {
        const result = await this.removeArchivedTargetUnlocked(
          paseo,
          current.workspaceId,
          current.target,
          [current.workspaceId],
        );
        // Forced retries come from an archive whose teardown is already over.
        if (current.force && !result.active && result.errors.length === 0) {
          await this.forgetFolder(current.workspaceId);
        }
        return;
      }
      let currentTarget = current.target;
      if (current.target.mode === "shared") {
        try {
          currentTarget = await this.refreshTargetMembers(paseo, current.target, settings);
        } catch (error) {
          this.scheduleDeferredRemovalAfterError(
            paseo,
            current.workspaceId,
            current.target,
            `Could not read shared workspaces before deferred removal for ${current.workspaceId}: ${errorMessage(error)}`,
            false,
            true,
          );
          return;
        }
      }
      const memberIds = new Set(currentTarget.workspaces.map((workspace) => workspace.id));
      memberIds.add(current.workspaceId);
      if (currentTarget.mode === "shared") {
        try {
          for (const member of await this.listActiveWorkspaces(paseo)) {
            memberIds.add(member.id);
          }
        } catch (error) {
          this.log(
            `Could not list active workspaces before deferred removal: ${errorMessage(error)}`,
          );
        }
      }
      for (const memberId of memberIds) {
        let memberRecord: ControlWorkspaceRecord | null = record;
        if (memberId !== current.workspaceId) {
          try {
            memberRecord = await paseo.workspaces.ref(memberId).refresh();
          } catch (error) {
            this.log(
              `Could not check workspace ${memberId} before deferred removal: ${errorMessage(error)}`,
            );
            continue;
          }
        }
        if (!memberRecord || memberRecord.archivedAt || memberRecord.archivingAt) continue;
        const memberWorkspace = this.workspaceFromRecord(memberId, memberRecord);
        if (isContainerEnabled(memberRecord.metadata ?? {})) {
          let desired: ContainerTarget;
          try {
            desired = await this.resolveTarget(paseo, memberWorkspace, settings);
          } catch (error) {
            this.log(
              `Could not resolve current target for workspace ${memberId} before deferred removal: ${errorMessage(error)}`,
            );
            continue;
          }
          if (this.deps.manager.isDownloadingContainer?.(desired.containerName)) continue;
          await this.reconcileWorkspaceAgents(
            paseo,
            memberId,
            "container",
            desired.id,
          );
        } else {
          await this.reconcileWorkspaceAgents(paseo, memberId, "host", null);
        }
      }
      if (current.force) {
        await this.removeArchivedTargetUnlocked(
          paseo,
          current.workspaceId,
          currentTarget,
          [current.workspaceId],
        );
        return;
      }
      await this.removeTargetIfUnused(paseo, current.workspaceId, currentTarget, {
        archived: false,
        stopOnly: current.stopOnly === true || currentTarget.mode === "shared",
        ...(current.retire ? { ignoreEnabledWorkspaceIds: [current.workspaceId] } : {}),
      });
    });
  }

  retryDeferredRemovalForWorkspace(paseo: ControlPaseo, workspaceId: string): void {
    this.rememberPaseo(paseo);
    for (const [targetId, entry] of this.deferredRemovals) {
      if (
        entry.workspaceId === workspaceId ||
        entry.target.workspaces.some((workspace) => workspace.id === workspaceId)
      ) {
        void this.retryDeferredRemoval(targetId).catch((error) => {
          this.log(
            `Deferred container removal failed for ${workspaceId}: ${errorMessage(error)}`,
          );
        });
      }
    }
    for (const [targetId, entry] of this.pendingApplies) {
      if (
        entry.workspaceId === workspaceId ||
        entry.target.workspaces.some((workspace) => workspace.id === workspaceId)
      ) {
        void this.retryPendingApply(targetId).catch((error) => {
          this.log(
            `Applying pending container change failed for ${workspaceId}: ${errorMessage(error)}`,
          );
        });
      }
    }
  }

  private async createSharedTargetForRecovery(
    members: ContainerWorkspace[],
    settings: ContainerSettingsValues,
  ): Promise<ContainerTarget> {
    const anchor = members[0]!;
    const worktreesRoot = await this.worktreesRootFor();
    const target = resolveContainerTarget(
      {
        ...anchor,
        metadata: {
          ...(anchor.metadata ?? {}),
          [CONTAINER_METADATA_KEY]: {
            ...parseWorkspaceContainerConfig(anchor.metadata ?? {}),
            mode: "shared",
          },
        },
      },
      {
        settings,
        mode: "shared",
        untrusted: false,
        worktreesRoot,
        sharedFolders: settings.shared.folders,
        paseoHome: this.paseoHome,
        paseoHomeHash: this.paseoHomeHash,
      },
    );
    return { ...target, workspaces: members };
  }

  async resumeDeferredRemovals(paseo: ControlPaseo): Promise<void> {
    this.rememberPaseo(paseo);
    const manager = this.deps.manager;
    if (!manager.listManagedTargets && !manager.listManagedWorkspaceIds) return;
    const settings = await this.deps.getSettings();
    const docker = this.deps.getDocker(settings);
    if (manager.listManagedTargets) {
      const targets = await manager.listManagedTargets(docker);
      for (const managed of targets) {
        if (managed.mode === "shared") {
          let activeWorkspaces: ContainerWorkspace[] = [];
          try {
            activeWorkspaces = await this.listActiveWorkspaces(paseo);
          } catch (error) {
            this.log(
              `Could not check shared container during deferred removal recovery: ${errorMessage(error)}`,
            );
            continue;
          }
          if (activeWorkspaces.length === 0) {
            const target = await this.createSharedTargetForRecovery(
              [
                {
                  id: "shared",
                  cwd: "",
                  metadata: {
                    [CONTAINER_METADATA_KEY]: { mode: "shared" },
                  },
                },
              ],
              settings,
            );
            this.scheduleDeferredRemoval(paseo, "shared", target, true);
            continue;
          }
          const sharedMembers = this.filterActiveSharedMembers(activeWorkspaces, settings);
          if (sharedMembers.some((workspace) => isContainerEnabled(workspace.metadata ?? {}))) {
            continue;
          }
          const target = await this.createSharedTargetForRecovery(
            activeWorkspaces,
            settings,
          );
          this.scheduleDeferredRemoval(paseo, activeWorkspaces[0]!.id, target, true);
          continue;
        }
        const workspaceId = managed.workspaceId;
        let record: ControlWorkspaceRecord | null = null;
        try {
          record = await paseo.workspaces.ref(workspaceId).refresh();
        } catch (error) {
          this.log(
            `Could not check workspace ${workspaceId} during deferred removal recovery: ${errorMessage(error)}`,
          );
          continue;
        }
        if (!record || record.archivedAt || record.archivingAt) continue;
        const metadata = record.metadata ?? {};
        const workspace = this.workspaceFromRecord(workspaceId, record);
        const enabled = isContainerEnabled(metadata);
        const oldOwnTarget = resolveContainerTarget(workspace, {
          settings,
          mode: "own",
          untrusted: workspace.untrusted === true,
        });
        if (!enabled) {
          if (
            !Object.prototype.hasOwnProperty.call(metadata, ENABLED_METADATA_KEY) ||
            metadata[ENABLED_METADATA_KEY] !== false
          ) {
            continue;
          }
          this.remember(
            workspaceId,
            workspace.cwd,
            workspace.untrusted === true,
            false,
            metadata,
            workspace,
          );
          this.scheduleDeferredRemoval(paseo, workspaceId, oldOwnTarget, true);
          continue;
        }
        let currentTarget: ContainerTarget | null = null;
        try {
          currentTarget = await this.resolveTarget(paseo, workspace, settings);
        } catch (error) {
          this.log(
            `Could not resolve current target for workspace ${workspaceId} during recovery: ${errorMessage(error)}`,
          );
        }
        if (currentTarget?.id === managed.targetId) continue;
        this.scheduleRetirement(paseo, workspaceId, oldOwnTarget, true);
      }
      return;
    }
    const workspaceIds = await manager.listManagedWorkspaceIds!(docker);
    for (const workspaceId of workspaceIds) {
      let record: ControlWorkspaceRecord | null = null;
      try {
        record = await paseo.workspaces.ref(workspaceId).refresh();
      } catch (error) {
        this.log(
          `Could not check workspace ${workspaceId} during deferred removal recovery: ${errorMessage(error)}`,
        );
        continue;
      }
      if (!record || record.archivedAt || record.archivingAt) continue;
      const metadata = record.metadata ?? {};
      if (
        !Object.prototype.hasOwnProperty.call(metadata, ENABLED_METADATA_KEY) ||
        metadata[ENABLED_METADATA_KEY] !== false
      ) {
        continue;
      }
      const workspace = this.workspaceFromRecord(workspaceId, record);
      this.remember(
        workspaceId,
        workspace.cwd,
        workspace.untrusted === true,
        false,
        metadata,
        workspace,
      );
      const target = await this.resolveTarget(paseo, workspace, settings);
      this.scheduleDeferredRemoval(paseo, workspaceId, target, true);
    }
  }

  async archiveWorkspace(
    paseo: ControlPaseo,
    workspace: {
      id: string;
      cwd: string;
      untrusted: boolean;
      metadata: Record<string, unknown>;
      projectId?: string | null;
      projectRootPath?: string | null;
      workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
      worktreeSlug?: string | null;
    },
  ): Promise<{ needsRemoval: boolean; workspace: ContainerWorkspace; target: ContainerTarget }> {
    this.rememberPaseo(paseo);
    // Before the first await: the teardown can ask about this workspace while the rest runs.
    if (workspace.metadata) {
      this.remember(
        workspace.id,
        workspace.cwd,
        workspace.untrusted === true,
        isContainerEnabled(workspace.metadata),
        workspace.metadata,
      );
    }
    await this.endPendingTurnOn(paseo, workspace.id, { clearError: true });
    let record: ControlWorkspaceRecord | null = null;
    try {
      record = await paseo.workspaces.ref(workspace.id).refresh();
    } catch {
      // Archive can run after the workspace record is already gone.
    }
    const metadata = workspace.metadata ?? record?.metadata ?? {};
    const enabled = isContainerEnabled(metadata);
    const workspaceInfo: ContainerWorkspace = {
      id: workspace.id,
      cwd: workspace.cwd || record?.workspaceDirectory || record?.directory || "",
      untrusted: workspace.untrusted === true || metadata[UNTRUSTED_METADATA_KEY] === true,
      projectId: workspace.projectId ?? record?.projectId ?? null,
      projectRootPath: workspace.projectRootPath ?? record?.projectRootPath ?? null,
      workspaceKind: workspace.workspaceKind ?? record?.workspaceKind ?? null,
      worktreeSlug: workspace.worktreeSlug ?? record?.worktreeSlug ?? null,
      metadata,
    };
    this.remember(
      workspace.id,
      workspaceInfo.cwd,
      workspaceInfo.untrusted === true,
      enabled,
      metadata,
      workspaceInfo,
    );
    if (enabled && workspaceInfo.cwd) {
      await this.deps.folders?.set(workspace.id, {
        cwd: workspaceInfo.cwd,
        config: metadata[CONTAINER_METADATA_KEY],
        untrusted: workspaceInfo.untrusted === true,
        archivedAt: Date.now(),
      });
    }
    const settings = await this.deps.getSettings();
    const ownTarget = resolveContainerTarget(workspaceInfo, {
      settings,
      mode: "own",
      untrusted: workspaceInfo.untrusted === true,
    });
    const target = await this.resolveTarget(paseo, workspaceInfo, settings);
    let needsRemoval =
      enabled || Object.prototype.hasOwnProperty.call(metadata, ENABLED_METADATA_KEY);
    if (!needsRemoval) {
      try {
        const docker = this.deps.getDocker(settings);
        needsRemoval = await this.hasManagedTargetContainer(ownTarget, docker);
        if (!needsRemoval && target.mode === "shared") {
          needsRemoval = await this.hasManagedTargetContainer(target, docker);
        }
      } catch (error) {
        this.log(`Could not check container for archived workspace ${workspace.id}: ${errorMessage(error)}`);
      }
    }
    return { needsRemoval, workspace: workspaceInfo, target };
  }

  private async targetHasOtherActiveWorkspace(
    paseo: ControlPaseo,
    archivedWorkspaceId: string,
    target: ContainerTarget,
  ): Promise<boolean> {
    if (target.mode === "shared") {
      let members: ContainerWorkspace[];
      try {
        const settings = await this.deps.getSettings();
        members = await this.activeSharedMembers(paseo, settings);
      } catch {
        return true;
      }
      return members.some((member) => member.id !== archivedWorkspaceId);
    }
    for (const member of target.workspaces) {
      if (member.id === archivedWorkspaceId) continue;
      let record: ControlWorkspaceRecord | null = null;
      try {
        record = await paseo.workspaces.ref(member.id).refresh();
      } catch {
        return true;
      }
      if (!record || record.archivedAt || record.archivingAt) continue;
      if (isContainerEnabled(record.metadata ?? {})) return true;
    }
    return false;
  }

  /**
   * An archive can be undone, so this is asked right before deleting anything. A workspace that
   * is active again keeps everything and loses its pending delete. Throws when Paseo cannot say.
   */
  private async isActiveAgain(paseo: ControlPaseo, workspaceId: string): Promise<boolean> {
    const record = await paseo.workspaces.ref(workspaceId).refresh();
    if (!record || record.archivedAt || record.archivingAt) return false;
    if (this.deferredRemovals.get(workspaceId)?.force) this.clearDeferredRemoval(workspaceId);
    const workspace = this.workspaceFromRecord(workspaceId, record);
    this.remember(
      workspaceId,
      workspace.cwd,
      workspace.untrusted === true,
      isContainerEnabled(record.metadata ?? {}),
      record.metadata ?? {},
      workspace,
    );
    return true;
  }

  private async removeArchivedTargetUnlocked(
    paseo: ControlPaseo,
    workspaceId: string,
    target: ContainerTarget,
    ignoreEnabledWorkspaceIds: string[] = [workspaceId],
  ): Promise<{ removed: boolean; errors: string[]; active?: boolean }> {
    const errors: string[] = [];
    if (target.mode === "shared") {
      return this.removeTargetIfUnused(paseo, workspaceId, target, {
        archived: false,
        ignoreEnabledWorkspaceIds,
        stopOnly: true,
      });
    }
    if (await this.targetHasOtherActiveWorkspace(paseo, workspaceId, target)) {
      return this.removeTargetIfUnused(paseo, workspaceId, target, {
        archived: false,
        ignoreEnabledWorkspaceIds,
      });
    }
    let docker: DockerCli;
    try {
      const settings = await this.deps.getSettings();
      docker = this.deps.getDocker(settings);
    } catch (error) {
      const message = errorMessage(error);
      errors.push(message);
      this.scheduleDeferredRemovalAfterError(
        paseo,
        workspaceId,
        target,
        `Could not prepare container removal for ${workspaceId}: ${message}`,
        true,
      );
      return { removed: false, errors };
    }
    try {
      if (await this.isActiveAgain(paseo, workspaceId)) {
        return { removed: false, errors, active: true };
      }
      const result = await this.removeTargetResource(target, docker);
      this.clearDeferredRemoval(target.id);
      this.clearPendingApply(target.id);
      this.terminalGrace.delete(target.id);
      this.forget(workspaceId);
      const record = result as
        | { removedContainer?: boolean; removedVolume?: boolean }
        | null
        | undefined;
      const removed =
        record && typeof record.removedContainer === "boolean"
          ? record.removedContainer || record.removedVolume === true
          : true;
      return { removed, errors };
    } catch (error) {
      const message = errorMessage(error);
      errors.push(message);
      this.scheduleDeferredRemovalAfterError(
        paseo,
        workspaceId,
        target,
        `Could not remove container for ${workspaceId}: ${message}`,
        true,
      );
      return { removed: false, errors };
    }
  }

  /**
   * Removes an archived workspace's container. Its teardown runs after the archive and needs it,
   * so in a git worktree this first waits for the folder to go, up to the wait limit.
   */
  async finishArchive(
    paseo: ControlPaseo,
    workspace: ContainerWorkspace,
    archivedAt = Date.now(),
  ): Promise<void> {
    const wait = Symbol();
    this.archiveWaits.set(workspace.id, wait);
    const stale = () => this.aborted || this.archiveWaits.get(workspace.id) !== wait;
    const folderGone = () =>
      lstat(workspace.cwd).then(
        () => false,
        () => true,
      );
    const worktree = await isInGitWorktree(workspace.cwd);
    if (worktree) {
      while (!(await folderGone()) && Date.now() < archivedAt + this.worktreeTimeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, this.worktreePollMs));
        if (stale()) return;
      }
    }
    if (stale()) return;
    const result = await this.removeArchivedWorkspace(paseo, workspace);
    if (result.active) return;
    if (result.errors.length > 0) {
      this.log(
        `Container Workspaces could not remove the archived container for ${workspace.id}: ${result.errors.join("; ")}`,
      );
    }
    if (!worktree || (await folderGone())) {
      await this.forgetFolder(workspace.id);
      return;
    }
    // The folder stays: Paseo does not own this worktree, or a very long teardown still runs.
    // Its saved entry keeps such a teardown off the host, so it is forgotten much later.
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (stale()) return;
      void this.isActiveAgain(paseo, workspace.id)
        .then((active) => (active ? undefined : this.forgetFolder(workspace.id)))
        .catch((error) => {
          this.log(`Could not forget the folder of ${workspace.id}: ${errorMessage(error)}`);
        });
    }, Math.max(0, archivedAt + this.worktreeTimeoutMs * 12 - Date.now()));
    this.timers.add(timer);
  }

  async removeArchivedWorkspace(
    paseo: ControlPaseo,
    workspace: ContainerWorkspace,
  ): Promise<{ removed: boolean; errors: string[]; active?: boolean }> {
    this.rememberPaseo(paseo);
    // Before touching a turn-on: after an undo it belongs to a live workspace.
    if (await this.isActiveAgain(paseo, workspace.id).catch(() => false)) {
      return { removed: false, errors: [], active: true };
    }
    await this.endPendingTurnOn(paseo, workspace.id, { clearError: true });
    const settings = await this.deps.getSettings();
    const ownTarget = resolveContainerTarget(workspace, {
      settings,
      mode: "own",
      untrusted: workspace.untrusted === true,
    });
    const target = await this.resolveTarget(paseo, workspace, settings);
    return this.withLocks([ownTarget.id, target.id], async () => {
      // Unknown is left to the delete below, which tries again later.
      const active = await this.isActiveAgain(paseo, workspace.id).catch(() => null);
      if (active) return { removed: false, errors: [], active: true };
      if (
        active === false &&
        target.mode === "shared" &&
        this.deps.manager.killWorkspaceProcesses
      ) {
        try {
          const docker = this.deps.getDocker(settings);
          await this.deps.manager.killWorkspaceProcesses(target, workspace.id, docker);
        } catch (error) {
          this.log(
            `Could not stop processes for archived workspace ${workspace.id}: ${errorMessage(error)}`,
          );
        }
      }
      if (target.mode !== "shared" || target.id === ownTarget.id) {
        return this.removeArchivedTargetUnlocked(paseo, workspace.id, ownTarget, [
          workspace.id,
        ]);
      }
      const ownResult = await this.removeArchivedTargetUnlocked(
        paseo,
        workspace.id,
        ownTarget,
        [workspace.id],
      );
      const sharedResult = await this.removeArchivedTargetUnlocked(
        paseo,
        workspace.id,
        target,
        [workspace.id],
      );
      return {
        removed: ownResult.removed,
        errors: [...ownResult.errors, ...sharedResult.errors],
        ...(ownResult.active ? { active: true } : {}),
      };
    });
  }

  /**
   * Reports "downloading" as soon as an image has to download or build, while `done` carries on.
   * Lock holders pass no time limit and must not wait for `done` in that case: a download can
   * take minutes, and Turn off queues behind the lock.
   */
  private async ensureWithWait(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    docker: DockerCli,
    options: { waitMs?: number; reopenCodexOnCreate?: boolean } = {},
  ): Promise<{ status: "preparing" | "downloading" | "ready"; done: Promise<EnsureResult> }> {
    const done = this.ensureTarget(target, { settings, docker }, options);
    let settled: { done: boolean; ok?: boolean; error?: unknown } = { done: false };
    void done.then(
      () => {
        settled = { done: true, ok: true };
      },
      (error) => {
        settled = { done: true, ok: false, error };
      },
    );
    const deadline = Date.now() + (options.waitMs ?? this.prepareWaitMs);
    while (true) {
      if (settled.done) {
        if (settled.ok) return { status: "ready", done };
        throw settled.error;
      }
      if (this.deps.manager.isDownloadingContainer?.(target.containerName)) {
        return { status: "downloading", done };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: "preparing", done };
      await new Promise((resolvePromise) =>
        setTimeout(resolvePromise, Math.min(50, remaining)),
      );
    }
  }

  async prepareTerminal(
    paseo: ControlPaseo,
    workspaceId: string,
  ): Promise<{ status: "preparing" | "ready"; marker: string | null; message?: string }> {
    this.rememberPaseo(paseo);
    const initialSettings = await this.deps.getSettings();
    const initial = await this.requireWorkspace(paseo, workspaceId);
    if (!isContainerEnabled(initial.metadata)) {
      throw new Error(CONTAINER_OFF_TERMINAL_MESSAGE);
    }
    const initialTarget = await this.resolveTarget(
      paseo,
      initial.workspace,
      initialSettings,
    );
    return this.withLock(initialTarget.id, async () => {
      const { workspace } = await this.requireWorkspace(paseo, workspaceId);
      const settings = await this.deps.getSettings();
      const target = await this.resolveTarget(paseo, workspace, settings);
      const docker = this.deps.getDocker(settings);
      const { status } = await this.ensureWithWait(target, settings, docker);
      if (status !== "ready") {
        const message =
          this.deps.manager.preparation?.(target.id)?.message ??
          (status === "downloading" ? DOWNLOADING_IMAGE_MESSAGE : null);
        return {
          status: "preparing" as const,
          marker: null,
          ...(message ? { message } : {}),
        };
      }
      const now = Date.now();
      this.purgeExpired(now);
      const marker = randomUUID();
      this.terminalMarkers.set(marker, {
        workspaceId,
        expiresAt: now + this.markerTtlMs,
      });
      return { status: "ready" as const, marker };
    });
  }

  async prepareSwitch(
    paseo: ControlPaseo,
    workspaceId: string,
  ): Promise<{ status: "preparing" | "ready"; message?: string }> {
    this.rememberPaseo(paseo);
    const settings = await this.deps.getSettings();
    const { workspace } = await this.requireWorkspace(paseo, workspaceId);
    const target = await this.resolveTarget(paseo, workspace, settings);
    const docker = this.deps.getDocker(settings);
    const { status } = await this.ensureWithWait(target, settings, docker);
    if (status !== "ready") {
      const message =
        this.deps.manager.preparation?.(target.id)?.message ??
        (status === "downloading" ? DOWNLOADING_IMAGE_MESSAGE : null);
      return {
        status: "preparing",
        ...(message ? { message } : {}),
      };
    }
    return { status: "ready" };
  }

  async handleContainerTerminalRequest(
    paseo: ControlPaseo,
    request: {
      workspaceId: string;
      cwd: string;
      command: string | null;
      args: readonly string[];
      env: Record<string, string>;
    },
  ): Promise<TerminalMarkerWrap> {
    this.rememberPaseo(paseo);
    const token = request.args?.[0] ?? "";
    const now = Date.now();
    const marker = this.terminalMarkers.get(token);
    if (marker && marker.expiresAt <= now) this.terminalMarkers.delete(token);
    this.terminalMarkers.delete(token);
    if (!marker || marker.expiresAt <= now || marker.workspaceId !== request.workspaceId) {
      throw new Error("The container terminal marker is invalid or was already used.");
    }
    const initialSettings = await this.deps.getSettings();
    const initial = await this.requireWorkspace(paseo, request.workspaceId, request.cwd);
    const initialTarget = await this.resolveTarget(
      paseo,
      initial.workspace,
      initialSettings,
    );
    return this.withLock(initialTarget.id, async () => {
      const { workspace, metadata } = await this.requireWorkspace(
        paseo,
        request.workspaceId,
        request.cwd,
      );
      // It may have been turned off since the ticket was issued.
      if (!isContainerEnabled(metadata)) throw new Error(CONTAINER_OFF_TERMINAL_MESSAGE);
      const settings = await this.deps.getSettings();
      const target = await this.resolveTarget(paseo, workspace, settings);
      const docker = this.deps.getDocker(settings);
      // While an image downloads, the terminal script shows progress and waits by itself.
      const { done } = await this.ensureWithWait(target, settings, docker, { waitMs: Infinity });
      void done.catch((error) => {
        this.log(`Could not prepare the container terminal: ${errorMessage(error)}`);
      });
      this.terminalGrace.set(target.id, Date.now() + this.terminalGraceMs);
      const cwd = await this.realPathOrSelf(request.cwd);
      const envNames = collectEnvNames(request.env);
      const env = {
        ...request.env,
        PASEO_CW_FAILURE_FILE: failureFilePath(this.deps.failureDir, target.containerName),
        PASEO_CW_TERMINAL_TITLE: CONTAINER_TERMINAL_TITLE,
      };
      const wrap: [string, ...string[]] = [
        this.deps.scripts.terminal,
        docker.dockerPath,
        target.containerName,
        request.workspaceId,
        cwd,
        String(envNames.length),
        ...envNames,
      ];
      return { workspaceId: request.workspaceId, env, wrap };
    });
  }
}
