// E2E helper: a deterministic stand-in for the LLM, speaking the
// OpenAI-compatible streaming API the extension's DirectBackend calls.
//
// It plays three roles, told apart by the system prompt:
//   agent   ([BROWSER_BRIDGE …])  — a scripted but STATE-AWARE browsing policy
//            for the flight fixture: it reads the snapshot it is given, finds
//            refs by label, and works through the task one action per reply —
//            exactly the slow path the learning system is meant to replace.
//            Given a [LEARNED SKILLS REPORT] it continues from where the
//            skills stopped, and calls {"tool":"skill_chain"} for skills the
//            report lists as not run (what a sensible model would do).
//   learner ([SKILL-LEARNER …])   — segments the recorded steps into skills.
//   planner ([SKILL-PLANNER …])   — maps a task onto the listed skills.
//
// Every call is logged in `calls` so the test can count model round-trips
// per task — the number the whole feature exists to shrink.
import http from "node:http";

const text = (m) => (typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n") : "");
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parseGoal(goal) {
  const url = (/https?:\/\/[^\s,]+/.exec(goal) || [])[0] || "";
  const full = /from\s+([A-Z][\w ]*?)\s+to\s+([A-Z][\w ]*?)\s+(?:departing|on)\s+(\d{4}-\d{2}-\d{2})/.exec(goal);
  if (full) return { kind: "search", url, from: full[1], to: full[2], date: full[3] };
  const origin = /departure airport to\s+([A-Z][\w ]*?)(?:[,.]|\s+then|$)/.exec(goal);
  if (origin) return { kind: "origin", url, from: origin[1] };
  return { kind: "unknown", url };
}

function parseSnapshot(msg) {
  const all = [...msg.matchAll(/--- PAGE ELEMENTS ---\n([\s\S]*?)\n--- END PAGE ELEMENTS ---/g)];
  if (!all.length) return null;
  const els = [];
  for (const line of all[all.length - 1][1].split("\n")) {
    const m = /^\s*(\S+)(?: "((?:[^"\\]|\\.)*)")? \[(ref_\d+)\]/.exec(line);
    if (m) els.push({ role: m[1], name: (m[2] || "").replace(/\\"/g, '"'), ref: m[3] });
  }
  return els;
}
const find = (snap, role, re) => (snap || []).find((e) => e.role === role && re.test(e.name)) || null;

function block(narration, action) {
  return `${narration}\n\`\`\`browser\n${JSON.stringify(action)}\n\`\`\``;
}

// ------------------------------------------------------------------ agent policy
const SKILL_LAST_OP = [["open_flight_search", 0], ["dismiss_region_notice", 1], ["set_origin", 4], ["set_destination", 6], ["set_date", 7], ["run_search", 8]];

function agentReply(messages) {
  const all = messages.filter((m) => m.role !== "system");
  // A chat session carries earlier turns in its history: this turn starts at
  // the last message that holds the user's request.
  let start = 0;
  all.forEach((m, i) => { if (m.role === "user" && text(m).includes("[USER MESSAGE]")) start = i; });
  const convo = all.slice(start);
  const first = text(convo[0]);
  const goal = (/\[USER MESSAGE\]\n([\s\S]*)$/.exec(first) || [, ""])[1];
  const P = parseGoal(goal);
  const last = text(convo[convo.length - 1]);
  const mine = convo.filter((m) => m.role === "assistant").map(text);

  // where am I? last «op:N» marker of my own replies, else what the skills report says is done
  let cursor = -1, lastPre = -1;
  for (const r of mine) {
    for (const m of r.matchAll(/«op:(\d+)»/g)) cursor = Math.max(cursor, Number(m[1]));
  }
  const lastMine = mine[mine.length - 1] || "";
  const pre = /«snap:(\d+)»/.exec(lastMine); // my previous reply asked for a snapshot for this op
  if (pre) lastPre = Number(pre[1]);
  const report = /\[LEARNED SKILLS REPORT\]/.test(first) ? first.slice(first.indexOf("[LEARNED SKILLS REPORT]")) : "";
  const notRun = report ? ((/^· not run: (.*)$/m.exec(report) || [, ""])[1].match(/\b\w+(?=\()/g) || []) : [];
  if (cursor < 0 && report) {
    const done = new Set([...report.matchAll(/^[✓–] (\w+)\(/gm)].map((m) => m[1]));
    for (const [name, op] of SKILL_LAST_OP) {
      if (done.has(name)) cursor = op;
      else if (name === "dismiss_region_notice") continue; // optional — state-checked below anyway
      else break;
    }
  }

  const snap = parseSnapshot(last);
  const cheapest = /Cheapest:\s*(\d+)\s*SEK/.exec(last);
  const v = (ref, what) => `${ref} = ${what} in the latest snapshot`;

  for (let op = cursor + 1; op <= 10; op++) {
    const needSnap = op >= 1 && op <= 8;
    if (P.kind === "origin" && op >= 5 && op <= 8) continue; // this task stops after the origin
    if (needSnap && !snap) {
      if (lastPre === op) return block("I can't see the page.", { tool: "ask", question: "The page snapshot is unavailable — how should I proceed?" });
      return block(`Need the current page. «snap:${op}»`, { tool: "snapshot", full: true });
    }
    switch (op) {
      case 0: return block(`Opening the site. «op:0»`, { tool: "navigate", url: P.url, why: "open the site named in the task", verify: "URL given by the user", progress: "opening site", ptotal: 6, pdone: 0 });
      case 1: {
        const b = find(snap, "button", /^stay here$/i);
        if (!b) break; // no notice — nothing to do
        return block(`Dismissing the region notice. «op:1»`, { tool: "click", ref: b.ref, why: "dismiss the region notice", verify: v(b.ref, 'button "Stay here"') });
      }
      case 2: {
        const f = find(snap, "combobox", /where from/i);
        if (!f) return block("No origin field.", { tool: "ask", question: "I can't find the origin field." });
        return block(`Opening the origin field. «op:2»`, { tool: "click", ref: f.ref, why: "focus the origin field", verify: v(f.ref, 'combobox "Where from?"'), progress: "setting origin" });
      }
      case 3: {
        const f = find(snap, "combobox", /where from/i);
        if (!f) return block("No origin field.", { tool: "ask", question: "I can't find the origin field." });
        return block(`Typing the origin. «op:3»`, { tool: "fill", ref: f.ref, value: P.from, why: "type the origin city", verify: v(f.ref, 'combobox "Where from?"') });
      }
      case 4: {
        const o = find(snap, "option", new RegExp("^" + esc(P.from) + " \\("));
        if (!o) return block("No suggestion yet — waiting.", { tool: "wait", ms: 400 });
        return block(`Picking the origin suggestion. «op:4»`, { tool: "click", ref: o.ref, why: "choose the matching airport", verify: v(o.ref, `option "${o.name}"`) });
      }
      case 5: {
        const f = find(snap, "combobox", /where to|destination/i);
        if (!f) return block("No destination field.", { tool: "ask", question: "I can't find the destination field." });
        return block(`Typing the destination. «op:5»`, { tool: "fill", ref: f.ref, value: P.to, why: "type the destination city", verify: v(f.ref, `combobox "${f.name}"`), progress: "setting destination" });
      }
      case 6: {
        const o = find(snap, "option", new RegExp("^" + esc(P.to) + " \\("));
        if (!o) return block("No suggestion yet — waiting.", { tool: "wait", ms: 400 });
        return block(`Picking the destination suggestion. «op:6»`, { tool: "click", ref: o.ref, why: "choose the matching airport", verify: v(o.ref, `option "${o.name}"`) });
      }
      case 7: {
        // The skills report said these were not run — their starting point is on screen now: use them.
        if (notRun.includes("set_date") && notRun.includes("run_search")) {
          return block(`Using learned skills for the rest. «op:8»`, { tool: "skill_chain", chain: [{ name: "set_date", args: { date: P.date } }, { name: "run_search", args: {} }] });
        }
        const f = find(snap, "textbox", /departure/i);
        if (!f) return block("No date field.", { tool: "ask", question: "I can't find the date field." });
        return block(`Typing the date. «op:7»`, { tool: "fill", ref: f.ref, value: P.date, why: "enter the departure date", verify: v(f.ref, 'textbox "Departure"'), progress: "setting date" });
      }
      case 8: {
        const b = find(snap, "button", /^search$/i);
        if (!b) return block("No search button.", { tool: "ask", question: "I can't find the search button." });
        return block(`Running the search. «op:8»`, { tool: "click", ref: b.ref, why: "run the flight search", verify: v(b.ref, 'button "Search"'), expect: { urlPattern: "/results" }, progress: "searching" });
      }
      case 9: {
        if (P.kind === "search" && cheapest) break; // the result is already in front of me
        if (P.kind === "origin" && /Trip:/.test(last)) break;
        return block(`Reading the page. «op:9»`, { tool: "get_text", maxChars: 6000 });
      }
      case 10: {
        if (P.kind === "origin") {
          const trip = (/Trip:[^\n]*/.exec(last) || ["(no summary line)"])[0];
          return block(`Origin set. ${trip}`, { tool: "done", summary: `Origin set. ${trip}`, verified: true });
        }
        if (!cheapest) return block(`Reading the results. «op:9»`, { tool: "get_text", maxChars: 6000 });
        const answer = `Cheapest flight from ${P.from} to ${P.to} on ${P.date}: ${cheapest[1]} SEK`;
        return block(`${answer} (verified on the results page).`, { tool: "done", summary: answer, verified: true });
      }
      default: break;
    }
  }
  return block("Nothing left to do.", { tool: "done", summary: "Finished.", verified: true });
}

// ------------------------------------------------------------------ learner
function learnerReply(user) {
  const stepsText = user.split("\nSTEPS:\n")[1] || "";
  const groups = new Map();
  const get = (name, description) => { if (!groups.has(name)) groups.set(name, { name, description, params: [], steps: [] }); return groups.get(name); };
  const param = (g, name, example, description) => { if (example && !g.params.some((p) => p.name === name)) g.params.push({ name, description, example }); };
  let current = null;
  for (const line of stepsText.split("\n")) {
    const m = /^#(\d+) (?:\[skill \w+ \d+\/\d+\] )?(.*)$/.exec(line);
    if (!m) continue;
    const i = Number(m[1]);
    const [head, tail = ""] = m[2].split(" → ");
    if (!/^ok/.test(tail)) continue;
    const val = (/value="([^"]*)"/.exec(head) || [])[1];
    if (/^navigate /.test(head)) get("open_flight_search", "Open the flight search page").steps.push({ i });
    else if (/^click button "Stay here"/.test(head)) get("dismiss_region_notice", "Dismiss the region notice if it is shown").steps.push({ i, optional: true });
    else if (/"Where from\?"/.test(head)) {
      current = get("set_origin", "Set the departure airport in the search form");
      if (/^fill/.test(head)) { current.steps.push({ i, value: "{{origin}}" }); param(current, "origin", val, "departure city name"); }
      else current.steps.push({ i });
    } else if (/"(Where to\?|Destination airport)"/.test(head)) {
      current = get("set_destination", "Set the arrival airport in the search form");
      if (/^fill/.test(head)) { current.steps.push({ i, value: "{{destination}}" }); param(current, "destination", val, "arrival city name"); }
      else current.steps.push({ i });
    } else if (/^click option /.test(head) && current) {
      current.steps.push({ i, target: current.name === "set_origin" ? "{{origin}}" : "{{destination}}" });
    } else if (/^fill textbox "Departure"/.test(head)) {
      const g = get("set_date", "Set the departure date");
      g.steps.push({ i, value: "{{date}}" }); param(g, "date", val, "departure date, format YYYY-MM-DD");
    } else if (/^click button "Search"/.test(head)) get("run_search", "Run the flight search and wait for the results page").steps.push({ i });
  }
  const skills = [...groups.values()].filter((g) => g.steps.length);
  const ex = (skill, p) => (groups.get(skill)?.params.find((x) => x.name === p) || {}).example;
  const pbParams = [];
  if (ex("set_origin", "origin")) pbParams.push({ name: "from", description: "departure city", example: ex("set_origin", "origin") });
  if (ex("set_destination", "destination")) pbParams.push({ name: "to", description: "arrival city", example: ex("set_destination", "destination") });
  if (ex("set_date", "date")) pbParams.push({ name: "date", description: "departure date YYYY-MM-DD", example: ex("set_date", "date") });
  const argMap = { set_origin: { origin: "{{from}}" }, set_destination: { destination: "{{to}}" }, set_date: { date: "{{date}}" } };
  return JSON.stringify({
    skills,
    playbook: skills.length ? { name: "search_flights", description: "Search flights between two cities on a date", params: pbParams, chain: skills.map((s) => ({ skill: s.name, args: argMap[s.name] || {} })) } : null,
  });
}

// ------------------------------------------------------------------ planner
function plannerReply(user) {
  const task = (/^TASK: (.*)$/m.exec(user) || [, ""])[1];
  const have = new Set([...user.matchAll(/^- (\w+)\(/gm)].map((m) => m[1]));
  const P = parseGoal(task);
  const want = [["open_flight_search", {}], ["dismiss_region_notice", {}]];
  if (P.from) want.push(["set_origin", { origin: P.from }]);
  if (P.kind === "search") want.push(["set_destination", { destination: P.to }], ["set_date", { date: P.date }], ["run_search", {}]);
  const chain = [];
  for (const [skill, args] of want) {
    if (!have.has(skill)) { if (skill === "dismiss_region_notice") continue; break; }
    chain.push({ skill, args });
  }
  if (P.kind === "unknown") return JSON.stringify({ chain: [], remaining: "" });
  return JSON.stringify({ chain, remaining: P.kind === "search" ? "read the cheapest price from the results page and report it" : "report the trip summary line" });
}

// ------------------------------------------------------------------ server
export function startMockLlm(port, { verbose = false } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (req.method === "GET" && /\/models$/.test(req.url)) {
      res.writeHead(200, { ...cors, "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "mock-model", context_length: 200000 }] }));
    }
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url)) { res.writeHead(404, cors); return res.end(); }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      let reply = "", kind = "agent";
      try {
        const json = JSON.parse(body);
        const messages = json.messages || [];
        const sys = messages[0]?.role === "system" ? text(messages[0]) : "";
        const lastUser = text(messages[messages.length - 1]);
        if (/\[SKILL-LEARNER/.test(sys)) { kind = "learner"; reply = learnerReply(lastUser); }
        else if (/\[SKILL-PLANNER/.test(sys)) { kind = "planner"; reply = plannerReply(lastUser); }
        else reply = agentReply(messages);
        const promptChars = messages.reduce((n, m) => n + text(m).length, 0);
        calls.push({ kind, at: Date.now(), promptChars, reply, lastUser: kind === "agent" ? lastUser.slice(0, 4000) : lastUser, sys: sys.slice(0, 80) });
        if (verbose) console.log(`  [llm:${kind}] ${reply.replace(/\s+/g, " ").slice(0, 150)}`);
        res.writeHead(200, { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache" });
        const chunks = reply.match(/[\s\S]{1,400}/g) || [""];
        for (const c of chunks) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
          await new Promise((r) => setTimeout(r, 5));
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: Math.ceil(reply.length / 4) } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } catch (e) {
        console.error("[mock-llm] error:", e);
        res.writeHead(500, cors); res.end(JSON.stringify({ error: { message: String(e) } }));
      }
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ calls, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}
