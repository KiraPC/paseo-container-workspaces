import { pluginIcon } from "./icon";
import { useNewWorkspace, useSettings } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import {
  containerSettings,
  ENABLED_METADATA_KEY,
  parseWorkspaceContainerConfig,
  type ContainerMode,
} from "../shared/settings";
import {
  newWorkspaceChoicePatch,
  newWorkspaceChoiceState,
  type NewWorkspaceContainerChoice,
} from "./new-workspace-control";

export function ContainerWorkspaceToggle() {
  const newWorkspace = useNewWorkspace();
  const settings = useSettings(containerSettings);
  const settingsReady = settings.status === "ready";
  const defaultEnabled = settingsReady ? settings.values.enabledByDefault : false;
  const defaultMode: ContainerMode =
    settingsReady ? settings.values.defaultMode : "own";
  const sharedAvailable =
    settingsReady && settings.values.shared.folders.length > 0;
  const metadataValue = newWorkspace.metadata[ENABLED_METADATA_KEY];
  const storedMode = parseWorkspaceContainerConfig(newWorkspace.metadata).mode ?? null;
  const state = newWorkspaceChoiceState(newWorkspace.metadata, {
    enabledByDefault: defaultEnabled,
    defaultMode,
    sharedAvailable,
  });

  useEffect(() => {
    if (settings.status !== "ready") return;
    const patch = newWorkspaceChoiceState(newWorkspace.metadata, {
      enabledByDefault: defaultEnabled,
      defaultMode,
      sharedAvailable,
    }).patch;
    if (!patch) return;
    void newWorkspace
      .setMetadata(patch as Parameters<typeof newWorkspace.setMetadata>[0])
      .catch(() => {});
  }, [
    settings.status,
    defaultEnabled,
    defaultMode,
    sharedAvailable,
    metadataValue,
    storedMode,
  ]);

  return (
    <Select<NewWorkspaceContainerChoice>
      title="Container"
      icon={pluginIcon}
      value={state.selection}
      options={state.options.map((option) => ({
        value: option,
        label:
          option === "off"
            ? "Container: Off"
            : option === "own"
              ? "Own container"
              : "Shared container",
      }))}
      onValueChange={({ value }) =>
        newWorkspace.setMetadata(
          newWorkspaceChoicePatch(
            newWorkspace.metadata,
            value,
            state.defaultMode,
          ) as Parameters<typeof newWorkspace.setMetadata>[0],
        )
      }
    />
  );
}
