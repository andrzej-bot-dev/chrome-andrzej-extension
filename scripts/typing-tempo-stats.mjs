#!/usr/bin/env node
// Quick dimension check for the fast-user typing tempo (task/typing-fast-tempo):
// prints min/max/median/total charDelays for a sample string, run with
// `node scripts/typing-tempo-stats.mjs`.
import { seededRng, charDelays } from "../lib/humanize.js";

const text = "phone case";
const rng = seededRng(42);
const delays = charDelays(text, { rng }).map((d) => d.delayMs);

const sorted = [...delays].sort((a, b) => a - b);
const median = sorted[Math.floor(sorted.length / 2)];
const total = delays.reduce((a, b) => a + b, 0);

console.log(`text: "${text}" (${text.length} chars)`);
console.log(`per-char delays (ms): ${delays.map((d) => d.toFixed(0)).join(", ")}`);
console.log(`min: ${Math.min(...delays).toFixed(1)}ms`);
console.log(`max: ${Math.max(...delays).toFixed(1)}ms`);
console.log(`median: ${median.toFixed(1)}ms`);
console.log(`total: ${total.toFixed(1)}ms (${(total / 1000).toFixed(2)}s to type "${text}")`);
