// local / assets dropdown menus: every <select> on the page opens a menu in the site's style instead of
// the browser's grey one. The <select> stays the source of truth (value, change events, forms); this only
// draws the list. On phones and tablets a tap opens the same menu (taller rows for fingers).
(function () {
  if (window.__laSelect) return;
  window.__laSelect = true;

  var css = document.createElement('style');
  css.textContent =
    '.las-menu{position:fixed;z-index:2147483600;max-height:min(440px,calc(100vh - 24px));overflow:auto;padding:0;' +
      'background:var(--la-surface,#0e0e10);color:var(--la-text,#fafafa);border:1px solid color-mix(in srgb,var(--la-text,#fafafa) 26%,transparent);border-radius:4px;' +
      'box-shadow:0 8px 24px -16px rgba(0,0,0,.35);font:400 13px/1.3 "Helvetica Neue",Helvetica,Arial,sans-serif;' +
      'opacity:0;transition:opacity .12s ease;outline:none}' +
    '.las-menu.on{opacity:1}' +
    '.las-sep{height:1px;background:color-mix(in srgb,var(--la-text,#fafafa) 20%,transparent)}' +
    '.las-opt{padding:9px 14px;cursor:pointer;white-space:nowrap}' +
    '.las-opt.act{background:color-mix(in srgb,var(--la-text,#fafafa) 6%,transparent)}' +
    '.las-opt.dis{opacity:.4;cursor:default}' +
    // The closed box: square-ish, thin border, a divider and up/down chevrons; a dark outline while open
    ':root body select:not([multiple]):not([size]):not(.bl-status):not([data-native]):not(.flatpickr-monthDropdown-months){-webkit-appearance:none;appearance:none;padding-right:50px !important;padding-left:16px !important;border-radius:4px !important;' +
      'border:1px solid color-mix(in srgb,var(--la-text,#fafafa) 26%,transparent) !important;background-color:var(--la-surface,#0e0e10) !important;color:var(--la-text,#fafafa) !important;' +
      'background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2738%27 height=%2726%27 viewBox=%270 0 38 26%27%3E%3Cpath d=%27M1 2v22%27 stroke=%27%238a8a93%27 stroke-width=%271.2%27/%3E%3Cpath d=%27M19 10.5l5-5 5 5M19 15.5l5 5 5-5%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.5%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") !important;' +
      'background-repeat:no-repeat !important;background-position:right 6px center !important;background-size:38px 26px !important;outline:none}' +
    ':root body select.las-open{box-shadow:0 0 0 2px var(--la-text,#fafafa) !important;border-color:transparent !important}' +
    '@media (hover:none),(pointer:coarse){.las-opt{padding:13px 16px}.las-menu{-webkit-overflow-scrolling:touch}}' +
    '@media (prefers-reduced-motion:reduce){.las-menu{transition:none}}';
  document.head.appendChild(css);

  var menu = null, sel = null, items = [], active = -1;
  // Opened by a tap: focus never goes back to the select after a choice, because on an iPad or iPhone focusing
  // a select during a tap opens the device's own picker as well (a second menu, higher up)
  var byTouch = false;
  // The page rebuilt the select's options (or removed it) while its menu was open: the menu closes rather than
  // pick by an index that now means another option
  var watch = null;

  function close(focusBack) {
    if (!menu) return;
    var m = menu, s = sel;
    if (s) s.classList.remove('las-open');
    menu = null; sel = null; items = []; active = -1;
    if (watch) { watch.disconnect(); watch = null; }
    m.classList.remove('on');
    setTimeout(function () { m.remove(); }, 160);
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('touchstart', outside, true);
    window.removeEventListener('resize', onWin, true);
    window.removeEventListener('scroll', onWin, true);
    if (focusBack && s && !byTouch) s.focus({ preventScroll: true });
    if (byTouch && s && document.activeElement === s) s.blur();
    byTouch = false;
  }
  function outside(e) { if (menu && !menu.contains(e.target) && e.target !== sel) close(false); }
  function onWin(e) { if (menu && !(e && e.target && menu.contains(e.target))) close(false); }

  function setActive(i, scroll) {
    if (!items.length) return;
    if (active >= 0 && items[active]) items[active].el.classList.remove('act');
    active = Math.max(0, Math.min(items.length - 1, i));
    var it = items[active];
    it.el.classList.add('act');
    if (scroll) it.el.scrollIntoView({ block: 'nearest' });
  }
  function choose(i) {
    var it = items[i], s = sel;
    if (!it || it.disabled) return;
    if (!s.isConnected || !s.options[it.index] || s.options[it.index].text.trim().toLowerCase() !== it.text) { close(false); return; }
    close(true);
    if (s.selectedIndex !== it.index) {
      s.selectedIndex = it.index;
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function open(s, touch) {
    close(false);
    byTouch = !!touch;
    sel = s;
    menu = document.createElement('div');
    menu.className = 'las-menu';
    menu.setAttribute('role', 'listbox');
    menu.tabIndex = -1;
    var lastGroup = null;
    Array.prototype.forEach.call(s.options, function (o, idx) {
      if (o.hidden) return;
      var g = o.parentNode && o.parentNode.tagName === 'OPTGROUP' ? o.parentNode : null;
      if (g !== lastGroup) {
        lastGroup = g;
        if (menu.childNodes.length) { var h = document.createElement('div'); h.className = 'las-sep'; h.setAttribute('role', 'separator'); menu.appendChild(h); }
      }
      var el = document.createElement('div');
      var isSel = idx === s.selectedIndex, dis = o.disabled || (g && g.disabled);
      el.className = 'las-opt' + (dis ? ' dis' : '');
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', isSel ? 'true' : 'false');
      el.textContent = o.text;
      var n = items.length;
      items.push({ el: el, index: idx, disabled: dis, text: o.text.trim().toLowerCase() });
      el.addEventListener('mousemove', function () { if (active !== n) setActive(n, false); });
      el.addEventListener('mousedown', function (e) { e.preventDefault(); });
      el.addEventListener('click', function () { choose(n); });
      menu.appendChild(el);
    });
    document.body.appendChild(menu);
    if (window.MutationObserver) { watch = new MutationObserver(function () { close(false); }); watch.observe(s, { childList: true, subtree: true }); }

    // Place it under the select (or above when there's no room), at least as wide as the select
    var r = s.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
    menu.style.minWidth = r.width + 'px';
    // Same text size as the box it opens from
    menu.style.fontSize = Math.min(14, parseFloat(getComputedStyle(s).fontSize) || 13) + 'px';
    s.classList.add('las-open');
    var mh = menu.offsetHeight, mw = menu.offsetWidth;
    var below = vh - r.bottom - 12, above = r.top - 12, up = mh > below && above > below;
    menu.style.left = Math.max(12, Math.min(r.left + 2, vw - mw - 12)) + 'px';
    menu.style.minWidth = (r.width - 4) + 'px';
    // Stays attached to the box; a long list scrolls inside the space available
    if (up) { mh = Math.min(mh, above); menu.style.maxHeight = mh + 'px'; menu.style.top = (r.top - mh + 1) + 'px'; }
    else { menu.style.maxHeight = Math.max(120, below) + 'px'; menu.style.top = (r.bottom - 1) + 'px'; }
    if (up) menu.classList.add('up');
    requestAnimationFrame(function () { if (menu) menu.classList.add('on'); });

    var start = items.findIndex(function (it) { return it.index === s.selectedIndex; });
    setActive(start < 0 ? 0 : start, true);
    menu.addEventListener('keydown', keys);
    if (!byTouch) menu.focus({ preventScroll: true });
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('touchstart', outside, true);
    window.addEventListener('resize', onWin, true);
    window.addEventListener('scroll', onWin, true);
  }

  var typed = '', typedAt = 0;
  function keys(e) {
    if (!menu) return;
    var k = e.key;
    if (k === 'Escape' || k === 'Tab') { e.preventDefault(); close(true); return; }
    if (k === 'ArrowDown') { e.preventDefault(); var i = active; do { i++; } while (items[i] && items[i].disabled); if (items[i]) setActive(i, true); return; }
    if (k === 'ArrowUp') { e.preventDefault(); var j = active; do { j--; } while (items[j] && items[j].disabled); if (items[j]) setActive(j, true); return; }
    if (k === 'Home') { e.preventDefault(); setActive(0, true); return; }
    if (k === 'End') { e.preventDefault(); setActive(items.length - 1, true); return; }
    if (k === 'Enter' || k === ' ') { e.preventDefault(); choose(active); return; }
    if (k.length === 1) {
      var now = Date.now(); typed = (now - typedAt > 700 ? '' : typed) + k.toLowerCase(); typedAt = now;
      var hit = items.findIndex(function (it) { return !it.disabled && it.text.indexOf(typed) === 0; });
      if (hit >= 0) setActive(hit, true);
    }
  }

  function usable(t) { return t && t.tagName === 'SELECT' && !t.multiple && !(t.size > 1) && !t.disabled && !t.hasAttribute('data-native') && !t.closest('.flatpickr-calendar'); }

  // An iPad or iPhone (an iPad says it's a Mac, with a touch screen)
  var appleTouch = /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.platform || '') && navigator.maxTouchPoints > 1);
  // Mouse: open our menu instead of the browser's
  document.addEventListener('mousedown', function (e) {
    var s = e.target;
    if (!usable(s) || e.button !== 0) return;
    e.preventDefault();
    // iPad / iPhone with a mouse or trackpad: focusing a select there opens the device's own picker on top of ours,
    // so it's handled as a tap is (no focus on the select, before or after)
    if (appleTouch) {
      if (sel === s) { close(false); return; }
      if (document.activeElement === s) s.blur();
      open(s, true);
      return;
    }
    if (sel === s) { close(true); return; }
    s.focus({ preventScroll: true });
    open(s);
  }, true);
  // Touch: a tap (not a scroll that started on it) opens our menu instead of the device's picker
  var touchAt = null;
  // iPad opens its own picker as soon as a finger touches the select (before it lifts), so both menus showed:
  // the touch itself is kept from the browser, and our menu opens when the finger lifts
  document.addEventListener('touchstart', function (e) {
    touchAt = usable(e.target) && e.touches.length === 1 ? { s: e.target, x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    if (touchAt && e.cancelable) e.preventDefault();
  }, { capture: true, passive: false });
  document.addEventListener('touchend', function (e) {
    var t = touchAt; touchAt = null;
    if (!t || e.target !== t.s || !e.changedTouches.length) return;
    var c = e.changedTouches[0];
    if (Math.abs(c.clientX - t.x) > 10 || Math.abs(c.clientY - t.y) > 10) return;
    e.preventDefault();   // no native picker, no mouse events after it
    if (sel === t.s) { close(false); return; }
    if (document.activeElement === t.s) t.s.blur();   // a select already focused would open the picker too
    open(t.s, true);
  }, { capture: true, passive: false });
  // Keyboard on a focused select: Space, Enter, Alt+Down open the same menu
  document.addEventListener('keydown', function (e) {
    var s = e.target;
    if (!usable(s) || menu) return;
    if (e.key === ' ' || e.key === 'Enter' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) { e.preventDefault(); open(s); }
  }, true);
})();
