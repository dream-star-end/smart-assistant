"""DOM, mobile, and full-page accessibility JS probes for site_visual_qa.py."""

DESKTOP_DOM_CHECK_JS = r"""() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const sw = document.documentElement ? document.documentElement.scrollWidth : 0;
  const sh = Math.max(
    document.documentElement ? document.documentElement.scrollHeight : 0,
    document.body ? document.body.scrollHeight : 0
  );
  const isVisible = (el) => {
    if (!el) return false;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const brokenImages = [];
  const overseasRe = /(?:images\.unsplash\.com|source\.unsplash\.com|images\.pexels\.com|upload\.wikimedia\.org|image\.pollinations\.ai)/i;
  const overseasImageSet = new Set();
  const allImgs = Array.from(document.images || []);
  for (const img of allImgs) {
    const src = img.currentSrc || img.src || img.getAttribute('src') || '';
    if (overseasRe.test(src)) overseasImageSet.add(src);
    const srcset = img.getAttribute('srcset') || '';
    if (overseasRe.test(srcset)) overseasImageSet.add(srcset.slice(0, 140));
    if (!img.complete || img.naturalWidth === 0) {
      brokenImages.push(src || '<unnamed-image>');
    }
  }
  for (const srcEl of Array.from(document.querySelectorAll('source[srcset], source[src]'))) {
    const u = srcEl.getAttribute('srcset') || srcEl.getAttribute('src') || '';
    if (overseasRe.test(u)) overseasImageSet.add(u.slice(0, 140));
  }
  const fontRe = /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net)/i;
  const externalFontSet = new Set();
  for (const link of Array.from(document.querySelectorAll('link[href]'))) {
    const href = link.getAttribute('href') || link.href || '';
    if (fontRe.test(href)) externalFontSet.add(href);
  }
  for (const st of Array.from(document.querySelectorAll('style'))) {
    const cssText = st.textContent || '';
    for (const u of cssText.match(/https?:\/\/[^\s"'()]+/gi) || []) {
      if (fontRe.test(u)) externalFontSet.add(u);
      if (overseasRe.test(u)) overseasImageSet.add(u);
    }
  }
  for (const sheet of Array.from(document.styleSheets || [])) {
    try {
      if (sheet.href && fontRe.test(sheet.href)) externalFontSet.add(sheet.href);
      for (const rule of Array.from(sheet.cssRules || [])) {
        for (const u of (rule.cssText || '').match(/https?:\/\/[^\s"'()]+/gi) || []) {
          if (fontRe.test(u)) externalFontSet.add(u);
          if (overseasRe.test(u)) overseasImageSet.add(u);
        }
      }
    } catch (_) {}
  }
  const h1List = Array.from(document.querySelectorAll('h1'));
  const h1El = h1List.find(isVisible) || h1List[0] || null;
  let h1Text = '';
  let h1AboveFold = false;
  if (h1El) {
    h1Text = (h1El.innerText || h1El.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (isVisible(h1El)) {
      const r = h1El.getBoundingClientRect();
      h1AboveFold = r.top >= -4 && r.bottom <= vh + 4;
    }
  }
  const ctaSeen = new Set();
  const ctaCandidates = [];
  for (const sel of ['main button', 'main a[href]', 'section button', 'section a[href]', 'button', '[role="button"]', 'input[type="submit"]', 'a.btn', 'a.button', 'a.cta']) {
    for (const el of Array.from(document.querySelectorAll(sel))) {
      if (ctaSeen.has(el) || !isVisible(el)) continue;
      ctaSeen.add(el);
      const tag = (el.tagName || '').toLowerCase();
      const cs = window.getComputedStyle(el);
      if (tag === 'a' && cs.display === 'inline' && !/(?:btn|button|cta|primary)/i.test(typeof el.className === 'string' ? el.className : '')) continue;
      ctaCandidates.push(el);
    }
  }
  let primaryCtaAboveFold = null;
  let primaryCtaText = '';
  if (ctaCandidates.length > 0) {
    const above = ctaCandidates.find((el) => { const r = el.getBoundingClientRect(); return r.top >= -4 && r.bottom <= vh + 4; });
    const chosen = above || ctaCandidates[0];
    primaryCtaAboveFold = Boolean(above);
    primaryCtaText = (chosen.innerText || chosen.value || chosen.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  }
  const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
  const placeholderHits = [];
  for (const [label, re] of [['Lorem ipsum', /\blorem\s+ipsum\b/i], ['Acme Corp', /\bacme\s+corp\b/i], ['John Doe', /\bjohn\s+doe\b/i], ['Jane Doe', /\bjane\s+doe\b/i]]) {
    if (re.test(bodyText)) placeholderHits.push(label);
  }

  // ---- Interactive Integrity: dead links & suspicious orphan buttons ----
  const inlineScriptText = Array.from(document.querySelectorAll('script:not([src])'))
    .map((s) => s.textContent || '')
    .join('\n');
  const allLinks = Array.from(document.querySelectorAll('a'));
  const deadLinks = [];
  const jsVoidRe = /^javascript\s*:\s*(?:void\s*\(\s*0?\s*\)|;|\s*)*;?$/i;
  for (const a of allLinks) {
    if (!a.hasAttribute('href')) continue;
    const rawHref = (a.getAttribute('href') || '').trim();
    let reason = null;
    if (rawHref === '') reason = 'empty_href';
    else if (rawHref === '#') reason = 'hash_only';
    else if (jsVoidRe.test(rawHref)) reason = 'javascript_void';
    if (reason) {
      deadLinks.push({
        text: (a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60),
        href: rawHref || '""',
        reason
      });
    }
  }

  const interactiveAriaAttrs = ['aria-controls', 'aria-expanded', 'aria-pressed', 'aria-haspopup', 'aria-selected', 'popovertarget', 'commandfor'];
  const interactiveRoles = new Set(['tab', 'switch', 'menuitem', 'option', 'radio', 'checkbox', 'combobox']);
  const allButtons = Array.from(document.querySelectorAll('button'));
  const orphanButtons = [];
  for (const btn of allButtons) {
    if (btn.disabled || !isVisible(btn)) continue;
    const form = btn.closest('form');
    const btype = (btn.getAttribute('type') || (form ? 'submit' : 'button')).toLowerCase();
    if (form && (btype === 'submit' || btype === 'reset')) continue;
    const hasInlineOnclick = btn.hasAttribute('onclick') || typeof btn.onclick === 'function';
    const hasAriaWire = interactiveAriaAttrs.some((attr) => btn.hasAttribute(attr));
    const role = (btn.getAttribute('role') || '').toLowerCase();
    const hasRoleWire = interactiveRoles.has(role);
    const hasDataAttr = Array.from(btn.attributes || []).some(
      (a) => a.name.startsWith('data-') && !a.name.startsWith('data-oc-qa-')
    );
    const hasFrameworkClick = Object.keys(btn).some((k) => {
      if (k.startsWith('__reactProps') || k.startsWith('__reactEventHandlers')) {
        const props = btn[k];
        return Boolean(props && (typeof props.onClick === 'function' || typeof props.onPointerDown === 'function' || typeof props.onMouseDown === 'function'));
      }
      if (k === '_vei') {
        return Boolean(btn[k] && (btn[k].onClick || btn[k].onMousedown));
      }
      return k === '_x_dataStack' || k === '__vue__';
    });
    const idReferencedInScript = Boolean(
      btn.id && (inlineScriptText.includes(`'${btn.id}'`) || inlineScriptText.includes(`"${btn.id}"`) || inlineScriptText.includes(`#${btn.id}`))
    );
    if (!hasInlineOnclick && !hasAriaWire && !hasRoleWire && !hasDataAttr && !hasFrameworkClick && !idReferencedInScript) {
      const idx = orphanButtons.length;
      btn.setAttribute('data-oc-qa-orphan', `orphan-${idx}`);
      orphanButtons.push({
        id: btn.id || '',
        text: (btn.innerText || btn.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60),
        className: typeof btn.className === 'string' ? btn.className.slice(0, 80) : '',
        orphanId: `orphan-${idx}`
      });
    }
  }

  // ---- Slop markers + Extended Anti-Slop & Mid/Lower-Fold Degradation ----
  const slopMarkers = { glowBlobs: [], gradientH1: false, fontSynthesisWeightNone: false };
  const transitionAllSamples = [];
  const numberedSamples = [];
  const allDom = Array.from(document.querySelectorAll('*'));
  const scanLimit = Math.min(allDom.length, 900);

  const ownText = (el) => Array.from(el.childNodes || []).filter((n) => n.nodeType === 3).map((n) => n.textContent || '').join('').trim();
  const isCardLike = (el) => {
    if (!el || !isVisible(el)) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (['html', 'body', 'main', 'header', 'footer', 'nav', 'input', 'select', 'textarea', 'button', 'a', 'img', 'video', 'canvas', 'svg', 'picture', 'table', 'tr', 'td', 'th', 'dialog'].includes(tag)) return false;
    const cs = window.getComputedStyle(el);
    if (cs.position === 'fixed' || cs.position === 'absolute' || cs.display === 'inline' || cs.display === 'contents') return false;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (['menu', 'listbox', 'tablist', 'radiogroup', 'toolbar', 'dialog', 'alertdialog', 'tooltip'].includes(role)) return false;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/(?:^|[^a-z0-9])(?:dropdown|popover|tooltip|menu|modal|dialog)(?:[^a-z0-9]|$)/i.test(cls)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 40) return false;
    if (r.left <= 2 && r.width >= vw * 0.94 && r.height >= sh * 0.72) return false;
    const radius = parseFloat(cs.borderRadius || '0') || 0;
    const hasShadow = Boolean(cs.boxShadow && cs.boxShadow !== 'none');
    if (!hasShadow && radius < 4) return false;
    let borderSides = 0;
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
      if (cs[`border${s}Style`] !== 'none' && (parseFloat(cs[`border${s}Width`] || '0') || 0) >= 0.5) borderSides++;
    }
    const bg = cs.backgroundColor || '';
    const hasBg = Boolean(bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent');
    return hasShadow || borderSides >= 3 || (radius >= 6 && hasBg);
  };
  const showsBorderOrShadow = (el) => {
    const cs = window.getComputedStyle(el);
    if (cs.boxShadow && cs.boxShadow !== 'none') return true;
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
      if (cs[`border${s}Style`] !== 'none' && (parseFloat(cs[`border${s}Width`] || '0') || 0) >= 0.5) return true;
    }
    return false;
  };

  const nestedCards = [];
  for (let i = 0; i < scanLimit; i++) {
    const el = allDom[i];
    const cs = window.getComputedStyle(el);
    if (!cs) continue;
    const bgImg = cs.backgroundImage || '';
    if (bgImg && bgImg !== 'none' && overseasRe.test(bgImg)) {
      for (const u of bgImg.match(/https?:\/\/[^\s"'()]+/gi) || []) {
        if (overseasRe.test(u)) overseasImageSet.add(u);
      }
    }
    const bm = (cs.filter || '').match(/blur\(\s*(\d+(?:\.\d+)?)px\s*\)/i);
    if (bm && parseFloat(bm[1]) >= 40 && isVisible(el)) {
      slopMarkers.glowBlobs.push({ tag: (el.tagName || '').toLowerCase(), blurPx: parseFloat(bm[1]) });
    }
    if (cs.fontSynthesisWeight === 'none') slopMarkers.fontSynthesisWeightNone = true;

    if (isVisible(el)) {
      // Computed transition-property: all with non-zero duration
      const tp = (cs.transitionProperty || '').toLowerCase().split(',').map((s) => s.trim());
      const td = (cs.transitionDuration || '0s').split(',').map((s) => parseFloat(s) || 0);
      if (tp.some((p, idx) => p === 'all' && (td[idx % td.length] || 0) > 0)) {
        if (transitionAllSamples.length < 8) {
          transitionAllSamples.push({
            tag: (el.tagName || '').toLowerCase(),
            className: typeof el.className === 'string' ? el.className.slice(0, 60) : '',
            duration: cs.transitionDuration
          });
        }
      }
      // Numbered 01/02/03 badges
      const ot = ownText(el);
      if (ot.length >= 2 && ot.length <= 4 && /^0[1-9](?:[\s./—\-:])?$/.test(ot)) {
        numberedSamples.push(ot);
      }
      // Nested cards (inner bordered/shadowed card inside an outer card)
      if (nestedCards.length < 8 && isCardLike(el) && showsBorderOrShadow(el)) {
        const txtLen = (el.innerText || '').trim().length;
        const r = el.getBoundingClientRect();
        if (txtLen >= 10 && r.height >= 48) {
          let p = el.parentElement;
          while (p && p !== document.body) {
            if (isCardLike(p)) {
              const pr = p.getBoundingClientRect();
              if (pr.width > r.width + 8 && pr.height > r.height + 8) {
                nestedCards.push({
                  tag: (el.tagName || '').toLowerCase(),
                  className: typeof el.className === 'string' ? el.className.slice(0, 60) : '',
                  text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60)
                });
              }
              break;
            }
            p = p.parentElement;
          }
        }
      }
    }
  }
  for (const h1 of h1List) {
    const cs = window.getComputedStyle(h1);
    if (((cs.backgroundClip || cs.webkitBackgroundClip || '').toLowerCase()).includes('text')) slopMarkers.gradientH1 = true;
  }
  for (const st of Array.from(document.querySelectorAll('style'))) {
    if (/font-synthesis-weight\s*:\s*none\b/i.test(st.textContent || '')) slopMarkers.fontSynthesisWeightNone = true;
  }

  // Emoji abuse detection (headings + body)
  let emojiRe = null;
  try { emojiRe = new RegExp('\\p{Extended_Pictographic}', 'gu'); } catch (_) {}
  let headingEmojiCount = 0;
  let totalEmojiCount = 0;
  const emojiSamples = [];
  if (emojiRe) {
    for (const h of Array.from(document.querySelectorAll('h1, h2, h3, h4'))) {
      if (!isVisible(h)) continue;
      const t = (h.innerText || '').trim();
      const hits = t.match(emojiRe) || [];
      if (hits.length > 0) {
        headingEmojiCount += hits.length;
        if (emojiSamples.length < 5) emojiSamples.push({ tag: h.tagName.toLowerCase(), text: t.slice(0, 50), emojis: hits.slice(0, 4) });
      }
    }
    const allHits = bodyText.match(emojiRe) || [];
    totalEmojiCount = allHits.length;
  }
  const emojiFlagged = headingEmojiCount >= 2 || totalEmojiCount >= 5;

  // Uniform 3-column text-only card grids & consecutive text-only screens below fold
  const hasLargeMedia = (el) => {
    for (const m of Array.from(el.querySelectorAll('img, picture, video, canvas, svg'))) {
      if (!isVisible(m)) continue;
      const r = m.getBoundingClientRect();
      if (r.width >= 48 && r.height >= 48) return true;
    }
    for (const d of Array.from(el.querySelectorAll('*')).slice(0, 20)) {
      const cs = window.getComputedStyle(d);
      if (cs.backgroundImage && cs.backgroundImage.includes('url(')) {
        const r = d.getBoundingClientRect();
        if (r.width >= 48 && r.height >= 48) return true;
      }
    }
    return false;
  };
  let uniformThreeColGridCount = 0;
  let uniformThreeColTextCards = 0;
  for (const container of Array.from(document.querySelectorAll('section, div, ul, main')).slice(0, 300)) {
    if (!isVisible(container)) continue;
    const cs = window.getComputedStyle(container);
    if (!/^(grid|flex|inline-grid|inline-flex)$/.test(cs.display || '')) continue;
    const kids = Array.from(container.children || []).filter(isVisible);
    if (kids.length < 3) continue;
    const rects = kids.map((k) => ({ el: k, r: k.getBoundingClientRect() })).filter((x) => x.r.width >= 180 && x.r.height >= 80);
    if (rects.length < 3) continue;
    // Group kids into horizontal rows by top coordinate (within 20px)
    const rows = [];
    for (const item of rects) {
      let row = rows.find((rw) => Math.abs(rw[0].r.top - item.r.top) <= 20);
      if (!row) { row = []; rows.push(row); }
      row.push(item);
    }
    const threeColRows = rows.filter((rw) => {
      if (rw.length !== 3) return false;
      const avgW = (rw[0].r.width + rw[1].r.width + rw[2].r.width) / 3;
      const equalW = rw.every((x) => Math.abs(x.r.width - avgW) <= avgW * 0.12);
      const allTextOnly = rw.every((x) => !hasLargeMedia(x.el) && (x.el.innerText || '').trim().length >= 20);
      return equalW && allTextOnly;
    });
    if (threeColRows.length > 0) {
      uniformThreeColGridCount++;
      uniformThreeColTextCards += threeColRows.length * 3;
    }
  }

  // Consecutive below-fold screens with no large visual graphics
  const screenCount = Math.max(1, Math.ceil(sh / Math.max(vh, 1)));
  let maxConsecutiveTextScreens = 0;
  if (screenCount >= 3) {
    const mediaRects = [];
    for (const m of Array.from(document.querySelectorAll('img, picture, video, canvas, svg'))) {
      if (!isVisible(m)) continue;
      const r = m.getBoundingClientRect();
      if (r.width >= 64 && r.height >= 64) {
        mediaRects.push({ top: r.top + window.scrollY, bottom: r.bottom + window.scrollY });
      }
    }
    let run = 0;
    for (let sIdx = 1; sIdx < Math.min(screenCount, 12); sIdx++) {
      const y0 = sIdx * vh;
      const y1 = y0 + vh;
      const hasGraphic = mediaRects.some((mr) => mr.bottom > y0 && mr.top < y1);
      if (!hasGraphic) {
        run++;
        if (run > maxConsecutiveTextScreens) maxConsecutiveTextScreens = run;
      } else {
        run = 0;
      }
    }
  }
  const uniform3ColFlagged = uniformThreeColGridCount >= 2 || uniformThreeColTextCards >= 6;
  const antiSlopExtended = {
    nestedCards: { count: nestedCards.length, flagged: nestedCards.length > 0, samples: nestedCards.slice(0, 5) },
    emojiAbuse: { headingEmojiCount, totalEmojiCount, flagged: emojiFlagged, samples: emojiSamples },
    transitionAll: { count: transitionAllSamples.length, flagged: transitionAllSamples.length > 0, samples: transitionAllSamples.slice(0, 5) },
    numberedCardStack: { count: numberedSamples.length, flagged: numberedSamples.length >= 3, samples: numberedSamples.slice(0, 6) },
    uniformThreeColTextGrids: {
      gridCount: uniformThreeColGridCount,
      textOnlyCardCount: uniformThreeColTextCards,
      consecutiveTextOnlyScreens: maxConsecutiveTextScreens,
      pageHeightPx: sh,
      screenCount,
      flagged: uniform3ColFlagged
    }
  };
  antiSlopExtended.totalFlags = [
    antiSlopExtended.nestedCards.flagged,
    antiSlopExtended.emojiAbuse.flagged,
    antiSlopExtended.transitionAll.flagged,
    antiSlopExtended.numberedCardStack.flagged,
    antiSlopExtended.uniformThreeColTextGrids.flagged
  ].filter(Boolean).length;

  // ---- Discover 1-3 safe desktop interactive controls + visible forms for smoke test ----
  const destructiveRe = /\b(?:delete|remove|destroy|logout|sign\s*out|reset|clear)\b|删除|注销|退出|清空/i;
  const smokeControls = [];
  const pickedCtrlEls = new Set();
  const tryPickControl = (el, kind) => {
    if (smokeControls.length >= 3 || !el || pickedCtrlEls.has(el) || !isVisible(el)) return;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    if (el.closest('form') && ((el.tagName || '').toLowerCase() === 'button' && (!el.getAttribute('type') || el.getAttribute('type').toLowerCase() === 'submit'))) return;
    const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (destructiveRe.test(label)) return;
    if ((el.tagName || '').toLowerCase() === 'a') {
      const href = (el.getAttribute('href') || '').trim();
      if (href && !href.startsWith('#') && !href.startsWith('javascript:')) return;
    }
    const targetId = `ctrl-${smokeControls.length}`;
    el.setAttribute('data-oc-qa-target', targetId);
    pickedCtrlEls.add(el);
    smokeControls.push({
      targetId,
      selector: `[data-oc-qa-target="${targetId}"]`,
      kind,
      tag: (el.tagName || '').toLowerCase(),
      label: label || `<${(el.tagName || '').toLowerCase()}>`
    });
  };

  // Priority 1: Inactive tab / category filter buttons
  for (const el of Array.from(document.querySelectorAll('[role="tab"]:not([aria-selected="true"]), button[data-tab], button[data-filter], button[data-category]'))) {
    if (el.getAttribute('aria-selected') === 'true') continue;
    tryPickControl(el, 'tab_or_filter');
    if (smokeControls.length >= 2) break;
  }
  // Priority 2: Lightbox / gallery / modal trigger / disclosure / accordion
  for (const el of Array.from(document.querySelectorAll('[data-lightbox], [data-gallery], button[data-modal], details > summary, button[aria-expanded], button[aria-controls]'))) {
    const kind = el.matches('details > summary') ? 'disclosure' : (el.matches('[data-lightbox], [data-gallery]') ? 'lightbox' : 'toggle');
    tryPickControl(el, kind);
    if (smokeControls.length >= 3) break;
  }
  // Priority 3: Fallback to any interactive tab or button with onclick / framework handler
  if (smokeControls.length < 1) {
    for (const el of Array.from(document.querySelectorAll('[role="tab"], button[type="button"], button[onclick]'))) {
      tryPickControl(el, 'button');
      if (smokeControls.length >= 2) break;
    }
  }

  // Discover up to 2 visible forms
  const smokeForms = [];
  for (const form of Array.from(document.querySelectorAll('form'))) {
    if (smokeForms.length >= 2 || !isVisible(form)) continue;
    const submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type]), button');
    if (!submitBtn || !isVisible(submitBtn)) continue;
    const formId = `form-${smokeForms.length}`;
    form.setAttribute('data-oc-qa-form', formId);
    submitBtn.setAttribute('data-oc-qa-submit', formId);
    const hasReactSubmit = Object.keys(form).some((k) => k.startsWith('__reactProps') && typeof form[k]?.onSubmit === 'function');
    const hasVueSubmit = Boolean(form._vei && form._vei.onSubmit);
    smokeForms.push({
      formId,
      formSelector: `[data-oc-qa-form="${formId}"]`,
      submitSelector: `[data-oc-qa-submit="${formId}"]`,
      action: (form.getAttribute('action') || '').trim(),
      method: (form.getAttribute('method') || 'get').toLowerCase(),
      novalidate: form.hasAttribute('novalidate'),
      hasInlineSubmit: form.hasAttribute('onsubmit') || typeof form.onsubmit === 'function' || hasReactSubmit || hasVueSubmit,
      requiredFieldCount: form.querySelectorAll('[required]').length,
      submitType: (submitBtn.getAttribute('type') || (submitBtn.tagName.toLowerCase() === 'button' ? 'submit' : '')).toLowerCase(),
      submitLabel: (submitBtn.innerText || submitBtn.value || submitBtn.getAttribute('aria-label') || 'submit').trim().slice(0, 50)
    });
  }

  // Keep contrastSamples for backward compatibility
  const parseRgba = (str) => {
    const m = (str || '').match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,\/]\s*([\d.]+))?\s*\)/i);
    return m ? [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), m[4] !== undefined ? parseFloat(m[4]) : 1] : null;
  };
  const blendOver = (fg, bg) => {
    const a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  };
  const effectiveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const c = parseRgba(window.getComputedStyle(cur).backgroundColor);
      if (c && c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; }
      cur = cur.parentElement;
    }
    let acc = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) acc = blendOver(layers[i], acc);
    return acc;
  };
  const lum = (rgb) => {
    const lin = rgb.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const contrastSamples = [];
  const sampleCandidates = [
    ...Array.from(document.querySelectorAll('h1, h2')).slice(0, 3).map((el) => ({ el, role: 'heading' })),
    ...Array.from(document.querySelectorAll('p, li, blockquote, td')).slice(0, 5).map((el) => ({ el, role: 'body' }))
  ];
  for (const item of sampleCandidates) {
    if (!isVisible(item.el)) continue;
    const text = (item.el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!text) continue;
    const cs = window.getComputedStyle(item.el);
    const fgRaw = parseRgba(cs.color);
    if (!fgRaw) continue;
    const bg = effectiveBg(item.el);
    const fg = fgRaw[3] < 0.999 ? blendOver(fgRaw, bg) : fgRaw;
    const l1 = lum(fg), l2 = lum(bg);
    const ratio = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
    const fs = parseFloat(cs.fontSize || '16'), fw = parseInt(cs.fontWeight || '400', 10) || 400;
    const minRequired = (fs >= 24 || (fs >= 18.66 && fw >= 700)) ? 3.0 : 4.5;
    contrastSamples.push({ role: item.role, tag: (item.el.tagName || '').toLowerCase(), text, ratio, minRequired, pass: ratio >= minRequired });
    if (contrastSamples.length >= 6) break;
  }

  return {
    title: document.title || '',
    viewport: { width: vw, height: vh },
    overflowX: sw > vw,
    scrollWidth: sw,
    scrollHeight: sh,
    innerWidth: vw,
    imageCount: allImgs.length,
    brokenImages,
    overseasImageHotlinks: Array.from(overseasImageSet),
    externalFontLinks: Array.from(externalFontSet),
    h1Text,
    h1AboveFold,
    primaryCtaAboveFold,
    primaryCtaText,
    placeholderHits,
    slopMarkers,
    contrastSamples,
    interactiveIntegrity: {
      totalLinks: allLinks.length,
      deadLinkCount: deadLinks.length,
      deadLinks: deadLinks.slice(0, 15),
      totalButtons: allButtons.length,
      orphanButtonCount: orphanButtons.length,
      orphanButtons: orphanButtons.slice(0, 15)
    },
    antiSlopExtended,
    smokeCandidates: {
      controls: smokeControls,
      forms: smokeForms
    }
  };
}"""

MOBILE_DOM_CHECK_JS = r"""() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const sw = document.documentElement ? document.documentElement.scrollWidth : 0;
  const isVisible = (el) => {
    if (!el) return false;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const h1List = Array.from(document.querySelectorAll('h1'));
  const h1El = h1List.find(isVisible) || h1List[0] || null;
  let h1Text = '';
  let h1AboveFold = false;
  if (h1El) {
    h1Text = (h1El.innerText || h1El.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (isVisible(h1El)) {
      const r = h1El.getBoundingClientRect();
      h1AboveFold = r.top >= -4 && r.bottom <= vh + 4;
    }
  }
  const smallTouchTargets = [];
  for (const el of Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"], a[href]'))) {
    if (!isVisible(el)) continue;
    const tag = (el.tagName || '').toLowerCase();
    const cs = window.getComputedStyle(el);
    if (tag === 'a') {
      const cls = typeof el.className === 'string' ? el.className : '';
      const hasBtnClass = /(?:btn|button|cta|primary|action)/i.test(cls);
      const isBoxy = cs.display !== 'inline';
      const hasBg = Boolean(cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent');
      const hasBorder = parseFloat(cs.borderTopWidth || '0') > 0 || parseFloat(cs.borderBottomWidth || '0') > 0;
      if (!hasBtnClass && !(isBoxy && (hasBg || hasBorder))) continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 44 || r.height < 44) {
      smallTouchTargets.push({
        tag,
        text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60),
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10
      });
    }
  }
  // Discover visible mobile nav toggle button if present
  let mobileNavToggle = null;
  for (const btn of Array.from(document.querySelectorAll('header button, nav button, button[aria-controls], button[aria-expanded]'))) {
    if (!isVisible(btn) || btn.disabled) continue;
    const cls = typeof btn.className === 'string' ? btn.className : '';
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    const txt = (btn.innerText || '').trim().toLowerCase();
    const looksLikeNav = btn.hasAttribute('aria-expanded') || /menu|nav|burger|hamburger|toggle|drawer/i.test(cls + ' ' + aria + ' ' + txt) || /菜单|导航/.test(txt + ' ' + aria);
    if (looksLikeNav) {
      btn.setAttribute('data-oc-qa-target', 'mobile-nav-0');
      mobileNavToggle = {
        targetId: 'mobile-nav-0',
        selector: '[data-oc-qa-target="mobile-nav-0"]',
        kind: 'mobile_nav_toggle',
        tag: 'button',
        label: (btn.innerText || btn.getAttribute('aria-label') || 'mobile-nav').trim().slice(0, 50)
      };
      break;
    }
  }
  return {
    viewport: { width: vw, height: vh },
    overflowX: sw > vw,
    scrollWidth: sw,
    innerWidth: vw,
    h1Text,
    h1AboveFold,
    smallTouchTargets,
    mobileNavToggle
  };
}"""

FULL_A11Y_FALLBACK_JS = r"""() => {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const colorCache = {};
  const parseColor = (s) => {
    if (!s || s === 'transparent') return [0, 0, 0, 0];
    if (colorCache[s]) return colorCache[s];
    cx.clearRect(0, 0, 1, 1);
    cx.fillStyle = '#000';
    cx.fillStyle = s;
    cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    let a = 1;
    const inner = (/\(([^)]*)\)/.exec(s) || [])[1] || '';
    const parts = inner.split(/[\s,/]+/).filter(Boolean);
    const raw = inner.includes('/') ? parts[parts.length - 1] : (/^(rgba|hsla)\(/i.test(s) && parts.length === 4 ? parts[3] : null);
    if (raw) a = raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw);
    if (!Number.isFinite(a)) a = 1;
    return (colorCache[s] = [d[0], d[1], d[2], Math.max(0, Math.min(1, a))]);
  };
  const lum = ([r, g, b]) => {
    const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrastRatio = (fg, bg) => {
    const l1 = lum(fg), l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const blend = (fg, bg, alpha) => [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
    1
  ];
  const opacityOf = (el) => {
    let o = 1;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      o *= parseFloat(window.getComputedStyle(e).opacity || '1');
    }
    return o;
  };
  const effectiveBg = (el) => {
    const layers = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = window.getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parseColor(cs.backgroundColor);
      if (c[3] > 0) {
        layers.push(c);
        if (c[3] >= 0.99) break;
      }
    }
    let acc = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) acc = blend(layers[i], acc, layers[i][3]);
    return acc;
  };
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.02) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const ownText = (el) => Array.from(el.childNodes || []).filter((n) => n.nodeType === 3).map((n) => n.textContent || '').join('').trim();
  const shortSel = (el) => {
    const tag = (el.tagName || '').toLowerCase();
    if (el.id) return `${tag}#${el.id}`;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    return cls ? `${tag}.${cls}` : tag;
  };

  const violations = [];
  const byRule = { 'color-contrast': 0, 'image-alt': 0, 'button-name': 0, 'heading-order': 0 };
  const record = (rule, impact, el, summary) => {
    byRule[rule] = (byRule[rule] || 0) + 1;
    if (violations.length < 10) {
      violations.push({
        rule,
        impact,
        target: shortSel(el),
        summary: summary.slice(0, 220),
        html: (el.outerHTML || '').slice(0, 140)
      });
    }
  };

  // 1) Full-page color-contrast
  const all = Array.from(document.body ? document.body.querySelectorAll('*') : []).slice(0, 2000);
  for (const el of all) {
    if (!isVisible(el)) continue;
    const tag = (el.tagName || '').toLowerCase();
    if (['script', 'style', 'noscript', 'svg', 'path', 'template'].includes(tag)) continue;
    const t = ownText(el);
    if (!t || t.length < 1) continue;
    const cs = window.getComputedStyle(el);
    const bg = effectiveBg(el);
    if (!bg) continue;
    const fgRaw = parseColor(cs.color);
    const alpha = fgRaw[3] * opacityOf(el);
    const fg = blend(fgRaw, bg, alpha);
    const ratio = contrastRatio(fg, bg);
    const fs = parseFloat(cs.fontSize || '16') || 16;
    const fw = parseInt(cs.fontWeight || '400', 10) || 400;
    const minReq = (fs >= 24 || (fs >= 18.66 && fw >= 700)) ? 3.0 : 4.5;
    if (ratio < minReq) {
      record('color-contrast', 'serious', el, `Contrast ${ratio.toFixed(2)}:1 < ${minReq}:1 (${Math.round(fs)}px) on "${t.slice(0, 40)}"`);
    }
  }

  // 2) image-alt
  for (const img of Array.from(document.querySelectorAll('img'))) {
    if (!isVisible(img)) continue;
    const role = (img.getAttribute('role') || '').toLowerCase();
    if (role === 'presentation' || role === 'none' || img.getAttribute('aria-hidden') === 'true') continue;
    if (!img.hasAttribute('alt')) {
      record('image-alt', 'critical', img, 'Image element is missing an alt attribute');
    }
  }

  // 3) button-name
  for (const btn of Array.from(document.querySelectorAll('button, [role="button"]'))) {
    if (!isVisible(btn)) continue;
    const text = (btn.innerText || '').trim();
    const aria = (btn.getAttribute('aria-label') || '').trim();
    const labelledBy = (btn.getAttribute('aria-labelledby') || '').trim();
    const title = (btn.getAttribute('title') || '').trim();
    const imgAlt = Array.from(btn.querySelectorAll('img[alt]')).some((i) => (i.getAttribute('alt') || '').trim().length > 0);
    if (!text && !aria && !labelledBy && !title && !imgAlt) {
      record('button-name', 'critical', btn, 'Button has no discernible accessible text or aria-label');
    }
  }

  // 4) heading-order
  let prevLevel = 0;
  for (const h of Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6'))) {
    if (!isVisible(h)) continue;
    const level = parseInt(h.tagName.slice(1), 10);
    if (prevLevel > 0 && level > prevLevel + 1) {
      record('heading-order', 'moderate', h, `Heading level skipped from <h${prevLevel}> to <h${level}>`);
    }
    prevLevel = level;
  }

  const totalViolations = Object.values(byRule).reduce((a, b) => a + b, 0);
  const violationRuleCount = Object.values(byRule).filter((v) => v > 0).length;
  return {
    engine: 'builtin-dom',
    version: '1.0',
    rulesChecked: ['color-contrast', 'image-alt', 'button-name', 'heading-order'],
    violationRuleCount,
    totalViolations,
    contrastViolations: byRule['color-contrast'] || 0,
    byRule: Object.fromEntries(Object.entries(byRule).filter(([, v]) => v > 0)),
    violations
  };
}"""

CONTROL_FINGERPRINT_JS_TEMPLATE = r"""() => {
  const el = document.querySelector(__SELECTOR__);
  if (!el) return { found: false };
  const ctrlId = el.getAttribute('aria-controls');
  const panel = ctrlId ? document.getElementById(ctrlId) : null;
  const panelVis = panel ? (window.getComputedStyle(panel).display !== 'none' && !panel.hidden && window.getComputedStyle(panel).visibility !== 'hidden') : null;
  const panelText = panel ? (panel.innerText || '').trim().slice(0, 120) : '';
  const detailsParent = el.closest('details');
  const openDialogs = document.querySelectorAll('dialog[open], [role="dialog"]:not([hidden]):not([aria-hidden="true"]), .lightbox.open, .lightbox.active, .modal.open, .modal.active, [data-state="open"]').length;
  const activeCount = document.querySelectorAll('[aria-selected="true"], [aria-expanded="true"], [aria-pressed="true"], .active, .is-active, .is-open').length;
  const activeIds = Array.from(document.querySelectorAll('[aria-selected="true"], [aria-expanded="true"], [aria-pressed="true"]')).map((x) => (x.innerText || x.id || x.tagName).trim().slice(0, 24)).join('|');
  const visiblePanels = Array.from(document.querySelectorAll('[role="tabpanel"], [data-tab-panel], [data-category-item], [data-filter-item]'))
    .filter((x) => window.getComputedStyle(x).display !== 'none' && !x.hidden)
    .map((x) => (x.id || x.getAttribute('data-tab-panel') || (x.innerText || '').trim().slice(0, 20)))
    .join('|');
  return {
    found: true,
    ariaSelected: el.getAttribute('aria-selected'),
    ariaExpanded: el.getAttribute('aria-expanded'),
    ariaPressed: el.getAttribute('aria-pressed'),
    dataState: el.getAttribute('data-state'),
    className: typeof el.className === 'string' ? el.className : '',
    detailsOpen: detailsParent ? Boolean(detailsParent.open) : null,
    panelVis,
    panelText,
    openDialogs,
    activeCount,
    activeIds,
    visiblePanels,
    bodyTextLen: ((document.body && document.body.innerText) || '').trim().length,
    bodyHash: ((document.body && document.body.innerText) || '').trim().slice(0, 1200),
    href: window.location.href
  };
}"""

FORM_OBSERVER_INSTALL_JS_TEMPLATE = r"""() => {
  const form = document.querySelector(__FORM_SEL__);
  if (!form) return { found: false };
  if (window.__ocQaFormCleanup) {
    try { window.__ocQaFormCleanup(); } catch (_) {}
  }
  const state = {
    submitFired: false,
    defaultPreventedByPage: false,
    invalidFired: false,
    invalidFields: [],
    initialText: (form.innerText || '').trim().slice(0, 500),
    initialLiveText: Array.from(document.querySelectorAll('[role="alert"], [aria-live], .toast, .form-status, .form-message, .success, .error'))
      .map((x) => (x.innerText || '').trim()).join('|').slice(0, 400),
    initialHref: window.location.href
  };
  window.__ocQaFormState = state;
  const onSubmit = (ev) => {
    if (ev.target !== form) return;
    state.submitFired = true;
    state.defaultPreventedByPage = Boolean(ev.defaultPrevented);
    // Always prevent actual browser navigation during smoke test
    if (!ev.defaultPrevented) ev.preventDefault();
  };
  const onInvalid = (ev) => {
    if (!form.contains(ev.target)) return;
    state.invalidFired = true;
    state.invalidFields.push(ev.target.name || ev.target.id || ev.target.type || 'field');
  };
  window.addEventListener('submit', onSubmit, false);
  form.addEventListener('invalid', onInvalid, true);
  window.__ocQaFormCleanup = () => {
    window.removeEventListener('submit', onSubmit, false);
    form.removeEventListener('invalid', onInvalid, true);
    delete window.__ocQaFormCleanup;
  };
  return { found: true, validBefore: typeof form.checkValidity === 'function' ? form.checkValidity() : true };
}"""

FORM_FILL_SAMPLE_JS_TEMPLATE = r"""() => {
  const form = document.querySelector(__FORM_SEL__);
  if (!form) return { found: false };
  const setVal = (el, val) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, val);
    else el.value = val;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let filled = 0;
  for (const el of Array.from(form.querySelectorAll('input, textarea, select'))) {
    if (el.disabled || el.type === 'hidden' || el.type === 'submit' || el.type === 'button') continue;
    if (el.type === 'checkbox' || el.type === 'radio') {
      if (el.required && !el.checked) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); filled++; }
      continue;
    }
    if (el.tagName === 'SELECT') {
      if (!el.value && el.options.length > 1) { setVal(el, el.options[1].value); filled++; }
      continue;
    }
    if (el.value && el.value.trim().length > 0) continue;
    const t = (el.type || 'text').toLowerCase();
    if (t === 'email') setVal(el, 'qa-check@site-verify.local');
    else if (t === 'tel') setVal(el, '13912345678');
    else if (t === 'url') setVal(el, 'https://site-verify.local');
    else if (t === 'number') setVal(el, el.min || '2');
    else if (t === 'date') setVal(el, '2026-12-10');
    else setVal(el, 'QA Test Entry');
    filled++;
  }
  if (window.__ocQaFormState) {
    window.__ocQaFormState.submitFired = false;
    window.__ocQaFormState.defaultPreventedByPage = false;
    window.__ocQaFormState.invalidFired = false;
    window.__ocQaFormState.invalidFields = [];
  }
  return { found: true, filled, validAfterFill: typeof form.checkValidity === 'function' ? form.checkValidity() : true };
}"""

FORM_READ_STATE_JS_TEMPLATE = r"""() => {
  const form = document.querySelector(__FORM_SEL__);
  const state = window.__ocQaFormState || {};
  const afterText = form ? (form.innerText || '').trim().slice(0, 500) : '';
  const afterLiveText = Array.from(document.querySelectorAll('[role="alert"], [aria-live], .toast, .form-status, .form-message, .success, .error'))
    .map((x) => (x.innerText || '').trim()).join('|').slice(0, 400);
  const invalidCount = form ? form.querySelectorAll(':invalid').length : 0;
  return {
    submitFired: Boolean(state.submitFired),
    defaultPreventedByPage: Boolean(state.defaultPreventedByPage),
    invalidFired: Boolean(state.invalidFired),
    invalidFields: state.invalidFields || [],
    invalidCount,
    domFeedbackChanged: afterText !== (state.initialText || '') || afterLiveText !== (state.initialLiveText || ''),
    liveFeedbackText: afterLiveText.slice(0, 160),
    hrefChanged: window.location.href !== (state.initialHref || window.location.href)
  };
}"""


