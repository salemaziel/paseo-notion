import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  addTokenRpc,
  databaseRpc,
  indexRpc,
  listTokensRpc,
  type NotionNode,
  type NotionPage,
  pageRpc,
  removeTokenRpc,
  workspacesRpc,
} from "../shared/notion";
import { childrenByParent } from "../shared/tree";
import { messages } from "./messages";
import { pendingSession } from "./session";

const indexKey = (space: string | null) => ["notion", "index", space];
const NO_NODES: NotionNode[] = [];

// A loaded page can hold edits Notion has not saved yet; reloading it would drop them, so only pages that failed reload.
const afterTokenChange = {
  queryKey: ["notion"],
  predicate: (query: { queryKey: readonly unknown[]; state: { status: string } }) =>
    query.queryKey[1] !== "page" || query.state.status === "error",
};

export function useNotionTokens() {
  const load = useRpc(listTokensRpc);
  return useQuery({
    queryKey: ["notion", "tokens"],
    queryFn: () => load({}),
    staleTime: 60_000,
  });
}

export function useAddToken() {
  const run = useRpc(addTokenRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => run({ token }),
    onSuccess: async (result) => {
      if (result.status === "added") await client.invalidateQueries(afterTokenChange);
    },
  });
}

export function useRemoveToken() {
  const run = useRpc(removeTokenRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => run({ id }),
    onSuccess: async () => {
      await client.invalidateQueries(afterTokenChange);
    },
  });
}

export function useWorkspaces() {
  const load = useRpc(workspacesRpc);
  const { t } = useTranslation(messages);
  return useQuery({
    queryKey: ["notion", "workspaces"],
    queryFn: () => load({}),
    staleTime: 5 * 60_000,
    // Named here, so every consumer shows the app language.
    select: (list) =>
      list.map(({ id, name, error }) => ({ id, name: error ? t("connectionError", { message: error }) : (name ?? t("unnamedWorkspace")) })),
  });
}

export function useNotionIndex(space: string | null) {
  const load = useRpc(indexRpc);
  const query = useQuery({
    queryKey: indexKey(space),
    queryFn: () => load({ space, refresh: false }),
    staleTime: 30_000,
    // The daemon builds the tree in the background, the first one included; poll briefly until it lands.
    refetchInterval: (state) => {
      const data = state.state.data;
      return data?.status === "building" || (data?.status === "ready" && data.refreshing) ? 3_000 : 60_000;
    },
  });
  const nodes = query.data?.status === "ready" ? query.data.nodes : NO_NODES;
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const children = useMemo(() => childrenByParent(nodes), [nodes]);
  return { query, nodes, byId, children };
}

export function useRefreshIndex(space: string | null) {
  const load = useRpc(indexRpc);
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => load({ space, refresh: true }),
    onSuccess: (data) => client.setQueryData(indexKey(space), data),
  });
}

export const pageKey = (space: string | null, id: string) => ["notion", "page", space, id];
/** How long to wait before asking again for a page that is still loading. */
const PAGE_POLL_MS = 2_000;

export function useNotionPage(space: string | null, id: string) {
  const load = useRpc(pageRpc);
  const client = useQueryClient();
  // A page left with changes not yet saved shows them again instead of reloading over them.
  const kept = pendingSession(space, id);
  const key = pageKey(space, id);
  return useQuery({
    queryKey: key,
    // A long page keeps loading on the daemon after a request answers `loading`, so this asks again until
    // it is there. It does not read the query's abort signal: TanStack then rolls the data back to before
    // the load when the view closes, which would drop edits made meanwhile.
    queryFn: async (): Promise<NotionPage> => {
      const before = client.getQueryData<NotionPage>(key);
      let page: NotionPage | undefined;
      while (!page) {
        const answer = await load({ space, id });
        if (!("status" in answer)) page = answer;
        else await new Promise((resolve) => setTimeout(resolve, PAGE_POLL_MS));
      }
      // Edits made while it loaded stay: the editor changed the page, so this older copy is dropped.
      const now = client.getQueryData<NotionPage>(key);
      return now && now !== before ? now : page;
    },
    // The daemon already retries failed Notion requests; retrying here would list a long page again from the start.
    retry: false,
    staleTime: kept ? Infinity : 30_000,
    initialData: () => kept?.data,
    // Edits live in this data under local block IDs; a reload behind the user's back would close the block being typed in.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export const databaseKey = (space: string | null, id: string) => ["notion", "database", space, id];

export function useNotionDatabase(space: string | null, id: string) {
  const load = useRpc(databaseRpc);
  return useInfiniteQuery({
    queryKey: databaseKey(space, id),
    queryFn: ({ pageParam }) => load({ space, id, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 30_000,
  });
}

/** Child database blocks and database mentions carry the database ID; the tree keys databases by data source. */
export function resolveTarget(byId: ReadonlyMap<string, NotionNode>, nodes: readonly NotionNode[], id: string): string {
  if (byId.has(id)) return id;
  return nodes.find((node) => node.databaseId === id)?.id ?? id;
}
