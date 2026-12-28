import { pluginIcon } from "./icon";
import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  applyContainerConfigRpc,
  approveImageDownloadRpc,
  cancelPreparationRpc,
  containerStatusRpc,
  projectImageContextRpc,
  setCodexEnabledRpc,
  setContainerEnabledRpc,
  setProjectImageRpc,
  updateContainerConfigRpc,
  type ContainerOverridesPatch,
  type ContainerStatus,
} from "../shared/control";
import {
  applyContainerOverridesPatch,
  containerSettings,
  ENABLED_METADATA_KEY,
  countPendingAgents,
  parseContainerOverrides,
  parseWorkspaceContainerConfig,
  type ContainerMode,
} from "../shared/settings";
import { imageLabel } from "../shared/images";
import { ImagePicker } from "./image-picker";
import {
  CODEX_DESCRIPTION,
  imageDownloadButtonLabel,
  imageDownloadPrompt,
  visibleStatusErrors,
} from "./download-copy";
import {
  currentImageCopy,
  pendingChangesCopy,
  containerSwitchLabel,
  containerSwitchTitle,
  memoryBudgetText,
  switchCopy,
} from "./container-switch-copy";
import {
  draftFromStatus,
  patchFromDraft,
  hasUnsavedImageChoice,
  planTurnOn,
  restorePatch,
  rpcErrorMessage,
  validateSettingsDraft,
  type OverrideField,
  type SettingsDraft,
} from "./container-switch-control";

interface AgentSideState {
  status: string;
  archivedAt?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface SwitchWorkspaceState {
  id: string;
  metadata: Readonly<Record<string, unknown>>;
}

function originLabel(origin: ContainerStatus["effective"]["imageOrigin"]): string {
  switch (origin) {
    case "workspace":
      return "workspace override";
    case "shared":
      return "shared settings";
    case "repository":
      return "repository file";
    case "default":
      return "default";
  }
}

function ContainerSwitchPopover({
  workspaceId,
  theme,
  layout,
  close,
  openPluginSettings,
}: PluginButtonContentProps & { openPluginSettings?: () => void }) {
  const callStatus = useRpc(containerStatusRpc);
  const callCancelPreparation = useRpc(cancelPreparationRpc);
  const callSetEnabled = useRpc(setContainerEnabledRpc);
  const callUpdateConfig = useRpc(updateContainerConfigRpc);
  const callApplyConfig = useRpc(applyContainerConfigRpc);
  const callSetProjectImage = useRpc(setProjectImageRpc);
  const callImageContext = useRpc(projectImageContextRpc);
  const callApproveImageDownload = useRpc(approveImageDownloadRpc);
  const callSetCodexEnabled = useRpc(setCodexEnabledRpc);
  const settingsState = useSettings(containerSettings);
  const workspace = useWorkspace(workspaceId, (current) => ({
    enabled: current.metadata[ENABLED_METADATA_KEY] === true,
    projectId: current.projectId,
    projectRootPath: current.projectRootPath,
  }));
  const query = useQuery({
    queryKey: ["container-workspaces", "status", workspaceId, workspace?.enabled],
    queryFn: () => callStatus({ workspaceId }),
    refetchInterval: (current) =>
      current.state.data?.preparation || current.state.data?.turningOn ? 500 : 1500,
  });
  const projectId = workspace?.projectId ?? null;
  const projectRootPath = workspace?.projectRootPath ?? null;
  const imageContextQuery = useQuery({
    queryKey: ["container-workspaces", "image-context", projectId, projectRootPath],
    queryFn: () => callImageContext({ projectId, projectRootPath }),
    enabled: projectId !== null || projectRootPath !== null,
  });
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const [approving, setApproving] = useState(false);
  const [codexBusy, setCodexBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const status = query.data;
  const styles = useMemo(
    () => ({
      root: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
      header: {
        paddingHorizontal: layout.compact ? 16 : 18,
        paddingTop: layout.compact ? 16 : 18,
        paddingBottom: 12,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        gap: 4,
      },
      titleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      title: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.lg ?? 17,
        fontWeight: "600" as const,
      },
      state: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 13,
      },
      body: { flex: 1, minHeight: 0 },
      content: {
        paddingHorizontal: layout.compact ? 16 : 18,
        paddingVertical: 14,
        gap: 12,
      },
      text: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 19,
      },
      warning: {
        color: theme.colors.statusWarning,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 19,
      },
      settingsToggle: {
        alignSelf: "flex-start" as const,
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      settingsToggleText: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 13,
        fontWeight: "600" as const,
      },
      section: { gap: 6 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      modeButton: {
        paddingVertical: 7,
        paddingHorizontal: 10,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      modeButtonSelected: { backgroundColor: theme.colors.accent },
      modeButtonText: { color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 13 },
      modeButtonTextSelected: { color: theme.colors.accentForeground },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        paddingVertical: 7,
        paddingHorizontal: 9,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        fontSize: theme.fontSize?.sm ?? 13,
      },
      fieldLabel: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 13,
        fontWeight: "600" as const,
      },
      clearButton: {
        alignSelf: "flex-start" as const,
        paddingVertical: 4,
      },
      clearText: {
        color: theme.colors.accent,
        fontSize: theme.fontSize?.sm ?? 13,
        fontWeight: "600" as const,
      },
      saveButton: {
        paddingVertical: 9,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
      },
      disabledButton: { opacity: 0.5 },
      saveButtonText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.base ?? 14,
        fontWeight: "600" as const,
      },
      footer: {
        paddingHorizontal: layout.compact ? 16 : 18,
        paddingVertical: 12,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        gap: 8,
      },
      error: { color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 13 },
      button: {
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
      },
      buttonText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.base ?? 14,
        fontWeight: "600" as const,
      },
    }),
    [theme, layout.compact],
  );

  const errorText =
    localError ??
    status?.turnOnError ??
    (query.error ? rpcErrorMessage(query.error) : null) ??
    (status ? visibleStatusErrors(status.errors, status.imageDownload) : null);

  async function persistRememberedImage(
    targetProjectId: string,
    image: string | null,
  ): Promise<void> {
    try {
      await callSetProjectImage({ projectId: targetProjectId, image });
    } catch (error) {
      throw new Error(rpcErrorMessage(error));
    }
  }

  async function toggle() {
    if (!status || pendingEnabled !== null) return;
    const nextEnabled = !status.enabled;
    const plan = nextEnabled ? planTurnOn(status, draft) : null;
    if (plan && !plan.ok) {
      setLocalError(plan.error);
      return;
    }
    setPendingEnabled(nextEnabled);
    setLocalError(null);
    try {
      let next: ContainerStatus;
      if (nextEnabled && plan?.ok) {
        let currentStatus = status;
        if (plan.applyDraft && draft) {
          const updated = await persistOverridePatch(plan.patch, plan.mode, null);
          if (!updated) {
            throw new Error("Could not confirm the container settings.");
          }
          currentStatus = updated;
          if (plan.mode === "own" && projectId) {
            const before = status.modeSettings.own.overrides.image ?? null;
            const after = draft.image.trim() || null;
            if (after !== before) {
              await persistRememberedImage(projectId, after);
            }
          }
        }
        if (plan.mode === "shared" && !currentStatus.modeSettings.shared.available) {
          setLocalError(
            currentStatus.modeSettings.shared.unavailableReason ??
              "The shared container is not available for this workspace.",
          );
          return;
        }
        next = await callSetEnabled({ workspaceId, enabled: true });
        await query.refetch();
        if (next.errors.length > 0) setLocalError(next.errors.join("\n"));
      } else {
        next = await callSetEnabled({ workspaceId, enabled: false });
        await query.refetch();
        if (next.errors.length > 0) {
          setLocalError(next.errors.join("\n"));
        } else {
          close();
        }
      }
    } catch (error) {
      setLocalError(rpcErrorMessage(error));
    } finally {
      setPendingEnabled(null);
    }
  }

  async function cancelPreparation() {
    if (!status) return;
    setLocalError(null);
    try {
      await callCancelPreparation({ workspaceId });
      await query.refetch();
    } catch (error) {
      setLocalError(rpcErrorMessage(error));
    }
  }

  async function approveImageDownload() {
    if (!status || !downloadInfo || busy || saving) return;
    setApproving(true);
    setLocalError(null);
    try {
      await callApproveImageDownload({
        image: downloadInfo.image,
        kind: downloadInfo.kind,
        workspaceId,
      });
      await query.refetch();
    } catch (error) {
      setLocalError(rpcErrorMessage(error));
    } finally {
      setApproving(false);
    }
  }

  async function enableCodex() {
    if (!status || codexBusy) return;
    setCodexBusy(true);
    setLocalError(null);
    try {
      await callSetCodexEnabled({ enabled: true });
      await query.refetch();
    } catch (error) {
      setLocalError(rpcErrorMessage(error));
    } finally {
      setCodexBusy(false);
    }
  }

  function showContainerSettings() {
    if (!status) return;
    setDraft(draftFromStatus(status, status.mode));
    setLocalError(null);
    setShowSettings(true);
  }

  async function persistOverridePatch(
    patch: ContainerOverridesPatch,
    mode: ContainerMode,
    nextDraft: SettingsDraft | null,
  ): Promise<ContainerStatus | null> {
    if (!status) return null;
    if (settingsState.status !== "ready" && mode === "shared") {
      throw new Error("Settings are not ready.");
    }
    if (mode === "shared") {
      const ready = settingsState.status === "ready" ? settingsState : null;
      const currentShared = ready
        ? parseContainerOverrides(ready.values.shared)
        : status.modeSettings.shared.overrides;
      if (mode !== status.mode) {
        await callUpdateConfig({ workspaceId, mode });
      }
      let applied = false;
      if (Object.keys(patch).length > 0) {
        await callApplyConfig({ workspaceId, overrides: patch });
        applied = true;
      }
      if (applied && ready) {
        const nextShared = applyContainerOverridesPatch(currentShared, patch);
        const values = {
          ...ready.values,
          shared: { folders: ready.values.shared.folders, ...nextShared },
        };
        const ok = await ready.save(values, ready.revision);
        if (!ok) {
          await callApplyConfig({
            workspaceId,
            overrides: restorePatch(currentShared),
          }).catch(() => {});
          throw new Error(ready.saveError ?? "Could not save settings.");
        }
      }
    } else {
      await callUpdateConfig({
        workspaceId,
        ...(mode !== status.mode ? { mode } : {}),
        ...(Object.keys(patch).length > 0 ? { overrides: patch } : {}),
      });
    }
    if (nextDraft) setDraft(nextDraft);
    const refreshed = await query.refetch();
    const nextStatus = refreshed.data ?? null;
    if (nextStatus) {
      const selectedMode = nextDraft?.mode ?? mode;
      setDraft(draftFromStatus(nextStatus, selectedMode));
    }
    return nextStatus;
  }

  async function saveSettings() {
    if (!status || !draft || saving) return;
    const validation = validateSettingsDraft(status, draft);
    if (!validation.ok) {
      setLocalError(validation.error);
      return;
    }
    setSaving(true);
    setLocalError(null);
    try {
      const beforeImage = status.modeSettings.own.overrides.image ?? null;
      const afterImage = draft.image.trim() || null;
      const updated = await persistOverridePatch(validation.patch, draft.mode, null);
      if (updated) setDraft(draftFromStatus(updated, draft.mode));
      if (draft.mode === "own" && projectId && afterImage !== beforeImage) {
        await persistRememberedImage(projectId, afterImage);
      }
      setShowSettings(false);
    } catch (error) {
      setLocalError(rpcErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  async function clearOverride(field: OverrideField) {
    if (!status || !draft || saving) return;
    const patch: ContainerOverridesPatch = { [field]: null };
    setSaving(true);
    setLocalError(null);
    try {
      const updated = await persistOverridePatch(patch, draft.mode, null);
      setDraft(
        updated
          ? draftFromStatus(updated, draft.mode)
          : { ...draft, [field]: "" },
      );
      if (field === "image" && draft.mode === "own" && projectId) {
        await persistRememberedImage(projectId, null);
      }
    } catch (error) {
      setLocalError(rpcErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  const enabled = status?.enabled ?? workspace?.enabled ?? false;
  const downloadInfo = status?.imageDownload ?? null;
  const saveBeforeDownload =
    downloadInfo !== null && status !== undefined && hasUnsavedImageChoice(status, draft);
  const preparation = status?.preparation ?? null;
  const turningOn = status?.turningOn === true;
  const canCancel = !enabled && turningOn;
  const busy = pendingEnabled !== null || approving;
  const progressLabel =
    preparation?.message ?? (turningOn ? "Preparing container..." : null);
  const turnOffBehavior =
    settingsState.status === "ready" ? settingsState.values.turnOffBehavior : "stop";
  const baseCopy = switchCopy(enabled, pendingEnabled, null, {
    mode: status?.mode,
    turnOffBehavior,
  });
  const downloadLabel = downloadInfo
    ? imageDownloadButtonLabel(downloadInfo, enabled)
    : null;
  const copy =
    downloadInfo && downloadLabel
      ? {
          ...baseCopy,
          buttonLabel: approving
            ? downloadInfo.kind === "dockerfile"
              ? "Building image..."
              : "Downloading image..."
            : downloadLabel,
          actionLabel: downloadLabel,
        }
      : baseCopy;
  const mainButtonLabel = canCancel
    ? "Cancel"
    : preparation && enabled
      ? "Turn off container"
      : saveBeforeDownload
        ? "Save settings"
        : copy.buttonLabel;
  const openParts: string[] = [];
  if (status) {
    if (status.runningAgents > 0) openParts.push(`${status.runningAgents} running agent${status.runningAgents === 1 ? "" : "s"}`);
    if (status.pendingAgents > 0) openParts.push(`${status.pendingAgents} agent${status.pendingAgents === 1 ? "" : "s"} to move`);
    if (status.openTerminals > 0) openParts.push(`${status.openTerminals} container terminal${status.openTerminals === 1 ? "" : "s"}`);
    if (status.runningScripts > 0) openParts.push(`${status.runningScripts} running script${status.runningScripts === 1 ? "" : "s"}`);
  }
  const modeName = status
    ? status.mode === "shared"
      ? "Shared container"
      : "Own container"
    : "";
  const budget = status?.memoryBudget;
  const budgetText = budget ? memoryBudgetText(budget) : null;
  const selectedSettings =
    status && draft ? status.modeSettings[draft.mode] : null;
  const sharedUnavailableReason = status?.modeSettings.shared.unavailableReason ?? null;

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Text style={styles.title}>Container</Text>
          <Text style={styles.state}>
            {status ? `${enabled ? "On" : "Off"} · ${modeName}` : "Loading..."}
          </Text>
        </View>
      </View>
      <View style={styles.body}>
        <ScrollView style={styles.body} contentContainerStyle={styles.content}>
          {!showSettings && !downloadInfo ? (
            <Text style={styles.text}>{copy.explanation}</Text>
          ) : null}
          {(draft?.mode ?? status?.mode) === "shared" ? (
            <Text style={styles.text}>
              One container for all projects. Commands in it can access every shared folder.
            </Text>
          ) : null}
          {status && status.mode === "own" && !showSettings && !downloadInfo ? (
            <Text style={styles.text}>
              {currentImageCopy(
                status.effective.image,
                status.effective.imageOrigin,
                imageContextQuery.data?.detected ?? null,
              )}
            </Text>
          ) : null}
          {downloadInfo ? (
            <Text style={styles.warning}>
              {saveBeforeDownload
                ? "Save settings to see what the image you picked needs to download."
                : imageDownloadPrompt(downloadInfo)}
            </Text>
          ) : null}
          {status?.codexAgentOpen && !status.codexEnabled ? (
            <View style={styles.section}>
              <Text style={styles.fieldLabel}>Codex</Text>
              <Text style={styles.text}>{CODEX_DESCRIPTION}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Enable Codex"
                disabled={codexBusy || saving}
                onPress={() => {
                  void enableCodex();
                }}
                style={[
                  styles.settingsToggle,
                  codexBusy || saving ? styles.disabledButton : null,
                ]}
              >
                <Text style={styles.settingsToggleText}>
                  {codexBusy ? "Enabling..." : "Enable Codex"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {status && openParts.length > 0 ? (
            <Text style={styles.text}>Open: {openParts.join(", ")}.</Text>
          ) : null}
          {progressLabel ? (
            <Text style={styles.text}>{progressLabel}</Text>
          ) : status?.downloadingImage ? (
            <Text style={styles.text}>Downloading image...</Text>
          ) : null}
          {status && status.pendingChanges.length > 0 ? (
            <Text style={styles.warning}>
              {pendingChangesCopy(status.pendingChanges, status.mode)}
            </Text>
          ) : null}
          {status?.pendingReason ? (
            <Text style={styles.warning}>{status.pendingReason}</Text>
          ) : null}
          {budgetText ? (
            <Text style={budget?.overBudget ? styles.warning : styles.text}>
              {budgetText}
            </Text>
          ) : null}
          {!showSettings ? (
            <Text style={styles.text}>
              Dependencies installed on one side, such as node_modules, were built for that
              system and may need reinstalling after switching. Nothing is deleted.
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showSettings ? "Hide container settings" : "Show container settings"}
            style={styles.settingsToggle}
            onPress={() => {
              if (showSettings) {
                setShowSettings(false);
              } else {
                showContainerSettings();
              }
            }}
          >
            <Text style={styles.settingsToggleText}>
              {showSettings ? "Hide settings" : "Settings"}
            </Text>
          </Pressable>
          {showSettings && draft && status ? (
            <View style={styles.section}>
              <Text style={styles.fieldLabel}>Mode</Text>
              <View style={styles.row}>
                {(["own", "shared"] as const).map((mode) => {
                  const disabled = mode === "shared" && !status.modeSettings.shared.available;
                  return (
                    <Pressable
                      key={mode}
                      accessibilityRole="button"
                      accessibilityLabel={mode === "own" ? "Own container" : "Shared container"}
                      disabled={disabled || saving}
                      style={[
                        styles.modeButton,
                        draft.mode === mode ? styles.modeButtonSelected : null,
                        disabled ? styles.disabledButton : null,
                      ]}
                      onPress={() => {
                        if (disabled) return;
                        setDraft(draftFromStatus(status, mode));
                      }}
                    >
                      <Text
                        style={[
                          styles.modeButtonText,
                          draft.mode === mode ? styles.modeButtonTextSelected : null,
                        ]}
                      >
                        {mode === "own" ? "Own container" : "Shared container"}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {sharedUnavailableReason ? (
                <>
                  <Text style={styles.warning}>{sharedUnavailableReason}</Text>
                  {openPluginSettings && !/untrusted/i.test(sharedUnavailableReason) ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Open shared folder settings"
                      onPress={() => {
                        close();
                        openPluginSettings();
                      }}
                      style={styles.clearButton}
                    >
                      <Text style={styles.clearText}>Open settings</Text>
                    </Pressable>
                  ) : null}
                </>
              ) : null}
              <View style={styles.section}>
                <ImagePicker
                  inset={false}
                  compact={layout.compact}
                  theme={theme}
                  label="Image"
                  value={draft.image.trim() || null}
                  allowDefault
                  defaultLabel="Default"
                  defaultDescription={
                    draft.mode === "shared"
                      ? "Uses the shared default image"
                      : "Repository file or default image"
                  }
                  suggestion={
                    draft.mode === "own" ? imageContextQuery.data?.detected ?? null : null
                  }
                  disabled={saving}
                  onChange={(image) => setDraft({ ...draft, image: image ?? "" })}
                />
                <Text style={styles.text}>
                  Effective:{" "}
                  {selectedSettings
                    ? (() => {
                        const effectiveImage = String(selectedSettings.effective.image);
                        const label = imageLabel(effectiveImage);
                        return label !== effectiveImage
                          ? `${label} · ${effectiveImage}`
                          : effectiveImage;
                      })()
                    : ""}{" "}
                  ({selectedSettings ? originLabel(selectedSettings.effective.imageOrigin) : ""})
                </Text>
                {selectedSettings?.overrides.image !== undefined ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear Image override"
                    style={styles.clearButton}
                    disabled={saving}
                    onPress={() => {
                      void clearOverride("image");
                    }}
                  >
                    <Text style={styles.clearText}>Clear override</Text>
                  </Pressable>
                ) : null}
              </View>
              {(
                [
                  ["memory", "Memory", "memory", "memoryOrigin"],
                  ["cpus", "CPUs", "cpus", "cpusOrigin"],
                  ["pidsLimit", "Process limit", "pidsLimit", "pidsOrigin"],
                ] as const
              ).map(([field, label, effectiveKey, originKey]) => (
                <View key={field} style={styles.section}>
                  <Text style={styles.fieldLabel}>{label}</Text>
                  <TextInput
                    style={styles.input}
                    accessibilityLabel={label}
                    placeholder={
                      selectedSettings
                        ? String(selectedSettings.effective[effectiveKey])
                        : ""
                    }
                    placeholderTextColor={theme.colors.foregroundMuted}
                    value={draft[field]}
                    onChangeText={(value) => setDraft({ ...draft, [field]: value })}
                  />
                  <Text style={styles.text}>
                    Effective:{" "}
                    {selectedSettings
                      ? String(selectedSettings.effective[effectiveKey])
                      : ""}{" "}
                    (
                    {selectedSettings
                      ? originLabel(selectedSettings.effective[originKey])
                      : ""}
                    )
                  </Text>
                  {selectedSettings?.overrides[field] !== undefined ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Clear ${label} override`}
                      style={styles.clearButton}
                      disabled={saving}
                      onPress={() => {
                        void clearOverride(field);
                      }}
                    >
                      <Text style={styles.clearText}>Clear override</Text>
                    </Pressable>
                  ) : null}
                </View>
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save container settings"
                disabled={saving}
                style={[styles.saveButton, saving ? styles.disabledButton : null]}
                onPress={() => {
                  void saveSettings();
                }}
              >
                <Text style={styles.saveButtonText}>{saving ? "Saving..." : "Save settings"}</Text>
              </Pressable>
            </View>
          ) : null}
        </ScrollView>
      </View>
      <View style={styles.footer}>
        {errorText ? <Text style={styles.error}>{errorText}</Text> : null}
        {downloadInfo && enabled ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Turn off container"
            disabled={busy || saving || !status}
            onPress={() => {
              void toggle();
            }}
            style={[
              styles.settingsToggle,
              busy || saving || !status ? styles.disabledButton : null,
            ]}
          >
            <Text style={styles.settingsToggleText}>Turn off container</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            canCancel
              ? "Cancel preparation"
              : preparation && enabled
                ? "Turn off container"
                : saveBeforeDownload
                  ? "Save settings"
                  : copy.actionLabel
          }
          disabled={saving || !status || (!canCancel && busy)}
          onPress={() => {
            if (canCancel) {
              void cancelPreparation();
            } else if (preparation && enabled) {
              void toggle();
            } else if (saveBeforeDownload) {
              void saveSettings();
            } else if (downloadInfo) {
              void approveImageDownload();
            } else {
              void toggle();
            }
          }}
          style={[
            styles.button,
            saving || !status || (!canCancel && busy) ? styles.disabledButton : null,
          ]}
        >
          <Text style={styles.buttonText}>{mainButtonLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function registerContainerSwitchButtons(client: PluginClientContext): () => void {
  const buttons = new Map<string, PluginButtonRegistration>();
  const workspaces = new Map<string, SwitchWorkspaceState>();
  const agentsByWorkspace = new Map<string, Map<string, AgentSideState>>();
  const stopped = { value: false };
  let workspaceSubscription: { release(): Promise<void> } | null = null;
  let agentSubscription: { release(): Promise<void> } | null = null;

  const SwitchPopoverContent = (props: PluginButtonContentProps) => (
    <ContainerSwitchPopover
      {...props}
      openPluginSettings={() => client.openSettings("settings")}
    />
  );

  function syncButton(workspaceId: string): void {
    if (stopped.value) return;
    const workspace = workspaces.get(workspaceId);
    if (!workspace) return;
    const enabled = workspace.metadata[ENABLED_METADATA_KEY] === true;
    const config = parseWorkspaceContainerConfig(workspace.metadata);
    const untrusted = workspace.metadata["container-workspaces.untrusted"] === true;
    const targetId = enabled
      ? !untrusted && config.mode === "shared"
        ? "shared"
        : workspaceId
      : null;
    const agents = [...(agentsByWorkspace.get(workspaceId)?.values() ?? [])];
    const pending = countPendingAgents(agents, enabled, targetId, workspaceId);
    const label = containerSwitchLabel(enabled, pending);
    const title = containerSwitchTitle(enabled, pending);
    const existing = buttons.get(workspaceId);
    if (existing) {
      existing.update({ label, title });
      return;
    }
    buttons.set(
      workspaceId,
      client.addHeaderButton({
        id: "container-switch",
        workspaceId,
        button: {
          title,
          icon: pluginIcon,
          label,
          behavior: { kind: "popover", Content: SwitchPopoverContent },
        },
      }),
    );
  }

  function removeWorkspace(workspaceId: string): void {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
    workspaces.delete(workspaceId);
    agentsByWorkspace.delete(workspaceId);
  }

  function syncWorkspaces(
    entries: ReadonlyArray<{
      id: string;
      metadata?: Readonly<Record<string, unknown>> | null;
    }>,
  ): void {
    if (stopped.value) return;
    const nextIds = new Set(entries.map((entry) => entry.id));
    for (const id of [...buttons.keys()]) {
      if (!nextIds.has(id)) removeWorkspace(id);
    }
    workspaces.clear();
    for (const entry of entries) {
      workspaces.set(entry.id, {
        id: entry.id,
        metadata: entry.metadata ?? {},
      });
    }
    for (const entry of entries) syncButton(entry.id);
  }

  function upsertAgent(agent: {
    id: string;
    workspaceId?: string | null;
    status: string;
    archivedAt?: string | null;
    metadata?: Readonly<Record<string, unknown>> | null;
  }): void {
    if (!agent.workspaceId) return;
    const workspaceId = agent.workspaceId;
    let map = agentsByWorkspace.get(workspaceId);
    if (!map) {
      map = new Map();
      agentsByWorkspace.set(workspaceId, map);
    }
    map.set(agent.id, {
      status: agent.status,
      archivedAt: agent.archivedAt ?? null,
      metadata: agent.metadata ?? {},
    });
    syncButton(workspaceId);
  }

  function removeAgent(agentId: string, workspaceId?: string | null): void {
    if (workspaceId) {
      agentsByWorkspace.get(workspaceId)?.delete(agentId);
      syncButton(workspaceId);
      return;
    }
    for (const [id, map] of agentsByWorkspace) {
      if (map.delete(agentId)) syncButton(id);
    }
  }

  function mergeWorkspaces(
    entries: ReadonlyArray<{
      id: string;
      metadata?: Readonly<Record<string, unknown>> | null;
    }>,
  ): void {
    if (stopped.value) return;
    for (const entry of entries) {
      workspaces.set(entry.id, {
        id: entry.id,
        metadata: entry.metadata ?? {},
      });
      syncButton(entry.id);
    }
  }

  function mergeAgents(
    entries: ReadonlyArray<{
      agent: {
        id: string;
        workspaceId?: string | null;
        status: string;
        archivedAt?: string | null;
        metadata?: Readonly<Record<string, unknown>> | null;
      };
    }>,
  ): void {
    if (stopped.value) return;
    for (const entry of entries) upsertAgent(entry.agent);
  }

  async function fetchAllWorkspaces() {
    const entries: Array<{
      id: string;
      metadata?: Readonly<Record<string, unknown>> | null;
    }> = [];
    let cursor: string | undefined;
    do {
      const page = await client.paseo.workspaces.list({
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      entries.push(...page.entries);
      const next = page.pageInfo?.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      if (page.pageInfo?.hasMore && !next) {
        throw new Error("Workspace list reported more pages without a cursor.");
      }
      cursor = next;
    } while (cursor);
    return entries;
  }

  async function fetchAllAgents() {
    const entries: Array<{
      agent: {
        id: string;
        workspaceId?: string | null;
        status: string;
        archivedAt?: string | null;
        metadata?: Readonly<Record<string, unknown>> | null;
      };
    }> = [];
    let cursor: string | undefined;
    do {
      const page = await client.paseo.agents.list({
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      entries.push(...page.entries);
      const next = page.pageInfo?.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      if (page.pageInfo?.hasMore && !next) {
        throw new Error("Agent list reported more pages without a cursor.");
      }
      cursor = next;
    } while (cursor);
    return entries;
  }

  void fetchAllWorkspaces()
    .then((entries) => {
      if (stopped.value) return;
      syncWorkspaces(entries);
    })
    .catch((error) => {
      if (!stopped.value) console.error("Container workspace loading failed", error);
    });

  void client.paseo.workspaces
    .list({ subscribe: {}, page: { limit: 200 } })
    .then(({ entries, pageInfo, subscription }) => {
      if (stopped.value) {
        void subscription.release();
        return;
      }
      workspaceSubscription = subscription;
      if (pageInfo && pageInfo.hasMore === false) syncWorkspaces(entries);
      else mergeWorkspaces(entries);
      subscription.subscribe({
        snapshot: ({ entries: next, pageInfo: nextPageInfo }) => {
          if (nextPageInfo?.hasMore === false) syncWorkspaces(next);
          else mergeWorkspaces(next);
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            removeWorkspace(update.id);
            return;
          }
          if (update.kind === "upsert") {
            workspaces.set(update.workspace.id, {
              id: update.workspace.id,
              metadata: update.workspace.metadata ?? {},
            });
            syncButton(update.workspace.id);
          }
        },
      });
    })
    .catch((error) => {
      if (!stopped.value) console.error("Container workspace observation failed", error);
    });

  void fetchAllAgents()
    .then((entries) => {
      if (stopped.value) return;
      agentsByWorkspace.clear();
      mergeAgents(entries);
      for (const workspaceId of buttons.keys()) syncButton(workspaceId);
    })
    .catch((error) => {
      if (!stopped.value) console.error("Container workspace agent loading failed", error);
    });

  void client.paseo.agents
    .list({ subscribe: {}, page: { limit: 200 } })
    .then(({ entries, pageInfo, subscription }) => {
      if (stopped.value) {
        void subscription.release();
        return;
      }
      agentSubscription = subscription;
      if (pageInfo && pageInfo.hasMore === false) {
        agentsByWorkspace.clear();
        mergeAgents(entries);
        for (const workspaceId of buttons.keys()) syncButton(workspaceId);
      } else {
        mergeAgents(entries);
      }
      subscription.subscribe({
        snapshot: ({ entries: next, pageInfo: nextPageInfo }) => {
          if (stopped.value) return;
          if (nextPageInfo?.hasMore === false) agentsByWorkspace.clear();
          for (const entry of next) upsertAgent(entry.agent);
          for (const workspaceId of buttons.keys()) syncButton(workspaceId);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            removeAgent(update.agentId);
            return;
          }
          if (update.kind === "upsert") {
            upsertAgent(update.agent);
          }
        },
      });
    })
    .catch((error) => {
      if (!stopped.value) console.error("Container workspace agent observation failed", error);
    });

  return () => {
    stopped.value = true;
    void workspaceSubscription?.release();
    void agentSubscription?.release();
    workspaceSubscription = null;
    agentSubscription = null;
    for (const button of buttons.values()) button.remove();
    buttons.clear();
    workspaces.clear();
    agentsByWorkspace.clear();
  };
}
