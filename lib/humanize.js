// Human input layer — pure math/data generation, no chrome.* / DOM dependency,
// so it runs identically in the service worker and under plain Node (unit test).
//
// cdp.js calls these to get TRAJECTORIES/DELAYS, then does the actual
// Input.dispatch* calls. Keeping the generation here (deterministic given an
// injected RNG) is what makes scripts/humanize.test.mjs possible.

// ---------------------------------------------------------------- RNG

/** Default RNG — Math.random(). Tests inject a seeded PRNG instead. */
const defaultRng = () => Math.random();

/** Deterministic PRNG (mulberry32) for tests — same seed → same sequence. */
export function seededRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function uniform(rng, min, max) { return min + rng() * (max - min); }

/** log-uniform sample in [min,max] — spends roughly equal "attention" per octave. */
function logUniform(rng, min, max) { return Math.exp(uniform(rng, Math.log(min), Math.log(max))); }

/** Box-Muller normal sample, mean 0 stddev 1. */
function gaussian(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Log-normal sample with given mu/sigma (of the underlying normal), clamped. */
function logNormal(rng, mu, sigma, clampMin, clampMax) {
  const v = Math.exp(mu + sigma * gaussian(rng));
  return Math.max(clampMin, Math.min(clampMax, v));
}

function easeInOutQuad(t) { return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2; }

// ---------------------------------------------------------------- mouse trajectory

/**
 * Generate a human-like mouse path from (fromX,fromY) to (toX,toY).
 * Returns { points: [{x,y,delayMs}], overshoot: bool }.
 * points are in order, each with the delay to wait BEFORE dispatching that
 * point's mouseMoved event (i.e. the step time following the PREVIOUS point).
 * All coordinates are floats (subpixel) — integer-only traces are detectable.
 */
export function bezierTrajectory({ fromX, fromY, toX, toY, rng = defaultRng, fast = false } = {}) {
  const dist = Math.hypot(toX - fromX, toY - fromY);
  const n = fast
    ? Math.max(5, Math.min(20, Math.round(dist / 12) || 5))
    : Math.max(8, Math.min(60, Math.round(dist / 12) || 8));

  // 2 control points, offset perpendicular to the line by a random 5-15% of
  // the distance, random sign each — gives a gentle curve, not a straight line.
  const dx = toX - fromX, dy = toY - fromY;
  const len = Math.hypot(dx, dy) || 1;
  const perpX = -dy / len, perpY = dx / len;
  const off1 = (uniform(rng, 0.05, 0.15) * dist) * (rng() < 0.5 ? -1 : 1);
  const off2 = (uniform(rng, 0.05, 0.15) * dist) * (rng() < 0.5 ? -1 : 1);
  const c1x = fromX + dx * 0.33 + perpX * off1, c1y = fromY + dy * 0.33 + perpY * off1;
  const c2x = fromX + dx * 0.66 + perpX * off2, c2y = fromY + dy * 0.66 + perpY * off2;

  const cubicBezier = (t, p0, p1, p2, p3) => {
    const mt = 1 - t;
    return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
  };

  // Hesitation: p=0.3, a pause mid-path (30-80ms added to one step near the middle).
  const hesitateAt = rng() < 0.3 ? Math.round(n * uniform(rng, 0.35, 0.65)) : -1;
  const hesitatePauseMs = hesitateAt >= 0 ? uniform(rng, 30, 80) : 0;

  // A guaranteed-nonzero subpixel epsilon — on top of the curve's own
  // naturally-fractional coordinates, this ensures even the FIRST/LAST point
  // (which land exactly on the float but possibly-integer-valued endpoints)
  // never produces an integer-only trace. Negligible for click accuracy
  // (<<1px) but real mice never land on an exact integer pixel either.
  const subpixel = () => (rng() - 0.5) * 0.6 || 1e-6;

  const points = [];
  for (let i = 1; i <= n; i++) {
    const tLinear = i / n;
    const t = easeInOutQuad(tLinear); // ease-in-out speed profile via time-warped t
    const x = cubicBezier(t, fromX, c1x, c2x, toX) + subpixel();
    const y = cubicBezier(t, fromY, c1y, c2y, toY) + subpixel();
    // ±20% noise on the per-step interval, base 8-16ms (5-10ms for fast path).
    let delayMs = fast ? uniform(rng, 5, 10) : uniform(rng, 8, 16) * uniform(rng, 0.8, 1.2);
    if (i === hesitateAt) delayMs += hesitatePauseMs;
    points.push({ x, y, delayMs });
  }

  // Overshoot: p=0.15-0.2 → fly 10-30px past the target, then a short
  // correction curve (3-6 points) back to the real target.
  let overshoot = false;
  if (rng() < uniform(rng, 0.15, 0.2)) {
    overshoot = true;
    const overDist = uniform(rng, 10, 30);
    const ux = dx / len, uy = dy / len;
    const overX = toX + ux * overDist, overY = toY + uy * overDist;
    // Replace the final point with the overshoot point.
    points[points.length - 1] = { x: overX, y: overY, delayMs: points[points.length - 1].delayMs };
    const m = Math.round(uniform(rng, 3, 6));
    for (let i = 1; i <= m; i++) {
      const t = easeInOutQuad(i / m);
      points.push({
        x: overX + (toX - overX) * t + subpixel(),
        y: overY + (toY - overY) * t + subpixel(),
        delayMs: uniform(rng, 10, 20),
      });
    }
  }

  return { points, overshoot };
}

/**
 * Generate a human-like drag path from (fromX,fromY) to (toX,toY) — same
 * bezier-curve shape as bezierTrajectory, but a drag reads differently from a
 * click-move: slower (mouse button is held down, people ease off), it wiggles
 * slightly as the hand tracks the dragged element, and it's more likely to
 * pause mid-drag (lining up with a drop target) than a plain cursor move.
 * Returns { points: [{x,y,delayMs}] } — no overshoot (you don't fly past a
 * drop target and correct back, you just land near it).
 */
export function dragTrajectory({ fromX, fromY, toX, toY, rng = defaultRng } = {}) {
  const dist = Math.hypot(toX - fromX, toY - fromY);
  const n = Math.max(8, Math.min(60, Math.round(dist / 12) || 8));

  const dx = toX - fromX, dy = toY - fromY;
  const len = Math.hypot(dx, dy) || 1;
  const perpX = -dy / len, perpY = dx / len;
  const off1 = (uniform(rng, 0.05, 0.15) * dist) * (rng() < 0.5 ? -1 : 1);
  const off2 = (uniform(rng, 0.05, 0.15) * dist) * (rng() < 0.5 ? -1 : 1);
  const c1x = fromX + dx * 0.33 + perpX * off1, c1y = fromY + dy * 0.33 + perpY * off1;
  const c2x = fromX + dx * 0.66 + perpX * off2, c2y = fromY + dy * 0.66 + perpY * off2;

  const cubicBezier = (t, p0, p1, p2, p3) => {
    const mt = 1 - t;
    return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
  };

  // Mid-drag pause: p=0.4, 80-200ms — longer/more likely than a plain move's
  // hesitation, since lining up a drag with a drop target takes a beat.
  const pauseAt = rng() < 0.4 ? Math.round(n * uniform(rng, 0.4, 0.6)) : -1;
  const pauseMs = pauseAt >= 0 ? uniform(rng, 80, 200) : 0;

  const subpixel = () => (rng() - 0.5) * 0.6 || 1e-6;

  const points = [];
  for (let i = 1; i <= n; i++) {
    const tLinear = i / n;
    const t = easeInOutQuad(tLinear);
    let x = cubicBezier(t, fromX, c1x, c2x, toX);
    let y = cubicBezier(t, fromY, c1y, c2y, toY);
    // Wiggle: ±1-2px perpendicular jitter on ~20% of points — a dragged
    // element doesn't track the cursor on a mathematically perfect line.
    if (rng() < 0.2) {
      const wiggle = uniform(rng, 1, 2) * (rng() < 0.5 ? -1 : 1);
      x += perpX * wiggle;
      y += perpY * wiggle;
    }
    x += subpixel();
    y += subpixel();
    // Slower per-step interval than a click-move (1.5-2x the 8-16ms base) —
    // a held-button drag reads as more deliberate than a free cursor move.
    let delayMs = uniform(rng, 8, 16) * uniform(rng, 0.8, 1.2) * uniform(rng, 1.5, 2.0);
    if (i === pauseAt) delayMs += pauseMs;
    points.push({ x, y, delayMs });
  }

  return { points };
}

/** Pre-release behaviour for a drag (FUNC-9b review fix D): before the
 *  mousePressed->mouseReleased drop completes, a human holds a short
 *  hover-dwell at the drop point (150-450ms, like the click dwell), and in
 *  15-20% of cases overshoots the drop point by 5-15px and corrects back
 *  before settling. Returns { dwellMs, pre: [{x,y,delayMs}] } — `pre` is a
 *  list of mouseMoved points to dispatch BEFORE the dwell (empty or exactly
 *  two: overshoot then correction, ending exactly on (toX,toY)).
 */
export function preDrop({ toX, toY, rng = defaultRng } = {}) {
  const dwellMs = uniform(rng, 150, 450);
  const pre = [];
  if (rng() < uniform(rng, 0.15, 0.2)) {
    const ang = uniform(rng, 0, Math.PI * 2);
    const dist = uniform(rng, 5, 15);
    pre.push({ x: toX + Math.cos(ang) * dist, y: toY + Math.sin(ang) * dist, delayMs: uniform(rng, 20, 40) });
    pre.push({ x: toX, y: toY, delayMs: uniform(rng, 30, 60) });
  }
  return { dwellMs, pre };
}

/** Small aimless drift (idle, between actions) — cursor never teleports/freezes. */
export function idleDriftTarget({ x, y, rng = defaultRng } = {}) {
  const angle = uniform(rng, 0, Math.PI * 2);
  const dist = uniform(rng, 20, 80);
  return { x: x + Math.cos(angle) * dist, y: y + Math.sin(angle) * dist };
}

export function shouldIdleDrift(rng = defaultRng) { return rng() < 0.3; }

export function hoverDwellMs({ rng = defaultRng, fast = false } = {}) {
  return fast ? uniform(rng, 80, 150) : uniform(rng, 150, 450);
}
export function mouseDownUpGapMs(rng = defaultRng) { return uniform(rng, 50, 120); }
export function dblClickGapMs(rng = defaultRng) { return uniform(rng, 80, 140); }

// ---------------------------------------------------------------- typing

const DIGRAMS = [
  "th", "he", "in", "er", "an", "re", "on", "at", "en", "nd", "ti", "ou", "es", "te", "or", "ed", "is", "it", "al", "ri", "st", "le",
  "se", "att", "jag", "hon", "det", "med", "och", "nie", "jest", "sie", "tak", "ale", "dla",
].sort((a, b) => b.length - a.length); // longer n-grams checked first

function matchesDigramAt(text, i) {
  const lower = text.toLowerCase();
  for (const g of DIGRAMS) {
    if (i + 1 >= g.length && lower.slice(i + 1 - g.length, i + 1) === g) return true;
  }
  return false;
}

/**
 * Per-character typing delays for `text`, simulating a fast (~120 WPM) power
 * user. Returns [{ char, delayMs }] — delayMs is the pause BEFORE typing that
 * character (i.e. after the previous one).
 */
export function charDelays(text, { rng = defaultRng } = {}) {
  const out = [];
  let prevWasBoundary = true; // start of string counts as a word start
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    let delayMs = logNormal(rng, Math.log(80), 0.23, 25, 150);

    if (matchesDigramAt(text, i) && rng() < 0.35) {
      delayMs = uniform(rng, 15, 40); // frequent-digram burst
    }

    if (prevWasBoundary && rng() < 0.05) {
      delayMs += uniform(rng, 200, 500); // "thinking" pause at a new word
    }

    const prevCh = i > 0 ? text[i - 1] : "";
    if (prevCh === " " || prevCh === "." ) {
      delayMs += uniform(rng, 200, 400);
    }

    out.push({ char: ch, delayMs });
    prevWasBoundary = ch === " " || ch === ".";
  }
  return out;
}

/**
 * skill-playbook-v1: fast-path typing delays for the deterministic search
 * playbook (lib/playbook.js) — a flat 100-150ms/char band, no digram bursts
 * and no "thinking pause"/word-boundary spikes. Those spikes are exactly what
 * made the normal charDelays() tail-risk a 37s fill on a 12-char query (a 5%
 * chance per word boundary of +200-500ms compounds badly over a short
 * string); this keeps per-char cost bounded and predictable while still
 * looking human (same "fast" band as humanize.js's own hoverDwellMs/
 * clickAtCoords fast mode, not a bot-flat delay like a single fixed number).
 */
export function charDelaysFast(text, { rng = defaultRng } = {}) {
  return [...text].map((char) => ({ char, delayMs: uniform(rng, 100, 150) }));
}

/**
 * LEARN (lib/learn/runner.js): typing delays for the express replay of a
 * learned skill — a quick, confident typist entering something familiar
 * (30-65ms/char, ~250 WPM bursts). Still real per-key events with jitter,
 * never a paste; just without the "thinking" rhythm the model-driven path
 * simulates, since nothing is being thought about here.
 */
export function charDelaysExpress(text, { rng = defaultRng } = {}) {
  return [...text].map((char) => ({ char, delayMs: uniform(rng, 30, 65) }));
}

// US-layout VK codes (same scheme as chat-app/server/lib/recorder.js) so pages
// that check event.keyCode/which (older native listeners, captcha widgets)
// see a plausible value instead of 0 for every keystroke.
const VK_BASE = {
  " ": 32, "0": 48, "1": 49, "2": 50, "3": 51, "4": 52, "5": 53, "6": 54, "7": 55, "8": 56, "9": 57,
  "-": 189, "=": 187, "[": 219, "]": 221, ";": 186, "'": 222, ",": 188, ".": 190, "/": 191, "`": 192, "\\": 220,
};
const VK_SHIFTED = {
  "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
  "_": "-", "+": "=", "{": "[", "}": "]", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": "`", "|": "\\",
};

/**
 * Resolve a printable ASCII char to a CDP key-event descriptor, or null if it
 * needs the Input.insertText fallback (non-ASCII / diacritics / IME text).
 */
export function keyEventForChar(ch) {
  if (/^[a-z]$/.test(ch)) return { key: ch, code: "Key" + ch.toUpperCase(), windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), shift: false };
  if (/^[A-Z]$/.test(ch)) return { key: ch, code: "Key" + ch, windowsVirtualKeyCode: ch.charCodeAt(0), shift: true };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: "Digit" + ch, windowsVirtualKeyCode: VK_BASE[ch], shift: false };
  if (VK_BASE[ch] !== undefined) return { key: ch, code: "", windowsVirtualKeyCode: VK_BASE[ch], shift: false };
  if (VK_SHIFTED[ch] !== undefined) return { key: ch, code: "", windowsVirtualKeyCode: VK_BASE[VK_SHIFTED[ch]], shift: true };
  return null; // non-ASCII — caller falls back to Input.insertText
}

// ---------------------------------------------------------------- scroll

/** Jitter a scroll tick's delta by ±10-30%. */
export function jitterScrollDelta(dy, rng = defaultRng) {
  return dy * uniform(rng, 0.7, 1.3);
}

export function shouldScrollPause(rng = defaultRng) { return rng() < 0.2; }
export function scrollPauseMs(rng = defaultRng) { return uniform(rng, 150, 400); }

// ---------------------------------------------------------------- pacing

const DEFAULT_POLICY = {
  humanize: true,
  actionDelay: [400, 2500],  // ms, log-uniform, between actions
  pageDwell: [2000, 8000],   // ms, log-uniform, after navigation
  dwellScroll: true,         // do 1-2 humanized scrolls during the dwell
  // Zero-checkout hard stop (FUNC-3) — OFF by default so normal side-panel
  // chat keeps today's behavior (ask-before-pay via the approval gate).
  // taskintake.js (FUNC-1) forces this ON, non-overridably, for every
  // browser-agent daemon task — those run unattended, nobody to ask.
  blockCheckout: false,
  // action-fast-semantic-wait: how clicks WAIT for the page to settle.
  //   "idle"     — legacy: blind network-idle + render-flush inside every click.
  //   "semantic" — split action from wait; settle on a named postcondition
  //                (LLM `expect` / learned skill / fallback ladder).
  // Default "idle" for backward compatibility; a per-domain/per-task policy (or
  // a daemon canary) opts into "semantic". This IS the kill-switch — flipping
  // back to "idle" restores the old behavior with no code redeploy.
  waitMode: "idle",
};

export function mergePolicy(policy) {
  return { ...DEFAULT_POLICY, ...(policy || {}) };
}

export function actionDelayMs(policy = DEFAULT_POLICY, rng = defaultRng) {
  const [min, max] = policy.actionDelay || DEFAULT_POLICY.actionDelay;
  return logUniform(rng, min, max);
}

export function pageDwellMs(policy = DEFAULT_POLICY, rng = defaultRng) {
  const [min, max] = policy.pageDwell || DEFAULT_POLICY.pageDwell;
  return logUniform(rng, min, max);
}

export { DEFAULT_POLICY };
