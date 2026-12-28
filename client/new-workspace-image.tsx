import {
  useNewWorkspace,
  useRpc,
  useSettings,
  type PluginNewWorkspaceItemProps,
} from "@getpaseo/plugin/client";
import { Action, Combobox } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  buildImageOptions,
  chosenImageFromMetadata,
  newWorkspaceImageDisplay,
  newWorkspaceImagePatch,
  type ProjectImageContext,
} from "./image-options";
import { newWorkspaceChoiceState } from "./new-workspace-control";
import { newWorkspaceDownloadLabel } from "./download-copy";
import {
  approveImageDownloadRpc,
  imageDownloadInfoRpc,
  projectImageContextRpc,
} from "../shared/control";
import { imageLabel } from "../shared/images";
import {
  containerSettings,
  DEFAULT_IMAGE,
  EXPLICIT_DEFAULT_IMAGE_METADATA_KEY,
  type ContainerMode,
} from "../shared/settings";

interface NewWorkspaceImageItem {
  id: string;
  label: string;
  description?: string;
  image: string | null;
  choice: "image" | "default";
}

export function ContainerWorkspaceImageField(_props: PluginNewWorkspaceItemProps) {
  const newWorkspace = useNewWorkspace();
  const settings = useSettings(containerSettings);
  const callContext = useRpc(projectImageContextRpc);
  const callDownloadInfo = useRpc(imageDownloadInfoRpc);
  const callApproveImageDownload = useRpc(approveImageDownloadRpc);
  const [approving, setApproving] = useState(false);
  const [approvalFailed, setApprovalFailed] = useState(false);
  const settingsReady = settings.status === "ready";
  const defaultEnabled = settingsReady ? settings.values.enabledByDefault : false;
  const defaultMode: ContainerMode = settingsReady ? settings.values.defaultMode : "own";
  const sharedAvailable = settingsReady && settings.values.shared.folders.length > 0;
  const selection = newWorkspaceChoiceState(newWorkspace.metadata, {
    enabledByDefault: defaultEnabled,
    defaultMode,
    sharedAvailable,
  }).selection;
  const projectId = newWorkspace.project?.id ?? null;
  const contextQuery = useQuery({
    queryKey: ["container-workspaces", "image-context", projectId],
    queryFn: () => callContext({ projectId }),
    enabled: selection === "own" && projectId !== null,
  });
  const fallbackDefaultImage = settingsReady ? settings.values.image : DEFAULT_IMAGE;
  const rawContext = contextQuery.data;
  const context: ProjectImageContext = rawContext
    ? {
        defaultImage: rawContext.defaultImage,
        remembered: rawContext.remembered,
        detected: rawContext.detected,
        repository: rawContext.repository,
      }
    : {
        defaultImage: fallbackDefaultImage,
        remembered: null,
        detected: null,
        repository: null,
      };
  const chosen = chosenImageFromMetadata(newWorkspace.metadata);
  const explicitDefault = newWorkspace.metadata[EXPLICIT_DEFAULT_IMAGE_METADATA_KEY] === true;
  const display = newWorkspaceImageDisplay({
    chosenImage: chosen,
    explicitDefault,
    context,
    fallbackDefaultImage,
  });
  const effectiveDefaultImage = context.defaultImage;
  const downloadInfoQuery = useQuery({
    queryKey: ["container-workspaces", "image-download-info", display.image],
    queryFn: () => callDownloadInfo({ image: display.image! }),
    enabled: selection === "own" && display.image !== null,
  });
  if (selection !== "own") return null;

  const downloadInfo = downloadInfoQuery.data;
  const needsApproval = Boolean(
    display.image &&
      downloadInfo &&
      !downloadInfo.present &&
      !downloadInfo.approved,
  );
  const allowDownload = async () => {
    if (!display.image || approving) return;
    setApproving(true);
    setApprovalFailed(false);
    try {
      await callApproveImageDownload({ image: display.image, kind: "image" });
      await downloadInfoQuery.refetch();
    } catch {
      setApprovalFailed(true);
    } finally {
      setApproving(false);
    }
  };
  return (
    <>
      <Combobox<NewWorkspaceImageItem>
        title="Image"
        icon="Layers"
        value={{
          id: display.id,
          label: display.label,
          ...(display.description ? { description: display.description } : {}),
        }}
        search={async ({ query }) => {
          const options = buildImageOptions({
            query,
            suggestion: context.detected,
            allowDefault: true,
            defaultLabel: "Default",
            defaultDescription: `Repository file or ${imageLabel(effectiveDefaultImage)}`,
          });
          return options.map((option) => ({
            id: option.id,
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
            image: option.image,
            choice: option.image === null ? ("default" as const) : ("image" as const),
          }));
        }}
        onSelect={async ({ item }) => {
          setApprovalFailed(false);
          await newWorkspace.setMetadata(
            newWorkspaceImagePatch(
              newWorkspace.metadata,
              item.choice === "default" ? null : item.image,
            ) as Parameters<typeof newWorkspace.setMetadata>[0],
          );
        }}
      />
      {needsApproval && downloadInfo ? (
        <Action
          title={newWorkspaceDownloadLabel(approving, approvalFailed)}
          icon="Download"
          disabled={approving}
          onPress={allowDownload}
        />
      ) : null}
    </>
  );
}
