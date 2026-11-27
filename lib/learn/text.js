// LEARN — pure text helpers shared by the learner, planner, runner and the
// in-page library (lib/learn/pagelib.js serializes some of these with
// Function#toString, so every function here MUST be self-contained: no
// closures over module state, no imports).
//
// No chrome.* / DOM dependency — runs identically in the service worker, in
// the page and under plain Node (scripts/learn-*.test.mjs).

/** Case/diacritics/whitespace-insensitive form used for every label compare.
 *  "Wrocław  " -> "wroclaw". NFKD drops combining marks; ł/ø/đ/ß don't
 *  decompose, so they're mapped by hand. */
export function normText(s) {
  const map = { "ł": "l", "Ł": "l", "ø": "o", "Ø": "o", "đ": "d", "Đ": "d", "ß": "ss", "æ": "ae", "Æ": "ae", "œ": "oe", "Œ": "oe" };
  return String(s == null ? "" : s)
    .replace(/[łŁøØđĐßæÆœŒ]/g, (c) => map[c] || c)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[  -​  　]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Word tokens of a normalized label (letters/digits runs, length >= 2;
 *  single digits are kept — "2 adults" must still match on "2"). */
export function nameTokens(s) {
  const n = normText(s);
  const out = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m;
  while ((m = re.exec(n))) {
    if (m[0].length >= 2 || /^\p{N}$/u.test(m[0])) out.push(m[0]);
  }
  return out;
}

/** Does this id/class token look machine-generated (so it must NOT be used
 *  as a stable anchor)? React `:r1:`, uuids, hashed CSS-module suffixes, long
 *  digit runs, vowel-less letter+digit soup. */
export function looksGenerated(tok) {
  const t = String(tok || "");
  if (!t) return true;
  if (t.length > 60) return true;
  if (/^:.*:$/.test(t)) return true;                       // React useId
  if (/\d{4,}/.test(t)) return true;                       // long digit runs
  if (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t)) return true;    // uuid
  const segs = t.split(/[-_:.]/).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const hasDigit = /\d/.test(seg), hasLetter = /[a-z]/i.test(seg);
    if (hasDigit && hasLetter) {
      // word+number ("step2", "col12", "h1") and number+unit ("2xl") are human
      if (/^[a-z]+\d{1,3}$/i.test(seg) || /^\d{1,3}[a-z]+$/i.test(seg)) continue;
      if (seg.length >= 4) return true;                     // interleaved soup: "1x2y3z", "a1b2"
    } else if (hasLetter && seg.length >= 6 && !/[aeiouy]/i.test(seg)) {
      return true;                                          // vowel-less soup: "bdnxRM"
    }
  }
  return false;
}

// ---------------------------------------------------------------- templates

// {{name}} or {{name|enc}} / {{name|plus}} — the filters exist for URLs, where
// a typed value shows up percent-encoded ("dupont%20cable") or form-encoded
// ("dupont+cable").
const TPL_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\|\s*(enc|plus)\s*)?\}\}/g;

const encPlus = (v) => encodeURIComponent(v).replace(/%20/g, "+");

export function hasTemplate(s) {
  TPL_RE.lastIndex = 0;
  return TPL_RE.test(String(s || ""));
}

/** Names of the {{params}} a template references, in order, deduped. */
export function templateParams(s) {
  const out = [];
  String(s || "").replace(TPL_RE, (_m, name) => { if (!out.includes(name)) out.push(name); return ""; });
  return out;
}

/** "{{origin}} (airport)" + {origin:"Oslo"} -> {text:"Oslo (airport)", missing:[]}. */
export function renderTemplate(tpl, args) {
  const missing = [];
  const text = String(tpl == null ? "" : tpl).replace(TPL_RE, (_m, name, filter) => {
    const v = args ? args[name] : undefined;
    if (v === undefined || v === null || v === "") { if (!missing.includes(name)) missing.push(name); return ""; }
    if (filter === "enc") return encodeURIComponent(String(v));
    if (filter === "plus") return encPlus(String(v));
    return String(v);
  });
  return { text, missing };
}

/**
 * templatize() for URLs: a param's example may appear raw, percent-encoded or
 * form-encoded. Returns the URL with {{name}}, {{name|enc}} or {{name|plus}}
 * placeholders, or null when no example occurs in it.
 *
 * The ORIGIN (scheme, host, port) is never templated — a task argument must
 * not be able to choose which site a learned step navigates to — and by
 * default neither is the path: "/search?q=search" must not become
 * "/{{q}}?q={{q}}". Only the query string and the fragment carry parameters
 * unless `path:true` is asked for.
 */
export function templatizeUrl(url, params, { minLen = 3, path = false } = {}) {
  const src = String(url == null ? "" : url);
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)([^?#]*)([\s\S]*)$/i.exec(src);
  if (!m) return null;
  const origin = m[1], pathname = m[2], rest = m[3];
  const list = (params || [])
    .filter((p) => p && p.name && p.example != null && String(p.example).trim().length >= minLen)
    .map((p) => ({ name: p.name, example: String(p.example).trim() }))
    .sort((a, b) => b.example.length - a.example.length);
  let any = false;
  const bind = (part) => {
    let out = part;
    for (const p of list) {
      const variants = [
        { v: encodeURIComponent(p.example), f: "|enc" },
        { v: encPlus(p.example), f: "|plus" },
        { v: p.example, f: "" },
      ];
      const seen = new Set();
      for (const { v, f } of variants) {
        if (!v || seen.has(v.toLowerCase())) continue;
        seen.add(v.toLowerCase());
        const re = new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
        // leave text that is already inside a placeholder from an earlier param alone
        out = out.replace(/\{\{[^}]*\}\}|[^{]+|\{/g, (chunk) => (chunk.startsWith("{{") ? chunk : chunk.replace(re, () => { any = true; return `{{${p.name}${f}}}`; })));
      }
    }
    return out;
  };
  const out = origin + (path ? bind(pathname) : pathname) + bind(rest);
  return any ? out : null;
}

/** The origin part ("https://host:port") of a URL or URL template; "" if none. */
export function urlOrigin(url) {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i.exec(String(url == null ? "" : url));
  return m ? m[1].toLowerCase() : "";
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/**
 * Replace occurrences of the params' example values inside `text` with
 * {{name}} placeholders. Longest example first so "New York City" wins over
 * "New York". Matching is case-insensitive on the RAW text; a second pass
 * tries a diacritics-insensitive match so "Kraków" in a label still binds to
 * an example typed as "Krakow". Returns the template, or null when no example
 * occurs in `text` at all.
 *
 * `minLen` guards against binding on tiny examples ("1", "a") that occur in
 * unrelated labels by accident.
 */
export function templatize(text, params, { minLen = 2 } = {}) {
  const src = String(text == null ? "" : text);
  const list = (params || [])
    .filter((p) => p && p.name && p.example != null && String(p.example).trim().length >= minLen)
    .map((p) => ({ name: p.name, example: String(p.example).trim() }))
    .sort((a, b) => b.example.length - a.example.length);
  if (!src || !list.length) return null;

  // Work on a parallel normalized string with an index map back to the raw
  // text, so a diacritics-insensitive hit can be cut out of the ORIGINAL.
  const rawChars = [...src];
  let normStr = "";
  const idxMap = []; // idxMap[k] = index into rawChars for the k-th normalized char
  for (let i = 0; i < rawChars.length; i++) {
    const n = normOneChar(rawChars[i]);
    normStr += n;
    for (let k = 0; k < n.length; k++) idxMap.push(i); // one entry per UTF-16 unit — indexOf() below counts in those
  }

  const taken = new Array(rawChars.length).fill(null); // raw idx -> param name of the claimed span start / true for inside
  let any = false;
  for (const p of list) {
    const needle = [...p.example].map(normOneChar).join("");
    if (!needle.trim()) continue;
    let from = 0;
    for (;;) {
      const at = normStr.indexOf(needle, from);
      if (at < 0) break;
      const rawStart = idxMap[at];
      const rawEnd = idxMap[at + needle.length - 1];
      let free = true;
      for (let i = rawStart; i <= rawEnd; i++) if (taken[i] !== null) { free = false; break; }
      // Word-boundary guard: "art" must not bind inside "cart".
      const before = rawStart > 0 ? rawChars[rawStart - 1] : "";
      const after = rawEnd + 1 < rawChars.length ? rawChars[rawEnd + 1] : "";
      const wordy = (c) => /[\p{L}\p{N}]/u.test(c);
      const edgeOk = !(wordy(before) && wordy(rawChars[rawStart])) && !(wordy(after) && wordy(rawChars[rawEnd]));
      if (free && edgeOk) {
        taken[rawStart] = p.name;
        for (let i = rawStart + 1; i <= rawEnd; i++) taken[i] = true;
        any = true;
      }
      from = at + Math.max(1, needle.length);
    }
  }
  if (!any) return null;
  let out = "";
  for (let i = 0; i < rawChars.length; i++) {
    if (taken[i] === null) out += rawChars[i];
    else if (taken[i] !== true) out += `{{${taken[i]}}}`;
  }
  return out;
}

/** Single-char normalization used by templatize's index map (keeps length
 *  bookkeeping simple: one raw char -> zero or more normalized chars). */
function normOneChar(ch) {
  const map = { "ł": "l", "Ł": "l", "ø": "o", "Ø": "o", "đ": "d", "Đ": "d", "ß": "ss", "æ": "ae", "Æ": "ae", "œ": "oe", "Œ": "oe" };
  if (map[ch]) return map[ch];
  return ch.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * Does rendering `tpl` with the params' EXAMPLE values reproduce `recorded`?
 * This is the hallucination guard for every LLM-proposed template: a template
 * is only accepted if it provably explains what was actually typed/clicked in
 * the recorded session. mode "equals" for typed values, "contains" for labels.
 */
export function templateExplains(tpl, params, recorded, mode = "equals") {
  const args = {};
  for (const p of params || []) if (p && p.name) args[p.name] = p.example;
  const { text, missing } = renderTemplate(tpl, args);
  if (missing.length) return false;
  const a = normText(text), b = normText(recorded);
  if (!a) return false;
  return mode === "contains" ? b.includes(a) : a === b;
}

// ---------------------------------------------------------------- unsafe controls

/** A control with one of these words on its label never becomes part of a
 *  skill, and is never clicked by a replay: paying, ordering, deleting and
 *  sending must stay with the model + the human approval gate. Matched on the
 *  normText() form of the label (lower-case ASCII), so "Zapłać", "Usuń" and
 *  "Köp" are covered — a plain \b would not see a boundary next to ć/ń/ö. */
const UNSAFE_WORDS_RE = /(^|[^a-z0-9])(pay|pay now|buy|buy now|purchase|place (the |your |an |my )?(order|bid)|order now|complete (the |your |my )?(order|purchase|booking)|confirm (the |your |my )?(order|payment|purchase|booking)|submit (the |your |my )?order|checkout|check out|proceed to (checkout|payment)|book now|delete|remove|erase|transfer|send|subscribe|unsubscribe|zaplac|kup|kupuje|kup teraz|zamawiam|zamow|zloz zamowienie|do kasy|przejdz do (platnosci|kasy)|potwierdz (zamowienie|platnosc|zakup|rezerwacje)|rezerwuj|usun|skasuj|przelej|wyslij|subskrybuj|betala|kop|kop nu|bestall|boka|ta bort|radera|skicka|kaufen|bezahlen|loschen|senden|bestellen)([^a-z0-9]|$)/;

export function isUnsafeLabel(label) {
  return UNSAFE_WORDS_RE.test(normText(label));
}

// ---------------------------------------------------------------- secrets / time

/** Does this typed value look like a payment card number (13-19 digits, Luhn-valid)? */
export function looksLikeCardNumber(value) {
  const digits = String(value == null ? "" : value).replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

// "tomorrow", "next week", "za 3 dni"… — a task worded like this means
// something different every day it is run.
const RELATIVE_TIME_RE = /\b(today|tonight|tomorrow|yesterday|now|this (week|weekend|month|year|morning|evening|afternoon)|next (week|weekend|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|last (week|month|year)|in \d+ (day|days|week|weeks|month|months|hour|hours)|\d+ (days?|weeks?|months?) (from now|ago)|dzis|dzisiaj|dzisiejsz\w*|jutro|jutrzejsz\w*|pojutrze|wczoraj|teraz|w (tym|przyszlym|nastepnym|zeszlym) (tygodniu|miesiacu|roku)|w (ten|przyszly|nastepny) (weekend|poniedzialek|wtorek|czwartek|piatek)|w (te|przyszla|nastepna) (srode|sobote|niedziele)|za \d+ (dni|dzien|tydzien|tygodnie|tygodni|miesiac|miesiace|miesiecy|godzin\w*)|idag|imorgon|i morgon|igar|i gar|nasta (vecka|manad|ar)|om \d+ (dagar|dag|veckor|vecka)|heute|morgen|gestern|nachste woche)\b/;

/** Does the goal contain a relative time expression (so its meaning changes from day to day)? */
export function hasRelativeTime(text) {
  return RELATIVE_TIME_RE.test(normText(text));
}

/**
 * May a goal be remembered word for word and replayed with the same arguments
 * later? Only a self-contained task description qualifies: a short reply
 * ("yes", "continue", "the second one") means something only inside its
 * conversation, and a goal with a relative date means something else tomorrow.
 */
export function isReplayableGoal(text) {
  const n = normalizeGoal(text);
  const words = n.split(/\s+/).filter(Boolean);
  if (n.length < 24 || words.length < 5) return false;
  return !hasRelativeTime(n);
}

// ---------------------------------------------------------------- naming

/** "Set Origin!" -> "set_origin" (skill / param identifiers). */
export function slug(s, max = 48) {
  const out = normText(s).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, max).replace(/_+$/g, "");
  return out || "skill";
}

/** Single-line, length-capped, control-char-free string for anything that
 *  originated in page content or an LLM reply and gets stored / re-prompted. */
export function cleanLine(s, max = 200) {
  return String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Canonical form of a task goal for the exact-repeat fast path: lowercased,
 *  punctuation/whitespace collapsed. Two goals that normalize equal are the
 *  same task (same parameters) and can replay a stored plan with zero LLM. */
export function normalizeGoal(goal) {
  return normText(goal).replace(/["'`“”„‘’]/g, "").replace(/\s*([,.;:!?])\s*/g, "$1 ").replace(/\s+/g, " ").replace(/[.!?\s]+$/g, "").trim();
}

/** Cheap 32-bit string hash (FNV-1a) → 8 hex chars. Ids / dedup keys only. */
export function hash32(s) {
  let h = 0x811c9dc5;
  const str = String(s == null ? "" : s);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Extract the first balanced top-level JSON object from an LLM reply
 *  (tolerates ```json fences and prose around it). Returns the parsed object
 *  or null. */
export function extractJson(text) {
  const src = String(text || "");
  const fenced = src.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  candidates.push(src);
  for (const c of candidates) {
    for (let start = c.indexOf("{"); start >= 0; start = c.indexOf("{", start + 1)) {
      let depth = 0, inStr = false, esc = false;
      for (let i = start; i < c.length; i++) {
        const ch = c[i];
        if (esc) { esc = false; continue; }
        if (inStr) { if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') { inStr = true; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            try {
              const obj = JSON.parse(c.slice(start, i + 1));
              if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
            } catch { /* not valid from this brace — try the next one */ }
            break;
          }
        }
      }
    }
  }
  return null;
}
