// Shared URL-pattern matcher (action-fast-semantic-wait).
//
// Extracted from lib/playbook.js so the agent-loop semantic-wait primitive
// (cdp.js's waitForExpected) and the playbook verify/submit steps match a
// stored url_pattern the SAME way — one implementation, three call sites
// (agent loop, playbook, skills).
//
// Segment-aware match of a stored url_pattern against a live pathname. The
// daemon stores patterns in TWO shapes (both real, seen in prod): first
// observation saves the raw pathname ("/w/wholesale-dupont-cable.html", no
// trailing slash) while every narrowing via commonPathPrefix appends a
// trailing "/" as the whole-segment marker ("/w/...-cable.html/"). A raw
// startsWith therefore false-negatives exactly at the segment boundary — the
// one case that matters (landing page IS the pattern's last segment).
// Comparing split segments handles both stored shapes and never matches a
// mere character-prefix ("/cart" must not match "/category-electronics").
export function urlPatternMatches(pattern, pathname) {
  const patSegs = String(pattern || "").split("/").filter(Boolean);
  const pathSegs = String(pathname || "").split("/").filter(Boolean);
  if (!patSegs.length) return false;
  return patSegs.every((seg, i) => pathSegs[i] === seg);
}
