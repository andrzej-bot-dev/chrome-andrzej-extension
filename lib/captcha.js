// Captcha / bot-wall detection — markers ported from
// ~/projekty/chat-app/server/lib/recorder.js:59-69 (Dawid's existing,
// battle-tested signal list for Cloudflare/DataDome/reCAPTCHA/hCaptcha/
// slider-captcha interstitials). Pure text matching — no chrome.* deps, so
// it's unit-testable and reusable from both the service worker and tests.

const SIGNALS = [
  [/just a moment/i, "Cloudflare \"Just a moment\""],
  [/verify you are human/i, "verify-you-are-human"],
  [/checking your browser/i, "checking-your-browser"],
  [/cf-chl/i, "cf-chl"],
  [/x5sec/i, "x5sec"],
  [/_____tmd_____/i, "tmd slider (Alibaba/Taobao)"],
  [/datadome/i, "datadome"],
  [/press\s*(&|and)?\s*hold/i, "press-and-hold slider"],
  [/unusual traffic/i, "unusual-traffic (Google)"],
  [/g-recaptcha|recaptcha/i, "reCAPTCHA"],
  [/hcaptcha/i, "hCaptcha"],
  [/captcha-delivery/i, "captcha-delivery (DataDome)"],
  [/turnstile/i, "Cloudflare Turnstile"],
];

/**
 * Scan a page's title/body text/iframe srcs for a known captcha/bot-wall
 * signal. Returns the signal name, or null if none matched.
 * @param {{title?: string, bodyText?: string, iframeSrcs?: string[]}} scan
 */
export function detectCaptchaSignal(scan) {
  const haystack = [scan?.title || "", scan?.bodyText || "", ...(scan?.iframeSrcs || [])].join(" \n ");
  for (const [re, name] of SIGNALS) {
    if (re.test(haystack)) return name;
  }
  return null;
}

export { SIGNALS };
