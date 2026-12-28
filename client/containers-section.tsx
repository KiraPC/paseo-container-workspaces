import {
  useRpc,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Pressable, Text, View } from "react-native";
import {
  confirmManagedActionRpc,
  containerDiskUsageRpc,
  containerOverviewRpc,
  prepareManagedActionRpc,
  type ContainerOverview,
  type ManagedAction,
  type ManagedContainerEntry,
  type ManagedImpact,
} from "../shared/control";
import { memoryBudgetText } from "./container-switch-copy";
import { rpcErrorMessage } from "./container-switch-control";

const rowPadding = { paddingVertical: 14, paddingHorizontal: 16 };

interface Confirmation {
  action: ManagedAction;
  token: string;
  impact: ManagedImpact;
}

interface RowState {
  busy: string | null;
  error: string | null;
  confirmation: Confirmation | null;
}

interface DiskEntry {
  writableBytes: number | null;
  homeBytes: number | null;
}

const EMPTY_ROW: RowState = { busy: null, error: null, confirmation: null };

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    const value = bytes / 1024 ** 3;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} GB`;
  }
  if (bytes >= 1024 ** 2) {
    const value = bytes / 1024 ** 2;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const value = bytes / 1024;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

function formatCpu(percent: number): string {
  const value = Number.isInteger(percent) ? String(percent) : percent.toFixed(1);
  return `${value}%`;
}

function actionLabel(action: ManagedAction): string {
  switch (action) {
    case "stop":
      return "Stop";
    case "restart":
      return "Restart";
    case "delete":
      return "Delete";
    case "cleanup":
      return "Clean up";
  }
}

function actionBusyLabel(action: ManagedAction): string {
  switch (action) {
    case "stop":
      return "Stopping...";
    case "restart":
      return "Restarting...";
    case "delete":
      return "Deleting...";
    case "cleanup":
      return "Cleaning up...";
  }
}

function actionTitle(action: ManagedAction): string {
  switch (action) {
    case "stop":
      return "Stop this container?";
    case "restart":
      return "Restart this container?";
    case "delete":
      return "Delete this container?";
    case "cleanup":
      return "Clean up this leftover?";
  }
}

function stateText(entry: ManagedContainerEntry): string {
  const pending = entry.pendingChanges.length > 0 ? "changes pending" : null;
  const kept = entry.workspaceOff ? "workspace is off" : null;
  if (!entry.containerExists) {
    return entry.homeExists ? "Home folder only" : "Not created";
  }
  if (entry.running === true || entry.running === false) {
    return [entry.running === true ? "Running" : "Stopped", kept, pending]
      .filter((part): part is string => part !== null)
      .join(" · ");
  }
  return pending ?? "Container unavailable";
}

function usageText(entry: ManagedContainerEntry): string {
  if (entry.usage.unknown) {
    return "Usage could not be checked; treated as in use.";
  }
  const parts: string[] = [];
  if (entry.usage.agents > 0) {
    const running =
      entry.usage.runningAgents > 0
        ? ` (${entry.usage.runningAgents} running)`
        : "";
    parts.push(
      `${entry.usage.agents} agent${entry.usage.agents === 1 ? "" : "s"}${running}`,
    );
  }
  if (entry.usage.terminals > 0) {
    parts.push(
      `${entry.usage.terminals} terminal${entry.usage.terminals === 1 ? "" : "s"}`,
    );
  }
  if (entry.usage.scripts > 0) {
    parts.push(
      `${entry.usage.scripts} script${entry.usage.scripts === 1 ? "" : "s"}`,
    );
  }
  if (entry.usage.processes > 0) {
    parts.push(
      `${entry.usage.processes} process${entry.usage.processes === 1 ? "" : "es"}`,
    );
  }
  if (entry.usage.pendingTerminals > 0) {
    parts.push("a terminal starting");
  }
  if (parts.length === 0) return "Not in use";
  return `In use: ${parts.join(", ")}`;
}

export function ContainersSection({
  theme,
  layout,
}: Pick<PluginSurfaceProps, "theme" | "layout">) {
  const callOverview = useRpc(containerOverviewRpc);
  const callDisk = useRpc(containerDiskUsageRpc);
  const callPrepare = useRpc(prepareManagedActionRpc);
  const callConfirm = useRpc(confirmManagedActionRpc);
  const overviewRef = useRef(callOverview);
  overviewRef.current = callOverview;
  const diskRef = useRef(callDisk);
  diskRef.current = callDisk;
  const prepareRef = useRef(callPrepare);
  prepareRef.current = callPrepare;
  const confirmRef = useRef(callConfirm);
  confirmRef.current = callConfirm;

  const [overview, setOverview] = useState<ContainerOverview | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [disk, setDisk] = useState<Record<string, DiskEntry>>({});
  const [diskLoading, setDiskLoading] = useState(true);
  const [diskError, setDiskError] = useState<string | null>(null);
  const [rowStates, setRowStates] = useState<Record<string, RowState>>({});
  const [appVisible, setAppVisible] = useState(
    AppState.currentState === "active" || AppState.currentState == null,
  );

  const mountedRef = useRef(true);
  const overviewInFlightRef = useRef(false);
  const diskInFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const diskLoadedRef = useRef(false);
  const loadOverviewRef = useRef<
    (mode: "initial" | "poll" | "manual" | "action") => Promise<void>
  >(async () => {});
  const loadDiskRef = useRef<() => Promise<void>>(async () => {});

  const updateRow = (targetId: string, patch: Partial<RowState>) => {
    setRowStates((current) => ({
      ...current,
      [targetId]: { ...(current[targetId] ?? EMPTY_ROW), ...patch },
    }));
  };

  loadDiskRef.current = async () => {
    if (diskInFlightRef.current) return;
    diskInFlightRef.current = true;
    setDiskLoading(true);
    try {
      const result = await diskRef.current({});
      if (!mountedRef.current) return;
      const next: Record<string, DiskEntry> = {};
      for (const entry of result.entries) {
        next[entry.targetId] = {
          writableBytes: entry.writableBytes,
          homeBytes: entry.homeBytes,
        };
      }
      setDisk(next);
      setDiskError(result.error ?? null);
    } catch (error) {
      if (!mountedRef.current) return;
      setDiskError(rpcErrorMessage(error));
    } finally {
      diskInFlightRef.current = false;
      if (mountedRef.current) setDiskLoading(false);
    }
  };

  loadOverviewRef.current = async (mode) => {
    if (overviewInFlightRef.current) {
      if (mode !== "poll") pendingRefreshRef.current = true;
      return;
    }
    const manual = mode === "manual";
    overviewInFlightRef.current = true;
    if (manual) setRefreshing(true);
    try {
      const result = await overviewRef.current({});
      if (!mountedRef.current) return;
      setOverview(result);
      setLoadError(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setLoadError(rpcErrorMessage(error));
    } finally {
      overviewInFlightRef.current = false;
      if (mountedRef.current) {
        setRefreshing(false);
        setInitialLoading(false);
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false;
          void loadOverviewRef.current("poll");
        }
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void loadOverviewRef.current("initial");
    if (!diskLoadedRef.current) {
      diskLoadedRef.current = true;
      void loadDiskRef.current();
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppVisible(nextState === "active");
    });
    setAppVisible(
      AppState.currentState === "active" || AppState.currentState == null,
    );
    return () => {
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!appVisible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (cancelled) return;
      await loadOverviewRef.current("poll");
      if (!cancelled) timer = setTimeout(tick, 5000);
    };
    timer = setTimeout(tick, 5000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [appVisible]);

  const styles = useMemo(
    () => ({
      root: { gap: 0 },
      summary: {
        ...rowPadding,
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        alignItems: layout.compact ? ("stretch" as const) : ("center" as const),
        gap: 10,
      },
      summaryText: {
        ...(layout.compact ? null : { flex: 1 }),
        gap: 4,
        minWidth: 0,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.base ?? 14,
        fontWeight: "600" as const,
      },
      row: {
        ...rowPadding,
        gap: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        minWidth: 0,
      },
      groupHeader: {
        ...rowPadding,
        gap: 4,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      label: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.base ?? 14,
        fontWeight: "600" as const,
      },
      text: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 18,
      },
      strong: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 18,
      },
      warning: {
        color: theme.colors.statusWarning,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 18,
      },
      error: {
        color: theme.colors.statusDanger,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 18,
      },
      actions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
        marginTop: 2,
      },
      button: {
        minHeight: 36,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 6,
        borderWidth: 1,
        justifyContent: "center" as const,
        alignItems: "center" as const,
      },
      buttonText: {
        fontSize: theme.fontSize?.sm ?? 13,
        fontWeight: "600" as const,
      },
      disabled: { opacity: 0.5 },
      confirmBox: {
        marginTop: 4,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      },
      bullet: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.sm ?? 13,
        lineHeight: 18,
      },
    }),
    [theme, layout.compact],
  );

  const activeEntries = overview?.containers ?? [];
  const leftoverEntries = overview?.leftovers ?? [];
  const budgetText = overview ? memoryBudgetText(overview.memoryBudget) : null;
  const showInitialLoading = initialLoading && !overview && !loadError;
  const dockerUnavailable = overview !== null && !overview.dockerAvailable;
  const listEmpty =
    overview !== null &&
    overview.dockerAvailable &&
    activeEntries.length === 0 &&
    leftoverEntries.length === 0;

  const refreshAll = () => {
    if (refreshing || initialLoading) return;
    void loadOverviewRef.current("manual");
    void loadDiskRef.current();
  };

  // A read already in flight may predate the action, so wait for it and read again.
  const reloadAfterAction = async () => {
    while (overviewInFlightRef.current) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await loadOverviewRef.current("action");
  };

  const startAction = async (entry: ManagedContainerEntry, action: ManagedAction) => {
    const current = rowStates[entry.targetId] ?? EMPTY_ROW;
    if (current.busy) return;
    updateRow(entry.targetId, {
      busy: "Checking...",
      error: null,
      confirmation: null,
    });
    try {
      const prepared = await prepareRef.current({
        targetId: entry.targetId,
        action,
      });
      if (!mountedRef.current) return;
      if (prepared.impact.needsConfirmation) {
        updateRow(entry.targetId, {
          busy: null,
          error: null,
          confirmation: {
            action,
            token: prepared.token,
            impact: prepared.impact,
          },
        });
        return;
      }
      updateRow(entry.targetId, {
        busy:
          action === "restart" && entry.running === false
            ? "Starting..."
            : actionBusyLabel(action),
        error: null,
        confirmation: null,
      });
      const confirmed = await confirmRef.current({
        targetId: entry.targetId,
        action,
        token: prepared.token,
      });
      if (!mountedRef.current) return;
      if (confirmed.status === "changed" && confirmed.impact && confirmed.token) {
        updateRow(entry.targetId, {
          busy: null,
          error: null,
          confirmation: {
            action,
            token: confirmed.token,
            impact: confirmed.impact,
          },
        });
      } else {
        // Keep the row busy until the list shows the new state.
        updateRow(entry.targetId, { confirmation: null });
        await reloadAfterAction();
        if (mountedRef.current) updateRow(entry.targetId, EMPTY_ROW);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      updateRow(entry.targetId, {
        busy: null,
        error: rpcErrorMessage(error),
        confirmation: null,
      });
    }
  };

  const confirmAction = async (
    entry: ManagedContainerEntry,
    confirmation: Confirmation,
  ) => {
    const current = rowStates[entry.targetId] ?? EMPTY_ROW;
    if (current.busy) return;
    updateRow(entry.targetId, {
      busy: actionBusyLabel(confirmation.action),
      error: null,
    });
    try {
      const result = await confirmRef.current({
        targetId: entry.targetId,
        action: confirmation.action,
        token: confirmation.token,
      });
      if (!mountedRef.current) return;
      if (result.status === "changed" && result.impact && result.token) {
        updateRow(entry.targetId, {
          busy: null,
          error: null,
          confirmation: {
            action: confirmation.action,
            token: result.token,
            impact: result.impact,
          },
        });
      } else {
        // Keep the row busy until the list shows the new state.
        updateRow(entry.targetId, { confirmation: null });
        await reloadAfterAction();
        if (mountedRef.current) updateRow(entry.targetId, EMPTY_ROW);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      updateRow(entry.targetId, {
        busy: null,
        error: rpcErrorMessage(error),
        confirmation: null,
      });
      void loadOverviewRef.current("action");
    }
  };

  const renderButton = (options: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    danger?: boolean;
    accessibilityLabel?: string;
  }) => {
    const color = options.danger ? theme.colors.statusDanger : theme.colors.foreground;
    return (
      <Pressable
        key={options.label}
        accessibilityRole="button"
        accessibilityLabel={options.accessibilityLabel ?? options.label}
        disabled={options.disabled}
        onPress={options.onPress}
        style={[
          styles.button,
          { borderColor: options.danger ? theme.colors.statusDanger : theme.colors.border },
          options.disabled ? styles.disabled : null,
        ]}
      >
        <Text style={[styles.buttonText, { color }]}>{options.label}</Text>
      </Pressable>
    );
  };

  const renderEntry = (entry: ManagedContainerEntry, index: number) => {
    const row = rowStates[entry.targetId] ?? EMPTY_ROW;
    const diskEntry = disk[entry.targetId];
    const busy = row.busy !== null;
    const memoryParts: string[] = [];
    if (entry.containerExists && entry.running === false) {
      const limits: string[] = [];
      if (entry.memoryLimitBytes) limits.push(`${formatBytes(entry.memoryLimitBytes)} memory`);
      if (entry.cpuLimit !== null) limits.push(`${entry.cpuLimit} CPU`);
      if (limits.length > 0) memoryParts.push(`Limits: ${limits.join(", ")}`);
    } else if (entry.containerExists) {
      if (entry.memoryUsedBytes !== null && entry.memoryLimitBytes !== null) {
        memoryParts.push(
          `Memory ${formatBytes(entry.memoryUsedBytes)} of ${formatBytes(entry.memoryLimitBytes)}`,
        );
      } else {
        memoryParts.push("Memory unavailable");
      }
      if (entry.cpuPercent !== null && entry.cpuLimit !== null) {
        memoryParts.push(`CPU ${formatCpu(entry.cpuPercent)} of ${entry.cpuLimit}`);
      } else {
        memoryParts.push("CPU unavailable");
      }
    }
    let diskText: string | null = null;
    if (entry.containerExists || entry.homeExists) {
      if (diskEntry) {
        const diskParts: string[] = [];
        if (entry.containerExists) {
          diskParts.push(
            diskEntry.writableBytes !== null
              ? `Disk ${formatBytes(diskEntry.writableBytes)}`
              : "Disk unavailable",
          );
        }
        if (entry.homeExists) {
          diskParts.push(
            diskEntry.homeBytes !== null
              ? `Home folder ${formatBytes(diskEntry.homeBytes)}`
              : "Home folder unavailable",
          );
        }
        diskText = diskParts.join(" · ");
      } else if (diskLoading) {
        diskText = "Checking disk use...";
      } else {
        diskText = "Press Refresh to see disk use";
      }
    }
    const stopUnavailable = Boolean(entry.stopBlockedReason);
    const actionDisabled = busy || row.confirmation !== null;
    return (
      <View
        key={entry.targetId}
        style={[styles.row, index === 0 ? { borderTopWidth: 0 } : null]}
      >
        <View style={{ gap: 2, minWidth: 0 }}>
          <Text style={styles.label}>{entry.title}</Text>
          {entry.subtitle ? <Text style={styles.text}>{entry.subtitle}</Text> : null}
        </View>
        <Text style={styles.strong}>{stateText(entry)}</Text>
        {memoryParts.length > 0 ? (
          <Text style={styles.text}>{memoryParts.join(" · ")}</Text>
        ) : null}
        {diskText ? <Text style={styles.text}>{diskText}</Text> : null}
        <Text style={styles.text}>{usageText(entry)}</Text>
        {entry.pendingChanges.length > 0 ? (
          <Text style={styles.warning}>
            Pending: {entry.pendingChanges.join(", ")}
          </Text>
        ) : null}
        {entry.stopBlockedReason && !row.confirmation ? (
          <Text style={styles.text}>{entry.stopBlockedReason}</Text>
        ) : null}
        {row.error ? <Text style={styles.error}>{row.error}</Text> : null}
        {row.busy ? <Text style={styles.text}>{row.busy}</Text> : null}
        {row.confirmation ? (
          <View style={styles.confirmBox}>
            <Text style={styles.label}>{actionTitle(row.confirmation.action)}</Text>
            {row.confirmation.impact.workspaces.length > 0 ? (
              <Text style={styles.text}>
                Workspaces:{" "}
                {row.confirmation.impact.workspaces
                  .map((workspace) => workspace.name)
                  .join(", ")}
              </Text>
            ) : null}
            {row.confirmation.impact.interrupted.length > 0 ? (
              row.confirmation.impact.interrupted.map((line) => (
                <Text key={line} style={styles.bullet}>
                  • {line}
                </Text>
              ))
            ) : (
              <Text style={styles.bullet}>Nothing is using it right now.</Text>
            )}
            {row.confirmation.action === "stop" &&
            row.confirmation.impact.stopBlockedReason ? (
              <Text style={styles.warning}>
                {row.confirmation.impact.stopBlockedReason}
              </Text>
            ) : null}
            <View style={styles.actions}>
              {renderButton({
                label: "Cancel",
                accessibilityLabel: "Cancel",
                disabled: busy,
                onPress: () => updateRow(entry.targetId, { confirmation: null, error: null }),
              })}
              {renderButton({
                label: actionLabel(row.confirmation.action),
                accessibilityLabel: `${actionLabel(row.confirmation.action)} now`,
                disabled: busy,
                danger:
                  row.confirmation.action === "delete" ||
                  row.confirmation.action === "cleanup",
                onPress: () => {
                  void confirmAction(entry, row.confirmation!);
                },
              })}
            </View>
          </View>
        ) : null}
        {row.confirmation || row.busy ? null : entry.leftover ? (
          <View style={styles.actions}>
            {renderButton({
              label: "Clean up",
              accessibilityLabel: `Clean up ${entry.title}`,
              disabled: busy || row.confirmation !== null,
              danger: true,
              onPress: () => {
                void startAction(entry, "cleanup");
              },
            })}
          </View>
        ) : (
          <View style={styles.actions}>
            {entry.containerExists && entry.running !== false
              ? renderButton({
                  label: "Stop",
                  accessibilityLabel: `Stop ${entry.title}`,
                  disabled: actionDisabled || stopUnavailable,
                  onPress: () => {
                    void startAction(entry, "stop");
                  },
                })
              : null}
            {entry.containerExists
              ? renderButton({
                  label: entry.running === false ? "Start" : "Restart",
                  accessibilityLabel: `${entry.running === false ? "Start" : "Restart"} ${entry.title}`,
                  disabled: actionDisabled,
                  onPress: () => {
                    void startAction(entry, "restart");
                  },
                })
              : null}
            {renderButton({
              label: "Delete",
              accessibilityLabel: `Delete ${entry.title}`,
              disabled: actionDisabled,
              danger: true,
              onPress: () => {
                void startAction(entry, "delete");
              },
            })}
          </View>
        )}
      </View>
    );
  };

  return (
    <SettingsSection title="Containers">
      <SettingsCard>
        <View style={styles.root}>
          <View style={styles.summary}>
            <View style={styles.summaryText}>
              {budgetText ? <Text style={styles.text}>{budgetText}</Text> : null}
              {overview?.warnings.map((warning) => (
                <Text key={warning} style={styles.warning}>
                  {warning}
                </Text>
              ))}
              {diskError && (!overview || overview.dockerAvailable) ? (
                <Text style={styles.text}>Disk use could not be read: {diskError}</Text>
              ) : null}
            </View>
            {renderButton({
              label: refreshing ? "Refreshing..." : "Refresh",
              accessibilityLabel: "Refresh containers",
              disabled: refreshing || initialLoading,
              onPress: refreshAll,
            })}
          </View>

          {loadError ? (
            <View style={styles.row}>
              <Text style={styles.error}>{loadError}</Text>
            </View>
          ) : null}

          {showInitialLoading ? (
            <View style={styles.row}>
              <Text style={styles.text}>Loading containers...</Text>
            </View>
          ) : null}

          {dockerUnavailable && overview ? (
            <View style={styles.row}>
              <Text style={styles.label}>Docker is not available.</Text>
              {overview.dockerError ? (
                <Text style={styles.text}>{overview.dockerError}</Text>
              ) : null}
            </View>
          ) : null}

          {listEmpty ? (
            <View style={styles.row}>
              <Text style={styles.text}>No containers yet</Text>
            </View>
          ) : null}

          {activeEntries.map((entry, index) => renderEntry(entry, index))}

          {leftoverEntries.length > 0 ? (
            <>
              <View style={styles.groupHeader}>
                <Text style={styles.label}>Leftovers</Text>
                <Text style={styles.text}>
                  Containers or home folders that no active workspace uses.
                </Text>
              </View>
              {leftoverEntries.map((entry, index) => renderEntry(entry, index))}
            </>
          ) : null}
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}
