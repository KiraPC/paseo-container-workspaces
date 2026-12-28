import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { containerOverridesSchema } from "./settings";

export const CONTAINER_TERMINAL_COMMAND = "paseo-container-workspaces:container-terminal";
export const CONTAINER_TERMINAL_TITLE = "Container terminal";
export const CONTAINER_OFF_TERMINAL_MESSAGE =
  "The container is off in this workspace. Turn it on with the Container button, then press Retry. To open a terminal on your computer, use Terminal.";

export const containerValueOriginSchema = z.enum([
  "workspace",
  "shared",
  "repository",
  "default",
]);
export type ContainerValueOrigin = z.infer<typeof containerValueOriginSchema>;

export const memoryBudgetSchema = z.object({
  totalBytes: z.number().int().nonnegative().nullable(),
  usedBytes: z.number().int().nonnegative(),
  overBudget: z.boolean(),
});

const effectiveContainerValuesSchema = z.object({
  image: z.string(),
  imageOrigin: containerValueOriginSchema,
  memory: z.string(),
  memoryOrigin: containerValueOriginSchema,
  cpus: z.number(),
  cpusOrigin: containerValueOriginSchema,
  pidsLimit: z.number().int().positive(),
  pidsOrigin: containerValueOriginSchema,
});

export const imageDownloadSchema = z.object({
  kind: z.enum(["image", "dockerfile"]),
  image: z.string(),
  registry: z.string().nullable(),
  dockerfile: z.string().nullable(),
});
export type ImageDownloadInfo = z.infer<typeof imageDownloadSchema>;

const modeSettingValuesSchema = z.object({
  overrides: containerOverridesSchema,
  effective: effectiveContainerValuesSchema,
});

export const containerStatusSchema = z.object({
  workspaceId: z.string(),
  enabled: z.boolean(),
  turningOn: z.boolean(),
  turnOnError: z.string().nullable(),
  containerTargetId: z.string(),
  containerName: z.string(),
  containerExists: z.boolean(),
  containerRunning: z.boolean(),
  pendingAgents: z.number().int().nonnegative(),
  runningAgents: z.number().int().nonnegative(),
  openTerminals: z.number().int().nonnegative(),
  runningScripts: z.number().int().nonnegative(),
  inUse: z.boolean(),
  inUseReasons: z.array(z.string()),
  downloadingImage: z.boolean(),
  imageDownload: imageDownloadSchema.nullable(),
  codexAgentOpen: z.boolean(),
  codexEnabled: z.boolean(),
  errors: z.array(z.string()),
  mode: z.enum(["own", "shared"]),
  effective: effectiveContainerValuesSchema,
  overrides: z.object({
    source: z.enum(["workspace", "shared"]),
    values: containerOverridesSchema,
  }),
  modeSettings: z.object({
    own: modeSettingValuesSchema,
    shared: modeSettingValuesSchema.extend({
      available: z.boolean(),
      unavailableReason: z.string().nullable(),
    }),
  }),
  pendingChanges: z.array(z.string()),
  pendingReason: z.string().nullable(),
  preparation: z
    .object({
      message: z.string(),
      cancellable: z.boolean(),
    })
    .nullable(),
  memoryBudget: memoryBudgetSchema,
});

export type ContainerStatus = z.infer<typeof containerStatusSchema>;

export const containerStatusRpc = defineRpc({
  name: "container-workspaces.status",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: containerStatusSchema,
});

export const setContainerEnabledRpc = defineRpc({
  name: "container-workspaces.set-enabled",
  input: z.object({ workspaceId: z.string().min(1), enabled: z.boolean() }),
  output: containerStatusSchema,
});

export const cancelPreparationRpc = defineRpc({
  name: "container-workspaces.cancel-preparation",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: containerStatusSchema,
});

export const containerOverridesPatchSchema = z.object({
  image: z.string().nullable().optional(),
  memory: z.string().nullable().optional(),
  cpus: z.number().nullable().optional(),
  pidsLimit: z.number().nullable().optional(),
});
export type ContainerOverridesPatch = z.infer<typeof containerOverridesPatchSchema>;

export const updateContainerConfigRpc = defineRpc({
  name: "container-workspaces.update-config",
  input: z.object({
    workspaceId: z.string().min(1),
    mode: z.enum(["own", "shared"]).optional(),
    overrides: containerOverridesPatchSchema.optional(),
  }),
  output: containerStatusSchema,
});

export const applyContainerConfigRpc = defineRpc({
  name: "container-workspaces.apply-config",
  input: z.object({
    workspaceId: z.string().min(1),
    overrides: containerOverridesPatchSchema,
  }),
  output: z.object({ applied: z.boolean() }),
});

const rememberedProjectImageSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  image: z.string(),
});

const rememberedProjectImagesOutputSchema = z.object({
  items: z.array(rememberedProjectImageSchema),
});

export const setProjectImageRpc = defineRpc({
  name: "container-workspaces.set-project-image",
  input: z.object({ projectId: z.string().min(1), image: z.string().nullable() }),
  output: rememberedProjectImagesOutputSchema,
});

export const projectImageContextRpc = defineRpc({
  name: "container-workspaces.project-image-context",
  input: z.object({
    projectId: z.string().nullable().optional(),
    projectRootPath: z.string().nullable().optional(),
  }),
  output: z.object({
    projectId: z.string().nullable(),
    projectName: z.string().nullable(),
    projectRootPath: z.string().nullable(),
    defaultImage: z.string(),
    remembered: z.string().nullable(),
    detected: z
      .object({
        image: z.string(),
        label: z.string(),
        file: z.string(),
      })
      .nullable(),
    repository: z
      .union([
        z.object({ kind: z.literal("image"), image: z.string() }),
        z.object({ kind: z.literal("dockerfile") }),
      ])
      .nullable(),
  }),
});

export const rememberedProjectImagesRpc = defineRpc({
  name: "container-workspaces.remembered-images",
  input: z.object({}),
  output: rememberedProjectImagesOutputSchema,
});

export const sharedFolderSuggestionsRpc = defineRpc({
  name: "container-workspaces.shared-folder-suggestions",
  input: z.object({}),
  output: z.object({
    suggestions: z.array(
      z.object({
        path: z.string(),
        label: z.string(),
        projectCount: z.number().int().nonnegative(),
      }),
    ),
  }),
});

export const validateSharedFoldersRpc = defineRpc({
  name: "container-workspaces.validate-shared-folders",
  input: z.object({ folders: z.array(z.string()) }),
  output: z.object({
    folders: z.array(z.string()),
    errors: z.array(z.string()),
  }),
});

export const imageDownloadInfoRpc = defineRpc({
  name: "container-workspaces.image-download-info",
  input: z.object({ image: z.string().min(1) }),
  output: z.object({
    image: z.string(),
    present: z.boolean(),
    approved: z.boolean(),
    registry: z.string(),
    needsApproval: z.boolean(),
  }),
});

export const approveImageDownloadRpc = defineRpc({
  name: "container-workspaces.approve-image-download",
  input: z.object({
    image: z.string().min(1),
    kind: z.enum(["image", "dockerfile"]),
    workspaceId: z.string().min(1).nullable().optional(),
  }),
  output: z.object({
    image: z.string(),
    approved: z.literal(true),
  }),
});

export const codexStatusSchema = z.object({
  enabled: z.boolean(),
  version: z.string().nullable(),
  packageVersion: z.string().nullable(),
  downloaded: z.boolean(),
  downloading: z.boolean(),
  failed: z.string().nullable(),
});
export type CodexStatusView = z.infer<typeof codexStatusSchema>;

export const codexStatusRpc = defineRpc({
  name: "container-workspaces.codex-status",
  input: z.object({}),
  output: codexStatusSchema,
});

export const setCodexEnabledRpc = defineRpc({
  name: "container-workspaces.set-codex-enabled",
  input: z.object({ enabled: z.boolean() }),
  output: codexStatusSchema,
});

export const prepareContainerTerminalRpc = defineRpc({
  name: "container-workspaces.prepare-terminal",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({
    status: z.enum(["preparing", "ready"]),
    marker: z.string().nullable(),
    message: z.string().optional(),
  }),
});

export const managedActionSchema = z.enum(["stop", "restart", "delete", "cleanup"]);
export type ManagedAction = z.infer<typeof managedActionSchema>;

const managedUsageSchema = z.object({
  agents: z.number().int().nonnegative(),
  runningAgents: z.number().int().nonnegative(),
  terminals: z.number().int().nonnegative(),
  scripts: z.number().int().nonnegative(),
  processes: z.number().int().nonnegative(),
  pendingTerminals: z.number().int().nonnegative(),
  unknown: z.boolean(),
  reasons: z.array(z.string()),
  errors: z.array(z.string()),
});
export type ManagedUsage = z.infer<typeof managedUsageSchema>;

export const managedContainerEntrySchema = z.object({
  targetId: z.string(),
  mode: z.enum(["own", "shared"]),
  title: z.string(),
  subtitle: z.string().nullable(),
  workspaceNames: z.array(z.string()),
  leftover: z.boolean(),
  workspaceOff: z.boolean(),
  containerExists: z.boolean(),
  homeExists: z.boolean(),
  running: z.boolean().nullable(),
  pendingChanges: z.array(z.string()),
  memoryUsedBytes: z.number().int().nonnegative().nullable(),
  memoryLimitBytes: z.number().int().nonnegative().nullable(),
  cpuPercent: z.number().nonnegative().nullable(),
  cpuLimit: z.number().nonnegative().nullable(),
  usage: managedUsageSchema,
  stopBlockedReason: z.string().nullable(),
});
export type ManagedContainerEntry = z.infer<typeof managedContainerEntrySchema>;

export const containerOverviewSchema = z.object({
  containers: z.array(managedContainerEntrySchema),
  leftovers: z.array(managedContainerEntrySchema),
  memoryBudget: memoryBudgetSchema,
  dockerAvailable: z.boolean(),
  dockerError: z.string().nullable(),
  workspaceListComplete: z.boolean(),
  warnings: z.array(z.string()),
});
export type ContainerOverview = z.infer<typeof containerOverviewSchema>;

export const containerOverviewRpc = defineRpc({
  name: "container-workspaces.overview",
  input: z.object({}),
  output: containerOverviewSchema,
});

export const managedDiskEntrySchema = z.object({
  targetId: z.string(),
  writableBytes: z.number().int().nonnegative().nullable(),
  homeBytes: z.number().int().nonnegative().nullable(),
});
export const containerDiskUsageRpc = defineRpc({
  name: "container-workspaces.disk-usage",
  input: z.object({}),
  output: z.object({
    entries: z.array(managedDiskEntrySchema),
    dockerAvailable: z.boolean(),
    error: z.string().nullable(),
  }),
});

export const managedImpactSchema = z.object({
  targetId: z.string(),
  action: managedActionSchema,
  leftover: z.boolean(),
  containerExists: z.boolean(),
  homeExists: z.boolean(),
  running: z.boolean().nullable(),
  workspaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      project: z.string().nullable(),
    }),
  ),
  agents: z.array(
    z.object({
      id: z.string(),
      workspaceId: z.string().nullable(),
      workspaceName: z.string().nullable(),
      provider: z.string(),
      status: z.string(),
      running: z.boolean(),
      codex: z.boolean(),
    }),
  ),
  terminals: z.number().int().nonnegative(),
  scripts: z.array(
    z.object({
      workspaceId: z.string(),
      workspaceName: z.string(),
      name: z.string(),
    }),
  ),
  processes: z.number().int().nonnegative(),
  pendingTerminals: z.number().int().nonnegative(),
  unknown: z.boolean(),
  errors: z.array(z.string()),
  interrupted: z.array(z.string()),
  needsConfirmation: z.boolean(),
  stopBlockedReason: z.string().nullable(),
});
export type ManagedImpact = z.infer<typeof managedImpactSchema>;

export const prepareManagedActionRpc = defineRpc({
  name: "container-workspaces.prepare-action",
  input: z.object({ targetId: z.string().min(1), action: managedActionSchema }),
  output: z.object({
    token: z.string().min(1),
    impact: managedImpactSchema,
  }),
});

export const confirmManagedActionRpc = defineRpc({
  name: "container-workspaces.confirm-action",
  input: z.object({
    targetId: z.string().min(1),
    action: managedActionSchema,
    token: z.string().min(1),
  }),
  output: z.object({
    status: z.enum(["done", "changed"]),
    impact: managedImpactSchema.nullable(),
    token: z.string().nullable(),
  }),
});

export function collectEnvNames(env: Record<string, string>): string[] {
  return [...new Set(Object.keys(env))]
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !name.startsWith("PASEO_CW_"))
    .sort();
}
