// tab-stream: helpers that keep a frame and the viewport size reported with it
// consistent (lib/stream.js). No chrome.* — unit-tested in
// scripts/stream-capture.test.mjs.

/** Pixel size of a base64 PNG/JPEG, read from its header (no decode). Null if
 *  the header can't be parsed. */
export function imageSize(b64, fmt) {
  if (!b64) return null;
  for (const chars of [4096, 65536, b64.length]) {
    const size = sizeFromBytes(headBytes(b64, chars), fmt);
    if (size) return size;
    if (chars >= b64.length) break;
  }
  return null;
}

function headBytes(b64, chars) {
  // (a multiple of 4 base64 chars decodes on its own)
  const n = Math.min(b64.length, chars) & ~3;
  let bin;
  try { bin = atob(b64.slice(0, n)); } catch { return new Uint8Array(0); }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function sizeFromBytes(b, fmt) {
  const isPng = b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (isPng) {
    const u32 = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    return { width: u32(16), height: u32(20) };
  }
  if (fmt === "png" || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  // JPEG: walk the segments up to the first start-of-frame marker.
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) { o++; continue; }
    const marker = b[o + 1];
    if (marker === 0xff) { o++; continue; } // fill byte
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { height: (b[o + 5] << 8) | b[o + 6], width: (b[o + 7] << 8) | b[o + 8] };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { o += 2; continue; } // no payload
    o += 2 + ((b[o + 2] << 8) | b[o + 3]);
  }
  return null;
}

/** The "Extension is debugging this browser" infobar takes ~56 CSS px off the
 *  viewport height when it appears and gives them back when it goes. A height
 *  change up to this much at an unchanged width is treated as that flip. */
export const INFOBAR_FLIP_MAX_PX = 80;

/**
 * The frame size (CSS px) a native tab's stream should have, given the size
 * pinned so far and the viewport measured now. Frames keep the size WITH the
 * infobar: a viewport an infobar taller than the pinned size (the bar went
 * away) leaves the pin alone — the frame is cropped to it (cropTop), same
 * origin, same scale, so frame px still map 1:1 onto viewport px. A shorter
 * viewport pins anew (a frame cannot show more than the viewport holds), and
 * so does any other change — a real resize.
 */
export function resolveFrameSpace(pinned, vp) {
  if (!vp || !(vp.w > 0) || !(vp.h > 0)) return pinned || null;
  if (pinned && pinned.w === vp.w && vp.h >= pinned.h && vp.h - pinned.h <= INFOBAR_FLIP_MAX_PX) return pinned;
  return { w: vp.w, h: vp.h };
}

/** Does a bitmap of `size` px show a `css` px viewport at device scale `dsf`? (±2 px for rounding) */
export function frameMatches(size, css, dsf = 1) {
  if (!size || !css) return false;
  return Math.abs(size.width - css.w * dsf) <= 2 && Math.abs(size.height - css.h * dsf) <= 2;
}

/** Does a bitmap of `size` px have the aspect ratio of a `css` px viewport,
 *  whatever the device scale? Returns that scale, or 0 when it doesn't. */
export function uniformScale(size, css) {
  if (!size || !css || !(css.w > 0) || !(css.h > 0)) return 0;
  const sx = size.width / css.w, sy = size.height / css.h;
  return Math.abs(size.height - css.h * sx) <= 2 + sx && sx > 0 && sy > 0 ? sx : 0;
}

/**
 * The top `height` px of a base64 PNG/JPEG `width` px wide, re-encoded in the
 * same format — or null where that cannot be done (no canvas in this context,
 * undecodable image). The stream crops frames HERE rather than with a
 * Page.captureScreenshot `clip`: a clip makes Chrome resize the tab's emulated
 * view for the duration of the capture, and a clipped capture that meets a
 * window resize (the infobar sliding in or out — exactly when a crop is
 * wanted) never answers and takes the tab's later captures down with it.
 */
export async function cropTop(b64, fmt, quality, width, height) {
  if (typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") return null;
  try {
    const type = fmt === "png" ? "image/png" : "image/jpeg";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bitmap = await createImageBitmap(new Blob([bytes], { type }), 0, 0, width, height);
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const blob = await canvas.convertToBlob(fmt === "png" ? { type } : { type, quality: Math.min(1, Math.max(0.01, (quality || 80) / 100)) });
    const out = new Uint8Array(await blob.arrayBuffer());
    let str = "";
    for (let i = 0; i < out.length; i += 0x8000) str += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
    return btoa(str);
  } catch { return null; }
}
