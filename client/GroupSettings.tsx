import { useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { groupSettings, NO_GROUPS, type SpaceGroups } from "../shared/settings";
import { useNotionIndex, useWorkspaces } from "./data";
import { messages } from "./messages";

/** Names groups for a workspace's Explorer and files its top-level pages under them. */
export function GroupSettings() {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const workspaces = useWorkspaces();
  const [picked, setPicked] = useState<string | null>(null);
  const space = workspaces.data?.find((workspace) => workspace.id === picked)?.id ?? workspaces.data?.[0]?.id ?? null;
  const index = useNotionIndex(space);
  const settings = useSettings(groupSettings);
  const input = useRef<SettingsInputHandle>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  if (workspaces.isPending || settings.status === "loading") return null;
  const failure = workspaces.isError
    ? workspaces.error.message
    : settings.status === "invalid" || settings.status === "error"
      ? String(settings.error)
      : null;
  if (failure || settings.status !== "ready") {
    return (
      <SettingsSection title={t("explorerGroups")}>
        <SettingsCard>
          <SettingsRow label={t("settingsFailed")} error={failure} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (!space) {
    return (
      <SettingsSection title={t("explorerGroups")}>
        <SettingsCard>
          <SettingsRow label={t("tokenNeeded")} hint={t("tokenNeededDetail")} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const list = workspaces.data ?? [];
  const current = settings.values.spaces[space] ?? NO_GROUPS;
  const busy = settings.saving;
  // Controls are disabled while a save runs, so each save carries the latest revision.
  const write = async (next: SpaceGroups) => {
    const ok = await settings.save({ ...settings.values, spaces: { ...settings.values.spaces, [space]: next } }, settings.revision);
    if (!ok) toast.error(t("groupsSaveFailed"));
    return ok;
  };

  const addGroup = async () => {
    const name = input.current?.getText().trim() ?? "";
    if (!name) return;
    if (current.groups.some((group) => group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      setNameError(t("groupExists"));
      return;
    }
    const id = `g${Date.now().toString(36)}`;
    if (await write({ ...current, groups: [...current.groups, { id, name, pageIds: [] }] })) input.current?.replaceText("");
  };

  const fileUnder = (pageId: string, groupId: string) =>
    void write({
      ...current,
      groups: current.groups.map((group) => ({
        ...group,
        pageIds: group.id === groupId ? [...group.pageIds.filter((id) => id !== pageId), pageId] : group.pageIds.filter((id) => id !== pageId),
      })),
    });

  const roots = index.children.get(null) ?? [];
  const rootIds = new Set(roots.map((node) => node.id));
  const groupOptions = [{ label: t("notInGroup"), value: "" }, ...current.groups.map((group) => ({ label: group.name, value: group.id }))];
  const indexStatus = index.query.data?.status;

  return (
    <>
      <SettingsSection title={t("explorerGroups")}>
        <SettingsCard>
          {list.length > 1 ? (
            <SettingsSelect
              label={t("workspace")}
              value={space}
              options={list.map((workspace) => ({ label: workspace.name, value: workspace.id }))}
              onValueChange={setPicked}
            />
          ) : null}
          <SettingsRow label={t("groups")} hint={t("groupsInfo")} />
          {current.groups.map((group) => (
            <SettingsAction
              key={group.id}
              label={group.name}
              hint={t("groupPages", { count: group.pageIds.filter((id) => rootIds.has(id)).length })}
              actionLabel={t("delete")}
              disabled={busy}
              onPress={() => void write({ ...current, groups: current.groups.filter((item) => item.id !== group.id) })}
            />
          ))}
          <SettingsInput
            ref={input}
            label={t("newGroup")}
            hint={t("newGroupHint")}
            onChangeText={() => setNameError(null)}
            error={nameError}
            disabled={busy}
          />
          <SettingsAction label={t("newGroup")} actionLabel={t("add")} disabled={busy} onPress={() => void addGroup()} />
          {current.groups.length ? (
            <SettingsSwitch
              label={t("showOthers")}
              hint={t("showOthersHint")}
              value={current.showOthers}
              disabled={busy}
              onValueChange={(showOthers) => void write({ ...current, showOthers })}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {current.groups.length ? (
        <SettingsSection title={t("topLevelPages")}>
          <SettingsCard>
            <SettingsRow label={t("topLevelPages")} hint={t("topLevelPagesHint")} />
            {index.query.isError ? <SettingsRow label={t("treeFailed")} error={index.query.error.message} /> : null}
            {index.query.isPending || indexStatus === "building" ? <SettingsRow label={t("loadingTree")} hint={t("firstLoadSlow")} /> : null}
            {roots.map((node) => (
              <SettingsSelect
                key={node.id}
                label={`${node.icon ? `${node.icon} ` : ""}${node.title.trim() || t("untitled")}`}
                value={current.groups.find((group) => group.pageIds.includes(node.id))?.id ?? ""}
                options={groupOptions}
                disabled={busy}
                onValueChange={(groupId) => fileUnder(node.id, groupId)}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}
