import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createExplorer } from "./client/Explorer";
import { createPagePanel } from "./client/PagePanel";
import { messages } from "./client/messages";
import { GroupSettings } from "./client/GroupSettings";
import { ConnectionSettings } from "./client/Settings";
import { navigate } from "./client/store";

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings("connection");
  const removers = [
    client.addWorkspacePanel({
      id: "tree",
      title: messages.message("notion"),
      icon: "NotebookText",
      locations: ["explorer"],
      Component: createExplorer({
        openPage(workspaceId, spot) {
          navigate(workspaceId, spot);
          client.workspaceLayout(workspaceId).open({ panelId: "page" });
        },
        openSettings,
      }),
    }),
    client.addWorkspacePanel({
      id: "page",
      title: messages.message("notionPage"),
      icon: "NotebookText",
      locations: ["workspace"],
      Component: createPagePanel({ openSettings }),
    }),
    client.addSettingsScreen({ id: "connection", title: messages.message("connection"), icon: "KeyRound", Component: ConnectionSettings }),
    client.addSettingsScreen({ id: "groups", title: messages.message("groups"), icon: "FolderTree", Component: GroupSettings }),
    client.addCommandCenterItem({
      id: "open-tree",
      title: messages.message("openTree"),
      icon: "NotebookText",
      keywords: ["notion", "노션"],
      context: "workspace",
      onSelect: ({ workspaceLayout }) => {
        workspaceLayout.open({ panelId: "tree" }, { placement: { type: "explorer" } });
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
