import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { editRpc, type NotionPage } from "../shared/notion";
import { pageKey } from "./data";
import { type BlockAction, type BlockEditor, createEditor } from "./editorCore";
import { messages } from "./messages";
import { getSession, useSessions } from "./session";

export type { BlockAction, BlockEditor };

/** Edits the open page: the page shows each change at once and Notion receives them one by one. */
export function useEditor(space: string | null, id: string): BlockEditor {
  const edit = useRpc(editRpc);
  const client = useQueryClient();
  const toast = useToast();
  const { t } = useTranslation(messages);
  const [editing, setEditing] = useState<string | null>(null);
  // The queue, Notion's IDs for blocks made here and unsaved changes stay with the page, not this view.
  const session = getSession(space, id);
  useSessions();
  const [epoch, setEpoch] = useState(0);
  const key = pageKey(space, id);

  return createEditor({
    space,
    session,
    editing,
    epoch,
    getPage: () => client.getQueryData<NotionPage>(key),
    setPage: (change) => client.setQueryData<NotionPage>(key, (data) => data && change(data)),
    edit,
    onError: (message) => toast.error(message),
    messages: {
      saveFailed: (message) => t("saveFailed", { message }),
      pageNotLoaded: t("pageNotLoaded"),
      cannotMove: t("cannotMove"),
      cannotMoveIcon: t("cannotMoveIcon"),
    },
    setEditing,
    bumpEpoch: () => setEpoch((count) => count + 1),
    onTitleSaved: () => void client.invalidateQueries({ queryKey: ["notion", "index"] }),
  });
}
