// Where a link really goes. A link's words can say anything, so the person sees the address before leaving the app.

/** The site in an address, read the way browsers do: a name before @ is not the site, and \ counts as /. */
export function siteOf(url) {
  const m = /^https?:[\\/]*([^\\/?#]*)/i.exec(url.trim()); if (!m) return null;
  return m[1].slice(m[1].lastIndexOf("@") + 1).toLowerCase();
}
/** What to ask before opening a link. Null when its words already are the whole address, so there's nothing to add. */
export function linkAsk(url, words = "") {
  const kind = /^(mailto|tel):/i.exec(url)?.[1].toLowerCase(), site = kind ? null : siteOf(url);
  if (kind) return { kind, where: url.slice(kind.length + 1), url };
  const bare = (s) => s.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  const weaker = /^\s*https:/i.test(words) && /^\s*http:/i.test(url); // the words promise a protected page, and this isn't one
  // Look-alike letters, and names before @, can fool even someone who reads the address.
  const odd = weaker || !site || /[^\x21-\x7e]|(^|\.)xn--/.test(site) || /^https?:[\\/]*[^\\/?#]*@/i.test(url) || /[\\\s]/.test(url);
  return !odd && bare(words) === bare(url) ? null : { kind: "site", where: site || url, url };
}
