// Lightweight eTLD+1 extraction for the same-site navigation guard (tools.js).
// Not a full Public Suffix List implementation (no network fetch at runtime) —
// covers the common multi-label ccTLD patterns so "mail.co.uk" and "shop.co.uk"
// don't collapse into the same "site", while "foo.bar.com" and "baz.bar.com"
// correctly both resolve to "bar.com".
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "gov.uk", "ac.uk", "me.uk", "ltd.uk", "net.uk", "sch.uk",
  "co.jp", "or.jp", "ne.jp", "ac.jp", "go.jp",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.nz", "org.nz", "net.nz", "govt.nz",
  "com.br", "net.br", "org.br",
  "com.cn", "net.cn", "org.cn", "gov.cn",
  "com.tr", "org.tr", "net.tr",
  "com.mx", "org.mx", "net.mx",
  "co.in", "net.in", "org.in", "firm.in", "gen.in", "ind.in",
  "co.id", "or.id",
  "co.il",
  "co.kr",
  "co.za",
  "com.sg",
  "com.hk", "org.hk", "net.hk",
  "com.tw", "org.tw", "net.tw",
  "com.ar", "org.ar", "net.ar",
]);

export function hostnameOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

/** Registrable domain ("example.com", "example.co.uk") for a hostname. */
export function etld1(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!h) return "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h; // raw IPv4 — treat the whole address as the "site"
  const labels = h.split(".");
  if (labels.length <= 2) return h;
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_LABEL_SUFFIXES.has(lastTwo)) return labels.slice(-3).join(".");
  return lastTwo;
}

/** Whether two URLs/hostnames share the same registrable domain. */
export function sameSite(urlA, urlB) {
  const a = etld1(hostnameOf(urlA));
  const b = etld1(hostnameOf(urlB));
  return !!a && a === b;
}
