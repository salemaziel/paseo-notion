import { useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { readingSettings } from "../shared/settings";
import { useAddToken, useNotionTokens, useRemoveToken } from "./data";
import { messages } from "./messages";

export function ConnectionSettings() {
  const tokens = useNotionTokens();
  const addToken = useAddToken();
  const removeToken = useRemoveToken();
  const reading = useSettings(readingSettings);
  const input = useRef<SettingsInputHandle>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const toast = useToast();
  const { t } = useTranslation(messages);

  if (tokens.isPending) return null;
  if (tokens.isError) {
    return (
      <SettingsSection title={t("notionConnection")}>
        <SettingsCard>
          <SettingsRow label={t("settingsFailed")} error={tokens.error.message} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const busy = addToken.isPending || removeToken.isPending;

  const add = async () => {
    const token = input.current?.getText().trim() ?? "";
    if (!token) return;
    setSaveError(null);
    try {
      const result = await addToken.mutateAsync(token);
      if (result.status === "duplicate") {
        toast.error(t("tokenExists"));
        return;
      }
      input.current?.replaceText("");
      toast.show(t("tokenAdded"), { variant: "success" });
    } catch (error) {
      setSaveError((error as Error).message);
      toast.error(t("tokenSaveFailed"));
    }
  };

  const remove = async (id: string) => {
    setSaveError(null);
    try {
      await removeToken.mutateAsync(id);
      toast.show(t("tokenDeleted"), { variant: "success" });
    } catch (error) {
      setSaveError((error as Error).message);
      toast.error(t("tokenSaveFailed"));
    }
  };

  const setLoadExternalImages = async (loadExternalImages: boolean) => {
    if (reading.status !== "ready") return;
    try {
      await reading.save({ ...reading.values, loadExternalImages }, reading.revision);
    } catch {
      toast.error(t("settingsSaveFailed"));
    }
  };

  return (
    <>
      <SettingsSection title={t("notionConnection")}>
        <SettingsCard>
          {tokens.data.map((item) => (
            <SettingsAction
              key={item.id}
              label={item.error ? t("connectionError", { message: item.error }) : (item.name ?? t("unnamedWorkspace"))}
              hint={`…${item.lastFour}`}
              actionLabel={t("delete")}
              disabled={busy}
              onPress={() => void remove(item.id)}
            />
          ))}
          <SettingsInput
            ref={input}
            label={t("addTokenLabel")}
            hint={t("addTokenHint")}
            placeholder="ntn_..."
            secureTextEntry
            onChangeText={() => setSaveError(null)}
            error={saveError}
          />
          <SettingsAction label={t("addToken")} actionLabel={t("add")} disabled={busy} onPress={() => void add()} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("privacy")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("loadExternalImages")}
            hint={t("loadExternalImagesHint")}
            value={reading.status === "ready" ? reading.values.loadExternalImages : false}
            disabled={reading.status !== "ready" || reading.saving}
            onValueChange={(next) => void setLoadExternalImages(next)}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
