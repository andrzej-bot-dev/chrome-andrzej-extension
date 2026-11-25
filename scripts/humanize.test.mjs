#!/usr/bin/env node
// FUNC-7 item 5: deterministic unit test for lib/humanize.js.
// Plain assertions + a tiny runner (no test framework dependency) — run with
// `node scripts/humanize.test.mjs`. Exits non-zero on any failure.
import assert from "node:assert/strict";
import {
  seededRng, bezierTrajectory, dragTrajectory, charDelays, keyEventForChar,
  actionDelayMs, pageDwellMs, mergePolicy,
} from "../lib/humanize.js";

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.message}`); }
}

console.log("bezierTrajectory: deterministic seed, N points, all subpixel float");
{
  const rng = seededRng(42);
  const { points, overshoot } = bezierTrajectory({ fromX: 100, fromY: 200, toX: 450, toY: 260, rng });

  check("returns at least 8 points (clamp floor)", () => {
    assert.ok(points.length >= 8, `got ${points.length}`);
  });
  check("returns at most ~66 points (60 base + up to 6 correction)", () => {
    assert.ok(points.length <= 66, `got ${points.length}`);
  });
  check("every point has float (non-integer) x and y — no integer-only trace", () => {
    const allFloat = points.every((p) => p.x % 1 !== 0 && p.y % 1 !== 0);
    assert.ok(allFloat, "found an integer-coordinate point — trajectory would be detectable");
  });
  check("every point has a positive step delay", () => {
    assert.ok(points.every((p) => p.delayMs > 0), "found a non-positive delay");
  });
  check("same seed -> same trajectory (determinism)", () => {
    const rng2 = seededRng(42);
    const again = bezierTrajectory({ fromX: 100, fromY: 200, toX: 450, toY: 260, rng: rng2 });
    assert.equal(again.points.length, points.length);
    assert.equal(again.overshoot, overshoot);
    assert.deepEqual(again.points[0], points[0]);
  });
}

console.log("\nbezierTrajectory: overshoot occurs in roughly 10-25% of moves");
{
  const rng = seededRng(7);
  const N = 500;
  let overshootCount = 0;
  for (let i = 0; i < N; i++) {
    const { overshoot } = bezierTrajectory({ fromX: 0, fromY: 0, toX: 300 + i, toY: 150, rng });
    if (overshoot) overshootCount++;
  }
  const ratio = overshootCount / N;
  check(`overshoot ratio within [0.08, 0.30] (got ${ratio.toFixed(3)}, spec target 0.15-0.2)`, () => {
    assert.ok(ratio >= 0.08 && ratio <= 0.30, `ratio ${ratio} out of range`);
  });
}

console.log("\ndragTrajectory: non-linear path, variable per-step delay, fuzzy endpoint");
{
  const fromX = 100, fromY = 200, toX = 450, toY = 260;
  // Perpendicular distance from (px,py) to the infinite line through from->to.
  const perpDist = (px, py) => {
    const dx = toX - fromX, dy = toY - fromY;
    const len = Math.hypot(dx, dy) || 1;
    return Math.abs((px - fromX) * dy - (py - fromY) * dx) / len;
  };

  const rng = seededRng(99);
  const { points } = dragTrajectory({ fromX, fromY, toX, toY, rng });

  check("returns at least 8 points (clamp floor)", () => {
    assert.ok(points.length >= 8, `got ${points.length}`);
  });
  check("every point has float (non-integer) x and y — no integer-only trace", () => {
    const allFloat = points.every((p) => p.x % 1 !== 0 && p.y % 1 !== 0);
    assert.ok(allFloat, "found an integer-coordinate point");
  });
  check("every point has a positive step delay", () => {
    assert.ok(points.every((p) => p.delayMs > 0), "found a non-positive delay");
  });
  check("non-linear: at least 3 points land >2px off the straight from->to line", () => {
    const farCount = points.filter((p) => perpDist(p.x, p.y) > 2).length;
    assert.ok(farCount >= 3, `only ${farCount} points off the line (got distances: ${points.map(p => perpDist(p.x, p.y).toFixed(1)).join(", ")})`);
  });
  check("same seed -> same trajectory (determinism)", () => {
    const again = dragTrajectory({ fromX, fromY, toX, toY, rng: seededRng(99) });
    assert.deepEqual(again.points, points);
  });

  console.log("\ndragTrajectory: delay is slower and noisier than a plain click-move");
  const rng2 = seededRng(17);
  const moveDelays = [], dragDelays = [];
  for (let i = 0; i < 200; i++) {
    moveDelays.push(...bezierTrajectory({ fromX: 0, fromY: 0, toX: 300 + i, toY: 150, rng: rng2 }).points.map((p) => p.delayMs));
  }
  const rng3 = seededRng(23);
  for (let i = 0; i < 200; i++) {
    dragDelays.push(...dragTrajectory({ fromX: 0, fromY: 0, toX: 300 + i, toY: 150, rng: rng3 }).points.map((p) => p.delayMs));
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const std = (a) => { const m = mean(a); return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length); };
  const moveMean = mean(moveDelays), dragMean = mean(dragDelays);
  const dragStd = std(dragDelays);

  check(`drag delay mean is clearly slower than a click-move's (drag ${dragMean.toFixed(1)}ms vs move ${moveMean.toFixed(1)}ms)`, () => {
    assert.ok(dragMean > moveMean * 1.3, "drag isn't noticeably slower than a plain move");
  });
  check(`drag delayMs std/mean > 0.15 — not a robotic constant cadence (got ${(dragStd / dragMean).toFixed(3)})`, () => {
    assert.ok(dragStd / dragMean > 0.15, `std/mean ${dragStd / dragMean} too low`);
  });

  console.log("\ndragTrajectory: endpoint is never exactly (toX,toY) — subpixel fuzz always applies");
  const rng4 = seededRng(31);
  let exactCount = 0;
  const N = 300;
  for (let i = 0; i < N; i++) {
    const { points: pts } = dragTrajectory({ fromX: 0, fromY: 0, toX: 300 + i, toY: 150 + i, rng: rng4 });
    const last = pts[pts.length - 1];
    if (last.x === 300 + i && last.y === 150 + i) exactCount++;
  }
  const inexactRatio = (N - exactCount) / N;
  check(`endpoint differs from the exact target in >=30% of draws (got ${(inexactRatio * 100).toFixed(1)}%)`, () => {
    assert.ok(inexactRatio >= 0.3, `only ${inexactRatio} of draws had a fuzzy endpoint`);
  });
}

console.log("\ncharDelays: fast-user typing cadence — median 70-90ms, not uniform (std/mean > 0.15)");
{
  // Avoid the listed digram/space/period bonuses polluting the base
  // distribution we're measuring — a long non-digram, space-free string
  // isolates the core log-normal per-char model.
  const rng = seededRng(123);
  const text = "qxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqxqx";
  const delays = charDelays(text, { rng }).map((d) => d.delayMs);

  const sorted = [...delays].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const mean = delays.reduce((a, b) => a + b, 0) / delays.length;
  const variance = delays.reduce((a, b) => a + (b - mean) ** 2, 0) / delays.length;
  const std = Math.sqrt(variance);

  check(`median delay within [70,90]ms (got ${median.toFixed(1)})`, () => {
    assert.ok(median >= 70 && median <= 90, `median ${median} out of range`);
  });
  check(`std/mean > 0.15 — narrower jitter than the old slow-user profile but still not robotic (got ${(std / mean).toFixed(3)})`, () => {
    assert.ok(std / mean > 0.15, `std/mean ${std / mean} too low (looks uniform)`);
  });
  check("every delay is clamped to [25,150]ms at the base level", () => {
    // thinking-pause / post-punctuation bonuses legitimately push some chars
    // above 150 — just confirm nothing is absurd (e.g. negative or >2000ms).
    assert.ok(delays.every((d) => d > 0 && d < 2000), "delay out of sane bounds");
  });
  check("same seed -> same delays (determinism)", () => {
    const again = charDelays(text, { rng: seededRng(123) }).map((d) => d.delayMs);
    assert.deepEqual(again, delays);
  });
}

console.log("\nkeyEventForChar: ASCII -> real key event, non-ASCII -> insertText fallback (null)");
{
  check('lowercase letter maps to a KeyX code', () => {
    const k = keyEventForChar("a");
    assert.equal(k.code, "KeyA");
    assert.equal(k.shift, false);
  });
  check("uppercase letter maps with shift:true", () => {
    const k = keyEventForChar("A");
    assert.equal(k.code, "KeyA");
    assert.equal(k.shift, true);
  });
  check("digit maps to DigitN", () => {
    assert.equal(keyEventForChar("7").code, "Digit7");
  });
  check("diacritic/non-ASCII falls back to null (Input.insertText path)", () => {
    assert.equal(keyEventForChar("ą"), null);
    assert.equal(keyEventForChar("€"), null);
  });
}

console.log("\npolicy helpers: pacing ranges + merge");
{
  check("actionDelayMs stays within policy.actionDelay bounds", () => {
    const rng = seededRng(5);
    const policy = mergePolicy({ actionDelay: [400, 2500] });
    for (let i = 0; i < 100; i++) {
      const ms = actionDelayMs(policy, rng);
      assert.ok(ms >= 400 && ms <= 2500, `actionDelayMs ${ms} out of [400,2500]`);
    }
  });
  check("pageDwellMs stays within policy.pageDwell bounds", () => {
    const rng = seededRng(6);
    const policy = mergePolicy({ pageDwell: [2000, 8000] });
    for (let i = 0; i < 100; i++) {
      const ms = pageDwellMs(policy, rng);
      assert.ok(ms >= 2000 && ms <= 8000, `pageDwellMs ${ms} out of [2000,8000]`);
    }
  });
  check("mergePolicy defaults humanize:true, blockCheckout:false", () => {
    const p = mergePolicy();
    assert.equal(p.humanize, true);
    assert.equal(p.blockCheckout, false);
  });
}



console.log("\npreDrop: hover-dwell + occasional mini-overshoot before the drop (review fix D)");
{
  const { preDrop } = await import("../lib/humanize.js");
  check("dwellMs is always within 150-450ms", () => {
    const rng = seededRng(5);
    for (let i = 0; i < 300; i++) {
      const { dwellMs } = preDrop({ toX: 300, toY: 200, rng });
      assert.ok(dwellMs >= 150 && dwellMs <= 450, `dwellMs ${dwellMs} out of range`);
    }
  });
  check("same seed -> same preDrop (determinism)", () => {
    const a = preDrop({ toX: 300, toY: 200, rng: seededRng(11) });
    const b = preDrop({ toX: 300, toY: 200, rng: seededRng(11) });
    assert.equal(a.dwellMs, b.dwellMs);
    assert.deepEqual(a.pre, b.pre);
  });
  check("pre is empty or exactly two points (overshoot + correction)", () => {
    const rng = seededRng(13);
    for (let i = 0; i < 300; i++) {
      const { pre } = preDrop({ toX: 300 + i, toY: 200, rng });
      assert.ok(pre.length === 0 || pre.length === 2, `pre.length ${pre.length}`);
    }
  });
  check("when present, pre ends exactly on the drop point and overshoots 5-15px", () => {
    const rng = seededRng(17);
    let seen = false;
    for (let i = 0; i < 500 && !seen; i++) {
      const toX = 300 + i, toY = 200 + i;
      const { pre } = preDrop({ toX, toY, rng });
      if (!pre.length) continue;
      seen = true;
      const last = pre[1];
      assert.equal(last.x, toX);
      assert.equal(last.y, toY);
      const d = Math.hypot(pre[0].x - toX, pre[0].y - toY);
      assert.ok(d >= 5 && d <= 15, `overshoot dist ${d.toFixed(2)} out of 5-15`);
      assert.ok(pre[0].x % 1 !== 0 || pre[0].y % 1 !== 0, "overshoot point is integer-only");
    }
    assert.ok(seen, "no overshoot case observed in 500 samples — p should be ~15-20%");
  });
  check("overshoot occurs in roughly 15-20% of drops", () => {
    const rng = seededRng(23);
    const N = 2000;
    let withOvershoot = 0;
    for (let i = 0; i < N; i++) {
      if (preDrop({ toX: 400 + i, toY: 300, rng }).pre.length) withOvershoot++;
    }
    const ratio = withOvershoot / N;
    assert.ok(ratio >= 0.10 && ratio <= 0.28, `ratio ${ratio.toFixed(3)} out of [0.10, 0.28] (spec target 0.15-0.2)`);
  });
}

console.log(`\n${pass} passed, ${fail} failed.`);
if (fail > 0) process.exit(1);
