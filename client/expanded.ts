import { useSettings } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { explorerSettings } from "../shared/settings";
import { pruneExpanded } from "../shared/tree";

type Expanded = Record<string, string[]>;

/**
 * The open branches of one workspace's tree, kept in a device settings document so every Explorer tab
 * shares them and they survive closing the tab. `seed` covers a workspace with nothing saved yet.
 *
 * Toggles update the screen at once; the document follows, one save at a time, so a quick run of
 * toggles never saves over itself with a stale revision.
 */
export function useExpanded(space: string | null, seed: readonly string[]) {
  const settings = useSettings(explorerSettings);
  const saved = settings.status === "ready" ? settings.values.expanded : undefined;
  // Changes not yet in the document; null when the document is current.
  const [local, setLocal] = useState<Expanded | null>(null);
  const attempted = useRef<string | null>(null);
  const all = local ?? saved ?? {};
  const key = space ?? "";
  const list = all[key] ?? seed;

  useEffect(() => {
    if (!local || settings.status !== "ready" || settings.saving) return;
    const wanted = JSON.stringify(local);
    if (wanted === JSON.stringify(settings.values.expanded)) {
      setLocal(null);
      return;
    }
    // One try per change and revision, so a failing save does not repeat forever.
    const attempt = `${settings.revision}:${wanted}`;
    if (attempted.current === attempt) return;
    attempted.current = attempt;
    void settings.save({ ...settings.values, expanded: local }, settings.revision);
  }, [local, settings]);

  const expanded = useMemo(() => new Set(list), [list]);
  const set = (next: string[]) => setLocal({ ...all, [key]: next });
  return {
    expanded,
    /** Whether the saved branches have loaded; before then, writing would drop them. */
    ready: settings.status === "ready",
    set,
    toggle: (id: string) => set(expanded.has(id) ? list.filter((item) => item !== id) : [...list, id]),
    open: (ids: readonly string[]) => set([...list, ...ids.filter((id) => !expanded.has(id))]),
    close: (ids: readonly string[]) => set(list.filter((id) => !ids.includes(id))),
    prune: (validPageIds: ReadonlySet<string>, validGroupIds: ReadonlySet<string>) => {
      const next = pruneExpanded(list, validPageIds, validGroupIds);
      if (next.length !== list.length) set(next);
    },
  };
}
