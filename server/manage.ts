import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import {
  configuredWorktreesRoot,
  paseoHomeLabel,
  resolveContainerTarget,
  type ContainerManager,
  type ContainerTarget,
  type ContainerWorkspace,
  type ManagedContainerRow,
  type ManagedVolumeRow,
  type TargetResourceState,
} from "./container";
import type {
  ControlPaseo,
  ControlWorkspaceRecord,
  WorkspaceControl,
} from "./control";
import type { DockerCli } from "./docker";
import {
  CONTAINER_METADATA_KEY,
  ENABLED_METADATA_KEY,
  isContainerEnabled,
  parseMemoryBytes,
  parseWorkspaceContainerConfig,
  type ContainerSettingsValues,
} from "../shared/settings";
import type {
  ContainerOverview,
  ManagedAction,
  ManagedContainerEntry,
  ManagedImpact,
  ManagedUsage,
} from "../shared/control";

export const CODEX_STOP_REASON =
  "Stop is not available while a Codex agent is open because Paseo cannot close its container connection. Close the Codex agent first, or use Restart or Delete.";

const TOKEN_TTL_MS = 5 * 60 * 1000;

interface TokenEntry {
  targetId: string;
  action: ManagedAction;
  impact: ManagedImpact;
  expiresAt: number;
}

export interface ContainerManagementDeps {
  manager: ContainerManager;
  control: WorkspaceControl;
  getSettings(): Promise<ContainerSettingsValues>;
  getDocker(settings: ContainerSettingsValues): DockerCli;
  paseoHome: string;
  log?: (message: string) => void;
}

interface ActiveWorkspaceSnapshot {
  workspaces: ContainerWorkspace[];
  complete: boolean;
  error: string | null;
}

interface TargetAssessment {
  target: ContainerTarget;
  members: ContainerWorkspace[];
  leftover: boolean;
  resources: TargetResourceState;
  usage: ManagedUsage;
  agents: ManagedImpact["agents"];
  scripts: ManagedImpact["scripts"];
  codexCount: number;
  stopBlockedReason: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function workspaceName(workspace: {
  id: string;
  title?: string | null;
  name?: string | null;
  worktreeSlug?: string | null;
}): string {
  const value =
    workspace.title?.trim() ||
    workspace.name?.trim() ||
    workspace.worktreeSlug?.trim() ||
    workspace.id;
  return value || workspace.id;
}

function projectName(workspace: {
  projectCustomName?: string | null;
  projectDisplayName?: string | null;
  projectRootPath?: string | null;
}): string | null {
  const value =
    workspace.projectCustomName?.trim() ||
    workspace.projectDisplayName?.trim() ||
    (workspace.projectRootPath ? basename(workspace.projectRootPath) : "") ||
    "";
  return value || null;
}

function emptyUsage(): ManagedUsage {
  return {
    agents: 0,
    runningAgents: 0,
    terminals: 0,
    scripts: 0,
    processes: 0,
    pendingTerminals: 0,
    unknown: false,
    reasons: [],
    errors: [],
  };
}

/**
 * True when acting now would affect more than what was confirmed. Work that ended, or a
 * changing number of processes in an already busy container, does not need a new answer.
 */
export function impactGrew(confirmed: ManagedImpact, now: ManagedImpact): boolean {
  const agents = new Map(confirmed.agents.map((agent) => [agent.id, agent]));
  const workspaces = new Set(confirmed.workspaces.map((workspace) => workspace.id));
  const scripts = new Set(
    confirmed.scripts.map((script) => `${script.workspaceId}:${script.name}`),
  );
  return (
    now.leftover !== confirmed.leftover ||
    (now.containerExists && !confirmed.containerExists) ||
    (now.homeExists && !confirmed.homeExists) ||
    (now.running === true && confirmed.running !== true) ||
    now.workspaces.some((workspace) => !workspaces.has(workspace.id)) ||
    now.agents.some((agent) => {
      const before = agents.get(agent.id);
      return !before || (agent.running && !before.running);
    }) ||
    now.scripts.some((script) => !scripts.has(`${script.workspaceId}:${script.name}`)) ||
    now.terminals > confirmed.terminals ||
    now.pendingTerminals > confirmed.pendingTerminals ||
    (now.processes > 0 && confirmed.processes === 0) ||
    (now.unknown && !confirmed.unknown)
  );
}

function humanList(parts: string[]): string[] {
  return parts.filter((part) => part.length > 0);
}

export class ContainerManagement {
  private readonly tokens = new Map<string, TokenEntry>();
  private readonly deps: ContainerManagementDeps;

  constructor(deps: ContainerManagementDeps) {
    this.deps = deps;
  }

  private pruneTokens(now = Date.now()): void {
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt <= now) this.tokens.delete(token);
    }
  }

  private storeToken(
    targetId: string,
    action: ManagedAction,
    impact: ManagedImpact,
  ): string {
    const token = randomUUID();
    this.tokens.set(token, {
      targetId,
      action,
      impact,
      expiresAt: Date.now() + TOKEN_TTL_MS,
    });
    return token;
  }

  private async loadActive(paseo: ControlPaseo): Promise<ActiveWorkspaceSnapshot> {
    try {
      const workspaces = await this.deps.control.listActiveWorkspacesForManagement(paseo);
      return { workspaces, complete: true, error: null };
    } catch (error) {
      return {
        workspaces: [],
        complete: false,
        error: errorMessage(error),
      };
    }
  }

  private async mapWorkspaces(
    paseo: ControlPaseo,
    workspaces: ContainerWorkspace[],
    settings: ContainerSettingsValues,
  ): Promise<{ byTarget: Map<string, ContainerWorkspace[]>; error: string | null }> {
    const byTarget = new Map<string, ContainerWorkspace[]>();
    let error: string | null = null;
    for (const workspace of workspaces) {
      try {
        const target = await this.deps.control.resolveTarget(paseo, workspace, settings);
        // With shared as the default mode, workspaces that never used a container resolve to
        // it too. Only the ones with the container on are its users.
        if (target.mode === "shared" && !isContainerEnabled(workspace.metadata ?? {})) continue;
        const members = byTarget.get(target.id) ?? [];
        members.push(workspace);
        byTarget.set(target.id, members);
      } catch (caught) {
        error =
          error ??
          `Could not check workspace ${workspaceName(workspace)}: ${errorMessage(caught)}`;
      }
    }
    return { byTarget, error };
  }

  private async worktreesRoot(): Promise<string> {
    const configured = await configuredWorktreesRoot(this.deps.paseoHome).catch(() => null);
    return configured ?? join(this.deps.paseoHome, "worktrees");
  }

  private async resolveManagedTarget(
    targetId: string,
    mode: "own" | "shared",
    members: ContainerWorkspace[],
    settings: ContainerSettingsValues,
  ): Promise<ContainerTarget> {
    if (mode === "shared") {
      const worktreesRoot = await this.worktreesRoot();
      const anchor = members[0] ?? { id: targetId, cwd: "" };
      const target = resolveContainerTarget(
        {
          ...anchor,
          untrusted: false,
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
          paseoHome: this.deps.paseoHome,
          paseoHomeHash: paseoHomeLabel(this.deps.paseoHome),
        },
      );
      return { ...target, workspaces: members };
    }
    const member = members.find((entry) => entry.id === targetId) ??
      members[0] ?? { id: targetId, cwd: "" };
    const target = resolveContainerTarget(
      {
        ...member,
        metadata: {
          ...(member.metadata ?? {}),
          [CONTAINER_METADATA_KEY]: {
            ...parseWorkspaceContainerConfig(member.metadata ?? {}),
            mode: "own",
          },
        },
      },
      { settings, mode: "own", untrusted: member.untrusted === true },
    );
    return { ...target, workspaces: members.length > 0 ? members : [member] };
  }

  private targetModeFromResources(
    targetId: string,
    containers: ManagedContainerRow[],
    volumes: ManagedVolumeRow[],
  ): "own" | "shared" {
    const row =
      containers.find((entry) => entry.targetId === targetId) ??
      volumes.find((entry) => entry.targetId === targetId);
    if (row) return row.mode;
    return targetId === "shared" ? "shared" : "own";
  }

  private async assessTarget(options: {
    paseo: ControlPaseo;
    settings: ContainerSettingsValues;
    docker: DockerCli;
    target: ContainerTarget;
    members: ContainerWorkspace[];
    leftover: boolean;
    resources: TargetResourceState;
    activeWorkspaces: ContainerWorkspace[];
    workspaceListComplete: boolean;
  }): Promise<TargetAssessment> {
    const { paseo, settings, docker, target, members, leftover, resources } = options;
    const usage = emptyUsage();
    usage.processes = 0;

    let usageResult: Awaited<
      ReturnType<WorkspaceControl["evaluateUsageForManagement"]>
    >;
    try {
      usageResult = await this.deps.control.evaluateUsageForManagement(paseo, target, {
        docker,
        containerRunning: resources.containerRunning,
        ignoreEnabledWorkspaceIds: members.map((workspace) => workspace.id),
        ignoreWorkspaceUse: true,
        settings,
        activeWorkspaces: options.activeWorkspaces,
      });
    } catch (error) {
      usage.unknown = true;
      usage.errors.push(`Could not inspect usage: ${errorMessage(error)}`);
      usage.reasons.push("usage could not be checked");
      usageResult = {
        inUse: true,
        reasons: [],
        errors: [],
        details: {
          processes: 0,
          agents: [],
          terminals: 0,
          terminalsByWorkspace: {},
          pendingTerminals: 0,
        },
      };
    }

    usage.processes = usageResult.details.processes;
    usage.terminals = usageResult.details.terminals;
    usage.pendingTerminals = usageResult.details.pendingTerminals;
    usage.reasons = [...usageResult.reasons];
    usage.errors.push(...usageResult.errors);

    for (const member of members) {
      if (member.scripts) {
        for (const script of member.scripts) {
          if (script.lifecycle === "running") usage.scripts += 1;
        }
      }
    }
    if (!options.workspaceListComplete) {
      usage.unknown = true;
      usage.reasons.push("could not read the workspace list completely");
      usage.errors.push("Could not read the workspace list completely.");
    }
    usage.unknown = usage.unknown || usage.errors.length > 0;
    usage.agents = usageResult.details.agents.length;
    usage.runningAgents = usageResult.details.agents.filter((agent) => agent.running).length;
    if (usage.processes > 0) usage.reasons.push("processes are running in the container");
    if (usage.agents > 0) {
      usage.reasons.push(
        `${usage.agents} agent${usage.agents === 1 ? "" : "s"} open in the container`,
      );
    }
    if (usage.terminals > 0) {
      usage.reasons.push(
        `${usage.terminals} container terminal${usage.terminals === 1 ? "" : "s"} open`,
      );
    }
    if (usage.scripts > 0) {
      usage.reasons.push(
        `${usage.scripts} script${usage.scripts === 1 ? "" : "s"} running`,
      );
    }
    if (usage.pendingTerminals > 0) usage.reasons.push("a container terminal is being prepared");
    if (usage.unknown) usage.reasons.push("usage could not be checked");
    usage.reasons = [...new Set(usage.reasons)];

    const workspaceById = new Map(
      options.activeWorkspaces.map((workspace) => [workspace.id, workspace]),
    );
    const agents: ManagedImpact["agents"] = usageResult.details.agents.map((agent) => {
      const workspace = agent.workspaceId
        ? workspaceById.get(agent.workspaceId)
        : undefined;
      return {
        id: agent.id,
        workspaceId: agent.workspaceId,
        workspaceName: workspace ? workspaceName(workspace) : agent.workspaceId,
        provider: agent.provider,
        status: agent.status,
        running: agent.running,
        codex: agent.codex,
      };
    });
    const scripts: ManagedImpact["scripts"] = [];
    for (const member of members) {
      for (const script of member.scripts ?? []) {
        if (script.lifecycle !== "running") continue;
        scripts.push({
          workspaceId: member.id,
          workspaceName: workspaceName(member),
          name: script.scriptName?.trim() || "script",
        });
      }
    }
    const codexCount = agents.filter((agent) => agent.codex).length;
    const stopBlockedReason = codexCount > 0 ? CODEX_STOP_REASON : null;

    return {
      target,
      members,
      leftover,
      resources,
      usage,
      agents,
      scripts,
      codexCount,
      stopBlockedReason,
    };
  }

  private buildImpact(
    targetId: string,
    action: ManagedAction,
    assessment: TargetAssessment,
  ): ManagedImpact {
    const { leftover, resources, usage, members } = assessment;
    const interrupted: string[] = [];
    const running = resources.containerExists ? resources.containerRunning : null;

    if (action === "delete" || action === "cleanup") {
      if (resources.containerExists && resources.homeExists) {
        interrupted.push("The container and its home folder will be removed.");
      } else if (resources.containerExists) {
        interrupted.push("The container will be removed.");
      } else if (resources.homeExists) {
        interrupted.push("The home folder will be removed.");
      }
      interrupted.push("Your project files are not touched.");
    }
    if (resources.containerRunning) {
      if (usage.processes > 0) {
        interrupted.push(
          `${usage.processes} process${usage.processes === 1 ? "" : "es"} running in the container will stop.`,
        );
      }
    }
    if (usage.agents > 0) {
      const idleAgents = usage.agents - usage.runningAgents;
      if (usage.runningAgents > 0) {
        interrupted.push(
          action === "delete"
            ? `${usage.runningAgents} running agent${usage.runningAgents === 1 ? "" : "s"} will be interrupted and move to the host.`
            : `${usage.runningAgents} running agent${usage.runningAgents === 1 ? "" : "s"} will be interrupted.`,
        );
      }
      if (action === "delete" && idleAgents > 0) {
        interrupted.push(
          `${idleAgents} idle agent${idleAgents === 1 ? "" : "s"} will move to the host.`,
        );
      } else if (action === "restart" && assessment.codexCount > 0) {
        interrupted.push(
          `${assessment.codexCount} Codex agent${assessment.codexCount === 1 ? "" : "s"} will reconnect after the restart.`,
        );
      }
    }
    if (usage.terminals > 0) {
      interrupted.push(
        `${usage.terminals} container terminal${usage.terminals === 1 ? "" : "s"} will close.`,
      );
    }
    if (usage.scripts > 0) {
      interrupted.push(
        `${usage.scripts} running script${usage.scripts === 1 ? "" : "s"} will stop.`,
      );
    }
    if (usage.pendingTerminals > 0) {
      interrupted.push("A terminal is being prepared and will not open.");
    }
    if (usage.unknown) {
      interrupted.push("Some usage could not be checked; it is treated as in use.");
    }
    for (const error of usage.errors) {
      if (!interrupted.includes(error)) interrupted.push(error);
    }

    const workspaces = members.map((member) => ({
      id: member.id,
      name: workspaceName(member),
      project: projectName(member),
    }));

    const needsConfirmation =
      action === "delete" ||
      action === "cleanup" ||
      usage.runningAgents > 0 ||
      (action === "restart" && assessment.codexCount > 0) ||
      usage.terminals > 0 ||
      usage.scripts > 0 ||
      usage.processes > 0 ||
      usage.pendingTerminals > 0 ||
      usage.unknown;

    return {
      targetId,
      action,
      leftover,
      containerExists: resources.containerExists,
      homeExists: resources.homeExists,
      running,
      workspaces,
      agents: assessment.agents,
      terminals: usage.terminals,
      scripts: assessment.scripts,
      processes: usage.processes,
      pendingTerminals: usage.pendingTerminals,
      unknown: usage.unknown,
      errors: [...usage.errors],
      interrupted: humanList(interrupted),
      needsConfirmation,
      stopBlockedReason: assessment.stopBlockedReason,
    };
  }

  private async currentTarget(
    paseo: ControlPaseo,
    targetId: string,
  ): Promise<{
    settings: ContainerSettingsValues;
    docker: DockerCli;
    active: ActiveWorkspaceSnapshot;
    members: ContainerWorkspace[];
    target: ContainerTarget;
    resources: TargetResourceState;
    leftover: boolean;
  }> {
    const settings = await this.deps.getSettings();
    const docker = this.deps.getDocker(settings);
    const active = await this.loadActive(paseo);
    let members: ContainerWorkspace[] = [];
    let complete = active.complete;
    if (active.complete) {
      const mapped = await this.mapWorkspaces(paseo, active.workspaces, settings);
      if (mapped.error) {
        complete = false;
        active.complete = false;
        active.error = mapped.error;
      }
      members = mapped.byTarget.get(targetId) ?? [];
    }
    const containers = await this.deps.manager.listManagedTargets(docker).catch(() => []);
    const volumes = await this.deps.manager.listManagedVolumes(docker).catch(() => []);
    const mode = this.targetModeFromResources(targetId, containers, volumes);
    const target = await this.resolveManagedTarget(targetId, mode, members, settings);
    const resources = await this.deps.manager.inspectTargetResources(target, docker);
    if (!resources.containerExists && !resources.homeExists) {
      throw new Error("That container is no longer there.");
    }
    const leftover =
      complete &&
      mode === "own" &&
      !active.workspaces.some((workspace) => workspace.id === targetId);
    return { settings, docker, active, members, target, resources, leftover };
  }

  private async computeImpact(
    paseo: ControlPaseo,
    targetId: string,
    action: ManagedAction,
  ): Promise<ManagedImpact> {
    await this.deps.manager.waitForInFlight(targetId);
    const current = await this.currentTarget(paseo, targetId);
    if (!current.active.complete && (action === "delete" || action === "cleanup")) {
      throw new Error(
        "Could not read the workspace list completely. Nothing was changed.",
      );
    }
    if (action === "cleanup" && !current.leftover) {
      if (!current.active.complete) {
        throw new Error(
          "Could not read the workspace list completely. Nothing was changed.",
        );
      }
      throw new Error("Only leftovers can be cleaned up. Use Delete instead.");
    }
    if (action === "delete" && current.leftover) {
      throw new Error("No active workspace uses this container. Use Clean up instead.");
    }
    if ((action === "stop" || action === "restart") && !current.resources.containerExists) {
      throw new Error("There is no container to act on, only a home folder.");
    }
    const assessment = await this.assessTarget({
      paseo,
      settings: current.settings,
      docker: current.docker,
      target: current.target,
      members: current.members,
      leftover: current.leftover,
      resources: current.resources,
      activeWorkspaces: current.active.workspaces,
      workspaceListComplete: current.active.complete,
    });
    const impact = this.buildImpact(targetId, action, assessment);
    if (action === "stop" && impact.stopBlockedReason) {
      throw new Error(impact.stopBlockedReason);
    }
    return impact;
  }

  async overview(paseo: ControlPaseo): Promise<ContainerOverview> {
    let settings: ContainerSettingsValues;
    try {
      settings = await this.deps.getSettings();
    } catch (error) {
      throw new Error(`Could not read settings: ${errorMessage(error)}`);
    }
    let docker: DockerCli;
    try {
      docker = this.deps.getDocker(settings);
    } catch (error) {
      return {
        containers: [],
        leftovers: [],
        memoryBudget: { totalBytes: null, usedBytes: 0, overBudget: false },
        dockerAvailable: false,
        dockerError: errorMessage(error),
        workspaceListComplete: true,
        warnings: [],
      };
    }

    let resources: { containers: ManagedContainerRow[]; volumes: ManagedVolumeRow[] };
    try {
      resources = await this.deps.manager.listManagedResources(docker);
    } catch (error) {
      return {
        containers: [],
        leftovers: [],
        memoryBudget: { totalBytes: null, usedBytes: 0, overBudget: false },
        dockerAvailable: false,
        dockerError: errorMessage(error),
        workspaceListComplete: true,
        warnings: [],
      };
    }

    const warnings: string[] = [];
    const active = await this.loadActive(paseo);
    if (!active.complete) {
      warnings.push("Could not read the workspace list completely; leftovers are not listed.");
    }
    let byTarget = new Map<string, ContainerWorkspace[]>();
    if (active.complete) {
      const mapped = await this.mapWorkspaces(paseo, active.workspaces, settings);
      if (mapped.error) {
        active.complete = false;
        active.error = mapped.error;
        warnings.push(
          `${mapped.error} Leftovers are not listed.`,
        );
      } else {
        byTarget = mapped.byTarget;
      }
    }

    const containerNames = resources.containers.map(
      (container) => container.containerName,
    );
    let stats = new Map<
      string,
      { cpuPercent: number; memoryBytes: number; memoryLimitBytes: number | null }
    >();
    if (containerNames.length > 0) {
      try {
        stats = await this.deps.manager.containerStats(docker, containerNames);
      } catch (error) {
        warnings.push(`Could not read memory and CPU use: ${errorMessage(error)}`);
      }
    }

    let memoryBudget: ContainerOverview["memoryBudget"] = {
      totalBytes: null,
      usedBytes: 0,
      overBudget: false,
    };
    try {
      memoryBudget = await this.deps.manager.memoryBudget(docker);
    } catch (error) {
      warnings.push(`Could not read the Docker memory total: ${errorMessage(error)}`);
    }

    const groups = new Map<
      string,
      { mode: "own" | "shared"; container?: ManagedContainerRow; volume?: ManagedVolumeRow }
    >();
    for (const container of resources.containers) {
      const group = groups.get(container.targetId) ?? { mode: container.mode };
      group.container = container;
      group.mode = container.mode;
      groups.set(container.targetId, group);
    }
    for (const volume of resources.volumes) {
      const group = groups.get(volume.targetId) ?? { mode: volume.mode };
      group.volume = volume;
      group.mode = volume.mode;
      groups.set(volume.targetId, group);
    }

    const containers: ManagedContainerEntry[] = [];
    const leftovers: ManagedContainerEntry[] = [];
    const workspaceById = new Map(
      active.workspaces.map((workspace) => [workspace.id, workspace]),
    );

    for (const [targetId, group] of groups) {
      const containerRow = group.container;
      const volumeRow = group.volume;
      const members = active.complete ? byTarget.get(targetId) ?? [] : [];
      const leftover =
        active.complete &&
        group.mode === "own" &&
        !active.workspaces.some((workspace) => workspace.id === targetId);
      const workspaceOff =
        group.mode === "own" &&
        members.length > 0 &&
        !members.some((member) => isContainerEnabled(member.metadata ?? {}));
      const target = await this.resolveManagedTarget(
        targetId,
        group.mode,
        members,
        settings,
      );
      const resourcesState: TargetResourceState = {
        containerExists: Boolean(containerRow),
        containerRunning: containerRow?.running === true,
        homeExists: Boolean(volumeRow),
      };
      const assessment = await this.assessTarget({
        paseo,
        settings,
        docker,
        target,
        members,
        leftover,
        resources: resourcesState,
        activeWorkspaces: active.workspaces,
        workspaceListComplete: active.complete,
      });

      let pendingChanges: string[] = [];
      if (containerRow && members.length > 0) {
        try {
          pendingChanges = await this.deps.manager.pendingChanges(target, settings, docker);
        } catch (error) {
          warnings.push(
            `Could not check pending changes for ${workspaceName(members[0] ?? { id: targetId })}: ${errorMessage(error)}`,
          );
        }
      }

      const running = containerRow ? containerRow.running : null;
      const stat = containerRow ? stats.get(containerRow.containerName) : undefined;
      const statLimit =
        stat?.memoryLimitBytes && stat.memoryLimitBytes > 0
          ? stat.memoryLimitBytes
          : null;
      const labelLimit =
        containerRow?.memoryLimit ? parseMemoryBytes(containerRow.memoryLimit) : null;
      const memoryLimitBytes = containerRow ? (statLimit ?? labelLimit) : null;
      const memoryUsedBytes =
        running === true
          ? (stat?.memoryBytes ?? null)
          : running === false
            ? 0
            : null;
      const cpuPercent =
        running === true
          ? (stat?.cpuPercent ?? null)
          : running === false
            ? 0
            : null;
      const cpuLimit = containerRow?.cpuLimit ?? null;

      let title: string;
      let subtitle: string | null;
      if (group.mode === "shared") {
        title = "Shared container";
        if (members.length > 0) {
          subtitle = members.map(workspaceName).join(", ");
        } else if (active.complete) {
          subtitle = "No active workspace";
        } else {
          subtitle = "Workspace details unavailable";
        }
      } else {
        const member =
          members[0] ??
          (containerRow?.workspaceId
            ? workspaceById.get(containerRow.workspaceId)
            : undefined) ??
          (volumeRow?.workspaceId ? workspaceById.get(volumeRow.workspaceId) : undefined);
        if (member) {
          title = workspaceName(member);
          subtitle = projectName(member);
        } else {
          title =
            containerRow?.workspaceId || volumeRow?.workspaceId || targetId;
          subtitle = leftover ? "No active workspace" : "Workspace details unavailable";
        }
      }

      const entry: ManagedContainerEntry = {
        targetId,
        mode: group.mode,
        title,
        subtitle,
        workspaceNames: members.map(workspaceName),
        leftover,
        workspaceOff,
        containerExists: resourcesState.containerExists,
        homeExists: resourcesState.homeExists,
        running,
        pendingChanges,
        memoryUsedBytes,
        memoryLimitBytes,
        cpuPercent,
        cpuLimit,
        usage: assessment.usage,
        stopBlockedReason: assessment.stopBlockedReason,
      };
      if (leftover) leftovers.push(entry);
      else containers.push(entry);
    }

    const byTitle = (left: ManagedContainerEntry, right: ManagedContainerEntry) =>
      left.title.localeCompare(right.title) || left.targetId.localeCompare(right.targetId);
    containers.sort(byTitle);
    leftovers.sort(byTitle);

    return {
      containers,
      leftovers,
      memoryBudget,
      dockerAvailable: true,
      dockerError: null,
      workspaceListComplete: active.complete,
      warnings,
    };
  }

  async diskUsage(): Promise<{
    entries: Array<{
      targetId: string;
      writableBytes: number | null;
      homeBytes: number | null;
    }>;
    dockerAvailable: boolean;
    error: string | null;
  }> {
    let settings: ContainerSettingsValues;
    let docker: DockerCli;
    try {
      settings = await this.deps.getSettings();
      docker = this.deps.getDocker(settings);
    } catch (error) {
      return { entries: [], dockerAvailable: false, error: errorMessage(error) };
    }
    let resources: { containers: ManagedContainerRow[]; volumes: ManagedVolumeRow[] };
    try {
      resources = await this.deps.manager.listManagedResources(docker);
    } catch (error) {
      return { entries: [], dockerAvailable: false, error: errorMessage(error) };
    }
    const imagesByTarget = new Map<string, string>();
    for (const container of resources.containers) {
      if (container.image) imagesByTarget.set(container.targetId, container.image);
    }
    let result: Awaited<ReturnType<ContainerManager["diskUsage"]>>;
    try {
      result = await this.deps.manager.diskUsage(docker, {
        volumes: resources.volumes.map((volume) => ({
          name: volume.volumeName,
          image: imagesByTarget.get(volume.targetId) ?? null,
        })),
        fallbackImage: settings.image,
      });
    } catch (error) {
      return { entries: [], dockerAvailable: true, error: errorMessage(error) };
    }

    const byTarget = new Map<
      string,
      { targetId: string; writableBytes: number | null; homeBytes: number | null }
    >();
    const ensure = (targetId: string) => {
      let entry = byTarget.get(targetId);
      if (!entry) {
        entry = { targetId, writableBytes: null, homeBytes: null };
        byTarget.set(targetId, entry);
      }
      return entry;
    };
    for (const container of resources.containers) {
      ensure(container.targetId).writableBytes =
        result.containers.get(container.containerName) ?? null;
    }
    for (const volume of resources.volumes) {
      ensure(volume.targetId).homeBytes =
        result.volumes.get(volume.volumeName) ?? null;
    }
    return {
      entries: [...byTarget.values()],
      dockerAvailable: true,
      error: result.errors.length > 0 ? result.errors.join(" ") : null,
    };
  }

  async prepareAction(
    paseo: ControlPaseo,
    targetId: string,
    action: ManagedAction,
  ): Promise<{ token: string; impact: ManagedImpact }> {
    this.pruneTokens();
    // Waited for before the lock too: Turn off must not queue behind a download.
    await this.deps.manager.waitForInFlight(targetId);
    return this.deps.control.withTargetLock(targetId, async () => {
      const impact = await this.computeImpact(paseo, targetId, action);
      const token = this.storeToken(targetId, action, impact);
      return { token, impact };
    });
  }

  async confirmAction(
    paseo: ControlPaseo,
    targetId: string,
    action: ManagedAction,
    token: string,
  ): Promise<{
    status: "done" | "changed";
    impact: ManagedImpact | null;
    token: string | null;
  }> {
    this.pruneTokens();
    const stored = this.tokens.get(token);
    if (!stored || stored.targetId !== targetId || stored.action !== action) {
      throw new Error("This confirmation has expired. Try again.");
    }
    await this.deps.manager.waitForInFlight(targetId);
    return this.deps.control.withTargetLock(targetId, async () => {
      const impact = await this.computeImpact(paseo, targetId, action);
      if (impactGrew(stored.impact, impact)) {
        this.tokens.delete(token);
        const nextToken = this.storeToken(targetId, action, impact);
        return { status: "changed", impact, token: nextToken };
      }
      this.tokens.delete(token);
      const current = await this.currentTarget(paseo, targetId);
      if (action === "stop") {
        await this.executeStop(current.target, current.docker);
      } else if (action === "restart") {
        await this.executeRestart(paseo, current.target, current.docker);
      } else if (action === "delete") {
        await this.executeDelete(
          paseo,
          current.target,
          current.members,
          current.docker,
        );
      } else {
        await this.executeCleanup(current.target, current.docker);
      }
      return { status: "done", impact: null, token: null };
    });
  }

  private async executeStop(target: ContainerTarget, docker: DockerCli): Promise<void> {
    await this.deps.manager.stopTarget(target, docker);
    this.deps.control.clearPendingApplyForTarget(target.id);
  }

  private async executeRestart(
    paseo: ControlPaseo,
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<void> {
    await this.deps.manager.restartTarget(target, docker);
    const startedAt = await this.deps.manager
      .containerStartedAt(target, docker)
      .catch(() => null);
    const errors = await this.deps.control.reopenCodexAgentsForManagement(
      paseo,
      target,
      startedAt,
    );
    if (errors.length > 0) {
      throw new Error(errors.join(" "));
    }
  }

  private async executeDelete(
    paseo: ControlPaseo,
    target: ContainerTarget,
    members: ContainerWorkspace[],
    docker: DockerCli,
  ): Promise<void> {
    const names = new Map(members.map((member) => [member.id, workspaceName(member)]));
    const previous = new Map<string, boolean>();
    const disabled: ContainerWorkspace[] = [];
    for (const member of members) {
      let record: ControlWorkspaceRecord | null;
      try {
        record = await paseo.workspaces.ref(member.id).refresh();
      } catch (error) {
        throw new Error(
          `Could not turn off the container for ${names.get(member.id) ?? member.id}: ${errorMessage(error)}`,
        );
      }
      if (!record || record.archivedAt || record.archivingAt) {
        throw new Error(
          `Could not turn off the container for ${names.get(member.id) ?? member.id}: the workspace is no longer active.`,
        );
      }
      previous.set(member.id, isContainerEnabled(record.metadata ?? {}));
    }
    for (const member of members) {
      try {
        await this.deps.control.setEnabledUnderLock(paseo, member.id, false, {
          skipRemoval: true,
        });
        disabled.push(member);
      } catch (error) {
        for (const restored of [...disabled, member]) {
          const wasEnabled = previous.get(restored.id);
          if (wasEnabled === undefined) continue;
          await paseo.workspaces
            .ref(restored.id)
            .setMetadata({ [ENABLED_METADATA_KEY]: wasEnabled })
            .catch(() => {});
        }
        throw new Error(
          `Could not turn off the container for ${names.get(member.id) ?? member.id}: ${errorMessage(error)}`,
        );
      }
    }
    try {
      if (disabled.length > 0) {
        const errors = await this.deps.control.moveOpenAgentsToHostForManagement(
          paseo,
          disabled.map((member) => member.id),
          target.id,
        );
        if (errors.length > 0) {
          throw new Error(errors.join(" "));
        }
      }
      await this.deps.manager.removeTarget(target, docker);
    } catch (error) {
      // The switches are off already: the container still stops once nothing uses it.
      await this.deps.control
        .stopWhenUnusedUnderLock(paseo, members[0]?.id ?? target.id, target)
        .catch((stopError) => {
          this.deps.log?.(`Could not stop ${target.containerName}: ${errorMessage(stopError)}`);
        });
      throw error;
    }
    this.deps.control.clearTargetRuntimeState(target.id);
  }

  private async executeCleanup(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<void> {
    await this.deps.manager.removeTarget(target, docker);
    this.deps.control.clearTargetRuntimeState(target.id);
  }
}

