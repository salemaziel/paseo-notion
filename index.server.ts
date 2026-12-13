import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  describeWorkspace,
  editPage,
  forgetOtherWorkspaces,
  getDatabase,
  getIndex,
  getPage,
  hashToken,
  verifyToken,
} from "./server/notion";
import { pickToken } from "./server/token";
import { legacyConnection } from "./server/legacyConnection";
import { groupSettings } from "./shared/settings";
import { createTokenStore } from "./server/tokenStore";
import {
  addTokenRpc,
  databaseRpc,
  editRpc,
  indexRpc,
  listTokensRpc,
  pageRpc,
  removeTokenRpc,
  workspacesRpc,
} from "./shared/notion";

export default function contribute(server: PluginServerContext) {
  const store = createTokenStore(undefined, hashToken);
  // The Explorer's groups; the clients read and save them, the daemon only stores them.
  server.registerSettings(groupSettings);
  // Tokens saved by earlier versions move into the store before any request reads it.
  const legacy = server.registerSettings(
    legacyConnection(async (found) => {
      for (const token of found) await store.add(token);
    }),
  );
  const imported = legacy.read().then(
    (state) => {
      if (state.status === "invalid") console.error("Moving old Notion tokens failed:", state.error);
      return state.status === "ready";
    },
    (error) => {
      console.error("Moving old Notion tokens failed", error);
      return false;
    },
  );
  const tokens = async () => {
    await imported;
    return store.list();
  };
  const tokenFor = async (space: string | null) => pickToken(await tokens(), space, hashToken);
  // A removed workspace's request must never run under another workspace's token.
  const missing = (space: string | null) =>
    new Error(space === null ? "No Notion token is set." : "The token for this Notion workspace was removed.");

  server.handle(listTokensRpc, async () =>
    Promise.all(
      (await tokens()).map(async (token) => ({
        ...(await describeWorkspace(token)),
        lastFour: token.slice(-4),
      })),
    ),
  );

  server.handle(addTokenRpc, async ({ token }) => {
    const trimmed = token.trim();
    const id = hashToken(trimmed);
    if ((await tokens()).some((existing) => hashToken(existing) === id)) {
      return { status: "duplicate" as const, id };
    }
    const info = await verifyToken(trimmed);
    const result = await store.add(trimmed);
    if (!result.added) return { status: "duplicate" as const, id: info.id };
    return { status: "added" as const, token: { ...info, lastFour: trimmed.slice(-4) } };
  });

  server.handle(removeTokenRpc, async ({ id }) => {
    const result = await store.remove(id);
    if (result.removed) await forgetOtherWorkspaces(result.tokens);
    return { removed: result.removed };
  });

  server.handle(workspacesRpc, async () => Promise.all((await tokens()).map(describeWorkspace)));

  server.handle(indexRpc, async ({ space, refresh }) => {
    const token = await tokenFor(space);
    if (!token) return space === null ? { status: "no-token" as const } : { status: "workspace-removed" as const };
    return { space: hashToken(token), ...(await getIndex(token, refresh)) };
  });

  server.handle(pageRpc, async ({ space, id }) => {
    const token = await tokenFor(space);
    if (!token) throw missing(space);
    return getPage(token, id);
  });

  server.handle(databaseRpc, async ({ space, id, cursor }) => {
    const token = await tokenFor(space);
    if (!token) throw missing(space);
    return getDatabase(token, id, cursor);
  });

  server.handle(editRpc, async ({ space, pageId, change }) => {
    const token = await tokenFor(space);
    if (!token) throw missing(space);
    return editPage(token, pageId, change);
  });

  // Unreadable storage, or old tokens that failed to move, must not wipe every cached tree.
  imported
    .then(async (ok) => {
      if (ok) await forgetOtherWorkspaces(await store.list());
    })
    .catch((error) => console.error("Removing old Notion trees failed", error));
  return () => {};
}
