#!/usr/bin/env node
// Deterministic unit test for lib/tools.js's checkoutBlockFor() zero-checkout
// guard — specifically the "drag" branch (humanDrag could otherwise reach
// the same confirm-order/payment-slider interactions as click/fill without
// ever being checked). Plain assertions + a tiny runner (no test framework
// dependency, same convention as scripts/humanize.test.mjs) — run with
// `node scripts/checkout-block.test.mjs`. Exits non-zero on any failure.
//
// lib/tools.js references the `chrome` global at module scope (chrome.debugger
// listeners in cdp.js), so a minimal stub is installed before the dynamic
// import — checkoutBlockFor() itself never touches chrome.* directly, it only
// calls this.getTargetTab()/this.cdp.getElementCoords(), which we fake below.
import assert from "node:assert/strict";

globalThis.chrome = { debugger: { onDetach: { addListener() {} }, onEvent: { addListener() {} } } };

const { BrowserTools } = await import("../lib/tools.js");

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok — ${name}`); }
  catch (e) { fail++; console.error(`  FAIL — ${name}\n    ${e.message}`); }
}

/** Fake `this` for checkoutBlockFor() — real BrowserTools methods, fake tab/cdp. */
function fakeCtx({ url = "https://shop.example.com/cart", elementDescs = {}, blockCheckout = true } = {}) {
  return {
    policy: { blockCheckout },
    getTargetTab: async () => ({ id: 1, url }),
    cdp: {
      getElementCoords: async (tabId, ref) => {
        const desc = elementDescs[ref];
        return desc ? { ok: true, desc } : { ok: false };
      },
    },
  };
}

const block = (ctx, tool, args) => BrowserTools.prototype.checkoutBlockFor.call(ctx, tool, args);

console.log("checkoutBlockFor: drag guard");
{
  await check("coordinate-only drag on a checkout URL is blocked", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/checkout/payment" });
    const res = await block(ctx, "drag", { fromX: 10, fromY: 10, toX: 200, toY: 10 });
    assert.ok(res?.blocked, "expected blocked:true");
    assert.match(res.error, /checkout\/payment/);
  });

  await check("drag whose toRef resolves to a 'Place order' element is blocked even on a non-checkout URL", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/cart", elementDescs: { "e5": "Place order button" } });
    const res = await block(ctx, "drag", { fromRef: "e1", toRef: "e5" });
    assert.ok(res?.blocked, "expected blocked:true");
  });

  await check("drag whose fromRef resolves to a payment element is blocked", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/cart", elementDescs: { "e1": "Payment amount slider" } });
    const res = await block(ctx, "drag", { fromRef: "e1", toX: 50, toY: 50 });
    assert.ok(res?.blocked, "expected blocked:true");
  });

  await check("ordinary drag on an ordinary page/elements is NOT blocked", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/wishlist", elementDescs: { "e1": "Photo thumbnail", "e2": "Album slot 3" } });
    const res = await block(ctx, "drag", { fromRef: "e1", toRef: "e2" });
    assert.equal(res, null);
  });

  await check("drag is NOT blocked when blockCheckout policy is off, even on a checkout URL", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/checkout", blockCheckout: false });
    const res = await block(ctx, "drag", { fromX: 1, fromY: 1, toX: 2, toY: 2 });
    assert.equal(res, null);
  });

  await check("unresolvable refs (cdp lookup fails) fail open rather than throwing", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/wishlist" }); // elementDescs empty -> getElementCoords returns {ok:false}
    const res = await block(ctx, "drag", { fromRef: "e404", toRef: "e405" });
    assert.equal(res, null);
  });
}

console.log("checkoutBlockFor: click/fill guard (regression — pre-existing behavior)");
{
  await check("click on an element resolving to checkout text is still blocked", async () => {
    const ctx = fakeCtx({ url: "https://shop.example.com/cart", elementDescs: { "e9": "Submit order" } });
    const res = await block(ctx, "click", { ref: "e9" });
    assert.ok(res?.blocked, "expected blocked:true");
  });
}

console.log("checkoutBlockFor: new_tab guard — BLOCKER FIX, new_tab must clear the same URL check as navigate");
{
  await check("new_tab to a checkout-looking URL is blocked, same as navigate", async () => {
    const ctx = fakeCtx();
    const res = await block(ctx, "new_tab", { url: "https://shop.example.com/checkout/payment" });
    assert.ok(res?.blocked, "expected blocked:true");
    assert.match(res.error, /checkout\/payment/);
  });

  await check("new_tab to an ordinary URL is NOT blocked", async () => {
    const ctx = fakeCtx();
    const res = await block(ctx, "new_tab", { url: "https://shop.example.com/wishlist" });
    assert.equal(res, null);
  });

  await check("new_tab checkout block is NOT applied when blockCheckout policy is off", async () => {
    const ctx = fakeCtx({ blockCheckout: false });
    const res = await block(ctx, "new_tab", { url: "https://shop.example.com/checkout/payment" });
    assert.equal(res, null);
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
