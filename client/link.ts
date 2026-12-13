import { openExternalUrl } from "@getpaseo/plugin/client";
import { safeExternalUrl } from "../shared/link";

/** Opens a link from page content in the system opener; links with other schemes do nothing. */
export function openLink(url: string): void {
  const safe = safeExternalUrl(url);
  if (safe) void openExternalUrl(safe);
}
