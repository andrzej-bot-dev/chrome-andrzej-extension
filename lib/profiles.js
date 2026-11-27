// viewport-profiles: viewport / resolution emulation profiles (extension half).
//
// The daemon owns the profile CATALOG (4 profiles: desktop, desktop-1366,
// phone-android, tablet-android) and is the single source of truth — it
// delivers the full resolved profile object two ways:
//   1. on every task dispatch message ({profileId, profile})
//   2. on the domain-skills WS reply ({profiles:[<full catalog>]})
// This module never invents a profile; it only APPLIES a catalog entry to a
// CDP session (device-metrics + UA + touch emulation), and normalizes back to
// a plain desktop fingerprint when the active profile is `desktop`/native.
//
// All CDP traffic goes through whatever send helper the caller's CDPController
// exposes (cdp.send(tabId, method, params)) — this module never opens its own
// debugger connection.

/** The real Chrome major version at runtime — prefers the structured
 *  navigator.userAgentData.brands list (find the Chromium / Google Chrome
 *  brand), falls back to a regex over navigator.userAgent. Returns a string
 *  (the {MAJOR} substitution is textual). */
export function realChromeMajor() {
  try {
    const brands = (typeof navigator !== "undefined" && navigator.userAgentData?.brands) || null;
    if (Array.isArray(brands)) {
      const b = brands.find((x) => x.brand === "Chromium" || x.brand === "Google Chrome");
      if (b?.version) return String(b.version).split(".")[0];
    }
  } catch { /* userAgentData unavailable — fall through to the regex */ }
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const m = ua.match(/Chrome\/(\d+)/);
  return m ? m[1] : "120"; // last-ditch default — a real extension always has one of the two above
}

/** The real, un-overridden Chrome UA string (used to RESTORE a session that we
 *  previously poisoned with an emulated UA). Read fresh so a mid-session
 *  restore always reflects the actual browser. */
function realUserAgent() {
  return (typeof navigator !== "undefined" && navigator.userAgent) || "";
}

/** Build a UA-Client-Hints brand list keyed to `major`. Mirrors the REAL
 *  navigator.userAgentData.brands names (same brands the live browser sends —
 *  low entropy, version-matched to the real major), degrading to a single
 *  Chromium brand when userAgentData isn't available. */
function buildBrands(major) {
  try {
    const real = (typeof navigator !== "undefined" && navigator.userAgentData?.brands) || null;
    if (Array.isArray(real) && real.length) {
      return real.map((b) => ({ brand: b.brand, version: String(major) }));
    }
  } catch { /* fall through to the minimal single-brand list */ }
  return [{ brand: "Chromium", version: String(major) }];
}

/**
 * Resolve a profile catalog entry's User-Agent override for CDP.
 *   - uaTemplate === null  -> returns null (NO UA override; keep the real UA —
 *     e.g. the `desktop-1366` metrics-only profile).
 *   - otherwise            -> {userAgent, userAgentMetadata} with the real
 *     Chrome major substituted into the template and the CH metadata built from
 *     the catalog's device-class facts + the real (version-matched) brand list.
 */
export function resolveUserAgent(entry) {
  if (!entry || entry.uaTemplate == null) return null;
  const major = realChromeMajor();
  const userAgent = String(entry.uaTemplate).replace("{MAJOR}", major);
  const brands = buildBrands(major);
  const m = entry.uaMetadata || {};
  const userAgentMetadata = {
    brands,
    fullVersionList: brands, // no getHighEntropyValues here — version-matched majors, per design
    platform: m.platform,
    platformVersion: m.platformVersion,
    architecture: m.architecture ?? "",
    model: m.model ?? "",
    mobile: !!m.mobile,
    bitness: m.bitness ?? "",
    wow64: !!m.wow64,
  };
  return { userAgent, userAgentMetadata };
}

/** Emulation.setDeviceMetricsOverride params of an emulated catalog entry. */
export function deviceMetricsParams(entry) {
  const cv = entry.cssViewport || {};
  return {
    mobile: !!entry.mobile,
    width: cv.width,
    height: cv.height,
    deviceScaleFactor: entry.dsf,
    screenWidth: entry.screenWidth,
    screenHeight: entry.screenHeight,
    screenOrientation: { type: "portraitPrimary", angle: 0 },
  };
}

// Tabs whose UA we actively overrode — so a later normalize knows it must
// RESTORE the real UA (CDP has no "clear" for setUserAgentOverride). A tab we
// never overrode is left completely untouched on normalize (minimal blast
// radius: a plain desktop task never disturbs the real UA-CH headers).
const uaOverriddenTabs = new Set();

/**
 * Apply `entry` to the CDP session for `tabId`.
 *   - native (desktop) OR no entry -> NORMALIZE: clear device-metrics, disable
 *     touch, and restore the real UA iff we'd previously overridden it. Safe to
 *     call unconditionally at task start — never assumes prior state, so a
 *     stale phone UA/metrics from an earlier run can't poison a desktop task.
 *   - emulated profile -> device-metrics + (optional) UA override + touch.
 * Returns {applied, native} for observability. Never opens its own debugger —
 * uses the caller's cdp.send.
 */
export async function applyProfile(cdp, tabId, entry) {
  const native = !entry || entry.native === true;
  if (native) {
    await cdp.send(tabId, "Emulation.clearDeviceMetricsOverride", {});
    if (uaOverriddenTabs.has(tabId)) {
      await cdp.send(tabId, "Emulation.setUserAgentOverride", { userAgent: realUserAgent() });
      uaOverriddenTabs.delete(tabId);
    }
    await cdp.send(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false });
    // E1 (review sugestia): touch-profiles wlaczaja EmitTouchEventsForMouse —
    // desktop normalize musi to explicite wylaczyc, inaczej po tasku phone
    // na tym samym tabie mysz dalej emituje touch-eventy.
    await cdp.send(tabId, "Emulation.setEmitTouchEventsForMouse", { enabled: false });
    return { applied: "desktop", native: true };
  }

  await cdp.send(tabId, "Emulation.setDeviceMetricsOverride", deviceMetricsParams(entry));

  const ua = resolveUserAgent(entry);
  if (ua) {
    await cdp.send(tabId, "Emulation.setUserAgentOverride", {
      userAgent: ua.userAgent,
      // acceptLanguage intentionally omitted — leave the session's current/
      // default Accept-Language untouched (do NOT change it).
      platform: entry.uaMetadata?.platform,
      userAgentMetadata: ua.userAgentMetadata,
    });
    uaOverriddenTabs.add(tabId);
  }

  await cdp.send(tabId, "Emulation.setTouchEmulationEnabled", {
    enabled: !!entry.touch,
    maxTouchPoints: entry.maxTouchPoints,
  });
  if (entry.touch) {
    await cdp.send(tabId, "Emulation.setEmitTouchEventsForMouse", { enabled: true });
  }
  return { applied: entry.id, native: false };
}

/** Built-in fallback used only when a task dispatch carries neither a `profile`
 *  object nor a catalog-resolvable `profileId` — a plain desktop normalize. */
export const DESKTOP_NATIVE = { id: "desktop", native: true };
