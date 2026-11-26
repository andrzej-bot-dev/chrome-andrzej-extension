// flame-trace: lightweight span recorder for the per-task flame chart.
// Pure JS (no chrome.*/DOM) so it runs identically in the service worker and
// under plain Node (scripts/trace.test.mjs) — mirrors lib/humanize.js's split.
//
// WS contract (do not rename fields — the daemon depends on this shape):
//   { type: "trace", id: <taskId>, spans: [span, ...] }
//   span = { sid, pid, name, cat, t0, dur, meta }

const META_CAP_BYTES = 2048;
const DEFAULT_MAX_SPANS = 5000;

/** Keep `meta`'s serialized size under ~2KB: first trim long arrays, then —
 *  if it's still too big — fall back to a truncated JSON preview. */
function trimMeta(meta) {
  if (meta == null) return null;
  let json;
  try { json = JSON.stringify(meta); } catch { return { truncated: true }; }
  if (json.length <= META_CAP_BYTES) return meta;

  const trimmed = {};
  for (const [k, v] of Object.entries(meta)) {
    trimmed[k] = Array.isArray(v) && v.length > 20
      ? [...v.slice(0, 20), `…+${v.length - 20} more`]
      : v;
  }
  json = JSON.stringify(trimmed);
  if (json.length <= META_CAP_BYTES) return trimmed;

  return { truncated: true, preview: json.slice(0, META_CAP_BYTES - 40) };
}

export class Tracer {
  constructor({ maxSpans = DEFAULT_MAX_SPANS } = {}) {
    this.maxSpans = maxSpans;
    this._buffer = [];
    this._seq = 0;
    this._overflowSpan = null;
    this._overflowCount = 0;
  }

  _genSid() { return `s${++this._seq}`; }

  _push(entry) {
    // Loop (not a single shift): the FIRST time the cap is hit, creating the
    // overflow marker itself consumes a slot, so one eviction alone wouldn't
    // leave room for `entry` too — keep evicting the oldest real span (index
    // 1 once the marker holds index 0, else index 0) until there's space.
    while (this._buffer.length >= this.maxSpans) {
      const evictIdx = this._overflowSpan ? 1 : 0;
      const dropped = this._buffer.splice(evictIdx, 1)[0];
      this._overflowCount++;
      if (!this._overflowSpan) {
        this._overflowSpan = { sid: "overflow", pid: null, name: "overflow", cat: "meta", t0: dropped.t0, dur: 0, meta: { dropped: 0 } };
        this._buffer.unshift(this._overflowSpan);
      }
      this._overflowSpan.meta.dropped = this._overflowCount;
      this._overflowSpan.dur = Date.now() - this._overflowSpan.t0;
    }
    this._buffer.push(entry);
  }

  /** Begin a span now; call the returned `end(meta?)` when the work finishes.
   *  `meta` passed here and `meta` passed to end() are shallow-merged (end's
   *  wins on key collision) before the ~2KB trim. */
  start(name, cat, meta = null, pid = null) {
    const sid = this._genSid();
    const t0 = Date.now();
    let ended = false;
    return {
      sid,
      end: (extraMeta) => {
        if (ended) return;
        ended = true;
        const dur = Math.max(0, Date.now() - t0);
        const merged = extraMeta ? { ...(meta || {}), ...extraMeta } : meta;
        this._push({ sid, pid, name, cat, t0, dur, meta: trimMeta(merged) });
      },
    };
  }

  /** Record a span whose timing is already known (measured "after the fact"). */
  span(name, cat, t0, dur, meta = null, pid = null) {
    const sid = this._genSid();
    this._push({ sid, pid, name, cat, t0, dur: Math.max(0, dur), meta: trimMeta(meta) });
    return sid;
  }

  /** A pid-bound helper — start/span calls through it default to this parent,
   *  so a deep call chain doesn't have to thread `pid` through every layer by
   *  hand. attach() is just a readable alias for the same thing. */
  scope(pid) {
    return {
      start: (name, cat, meta) => this.start(name, cat, meta, pid),
      span: (name, cat, t0, dur, meta) => this.span(name, cat, t0, dur, meta, pid),
      scope: (childPid) => this.scope(childPid),
    };
  }

  attach(pid) { return this.scope(pid); }

  /** Drain and return every buffered span (completed ones only — a span whose
   *  end() was never called simply isn't in the buffer yet). */
  flush() {
    const out = this._buffer;
    this._buffer = [];
    this._overflowSpan = null;
    this._overflowCount = 0;
    return out;
  }
}
