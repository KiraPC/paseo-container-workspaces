import {
  type PluginWorkspacePanelProps,
  usePaseo,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  CONTAINER_TERMINAL_COMMAND,
  prepareContainerTerminalRpc,
} from "../shared/control";
import { rpcErrorMessage } from "./container-switch-control";

const flows = new Map<string, Promise<void>>();

function readTerminalId(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("terminalId" in state)) return null;
  const value = (state as { terminalId?: unknown }).terminalId;
  return typeof value === "string" && value ? value : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function ContainerTerminalPanel({
  theme,
  layout,
  workspaceId,
  tab,
}: PluginWorkspacePanelProps) {
  const paseo = usePaseo();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const prepareTerminal = useRpc(prepareContainerTerminalRpc);
  const [phase, setPhase] = useState<"preparing" | "error">("preparing");
  const [message, setMessage] = useState("Preparing container...");
  const [error, setError] = useState<string | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const workspaceLayoutRef = useRef(workspaceLayout);
  workspaceLayoutRef.current = workspaceLayout;
  const paseoRef = useRef(paseo);
  paseoRef.current = paseo;
  const prepareRef = useRef(prepareTerminal);
  prepareRef.current = prepareTerminal;
  const tabId = tab.id;

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        gap: 12,
        backgroundColor: theme.colors.surface0,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.lg ?? 17,
        fontWeight: "600" as const,
      },
      text: {
        color: theme.colors.foregroundMuted,
        fontSize: theme.fontSize?.base ?? 14,
      },
      error: { color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14 },
      button: {
        alignSelf: "flex-start" as const,
        paddingVertical: 8,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: {
        color: theme.colors.accentForeground,
        fontSize: theme.fontSize?.base ?? 14,
        fontWeight: "600" as const,
      },
    }),
    [theme, layout.compact],
  );

  const tabStillOpen = () =>
    workspaceLayoutRef.current.get().tabs.some((entry) => entry.id === tabId);

  const arrangeTerminal = (terminalId: string) => {
    const layoutHandle = workspaceLayoutRef.current;
    const ownTab = layoutHandle.get().tabs.find((entry) => entry.id === tabId);
    const desiredPaneId = ownTab?.paneId ?? null;
    const opened = layoutHandle.open(
      { panelId: "paseo/terminal", params: { terminalId } },
      desiredPaneId ? { placement: { type: "pane", paneId: desiredPaneId } } : undefined,
    );
    if (desiredPaneId && opened.paneId !== desiredPaneId) {
      try {
        layoutHandle.move(opened.tabId, { type: "pane", paneId: desiredPaneId });
      } catch {
        // Keep the terminal where Paseo opened it if the pane is gone.
      }
    }
    layoutHandle.close(tabId);
  };

  const start = () => {
    const key = `${workspaceId}:${tabId}`;
    let promise = flows.get(key);
    if (!promise) {
      setPhase("preparing");
      setMessage("Preparing container...");
      setError(null);
      const run = async () => {
        const existingId = readTerminalId(tabRef.current.state);
        if (existingId) {
          const existing = await paseoRef.current.terminals
            .ref(existingId)
            .refresh()
            .catch(() => null);
          if (existing) {
            if (tabStillOpen()) arrangeTerminal(existingId);
            return;
          }
          tabRef.current.setState({});
        }
        let marker: string | null = null;
        while (!marker) {
          if (!tabStillOpen()) return;
          const prepared = await prepareRef.current({ workspaceId });
          if (!tabStillOpen()) return;
          if (prepared.status === "ready" && prepared.marker) {
            marker = prepared.marker;
            break;
          }
          if (prepared.status === "preparing") {
            setMessage(prepared.message ?? "Preparing container...");
          }
          await sleep(300);
        }
        if (!tabStillOpen()) return;
        const terminal = await paseoRef.current.terminals.create({
          workspaceId,
          name: "Container terminal",
          command: CONTAINER_TERMINAL_COMMAND,
          args: [marker],
        });
        if (!tabStillOpen()) {
          await terminal.kill().catch(() => {});
          return;
        }
        tabRef.current.setState({ terminalId: terminal.id });
        arrangeTerminal(terminal.id);
      };
      promise = run().finally(() => {
        if (flows.get(key) === promise) flows.delete(key);
      });
      flows.set(key, promise);
    }
    void promise.catch((caught: unknown) => {
      setPhase("error");
      setError(rpcErrorMessage(caught));
    });
  };

  useEffect(() => {
    start();
    // Only a new tab/workspace starts a new terminal request; re-renders join the flow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, tabId]);

  return (
    <View style={styles.root}>
      <Text style={styles.title}>Container terminal</Text>
      {phase === "error" ? (
        <>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Retry opening the container terminal"
            style={styles.button}
            onPress={() => {
              start();
            }}
          >
            <Text style={styles.buttonText}>Retry</Text>
          </Pressable>
        </>
      ) : (
        <Text style={styles.text}>{message}</Text>
      )}
    </View>
  );
}
