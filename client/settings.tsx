import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  codexStatusRpc,
  rememberedProjectImagesRpc,
  setCodexEnabledRpc,
  setProjectImageRpc,
  sharedFolderSuggestionsRpc,
  validateSharedFoldersRpc,
} from "../shared/control";
import { imageLabel } from "../shared/images";
import {
  containerSettings,
  cpusValidationError,
  memoryValidationError,
  pidsLimitValidationError,
} from "../shared/settings";
import {
  clearSharedOverrides,
  saveSettingsDraft,
  settingsDraftFromValues,
  type SettingsDraft,
} from "./settings-draft";
import { ContainersSection } from "./containers-section";
import { ImagePicker } from "./image-picker";
import { rpcErrorMessage } from "./container-switch-control";
import {
  CODEX_DESCRIPTION,
  CODEX_DISABLE_NOTE,
  codexStateLabel,
} from "./download-copy";

function inputStyleFor(theme: PluginSurfaceProps["theme"]) {
  return {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingVertical: 7,
    paddingHorizontal: 9,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
    fontSize: theme.fontSize?.sm ?? 13,
  };
}

/** Matches the padding of the host settings rows. */
const rowPadding = { paddingVertical: 14, paddingHorizontal: 16 };

function DraftInput(props: {
  label: string;
  hint?: string;
  error?: string | null;
  placeholder?: string;
  value: string;
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
  onChangeText(value: string): void;
}) {
  const { theme, compact } = props;
  return (
    <View
      style={{
        ...rowPadding,
        flexDirection: compact ? "column" : "row",
        alignItems: compact ? "stretch" : "center",
        gap: compact ? 10 : 16,
      }}
    >
      <View style={compact ? { gap: 4 } : { flex: 1, gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
          {props.label}
        </Text>
        {props.hint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
            {props.hint}
          </Text>
        ) : null}
        {props.error ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 13 }}>
            {props.error}
          </Text>
        ) : null}
      </View>
      <TextInput
        accessibilityLabel={props.label}
        placeholder={props.placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        value={props.value}
        onChangeText={props.onChangeText}
        style={{ ...inputStyleFor(theme), width: compact ? "100%" : 280 }}
      />
    </View>
  );
}

export function ContainerSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(containerSettings);
  const callValidateSharedFolders = useRpc(validateSharedFoldersRpc);
  const callSuggestions = useRpc(sharedFolderSuggestionsRpc);
  const callRemembered = useRpc(rememberedProjectImagesRpc);
  const callSetProjectImage = useRpc(setProjectImageRpc);
  const callCodexStatus = useRpc(codexStatusRpc);
  const callSetCodexEnabled = useRpc(setCodexEnabledRpc);
  const queryClient = useQueryClient();
  const suggestionsQuery = useQuery({
    queryKey: ["container-workspaces", "shared-folder-suggestions"],
    queryFn: () => callSuggestions({}),
  });
  const rememberedQuery = useQuery({
    queryKey: ["container-workspaces", "remembered-images"],
    queryFn: () => callRemembered({}),
    enabled: settings.status === "ready",
  });
  const codexQuery = useQuery({
    queryKey: ["container-workspaces", "codex-status"],
    queryFn: () => callCodexStatus({}),
    refetchInterval: (query) => (query.state.data?.downloading ? 1000 : false),
  });
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [codexBusy, setCodexBusy] = useState(false);
  const [codexError, setCodexError] = useState<string | null>(null);
  const [codexDisabledNotice, setCodexDisabledNotice] = useState(false);
  const dirtyRef = useRef(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [localError, setLocalError] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saveException, setSaveException] = useState<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready" && !dirtyRef.current) {
      setDraft(settingsDraftFromValues(settings.values));
      setLocalError(null);
      setFolderError(null);
    }
  }, [settings.status, settings.status === "ready" ? settings.revision : null]);

  if (settings.status === "loading") {
    return (
      <>
        <ContainersSection theme={theme} layout={layout} />
        <SettingsSection title="Container Workspaces">
          <SettingsCard>
            <SettingsRow label="Loading settings..." />
          </SettingsCard>
        </SettingsSection>
      </>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <>
        <ContainersSection theme={theme} layout={layout} />
        <SettingsSection title="Container Workspaces">
          <SettingsCard>
            <SettingsRow label="Settings cannot be read" error={settings.error} />
            {settings.status === "invalid" ? (
              <SettingsAction
                label="Stored settings are invalid"
                actionLabel="Reset to defaults"
                onPress={() => {
                  void settings.reset();
                }}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </>
    );
  }

  if (!draft) return null;

  const imageError = draft.image.trim() ? null : "Image cannot be empty.";
  const memoryError = memoryValidationError(draft.memory);
  const cpusError = cpusValidationError(draft.cpus);
  const pidsError = pidsLimitValidationError(draft.pidsLimit);
  const sharedMemoryError =
    draft.sharedMemory.trim() === "" ? null : memoryValidationError(draft.sharedMemory);
  const sharedCpusError =
    draft.sharedCpus.trim() === "" ? null : cpusValidationError(draft.sharedCpus);
  const sharedPidsError =
    draft.sharedPidsLimit.trim() === ""
      ? null
      : pidsLimitValidationError(draft.sharedPidsLimit);

  const update = (patch: Partial<SettingsDraft>) => {
    dirtyRef.current = true;
    setDraft({ ...draft, ...patch });
    setSaved(false);
    setLocalError(null);
    setSaveFailed(false);
    setSaveException(null);
    if ("sharedFolders" in patch) setFolderError(null);
  };

  const updateFolder = (index: number, value: string) => {
    const sharedFolders = draft.sharedFolders.map((folder, current) =>
      current === index ? value : folder,
    );
    update({ sharedFolders });
  };

  const setCodexEnabled = async (enabled: boolean) => {
    if (codexBusy) return;
    setCodexBusy(true);
    setCodexError(null);
    try {
      const result = await callSetCodexEnabled({ enabled });
      queryClient.setQueryData(["container-workspaces", "codex-status"], result);
      setCodexDisabledNotice(!enabled);
      if (enabled) void codexQuery.refetch();
    } catch (error) {
      setCodexError(rpcErrorMessage(error));
    } finally {
      setCodexBusy(false);
    }
  };

  const suggestions =
    suggestionsQuery.data?.suggestions.filter(
      (suggestion) =>
        !draft.sharedFolders.some((folder) => folder.trim() === suggestion.label || folder.trim() === suggestion.path),
    ) ?? [];

  const save = async () => {
    setSaved(false);
    setSaveFailed(false);
    setSaveException(null);
    const currentMemoryError = memoryValidationError(draft.memory);
    if (currentMemoryError) {
      setLocalError(currentMemoryError);
      return;
    }
    const currentCpusError = cpusValidationError(draft.cpus);
    if (currentCpusError) {
      setLocalError(currentCpusError);
      return;
    }
    const currentPidsError = pidsLimitValidationError(draft.pidsLimit);
    if (currentPidsError) {
      setLocalError(currentPidsError);
      return;
    }
    if (!draft.image.trim()) {
      setLocalError("Image cannot be empty.");
      return;
    }
    if (sharedMemoryError) {
      setLocalError(sharedMemoryError);
      return;
    }
    if (sharedCpusError) {
      setLocalError(sharedCpusError);
      return;
    }
    if (sharedPidsError) {
      setLocalError(sharedPidsError);
      return;
    }
    const cpus = Number(draft.cpus.trim());
    const pidsLimit = Number(draft.pidsLimit.trim());
    let validatedFolders: string[];
    try {
      const result = await callValidateSharedFolders({
        folders: draft.sharedFolders,
      });
      if (result.errors.length > 0) {
        const error = result.errors.join("\n");
        setFolderError(error);
        setLocalError(error);
        return;
      }
      validatedFolders = result.folders;
      setFolderError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFolderError(message);
      setLocalError(message);
      return;
    }
    const shared: {
      folders: string[];
      image?: string;
      memory?: string;
      cpus?: number;
      pidsLimit?: number;
    } = { folders: validatedFolders };
    if (draft.sharedImage.trim()) shared.image = draft.sharedImage.trim();
    if (draft.sharedMemory.trim()) shared.memory = draft.sharedMemory.trim();
    if (draft.sharedCpus.trim()) shared.cpus = Number(draft.sharedCpus.trim());
    if (draft.sharedPidsLimit.trim()) shared.pidsLimit = Number(draft.sharedPidsLimit.trim());
    setLocalError(null);
    try {
      const ok = await saveSettingsDraft(
        {
          getRevision: () => {
            const current = settingsRef.current;
            return current.status === "ready" ? current.revision : settings.revision;
          },
          save: (values, revision) => settingsRef.current.save(values, revision),
          reload: () => settingsRef.current.reload(),
        },
        {
          image: draft.image.trim(),
          memory: draft.memory.trim(),
          cpus,
          pidsLimit,
          dockerPath: draft.dockerPath.trim(),
          enabledByDefault: draft.enabledByDefault,
          defaultMode: draft.defaultMode,
          turnOffBehavior: draft.turnOffBehavior,
          shared,
        },
      );
      if (ok) {
        dirtyRef.current = false;
        setSaved(true);
      } else {
        setSaveFailed(true);
      }
    } catch (error) {
      setSaved(false);
      setSaveException(error instanceof Error ? error.message : String(error));
    }
  };

  const saveError =
    saveException ??
    localError ??
    (saveFailed ? settings.saveError ?? "Could not save settings." : null);
  const inputStyle = inputStyleFor(theme);

  return (
    <>
      <ContainersSection theme={theme} layout={layout} />
      <SettingsSection title="Container defaults">
        <SettingsCard>
          <SettingsRow
            label="Required plugin"
            hint="Mark Container Workspaces as Required in Settings > Plugins: while it is disabled, fails to load or crashes, commands run on your computer. Paseo also runs servicePorts.portScript on the host."
          />
          <ImagePicker
            compact={layout.compact}
            label="Image"
            hint="Docker image for new containers."
            error={imageError}
            value={draft.image}
            allowDefault={false}
            theme={theme}
            onChange={(image) => update({ image: image ?? "" })}
          />
          <DraftInput
            compact={layout.compact}
            label="Memory"
            hint="Docker memory limit, for example 3g or 512m."
            error={memoryError}
            value={draft.memory}
            theme={theme}
            onChangeText={(memory) => update({ memory })}
          />
          <DraftInput
            compact={layout.compact}
            label="CPUs"
            hint="CPU limit for each container."
            error={cpusError}
            value={draft.cpus}
            theme={theme}
            onChangeText={(cpus) => update({ cpus })}
          />
          <DraftInput
            compact={layout.compact}
            label="Process limit"
            hint="Maximum processes in each container."
            error={pidsError}
            value={draft.pidsLimit}
            theme={theme}
            onChangeText={(pidsLimit) => update({ pidsLimit })}
          />
          <DraftInput
            compact={layout.compact}
            label="Docker path"
            hint="Docker CLI path. Leave empty to auto-detect."
            placeholder="Auto-detect"
            value={draft.dockerPath}
            theme={theme}
            onChangeText={(dockerPath) => update({ dockerPath })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Shared container">
        <SettingsCard>
          <SettingsRow
            label="Folders"
            hint="Add the folders the shared container can access. A folder includes its subfolders; ~ is accepted."
            error={folderError}
          />
          {suggestions.length > 0 ? (
            <SettingsRow
              label="Suggested folders"
              hint="Parent folders of projects Paseo already knows. Add them with one press."
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {suggestions.map((suggestion) => (
                  <Pressable
                    key={suggestion.path}
                    accessibilityRole="button"
                    accessibilityLabel={`Add ${suggestion.label}, covering ${suggestion.projectCount} projects`}
                    onPress={() => update({ sharedFolders: [...draft.sharedFolders, suggestion.label] })}
                    style={{
                      paddingVertical: 6,
                      paddingHorizontal: 10,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: theme.colors.accent,
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.accent,
                        fontSize: theme.fontSize?.sm ?? 13,
                      }}
                    >
                      Add {suggestion.label} · {suggestion.projectCount} project
                      {suggestion.projectCount === 1 ? "" : "s"}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </SettingsRow>
          ) : null}
          {draft.sharedFolders.map((folder, index) => (
            <View
              key={index}
              style={{
                ...rowPadding,
                flexDirection: layout.compact ? "column" : "row",
                alignItems: layout.compact ? "stretch" : "center",
                gap: layout.compact ? 6 : 12,
              }}
            >
              <TextInput
                accessibilityLabel={`Shared folder ${index + 1}`}
                placeholder="~/workspace"
                placeholderTextColor={theme.colors.foregroundMuted}
                value={folder}
                onChangeText={(value) => updateFolder(index, value)}
                style={layout.compact ? { ...inputStyle, width: "100%" } : { ...inputStyle, flex: 1 }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove shared folder ${index + 1}`}
                onPress={() =>
                  update({
                    sharedFolders: draft.sharedFolders.filter(
                      (_current, current) => current !== index,
                    ),
                  })
                }
                style={{
                  alignSelf: layout.compact ? "flex-start" : "center",
                  paddingVertical: 6,
                  paddingHorizontal: 4,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.statusDanger,
                    fontSize: theme.fontSize?.sm ?? 13,
                    fontWeight: "600",
                  }}
                >
                  Remove
                </Text>
              </Pressable>
            </View>
          ))}
          <SettingsAction
            label={draft.sharedFolders.length === 0 ? "No shared folders yet" : "Add another folder"}
            actionLabel="Add folder"
            onPress={() => update({ sharedFolders: [...draft.sharedFolders, ""] })}
          />
          <ImagePicker
            compact={layout.compact}
            label="Shared image"
            hint="Default uses the default image. Repository container.json files are ignored."
            value={draft.sharedImage}
            allowDefault
            defaultLabel="Default"
            defaultDescription={`Uses ${imageLabel(draft.image.trim() || settings.values.image)}`}
            theme={theme}
            onChange={(image) => update({ sharedImage: image ?? "" })}
          />
          <DraftInput
            compact={layout.compact}
            label="Shared memory"
            hint="Empty uses the default memory limit."
            error={sharedMemoryError}
            value={draft.sharedMemory}
            theme={theme}
            onChangeText={(sharedMemory) => update({ sharedMemory })}
          />
          <DraftInput
            compact={layout.compact}
            label="Shared CPUs"
            hint="Empty uses the default CPU limit."
            error={sharedCpusError}
            value={draft.sharedCpus}
            theme={theme}
            onChangeText={(sharedCpus) => update({ sharedCpus })}
          />
          <DraftInput
            compact={layout.compact}
            label="Shared process limit"
            hint="Empty uses the default process limit."
            error={sharedPidsError}
            value={draft.sharedPidsLimit}
            theme={theme}
            onChangeText={(sharedPidsLimit) => update({ sharedPidsLimit })}
          />
          <SettingsAction
            label="Shared overrides"
            actionLabel="Clear overrides"
            onPress={() => {
              const cleared = clearSharedOverrides(draft);
              setDraft(cleared);
              setSaved(false);
              setLocalError(null);
              setSaveFailed(false);
              setSaveException(null);
            }}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Remembered images">
        <SettingsCard>
          {(rememberedQuery.data?.items ?? []).length === 0 ? (
            <SettingsRow
              label="No remembered images"
              hint="Choose an image for an own container to remember it for that project."
            />
          ) : (
            (rememberedQuery.data?.items ?? []).map((entry) => {
              const label = imageLabel(entry.image);
              const hint =
                label !== entry.image ? `${label} · ${entry.image}` : entry.image;
              return (
                <SettingsRow key={entry.projectId} label={entry.projectName} hint={hint}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Remove remembered image for ${entry.projectName}`}
                    onPress={() => {
                      void callSetProjectImage({ projectId: entry.projectId, image: null })
                        .then((result) => {
                          queryClient.setQueryData(
                            ["container-workspaces", "remembered-images"],
                            result,
                          );
                        })
                        .catch((error: unknown) => {
                          const message =
                            error instanceof Error ? error.message : String(error);
                          setLocalError(message);
                        });
                    }}
                    style={{ paddingVertical: 6, paddingHorizontal: 4 }}
                  >
                    <Text
                      style={{
                        color: theme.colors.statusDanger,
                        fontSize: theme.fontSize?.sm ?? 13,
                        fontWeight: "600",
                      }}
                    >
                      Remove
                    </Text>
                  </Pressable>
                </SettingsRow>
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Codex">
        <SettingsCard>
          <SettingsRow
            label="Enable Codex in containers"
            hint={CODEX_DESCRIPTION}
            error={codexError ?? (codexQuery.error ? rpcErrorMessage(codexQuery.error) : null)}
          >
            <View
              style={{
                gap: 8,
                alignItems: layout.compact ? "stretch" : "flex-end",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={codexQuery.data?.enabled ? "Disable" : "Enable Codex"}
                disabled={codexBusy}
                onPress={() => {
                  void setCodexEnabled(!(codexQuery.data?.enabled === true));
                }}
                style={{
                  alignSelf: layout.compact ? "flex-start" : "flex-end",
                  paddingVertical: 6,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  opacity: codexBusy ? 0.5 : 1,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: theme.fontSize?.sm ?? 13,
                    fontWeight: "600",
                  }}
                >
                  {codexBusy
                    ? "Saving..."
                    : codexQuery.data?.enabled
                      ? "Disable"
                      : "Enable Codex"}
                </Text>
              </Pressable>
              {codexQuery.data?.enabled && codexQuery.data.failed ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Try downloading Codex again"
                  disabled={codexBusy}
                  onPress={() => {
                    void setCodexEnabled(true);
                  }}
                  style={{ alignSelf: layout.compact ? "flex-start" : "flex-end" }}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: theme.fontSize?.sm ?? 13,
                      fontWeight: "600",
                    }}
                  >
                    Try again
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </SettingsRow>
          <SettingsRow label="Codex status" hint={codexStateLabel(codexQuery.data)} />
          {codexQuery.data?.enabled || codexDisabledNotice ? (
            <SettingsRow label="Downloaded files" hint={CODEX_DISABLE_NOTE} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="New workspaces">
        <SettingsCard>
          <SettingsSwitch
            label="Enable by default"
            hint="Turns on the Container toggle on the New workspace screen. Agents are told about it and decide. Workspaces from the CLI or a schedule, or made by Paseo for a new agent, start without a container unless asked."
            value={draft.enabledByDefault}
            onValueChange={(enabledByDefault) => update({ enabledByDefault })}
          />
          <SettingsSelect
            label="Default mode"
            hint="Own container or the shared container."
            value={draft.defaultMode}
            options={[
              { label: "Own container", value: "own" },
              { label: "Shared container", value: "shared" },
            ]}
            onValueChange={(defaultMode) => update({ defaultMode })}
          />
          <SettingsSelect
            label="When a container is turned off"
            hint="Applies when a container is turned off or a workspace changes away from Own. Archiving always deletes an own container and its home folder; the shared container is only stopped and kept."
            value={draft.turnOffBehavior}
            options={[
              { label: "Stop it and keep its files", value: "stop" },
              { label: "Delete it and its home folder", value: "delete" },
            ]}
            onValueChange={(turnOffBehavior) =>
              update({ turnOffBehavior: turnOffBehavior as SettingsDraft["turnOffBehavior"] })
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Save">
        <SettingsCard>
          <SettingsAction
            label={saved ? "Saved" : "Apply changes"}
            actionLabel={settings.saving ? "Saving..." : "Save"}
            disabled={settings.saving}
            error={saveError}
            onPress={() => {
              void save();
            }}
          />
          <SettingsAction
            label="All settings"
            actionLabel="Reset to defaults"
            disabled={settings.saving}
            onPress={() => {
              dirtyRef.current = false;
              setSaved(false);
              setLocalError(null);
              setFolderError(null);
              void settings.reset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
