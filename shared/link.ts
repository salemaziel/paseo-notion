const ALLOWED = new Set(["http", "https", "mailto"]);

/**
 * The URL to hand the system opener, or null when its scheme is not http, https, or mailto.
 * Page content comes from whoever can edit the page, so `javascript:`, `file:`, and app
 * schemes are dropped. Control characters and whitespace are stripped first, as browsers do,
 * so they cannot hide a scheme.
 */
export function safeExternalUrl(url: string): string | null {
  const clean = url.replace(/^[\u0000- ]+|[\u0000- ]+$/g, "").replace(/[\t\n\r]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(clean)?.[1].toLowerCase();
  return scheme && ALLOWED.has(scheme) ? clean : null;
}
