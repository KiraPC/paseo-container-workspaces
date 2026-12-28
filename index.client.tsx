import { pluginIcon } from "./client/icon";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ContainerTerminalPanel } from "./client/container-terminal";
import { registerContainerSwitchButtons } from "./client/container-switch";
import { ContainerWorkspaceToggle } from "./client/new-workspace";
import { ContainerWorkspaceImageField } from "./client/new-workspace-image";
import { ContainerSettingsScreen } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  client.addNewWorkspaceItem({ id: "container", Component: ContainerWorkspaceToggle });
  client.addNewWorkspaceItem({ id: "container-image", Component: ContainerWorkspaceImageField });
  client.addSettingsScreen({
    id: "settings",
    title: "Container Workspaces",
    icon: pluginIcon,
    Component: ContainerSettingsScreen,
  });
  client.addWorkspacePanel({
    id: "container-terminal",
    title: "Container terminal",
    icon: pluginIcon,
    Component: ContainerTerminalPanel,
  });
  const stopHeaderButtons = registerContainerSwitchButtons(client);
  return () => {
    stopHeaderButtons();
  };
}
