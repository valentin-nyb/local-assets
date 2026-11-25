// local / assets date pickers: every <input type="date"> on the page opens the same calendar as the upload page
// (flatpickr, styled by styles/datepick.css) instead of the browser's own. The input keeps its name and its
// YYYY-MM-DD value, so forms and change events work as before; a second box shows the date as "17 October 2026".
// Leave one as the browser's own with data-native. Loaded on every page with the nav (nav-component.js).
(function () {
  if (window.__laDatePick) return;
  window.__laDatePick = true;

  var loading = null;
  function load() {
    if (window.flatpickr) return Promise.resolve();
    return loading || (loading = new Promise(function (ok, no) {
      [['https://cdn.jsdelivr.net/npm/flatpickr@4.6.13/dist/flatpickr.min.css'], ['/styles/datepick.css?v=1']].forEach(function (h) {
        if (document.querySelector('link[href="' + h[0] + '"]')) return;
        var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = h[0]; document.head.appendChild(l);
      });
      var sc = document.createElement('script');
      sc.src = 'https://cdn.jsdelivr.net/npm/flatpickr@4.6.13/dist/flatpickr.min.js';
      sc.onload = ok;
      sc.onerror = function () { loading = null; no(new Error('date picker')); };
      document.head.appendChild(sc);
    }));
  }

  function upgrade(input) {
    if (input._flatpickr || input.dataset.laDate || input.hasAttribute('data-native')) return;
    input.dataset.laDate = '1';
    load().then(function () {
      if (!input.isConnected || input._flatpickr) return;
      window.flatpickr(input, {
        monthSelectorType: 'static', altInput: true, altFormat: 'j F Y', dateFormat: 'Y-m-d', disableMobile: true,
        altInputClass: ((input.className || '') + ' la-date-alt').trim(),
        minDate: input.min || null, maxDate: input.max || null,
        // The calendar shows over dialogs (they sit very high), so it hangs off the page
        appendTo: document.body,
      });
      var alt = input._flatpickr && input._flatpickr.altInput;
      if (alt) { alt.placeholder = input.placeholder || 'Choose a date'; if (input.required) alt.required = true; if (input.id) alt.setAttribute('aria-labelledby', input.id); }
    }).catch(function () { /* the browser's own picker stays */ });
  }

  function scan(root) {
    if (!root || !root.querySelectorAll) return;
    if (root.matches && root.matches('input[type=date]')) upgrade(root);
    root.querySelectorAll('input[type=date]').forEach(upgrade);
  }

  function start() {
    scan(document);
    new MutationObserver(function (list) {
      list.forEach(function (m) { m.addedNodes.forEach(function (n) { if (n.nodeType === 1) scan(n); }); });
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
