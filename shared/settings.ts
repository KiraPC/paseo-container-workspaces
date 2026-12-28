import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_IMAGE = "mcr.microsoft.com/devcontainers/javascript-node:24";
export const DEFAULT_PIDS_LIMIT = 512;
export const ENABLED_METADATA_KEY = "container-workspaces.enabled";
export const CONTAINER_METADATA_KEY = "container-workspaces.container";
export const UNTRUSTED_METADATA_KEY = "container-workspaces.untrusted";
export const AGENT_SIDE_METADATA_KEY = "container-workspaces.agent-side";
export const AGENT_TARGET_METADATA_KEY = "container-workspaces.agent-target";
export const AGENT_PROVIDER_METADATA_KEY = "container-workspaces.agent-provider";
export const AGENT_CONTAINER_STARTED_METADATA_KEY =
  "container-workspaces.agent-container-started";
export const EXPLICIT_DEFAULT_IMAGE_METADATA_KEY = "container-workspaces.image-default";
export type AgentSide = "container" | "host";
export const MEMORY_ERROR_MESSAGE =
  "Memory must be a size such as 3g or 512m, at least 256m.";

const MEMORY_PATTERN = /^(\d+(?:\.\d+)?)([bkmg]?)$/i;
const MEMORY_UNITS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  m: 1024 * 1024,
  g: 1024 * 1024 * 1024,
};
const MIN_MEMORY_BYTES = 256 * 1024 * 1024;

export function parseMemoryBytes(value: string): number | null {
  const match = MEMORY_PATTERN.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const bytes = Math.trunc(amount * MEMORY_UNITS[match[2].toLowerCase()]);
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  return bytes;
}

export interface MemoryBudget {
  totalBytes: number | null;
  usedBytes: number;
  overBudget: boolean;
}

export function memoryBudgetFromLimits(
  limits: string[],
  totalBytes: number | null,
): MemoryBudget {
  let usedBytes = 0;
  for (const limit of limits) {
    const bytes = parseMemoryBytes(limit);
    if (bytes !== null) usedBytes += bytes;
  }
  return {
    totalBytes,
    usedBytes,
    overBudget: totalBytes !== null && usedBytes > totalBytes,
  };
}

export function memoryValidationError(value: string): string | null {
  const match = MEMORY_PATTERN.exec(value.trim());
  if (!match) return MEMORY_ERROR_MESSAGE;
  const bytes = parseMemoryBytes(value);
  if (bytes === null || bytes < MIN_MEMORY_BYTES) return MEMORY_ERROR_MESSAGE;
  return null;
}

export const CPUS_ERROR_MESSAGE = "CPUs must be a positive number.";
export function cpusValidationError(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return CPUS_ERROR_MESSAGE;
  const cpus = Number(trimmed);
  if (!Number.isFinite(cpus) || cpus <= 0) return CPUS_ERROR_MESSAGE;
  return null;
}

export const PIDS_LIMIT_ERROR_MESSAGE = "Process limit must be a positive whole number.";
export function pidsLimitValidationError(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return PIDS_LIMIT_ERROR_MESSAGE;
  const limit = Number(trimmed);
  if (!Number.isSafeInteger(limit) || limit <= 0) return PIDS_LIMIT_ERROR_MESSAGE;
  return null;
}

export type ContainerMode = "own" | "shared";
export type TurnOffBehavior = "stop" | "delete";

export interface ContainerOverrides {
  image?: string;
  memory?: string;
  cpus?: number;
  pidsLimit?: number;
}

export const containerOverridesSchema = z.object({
  image: z.string().min(1).optional(),
  memory: z.string().optional(),
  cpus: z.number().positive().optional(),
  pidsLimit: z.number().int().positive().optional(),
});

export const sharedContainerSettingsSchema = z.object({
  folders: z.array(z.string()).default([]),
  image: z.string().min(1).optional(),
  memory: z.string().optional(),
  cpus: z.number().positive().optional(),
  pidsLimit: z.number().int().positive().optional(),
});

export function sharedFoldersFromText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalizeLexicalPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function pathInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent === "/" ? "" : parent}/`);
}

function lexicalParent(path: string): string {
  const parts = path.split("/").filter(Boolean);
  parts.pop();
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

export interface SharedFolderSuggestion {
  path: string;
  label: string;
  projectCount: number;
}

export function sharedFolderSuggestions(
  projectRoots: string[],
  options: { homeDir: string; paseoHome: string },
): SharedFolderSuggestion[] {
  const home = normalizeLexicalPath(options.homeDir);
  const paseoHome = normalizeLexicalPath(options.paseoHome);
  const roots = [
    ...new Set(
      projectRoots
        .filter((root) => root.startsWith("/"))
        .map((root) => normalizeLexicalPath(root)),
    ),
  ];
  const candidates = new Set<string>();
  for (const root of roots) {
    const parent = lexicalParent(root);
    if (
      parent === "/" ||
      parent === home ||
      pathInside(home, parent) ||
      pathInside(parent, paseoHome) ||
      pathInside(paseoHome, parent)
    ) {
      continue;
    }
    candidates.add(parent);
  }
  const outer = [...candidates].sort(
    (left, right) => left.length - right.length || left.localeCompare(right),
  );
  const kept: string[] = [];
  for (const candidate of outer) {
    if (kept.some((other) => other !== candidate && pathInside(candidate, other))) continue;
    kept.push(candidate);
  }
  return kept
    .map((path) => {
      const projectCount = roots.filter((root) => pathInside(root, path)).length;
      return {
        path,
        label:
          path === home
            ? "~"
            : path.startsWith(`${home}/`)
              ? `~${path.slice(home.length)}`
              : path,
        projectCount,
      };
    })
    .filter((suggestion) => suggestion.projectCount > 0)
    .sort(
      (left, right) =>
        right.projectCount - left.projectCount || left.path.localeCompare(right.path),
    );
}

export interface WorkspaceContainerConfig extends ContainerOverrides {
  mode?: ContainerMode;
}

export function parseContainerOverrides(value: unknown): ContainerOverrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const overrides: ContainerOverrides = {};
  if (typeof record.image === "string" && record.image.trim()) overrides.image = record.image.trim();
  if (typeof record.memory === "string") overrides.memory = record.memory;
  if (
    typeof record.cpus === "number" &&
    Number.isFinite(record.cpus) &&
    record.cpus > 0
  ) {
    overrides.cpus = record.cpus;
  }
  if (
    typeof record.pidsLimit === "number" &&
    Number.isSafeInteger(record.pidsLimit) &&
    record.pidsLimit > 0
  ) {
    overrides.pidsLimit = record.pidsLimit;
  }
  return overrides;
}

export function parseWorkspaceContainerConfig(
  metadata: Record<string, unknown> | null | undefined,
): WorkspaceContainerConfig {
  const raw = metadata?.[CONTAINER_METADATA_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const mode = record.mode === "own" || record.mode === "shared" ? record.mode : undefined;
  return { mode, ...parseContainerOverrides(record) };
}

export interface ContainerOverridesPatch {
  image?: string | null;
  memory?: string | null;
  cpus?: number | null;
  pidsLimit?: number | null;
}

export function applyContainerOverridesPatch(
  current: ContainerOverrides,
  patch: ContainerOverridesPatch,
): ContainerOverrides {
  const next: ContainerOverrides = { ...current };
  if (patch.image !== undefined) {
    if (patch.image === null) delete next.image;
    else next.image = patch.image.trim();
  }
  if (patch.memory !== undefined) {
    if (patch.memory === null) delete next.memory;
    else next.memory = patch.memory.trim();
  }
  if (patch.cpus !== undefined) {
    if (patch.cpus === null) delete next.cpus;
    else next.cpus = patch.cpus;
  }
  if (patch.pidsLimit !== undefined) {
    if (patch.pidsLimit === null) delete next.pidsLimit;
    else next.pidsLimit = patch.pidsLimit;
  }
  return next;
}

export function containerOverridesValidationError(overrides: ContainerOverrides): string | null {
  if (overrides.image !== undefined && !overrides.image.trim()) return "Image cannot be empty.";
  if (overrides.memory !== undefined) {
    const error = memoryValidationError(overrides.memory);
    if (error) return error;
  }
  if (
    overrides.cpus !== undefined &&
    (!Number.isFinite(overrides.cpus) || overrides.cpus <= 0)
  ) {
    return CPUS_ERROR_MESSAGE;
  }
  if (
    overrides.pidsLimit !== undefined &&
    (!Number.isSafeInteger(overrides.pidsLimit) || overrides.pidsLimit <= 0)
  ) {
    return PIDS_LIMIT_ERROR_MESSAGE;
  }
  return null;
}

export function effectiveContainerMode(
  config: WorkspaceContainerConfig,
  settings: Pick<ContainerSettingsValues, "defaultMode">,
  untrusted: boolean,
  enabled = false,
): ContainerMode {
  if (untrusted) return "own";
  if (config.mode) return config.mode;
  if (enabled) return "own";
  return settings.defaultMode ?? "own";
}

export const containerSettings = defineSettings({
  id: "container-workspaces",
  scope: "host",
  version: 1,
  schema: z.object({
    image: z.string().min(1).default(DEFAULT_IMAGE),
    memory: z.string().default("3g"),
    cpus: z.number().positive().default(2),
    dockerPath: z.string().default(""),
    enabledByDefault: z.boolean().default(false),
    defaultMode: z.enum(["own", "shared"]).default("own"),
    turnOffBehavior: z.enum(["stop", "delete"]).default("stop"),
    pidsLimit: z.number().int().positive().default(DEFAULT_PIDS_LIMIT),
    shared: sharedContainerSettingsSchema.default({ folders: [] }),
  }),
});

export type ContainerSettingsValues = z.infer<typeof containerSettings.schema>;

export function isContainerEnabled(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.[ENABLED_METADATA_KEY] === true;
}

export function agentSideFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): AgentSide | undefined {
  const value = metadata?.[AGENT_SIDE_METADATA_KEY];
  return value === "container" || value === "host" ? value : undefined;
}

export function effectiveAgentSide(metadata: Record<string, unknown> | null | undefined): AgentSide {
  return agentSideFromMetadata(metadata) ?? "host";
}

export function agentTargetFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | undefined {
  const value = metadata?.[AGENT_TARGET_METADATA_KEY];
  return typeof value === "string" && value ? value : undefined;
}

export function agentProviderFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | undefined {
  const value = metadata?.[AGENT_PROVIDER_METADATA_KEY];
  return typeof value === "string" && value ? value : undefined;
}

export function agentContainerStartedAtFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): string | undefined {
  const value = metadata?.[AGENT_CONTAINER_STARTED_METADATA_KEY];
  return typeof value === "string" && value ? value : undefined;
}

/** Agents without a stored target and with side container belong to the workspace's own container. */
export function effectiveAgentTarget(
  metadata: Record<string, unknown> | null | undefined,
  workspaceId: string | null | undefined,
): string | undefined {
  if (effectiveAgentSide(metadata) !== "container") return undefined;
  return agentTargetFromMetadata(metadata) ?? (workspaceId || undefined);
}

export function agentMatchesSwitch(
  metadata: Record<string, unknown> | null | undefined,
  enabled: boolean,
  targetId: string | null | undefined,
  workspaceId: string | null | undefined,
): boolean {
  const desired: AgentSide = enabled ? "container" : "host";
  if (effectiveAgentSide(metadata) !== desired) return false;
  if (!enabled || !targetId) return true;
  return effectiveAgentTarget(metadata, workspaceId) === targetId;
}

export function countPendingAgents(
  agents: ReadonlyArray<{
    status: string;
    archivedAt?: unknown;
    metadata?: Record<string, unknown> | null;
  }>,
  enabled: boolean,
  targetId?: string | null,
  workspaceId?: string | null,
): number {
  return agents.filter(
    (agent) =>
      !agent.archivedAt &&
      agent.status !== "closed" &&
      !agentMatchesSwitch(agent.metadata, enabled, targetId, workspaceId),
  ).length;
}
