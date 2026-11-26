// content/visual-indicator.js
// Visual feedback when the agent is active: phantom cursor, glow border,
// stop button, and static "active in tab group" pill. Also drives the
// agent-action cursor overlay (move/click/type trace, independent of the
// agentActive-gated UI below) — see FLASH_CLICK/FLASH_TYPE.
//
// Adapted from Claude's agent-visual-indicator.js with Andrzej branding.
// Runs in ISOLATED world (needs chrome.runtime for stop button).

(() => {
  if (window.__ocxIndicatorInstalled) return;
  window.__ocxIndicatorInstalled = true;

  // State
  let glowBorder = null;       // outer glow div
  let phantomCursor = null;    // phantom cursor container
  let phantomStyled = null;    // styled (brand/glow) raster cursor layer
  let stopContainer = null;    // stop button container
  let staticPill = null;       // "active in tab group" pill
  let audioCtx = null;         // AudioContext for user gesture unlock
  let agentActive = false;     // is agent currently driving?
  let staticMode = false;      // is static indicator showing?
  let heartbeatInterval = null;
  let hideForToolUse = false;
  let hideStaticForToolUse = false;
  let lastCursorX = null;
  let lastCursorY = null;

  // agent-action cursor overlay: on/off toggle (default ON) + its own
  // auto-fade timer, independent of agentActive/staticMode above.
  let actionCursorEnabled = true;
  let actionHideTimer = null;
  try {
    chrome.storage?.local?.get(['actionCursorOverlay'], (r) => {
      if (r && r.actionCursorOverlay === false) actionCursorEnabled = false;
    });
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && 'actionCursorOverlay' in changes) {
        actionCursorEnabled = changes.actionCursorOverlay.newValue !== false;
      }
    });
  } catch { /* storage unavailable on some pages */ }

  // Brand color
  const BRAND = '#e8654f';
  const BRAND_GLOW = 'rgba(232, 101, 79, ';
  const BRAND_BG = '#1a1a2e';
  const BRAND_TEXT = '#ffffff';

  // Cursor arrow glyph, baked as raster PNGs (not inline SVG). On this
  // extension's long-running headless/kiosk chromium instances (Pi 5, V3D +
  // ANGLE/gles, --enable-gpu-rasterization), inline SVG <path> elements
  // degrade over time — fill color washes out by ~55% alpha or disappears
  // entirely from Page.captureScreenshot/tabs.captureVisibleTab, while plain
  // divs/raster images/CSS gradients render exactly. Two PNGs encode the
  // same shape as the old SVG paths (stroke+fill "halo" layer, then a
  // same-size top fill on top — i.e. the halo is the half-stroke-width band
  // left outside the top fill, same geometry SVG's centered stroke gave us):
  // CURSOR_PLAIN (white halo / #111 fill, used behind + during tool-use
  // dimming) and CURSOR_STYLED (brand halo / cream fill, glow via CSS
  // drop-shadow same as before — that's a compositor filter, independent of
  // the SVG rasterizer bug). Display size matches the old SVG (32x42,
  // viewBox 0 0 20 26); PAD covers the halo bleed that SVG's overflow:visible
  // used to give us for free.
  const CURSOR_W = 32, CURSOR_H = 42, CURSOR_PAD = 4;
  const CURSOR_PADDED_W = CURSOR_W + 2 * CURSOR_PAD;
  const CURSOR_PADDED_H = CURSOR_H + 2 * CURSOR_PAD;
  const CURSOR_PLAIN_PNG = 'data:image/png;base64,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';
  const CURSOR_STYLED_PNG = 'data:image/png;base64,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';

  // Applies a style mutation once painting can happen, even in a hidden tab
  // where rAF is throttled/paused: races requestAnimationFrame against a
  // ~50ms setTimeout and runs on whichever fires first (idempotent via the
  // `done` guard so the loser is a no-op). Doesn't change visible-tab timing
  // since rAF still wins there well under 50ms.
  function applyAfterPaint(fn) {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      fn();
    };
    requestAnimationFrame(run);
    setTimeout(run, 50);
  }

  // ---------- styles ----------
  function injectStyles() {
    if (document.getElementById('ocx-indicator-styles')) return;
    const style = document.createElement('style');
    style.id = 'ocx-indicator-styles';
    style.textContent = `
      @keyframes ocx-pulse {
        0%, 100% { opacity: 0.5; }
        50% { opacity: 1; }
      }
      #ocx-glow-border-inner {
        animation: ocx-pulse 2s ease-in-out infinite;
      }
      @keyframes ocx-dot-pulse {
        0%, 100% { transform: scale(1); opacity: 0.3; }
        50% { transform: scale(1.1667); opacity: 0.6; }
      }
      @media (prefers-reduced-motion: reduce) {
        #ocx-glow-border-inner { animation: none; }
        #ocx-static-dot-halo { animation: none; }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- phantom cursor ----------
  function createPhantomCursor(x, y) {
    const cursor = document.createElement('div');
    cursor.id = 'ocx-phantom-cursor';
    cursor.setAttribute('aria-hidden', 'true');
    cursor.style.cssText = `
      position: fixed; top: 0; left: 0;
      pointer-events: none; z-index: 2147483646;
      transform: translate3d(${x}px, ${y}px, 0);
      transition: transform 180ms cubic-bezier(0.2, 0, 0, 1);
      will-change: transform;
    `;

    // Raster layers, both sized/positioned so the un-padded arrow tip lands
    // exactly at (0,0) of the cursor container (the old SVGs relied on
    // overflow:visible to bleed the stroke outside their box the same way).
    const layerCss = `
      position: absolute; top: -${CURSOR_PAD}px; left: -${CURSOR_PAD}px;
      width: ${CURSOR_PADDED_W}px; height: ${CURSOR_PADDED_H}px;
      background-repeat: no-repeat; background-size: 100% 100%;
    `;

    // White/dark outline variant (for dark backgrounds)
    const plain = document.createElement('div');
    plain.id = 'ocx-cursor-plain';
    // Sized well above a real OS cursor (~16-24px) so viewers can clearly
    // tell "this is the agent", not the system pointer.
    plain.style.cssText = layerCss + `background-image: url("${CURSOR_PLAIN_PNG}");`;

    // Styled variant (brand orange, with glow)
    phantomStyled = document.createElement('div');
    phantomStyled.id = 'ocx-cursor-styled';
    phantomStyled.style.cssText = layerCss + `background-image: url("${CURSOR_STYLED_PNG}");` +
      `filter: drop-shadow(0 0 4px ${BRAND_GLOW}0.9)) drop-shadow(0 0 10px ${BRAND_GLOW}0.45));`;

    cursor.appendChild(plain);
    cursor.appendChild(phantomStyled);
    return cursor;
  }

  function movePhantomCursor(x, y) {
    lastCursorX = x;
    lastCursorY = y;
    // Shown either because the full "agent driving" UI is active (agentActive,
    // managed by showAgentUI/hideAgentUI), or standalone via the action-cursor
    // toggle (default ON) — in the latter case it auto-fades shortly after the
    // last move/click/type, see scheduleActionHide().
    if (!agentActive && !actionCursorEnabled) return Promise.resolve();
    if (!agentActive) scheduleActionHide();
    if (!phantomCursor) {
      phantomCursor = createPhantomCursor(x, y);
      document.body.appendChild(phantomCursor);
      return Promise.resolve();
    }
    phantomCursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    if (document.hidden) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          phantomCursor?.removeEventListener('transitionend', finish);
          resolve();
        }
      };
      phantomCursor.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 220);
    });
  }

  function removePhantomCursor() {
    if (phantomCursor?.parentNode) {
      phantomCursor.parentNode.removeChild(phantomCursor);
    }
    phantomCursor = null;
    phantomStyled = null;
  }

  // ---------- agent-action cursor: auto-fade + click/type flashes ----------

  function clearActionHideTimer() {
    if (actionHideTimer) {
      clearTimeout(actionHideTimer);
      actionHideTimer = null;
    }
  }

  // Fades the standalone action cursor ~750ms after the last move/click/type —
  // but only when it isn't ALSO being held open by the persistent "agent
  // driving" UI (agentActive) or the static pill, which manage their own
  // cursor lifecycle via hideAgentUI/hideStaticPill.
  function scheduleActionHide(delayMs = 750) {
    clearActionHideTimer();
    actionHideTimer = setTimeout(() => {
      actionHideTimer = null;
      if (!agentActive && !staticMode) removePhantomCursor();
    }, delayMs);
  }

  function ensureActionCursor(x, y) {
    lastCursorX = x;
    lastCursorY = y;
    if (!phantomCursor) {
      phantomCursor = createPhantomCursor(x, y);
      document.body.appendChild(phantomCursor);
    } else {
      phantomCursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }
  }

  /** "Press" cue at a click point: an expanding ripple + a quick squash of
   *  the cursor glyph itself — so a viewer sees exactly where/when the agent
   *  clicked, not just where it's hovering. */
  function flashPressRipple(x, y) {
    const ripple = document.createElement('div');
    ripple.setAttribute('aria-hidden', 'true');
    ripple.style.cssText = `
      position: fixed; top: 0; left: 0; width: 44px; height: 44px;
      margin-left: -22px; margin-top: -22px; border-radius: 50%;
      pointer-events: none; z-index: 2147483645;
      transform: translate3d(${x}px, ${y}px, 0) scale(0.3);
      background: radial-gradient(circle, ${BRAND_GLOW}0.55) 0%, ${BRAND_GLOW}0) 70%);
      border: 2px solid ${BRAND};
      opacity: 0.9; will-change: transform, opacity;
      transition: transform 380ms cubic-bezier(0.2, 0, 0, 1), opacity 380ms ease-out;
    `;
    document.body.appendChild(ripple);
    applyAfterPaint(() => {
      ripple.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.7)`;
      ripple.style.opacity = '0';
    });
    setTimeout(() => ripple.remove(), 420);

    if (phantomCursor) {
      const prevTransition = phantomCursor.style.transition;
      phantomCursor.style.transition = 'transform 90ms ease-out';
      phantomCursor.style.transform = `translate3d(${x}px, ${y}px, 0) scale(0.8)`;
      setTimeout(() => {
        if (!phantomCursor) return;
        phantomCursor.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1)`;
        setTimeout(() => { if (phantomCursor) phantomCursor.style.transition = prevTransition || ''; }, 120);
      }, 100);
    }
  }

  /** Smaller pulse (no press-squash — there's no click point, just "typing is
   *  happening here") at the last known cursor position. */
  function flashTypePulse() {
    if (lastCursorX == null || lastCursorY == null) return;
    const x = lastCursorX, y = lastCursorY;
    const pulse = document.createElement('div');
    pulse.setAttribute('aria-hidden', 'true');
    pulse.style.cssText = `
      position: fixed; top: 0; left: 0; width: 26px; height: 26px;
      margin-left: -13px; margin-top: -13px; border-radius: 50%;
      pointer-events: none; z-index: 2147483645;
      transform: translate3d(${x}px, ${y}px, 0) scale(0.6);
      background: ${BRAND_GLOW}0.5); opacity: 0.85;
      transition: transform 320ms ease-out, opacity 320ms ease-out;
    `;
    document.body.appendChild(pulse);
    applyAfterPaint(() => {
      pulse.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.4)`;
      pulse.style.opacity = '0';
    });
    setTimeout(() => pulse.remove(), 360);
  }

  // ---------- glow border ----------
  function showGlowBorder() {
    injectStyles();
    if (glowBorder) {
      glowBorder.style.display = '';
    } else {
      glowBorder = document.createElement('div');
      glowBorder.id = 'ocx-glow-border';
      glowBorder.style.cssText = `
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        pointer-events: none; z-index: 2147483646;
        opacity: 0; transition: opacity 0.3s ease-in-out;
      `;
      const inner = document.createElement('div');
      inner.id = 'ocx-glow-border-inner';
      inner.style.cssText = `
        position: absolute; inset: 0; will-change: opacity;
        box-shadow:
          inset 0 0 15px ${BRAND_GLOW}0.7),
          inset 0 0 25px ${BRAND_GLOW}0.5),
          inset 0 0 35px ${BRAND_GLOW}0.2);
      `;
      glowBorder.appendChild(inner);
      document.body.appendChild(glowBorder);
    }
    applyAfterPaint(() => {
      if (glowBorder) glowBorder.style.opacity = '1';
    });
  }

  function hideGlowBorder() {
    if (!agentActive && !staticMode && glowBorder) {
      glowBorder.style.opacity = '0';
      setTimeout(() => {
        if (!agentActive && !staticMode && glowBorder?.parentNode) {
          glowBorder.parentNode.removeChild(glowBorder);
          glowBorder = null;
        }
      }, 300);
    }
  }

  // ---------- stop button ----------
  function createStopButton() {
    const container = document.createElement('div');
    container.id = 'ocx-stop-container';
    container.style.cssText = `
      position: fixed; bottom: 16px; left: 50%;
      transform: translateX(-50%);
      display: flex; justify-content: center; align-items: center;
      pointer-events: none; z-index: 2147483647;
    `;
    const btn = document.createElement('button');
    btn.id = 'ocx-stop-button';
    // CSS circle+square "stop" glyph instead of an inline SVG path — same
    // reasoning as the phantom cursor rewrite.
    btn.innerHTML = `
      <span style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border:2px solid currentColor;border-radius:50%;box-sizing:border-box;margin-right:12px;vertical-align:middle;flex-shrink:0;">
        <span style="width:6px;height:6px;border-radius:2px;background:currentColor;"></span>
      </span>
      <span style="vertical-align: middle;">Stop Andrzej</span>
    `;
    btn.style.cssText = `
      position: relative; transform: translateY(100px);
      padding: 12px 16px; background: ${BRAND_BG}; color: ${BRAND_TEXT};
      border: 0.5px solid rgba(255, 255, 255, 0.2); border-radius: 12px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 14px; font-weight: 600; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center;
      box-shadow: 0 40px 80px ${BRAND_GLOW}0.24), 0 4px 14px ${BRAND_GLOW}0.24);
      transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
      opacity: 0; user-select: none; pointer-events: auto;
      white-space: nowrap; margin: 0 auto;
    `;
    btn.addEventListener('mouseenter', () => {
      if (agentActive) btn.style.background = '#2a2a3e';
    });
    btn.addEventListener('mouseleave', () => {
      if (agentActive) btn.style.background = BRAND_BG;
    });
    btn.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ __ocx: true, cmd: 'STOP_AGENT' });
      } catch { /* ignore */ }
    });
    container.appendChild(btn);
    return container;
  }

  function showAgentUI() {
    showGlowBorder();
    if (!stopContainer) {
      stopContainer = createStopButton();
      document.body.appendChild(stopContainer);
    } else {
      stopContainer.style.display = '';
    }
    // Show phantom cursor at center if not yet positioned
    if (!phantomCursor && lastCursorX == null) {
      lastCursorX = Math.round(window.innerWidth / 2);
      lastCursorY = Math.round(window.innerHeight / 2);
    }
    if (phantomStyled) phantomStyled.style.display = '';
    applyAfterPaint(() => {
      const btn = stopContainer?.querySelector('#ocx-stop-button');
      if (btn) {
        btn.style.transform = 'translateY(0)';
        btn.style.opacity = '1';
      }
    });
  }

  function hideAgentUI() {
    agentActive = false;
    clearActionHideTimer();
    hideGlowBorder();
    if (audioCtx?.suspend) audioCtx.suspend().catch(() => {});
    if (staticMode) {
      // Static mode: just hide stop button and cursor
      if (stopContainer?.parentNode) {
        stopContainer.parentNode.removeChild(stopContainer);
        stopContainer = null;
      }
      removePhantomCursor();
      return;
    }
    // Animate out stop button
    if (stopContainer) {
      const btn = stopContainer.querySelector('#ocx-stop-button');
      if (btn) {
        btn.style.transform = 'translateY(100px)';
        btn.style.opacity = '0';
      }
      setTimeout(() => {
        if (!agentActive && stopContainer?.parentNode) {
          stopContainer.parentNode.removeChild(stopContainer);
          stopContainer = null;
        }
      }, 300);
    }
    setTimeout(() => {
      if (!agentActive) removePhantomCursor();
    }, 300);
  }

  // ---------- static pill ("active in tab group") ----------
  function createStaticPill() {
    const pill = document.createElement('div');
    pill.id = 'ocx-static-indicator';
    // CSS circles (pulsing halo + solid core) instead of an inline SVG with
    // <animate> — same reasoning as the phantom cursor rewrite. The close
    // button's "X" is two rotated divs instead of an SVG stroke path.
    pill.innerHTML = `
      <span style="position:relative;width:16px;height:16px;display:inline-block;vertical-align:middle;flex-shrink:0;margin-right:8px;">
        <span id="ocx-static-dot-halo" style="position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:${BRAND};opacity:0.3;animation:ocx-dot-pulse 2s ease-in-out infinite;"></span>
        <span style="position:absolute;top:5px;left:5px;width:6px;height:6px;border-radius:50%;background:${BRAND};"></span>
      </span>
      <span style="vertical-align:middle;color:${BRAND_TEXT};font-size:14px;display:inline-block;">
        Andrzej is active in this tab group
      </span>
      <div style="display:inline-block;width:0.5px;height:32px;background:rgba(255,255,255,0.15);margin:0 8px;vertical-align:middle;"></div>
      <button id="ocx-static-close" style="position:relative;display:inline-flex;align-items:center;justify-content:center;padding:6px;background:transparent;border:none;cursor:pointer;pointer-events:auto;vertical-align:middle;width:32px;height:32px;border-radius:8px;transition:background 0.2s;">
        <span style="position:relative;width:20px;height:20px;display:block;">
          <span style="position:absolute;top:50%;left:50%;width:14px;height:1.5px;border-radius:1px;background:${BRAND_TEXT};transform:translate(-50%,-50%) rotate(45deg);"></span>
          <span style="position:absolute;top:50%;left:50%;width:14px;height:1.5px;border-radius:1px;background:${BRAND_TEXT};transform:translate(-50%,-50%) rotate(-45deg);"></span>
        </span>
      </button>
    `;
    pill.style.cssText = `
      position: fixed; bottom: 16px; left: 50%;
      transform: translateX(-50%);
      display: inline-flex; align-items: center; justify-content: center;
      padding: 6px 6px 6px 16px; background: ${BRAND_BG};
      border: 0.5px solid rgba(255, 255, 255, 0.15); border-radius: 14px;
      box-shadow: 0 40px 80px 0 rgba(0, 0, 0, 0.25);
      z-index: 2147483647; pointer-events: none;
      white-space: nowrap; user-select: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    `;
    const closeBtn = pill.querySelector('#ocx-static-close');
    if (closeBtn) {
      closeBtn.addEventListener('mouseenter', () => { closeBtn.style.background = 'rgba(255,255,255,0.1)'; });
      closeBtn.addEventListener('mouseleave', () => { closeBtn.style.background = 'transparent'; });
      closeBtn.addEventListener('click', async () => {
        try {
          await chrome.runtime.sendMessage({ __ocx: true, cmd: 'DISMISS_STATIC_INDICATOR' });
        } catch { /* ignore */ }
        hideStaticPill();
      });
    }
    return pill;
  }

  function showStaticPill() {
    staticMode = true;
    showGlowBorder();
    if (!staticPill) {
      staticPill = createStaticPill();
      document.body.appendChild(staticPill);
    } else {
      staticPill.style.display = '';
    }
    // Start heartbeat
    if (!heartbeatInterval) {
      heartbeatInterval = setInterval(async () => {
        try {
          const resp = await chrome.runtime.sendMessage({ __ocx: true, cmd: 'STATIC_HEARTBEAT' });
          if (!resp?.ok) hideStaticPill();
        } catch {
          hideStaticPill();
        }
      }, 5000);
    }
  }

  function hideStaticPill() {
    staticMode = false;
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    if (staticPill?.parentNode) {
      staticPill.parentNode.removeChild(staticPill);
      staticPill = null;
    }
    hideGlowBorder();
  }

  // ---------- visibility change handler ----------
  // Re-asserts the active UI on every visibility flip (not just "became
  // visible") — the overlay must exist in the DOM whether or not the tab is
  // visible, since Page.captureScreenshot renders hidden-tab content too.
  function onVisibilityChange() {
    if (hideForToolUse || hideStaticForToolUse) return;
    if (agentActive) showAgentUI();
    if (staticMode) showStaticPill();
  }

  // ---------- message handler ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.__ocx !== true) return false;

    switch (msg.cmd) {
      case 'SHOW_INDICATORS':
        agentActive = true;
        // Unlock audio on user gesture
        try {
          if (!audioCtx) {
            audioCtx = new AudioContext();
            const gain = audioCtx.createGain();
            gain.gain.value = 0;
            gain.connect(audioCtx.destination);
            const src = audioCtx.createConstantSource();
            src.connect(gain);
            src.start();
          }
          audioCtx.resume().catch(() => {});
        } catch { /* ignore */ }
        showAgentUI();
        sendResponse({ ok: true });
        return false;

      case 'HIDE_INDICATORS':
        hideAgentUI();
        sendResponse({ ok: true });
        return false;

      case 'UPDATE_CURSOR':
        if (msg.x != null && msg.y != null) {
          movePhantomCursor(msg.x, msg.y).then(() => sendResponse({ ok: true }));
          return true; // async
        }
        sendResponse({ ok: true });
        return false;

      case 'FLASH_CLICK':
        if (actionCursorEnabled) {
          if (msg.x != null && msg.y != null) {
            ensureActionCursor(msg.x, msg.y);
            flashPressRipple(msg.x, msg.y);
          }
          scheduleActionHide();
        }
        sendResponse({ ok: true });
        return false;

      case 'FLASH_TYPE':
        if (actionCursorEnabled) {
          flashTypePulse();
          scheduleActionHide();
        }
        sendResponse({ ok: true });
        return false;

      case 'SHOW_PILL':
        showStaticPill();
        sendResponse({ ok: true });
        return false;

      case 'HIDE_PILL':
        hideStaticPill();
        sendResponse({ ok: true });
        return false;

      case 'HIDE_FOR_TOOL_USE':
        hideForToolUse = agentActive;
        hideStaticForToolUse = staticMode;
        if (glowBorder) glowBorder.style.display = 'none';
        if (stopContainer) stopContainer.style.display = 'none';
        if (phantomStyled) phantomStyled.style.display = 'none';
        if (staticPill && staticMode) staticPill.style.display = 'none';
        sendResponse({ ok: true });
        return false;

      case 'SHOW_AFTER_TOOL_USE':
        if (hideForToolUse && glowBorder) glowBorder.style.display = '';
        if (hideForToolUse && stopContainer) stopContainer.style.display = '';
        if (phantomStyled) phantomStyled.style.display = '';
        if (hideStaticForToolUse && staticPill) staticPill.style.display = '';
        hideForToolUse = false;
        hideStaticForToolUse = false;
        onVisibilityChange();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });

  document.addEventListener('visibilitychange', onVisibilityChange);

  // Cleanup on page unload
  window.addEventListener('beforeunload', () => {
    clearActionHideTimer();
    hideAgentUI();
    hideStaticPill();
    removePhantomCursor();
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  });
})();
