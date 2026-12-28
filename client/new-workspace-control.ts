import {
  CONTAINER_METADATA_KEY,
  ENABLED_METADATA_KEY,
  parseWorkspaceContainerConfig,
  type ContainerMode,
} from "../shared/settings";

export type NewWorkspaceContainerChoice = "off" | "own" | "shared";

export function initialNewWorkspaceChoice(
  metadata: Readonly<Record<string, unknown>>,
  settings: { enabledByDefault: boolean; defaultMode: ContainerMode },
  sharedAvailable = true,
): NewWorkspaceContainerChoice {
  const enabledValue = metadata[ENABLED_METADATA_KEY];
  const enabled =
    typeof enabledValue === "boolean"
      ? enabledValue
      : enabledValue === null
        ? false
        : settings.enabledByDefault;
  if (!enabled) return "off";
  const mode = parseWorkspaceContainerConfig(metadata).mode ?? settings.defaultMode;
  if (mode === "shared" && !sharedAvailable) return "own";
  return mode;
}

export function effectiveNewWorkspaceDefaultMode(
  defaultMode: ContainerMode,
  sharedAvailable: boolean,
): ContainerMode {
  return defaultMode === "shared" && !sharedAvailable ? "own" : defaultMode;
}

export interface NewWorkspaceChoiceSettings {
  enabledByDefault: boolean;
  defaultMode: ContainerMode;
  sharedAvailable: boolean;
}

export interface NewWorkspaceChoiceState {
  selection: NewWorkspaceContainerChoice;
  options: NewWorkspaceContainerChoice[];
  defaultMode: ContainerMode;
  patch: Record<string, unknown> | null;
}

export function newWorkspaceChoiceState(
  metadata: Readonly<Record<string, unknown>>,
  settings: NewWorkspaceChoiceSettings,
): NewWorkspaceChoiceState {
  const sharedAvailable = settings.sharedAvailable;
  const defaultMode = effectiveNewWorkspaceDefaultMode(
    settings.defaultMode,
    sharedAvailable,
  );
  const selection = initialNewWorkspaceChoice(metadata, settings, sharedAvailable);
  const options: NewWorkspaceContainerChoice[] = sharedAvailable
    ? ["off", "own", "shared"]
    : ["off", "own"];
  const enabledValue = metadata[ENABLED_METADATA_KEY];
  const hasEnabledChoice = typeof enabledValue === "boolean" || enabledValue === null;
  const config = parseWorkspaceContainerConfig(metadata);
  let patch: Record<string, unknown> | null = null;
  if (!hasEnabledChoice) {
    if (settings.enabledByDefault) {
      patch = newWorkspaceChoicePatch(metadata, selection, defaultMode);
    }
  } else if (selection !== "off") {
    if (
      config.mode === undefined ||
      (config.mode === "shared" && !sharedAvailable && selection === "own")
    ) {
      patch = newWorkspaceChoicePatch(metadata, selection, defaultMode);
    }
  }
  return { selection, options, defaultMode, patch };
}

export function newWorkspaceChoicePatch(
  metadata: Readonly<Record<string, unknown>>,
  choice: NewWorkspaceContainerChoice,
  defaultMode: ContainerMode,
): Record<string, unknown> {
  const raw = metadata[CONTAINER_METADATA_KEY];
  const current =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  const config = parseWorkspaceContainerConfig(metadata);
  const mode: ContainerMode =
    choice === "off" ? config.mode ?? defaultMode : choice;
  return {
    [ENABLED_METADATA_KEY]: choice !== "off",
    [CONTAINER_METADATA_KEY]: { ...current, mode },
  };
}
