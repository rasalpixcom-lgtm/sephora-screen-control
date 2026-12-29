function publicEmbedToken(source: URL): string | null {
  if (source.origin !== "https://app.onsign.tv" || source.username || source.password) return null;
  return /^\/embed\/([A-Za-z0-9_-]{1,256})\/?$/.exec(source.pathname)?.[1] ?? null;
}

export function onSignToken(url: string): string | null {
  try { return publicEmbedToken(new URL(url)); }
  catch { return null; }
}

export function screenPreviewUrl(link: string | null): string | null {
  if (!link) return null;
  try {
    const source = new URL(link);
    if (source.protocol !== "https:" || source.username || source.password) return null;
    const host = source.hostname.replace(/\.$/, "");
    if ((host === "onsign.tv" || host.endsWith(".onsign.tv")) && !publicEmbedToken(source)) return null;
    return link;
  } catch {
    return null;
  }
}
