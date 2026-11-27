// Parsing helpers for the agent loop: reply parsing, control-tool classification,
// and small text utilities. Extracted from agent.js.

// Read-only tools — never reach the approval gate.
export const READ_ONLY_TOOLS = new Set([
  "snapshot", "read_page", "get_text", "page_info", "find", "wait", "wait_for",
  "tab_info", "screenshot", "highlight", "scroll", "switch_tab", "vision_check",
  "show_indicators", "hide_indicators", "update_cursor", "show_pill", "hide_pill",
  "quick_action",  // delegated through worker — worker handles its own approvals
]);

// Control "tools" the model uses to explicitly END the action loop. These are NOT
// browser actions — they never reach the approval gate or tools.run.
// Everything else with a "tool" field is treated as a browser action.
export const DONE_TOOLS = new Set(["done", "finish", "finished", "complete", "completed", "task_complete", "end"]);
export const ASK_TOOLS  = new Set(["ask", "ask_user", "question", "need_user", "clarify"]);

// Non-loop-ending control tools. These are intercepted inside the loop and used
// to drive richer behavior (live tab-group progress labels, mid-task verification)
// without terminating the turn.
export const PROGRESS_TOOLS = new Set(["progress", "set_progress", "status", "set_title"]);
export const VERIFY_TOOLS   = new Set(["verify", "verify_done", "checkpoint"]);

// Parallel fan-out: the planner delegates N INDEPENDENT sub-tasks, each to its own
// sub-agent running in its own background tab, concurrently (bounded). This is the
// "for each X, do Y" primitive — see AgentLoop.handleSpawnWorkers.
export const SPAWN_TOOLS = new Set(["spawn_workers", "parallel", "fan_out", "parallel_tasks", "spawn_tasks", "map_tasks"]);
// Sequential single-worker delegation (one sub-task at a time, shares the main tab).
export const WORKER_TOOLS = new Set(["multi_step", "quick_action"]);
// LEARN: replay of skills learned from earlier tasks (lib/learn/) — one call
// runs a whole recorded, verified macro: {"tool":"skill","name":…,"args":{…}}
// or several in a row: {"tool":"skill_chain","chain":[{"name":…,"args":{…}}]}.
export const SKILL_TOOLS = new Set(["skill", "run_skill", "use_skill", "skill_chain", "run_skills", "skills"]);
// All delegation tools. Excluded from the per-action "verify" field requirement,
// since the sub-agent (or the skill runner) does its own verification internally.
export const DELEGATION_TOOLS = new Set([...SPAWN_TOOLS, ...WORKER_TOOLS, ...SKILL_TOOLS]);

// How many consecutive stale-ref failures on click/fill get an automatic fresh
// snapshot injected for retry before we hand the raw error back to the model.
export const MAX_AUTO_RETRIES = 4;

// Per-action self-verification: a state-changing action MUST carry a "verify"
// field citing snapshot evidence. If missing, we nudge the model to re-emit
// with verification. After this many re-emits without a verify field we stop
// insisting and just execute (robustness: don't deadlock on a non-compliant model).
export const MAX_VERIFY_NUDGES = 1;

// Heuristic: did the narration end with a question to the user? Used as a
// fallback so a genuine question ends the loop even without a {"tool":"ask"} block.
export function endsWithQuestion(text) {
  const t = String(text || "").replace(/\s+$/u, "");
  if (!t) return false;
  const lastLine = t.split("\n").pop().trim();
  // ends with ? (ASCII or fullwidth), optionally followed by a closing quote/paren
  return /[?？]["'”’)\]）】]*$/u.test(lastLine);
}

// Escape a string for safe embedding inside a JSON string literal (used when
// we splice LLM-generated text into [BROWSER_RESULT] JSON ourselves).
export function escapeForJson(s) {
  return String(s || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, " ")
    .replace(/\r/g, " ")
    .slice(0, 1000);
}

// Stable signature of an action for repeat-detection. We deliberately exclude
// volatile fields ("why", "verify", narration) so that the same logical
// action repeated verbatim is detected, while a model merely re-phrasing the
// justification is NOT flagged as a repeat.
export function actionSignature(action) {
  if (!action || !action.tool) return "";
  const key = { tool: action.tool };
  for (const k of ["ref", "value", "url", "key", "label", "selector", "to", "dy", "dx", "tabId", "code", "query", "dblclick", "name", "skill"]) {
    if (action[k] !== undefined) key[k] = String(action[k]);
  }
  // Skill calls carry their payload in "args" / "chain" — without these two
  // DIFFERENT skill calls would share one signature and trip the repeat guard.
  if (action.args && typeof action.args === "object") { try { key._args = JSON.stringify(action.args).slice(0, 300); } catch { /* unserializable */ } }
  if (Array.isArray(action.chain)) { try { key._chain = JSON.stringify(action.chain).slice(0, 400); } catch { /* unserializable */ } }
  // Fan-out delegations carry their payload in an array — fold its shape into the
  // signature so two DIFFERENT batches aren't mistaken for a repeated action (an
  // identical batch re-emitted still matches, so genuine loops are still caught).
  const list = action.subtasks || action.tasks || action.workers || action.items;
  if (Array.isArray(list)) {
    key._n = list.length;
    key._sub = list
      .map(it => (typeof it === "string" ? it : (it && (it.goal || it.task || it.intent || it.text || it.query)) || ""))
      .join("|").slice(0, 300);
  }
  return JSON.stringify(key);
}

// Fix common LLM mistake: using ref as key name instead of value.
// e.g. {"tool":"click","ref_42":true} → {"tool":"click","ref":"ref_42"}
// Also strips null/empty coordinate fields some LLMs add.
function normalizeAction(obj) {
  if (!obj.ref) {
    const refKey = Object.keys(obj).find(k => /^ref_\d+$/.test(k) || /^e\d+$/.test(k));
    if (refKey) {
      obj.ref = refKey;
      delete obj[refKey];
    }
  }
  if (obj.click_x === null || obj.click_x === undefined) delete obj.click_x;
  if (obj.click_y === null || obj.click_y === undefined) delete obj.click_y;
  return obj;
}

function tryParseAction(s) {
  try {
    const obj = JSON.parse(s.trim());
    if (obj && typeof obj === "object" && typeof obj.tool === "string") {
      return normalizeAction(obj);
    }
  } catch { /* not JSON */ }
  return null;
}

// Extract a balanced JSON object starting at text[start] (must be '{').
// Respects string literals, escape sequences, and nested braces so objects
// inside arrays (e.g. fan_out "tasks":[{"goal":"…"}]) are handled correctly.
// Returns { json, start, end } or null if unbalanced.
function extractBalancedJson(text, start) {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === "\\") { escape = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { json: text.slice(start, i + 1), start, end: i + 1 };
    }
  }
  return null;
}

// Find all bare (unfenced) JSON action blocks — {"tool":…} objects that the model
// appended after its narration instead of using a fenced ```browser block. Only
// matches objects that start at the beginning of a line (after optional spaces/tabs)
// to avoid false positives from inline JSON examples in narration. Returns an array
// of { json, start, end } in document order (last = the action to execute).
function findLineStartActionBlocks(text) {
  const blocks = [];
  let pos = 0;
  for (const line of text.split("\n")) {
    const lead = line.length - line.trimStart().length;
    if (/^\{\s*"tool"\s*:/.test(line.slice(lead))) {
      const bracePos = pos + lead;
      const extracted = extractBalancedJson(text, bracePos);
      if (extracted && tryParseAction(extracted.json)) blocks.push(extracted);
    }
    pos += line.length + 1; // +1 for the \n that split removed
  }
  return blocks;
}

// ETAP 11: fenced ```browser/```json blocks ANYWHERE in the reply. The model is
// told to put the block last with no text after it, but weak models append
// trailing prose ("...done. ```browser {...}``` hope that's right") — an
// end-anchored fence regex made such blocks invisible, which (combined with the
// nudge loop) burned 200+ LLM calls on a single task (battle E2E 01M89NAT0).
function findFencedActionBlocks(text) {
  const out = [];
  const fenceRe = /```(?:browser|browser-action|json-browser|json)\s*\n([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(text))) {
    out.push({ json: m[1], start: m.index, end: m.index + m[0].length, fenced: true });
  }
  return out;
}

// ETAP 11: TRAILING INLINE JSON — the post-2026-11-25 gemini-2.5-flash serving
// regression shape: the model appends the action JSON DIRECTLY after its
// narration sentence on the same line ("I will navigate to X.{"tool":"navigate",...}")
// instead of using a ```browser fence. The line-start-only bare scan missed
// mid-line JSON, so every such reply was a silent no-action → nudge → repeat.
// Guard against false positives from narration that merely MENTIONS an example
// ("...emit {"tool":"done","verified":true} later."): the balanced JSON object
// must extend to the very END of the reply (trailing whitespace only) — an
// example followed by a period, prose, or a closing fence never qualifies.
function findTrailingInlineActionBlocks(text) {
  const out = [];
  const re = /\{\s*"tool"\s*:/g;
  let m;
  while ((m = re.exec(text))) {
    const ex = extractBalancedJson(text, m.index);
    if (ex && text.slice(ex.end).trim() === "") {
      out.push({ json: ex.json, start: ex.start, end: ex.end, fenced: false });
    }
  }
  return out;
}

// Route a parsed object into action vs. control. Returns true if it was a control block.
function routeObject(obj, state) {
  const tool = String(obj.tool || "").toLowerCase();
  if (DONE_TOOLS.has(tool)) { state.control = "done"; state.controlObj = obj; return true; }
  if (ASK_TOOLS.has(tool))  { state.control = "ask";  state.controlObj = obj; return true; }
  state.action = obj;
  return false;
}

// Extracts an action block from the agent's response.
// Returns { narration, action|null, control, controlObj, hadBlock }.
//  - action:   a browser action to execute (null if none / control block / malformed)
//  - control:  "done" | "ask" | null — an explicit loop-ending control block
//  - controlObj: the parsed control object (carries summary/question)
//  - hadBlock: a fenced/JSON block WAS present (even if it failed to parse or was control)
//  - parseError: { reason, snippet }|null — a block-ish tool-call was found but
//    could not be parsed (surfaced to the operator as a "⚠️ tool-call parse error"
//    step instead of a silent nudge loop).
//
// Block discovery is TOLERANT (ETAP 11): fenced blocks anywhere, bare JSON at
// line starts, and trailing inline JSON at the very end of the reply. When
// several parseable blocks exist, the LAST one in document order wins — the
// model's final block is the intended action; earlier ones are narration
// examples or abandoned attempts.
export function parseAgentReply(text) {
  if (!text) return { narration: "", action: null, control: null, controlObj: null, hadBlock: false, parseError: null };

  const state = { action: null, control: null, controlObj: null };
  let hadBlock = false;
  let parseError = null;
  let narration = text;

  // Collect every block-ish candidate (fenced anywhere / line-start bare /
  // trailing inline), deduped by position (a line-start JSON at the very end
  // also matches the trailing-inline scan), sorted by start.
  const raw = [
    ...findFencedActionBlocks(text),
    ...findLineStartActionBlocks(text),
    ...findTrailingInlineActionBlocks(text),
  ];
  const byStart = new Map();
  for (const b of raw) if (!byStart.has(b.start)) byStart.set(b.start, b);
  const blocks = [...byStart.values()].sort((a, b) => a.start - b.start);

  const candidates = [];
  for (const b of blocks) {
    const obj = tryParseAction(b.json);
    if (obj) candidates.push({ obj, start: b.start, end: b.end });
    else parseError = {
      reason: b.fenced ? "fenced action block failed JSON.parse" : "action JSON object failed JSON.parse",
      snippet: b.json.trim().slice(0, 200),
    };
  }

  const picked = candidates[candidates.length - 1] || null;
  if (picked) {
    hadBlock = true;
    routeObject(picked.obj, state);
    // Strip every PARSED candidate segment from the narration so raw JSON never
    // reaches the chat bubble. Single left-to-right pass — segments can OVERLAP
    // (a fence's inner JSON is also a line-start/trailing candidate), so index
    // math must always run against the ORIGINAL text. Unparseable blocks stay
    // in the narration — workers parse structured reports out of the full
    // reply (see worker.js).
    let stripped = "";
    let cursor = 0;
    for (const c of [...candidates].sort((a, b) => a.start - b.start)) {
      stripped += text.slice(cursor, c.start);
      cursor = Math.max(cursor, c.end);
    }
    stripped += text.slice(cursor);
    narration = stripped.trim();
  } else if (blocks.length) {
    // Block-ish content existed but nothing parsed — surface it as a parse
    // error (never as a silent "no_action").
    hadBlock = true;
  }

  return { narration, action: state.action, control: state.control, controlObj: state.controlObj, hadBlock, parseError };
}
