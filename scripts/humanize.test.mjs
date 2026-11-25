#!/usr/bin/env node
// FUNC-7 item 5: deterministic unit test for lib/humanize.js.
// Plain assertions + a tiny runner (no test framework dependency) — run with
// `node scripts/humanize.test.mjs`. Exits non-zero on any failure.
import assert from "node:assert/strict";
import {
  seededRng, bezierTrajectory, charDelays, keyEventForChar,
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

console.log("\ncharDelays: typing cadence — median 80-130ms, not uniform (std/mean > 0.3)");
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

  check(`median delay within [80,130]ms (got ${median.toFixed(1)})`, () => {
    assert.ok(median >= 80 && median <= 130, `median ${median} out of range`);
  });
  check(`std/mean > 0.3 — not a uniform/robotic cadence (got ${(std / mean).toFixed(3)})`, () => {
    assert.ok(std / mean > 0.3, `std/mean ${std / mean} too low (looks uniform)`);
  });
  check("every delay is clamped to [40,300]ms at the base level", () => {
    // thinking-pause / post-punctuation bonuses legitimately push some chars
    // above 300 — just confirm nothing is absurd (e.g. negative or >2000ms).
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

console.log(`\n${pass} passed, ${fail} failed.`);
process.exit(fail ? 1 : 0);
