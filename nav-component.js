// Dropdown menus and date pickers in the site's style (la-select.js, la-datepick.js), on every page that has the nav
// ── The admin's video list (all clients), a client at a time ── (la-split-list)
// /api/list-assets for the local / assets admin is every client's videos. In one answer that grows past the 4.5 MB a
// response can be, so it's asked for with ?split=1: the admin gets the clients back, then each client's list
// (?client=<slug>) six at a time, joined here into the one list the pages expect. Everyone else's answer is untouched.
(function () {
    var orig = window.fetch;
    if (!orig || orig._laSplit) return;
    var wrapped = function (input, init) {
        if (typeof input !== 'string') return orig.apply(window, arguments);
        var u; try { u = new URL(input, location.href); } catch (_) { return orig.apply(window, arguments); }
        if (u.origin !== location.origin || u.pathname !== '/api/list-assets' || u.searchParams.has('only') || u.searchParams.has('client') || u.searchParams.has('split')) return orig.apply(window, arguments);
        u.searchParams.set('split', '1');
        return orig.call(window, u.pathname + u.search, init).then(function (res) {
            if (!res.ok || res.headers.get('X-LA-Split') !== '1') return res;
            return res.json().then(function (d) {
                var clients = (d && d.split) || [], lists = [], next = 0, failed = 0;
                function worker() {
                    if (next >= clients.length) return Promise.resolve();
                    var n = next++;
                    return orig.call(window, '/api/list-assets?client=' + encodeURIComponent(clients[n].slug) + '&t=' + Date.now(), init)
                        .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
                        .then(function (l) { lists[n] = Array.isArray(l) ? l : []; }, function () { failed++; lists[n] = []; })
                        .then(worker);
                }
                var workers = [];
                for (var i = 0; i < Math.min(6, clients.length); i++) workers.push(worker());
                return Promise.all(workers).then(function () {
                    if (failed) console.warn('[la] video lists of ' + failed + ' client(s) could not be read');
                    var all = [];
                    lists.forEach(function (l) { for (var j = 0; j < (l || []).length; j++) all.push(l[j]); });
                    return new Response(JSON.stringify(all), { status: 200, headers: { 'Content-Type': 'application/json' } });
                });
            });
        });
    };
    wrapped._laSplit = true;
    window.fetch = wrapped;
})();
// ── end la-split-list ──
// Faster page changes: hovering a sidebar link starts loading that page (and its data) in the background,
// so it's usually ready when clicked (Chrome, Edge, Brave and the a™ app; other browsers just load normally)
(function () {
    if (!(window.HTMLScriptElement && HTMLScriptElement.supports && HTMLScriptElement.supports('speculationrules'))) return;
    if (document.querySelector('script[type=speculationrules]')) return;
    var sr = document.createElement('script');
    sr.type = 'speculationrules';
    sr.textContent = JSON.stringify({ prerender: [{ where: { href_matches: ['/dashboard', '/camera', '/brand', '/assets', '/billing', '/profile', '/team', '/contacts', '/accounts', '/inbox'] }, eagerness: 'moderate' }] });
    document.head.appendChild(sr);
})();
// Inside the iPhone app (ios-app): sign-in through Safari and push notifications (la-native.js)
(function () { if (!window.Capacitor || document.querySelector('script[data-la-native]')) return; var sc = document.createElement('script'); sc.src = '/la-native.js?v=3'; sc.setAttribute('data-la-native', ''); document.head.appendChild(sc); })();
(function () { if (document.querySelector('script[data-la-select]')) return; var sc = document.createElement('script'); sc.src = '/la-select.js?v=9'; sc.defer = true; sc.setAttribute('data-la-select', ''); document.head.appendChild(sc); })();
// Date pickers in the site's style (la-datepick.js): the same calendar as the upload page
(function () { if (document.querySelector('script[data-la-datepick]')) return; var sc = document.createElement('script'); sc.src = '/la-datepick.js?v=1'; sc.defer = true; sc.setAttribute('data-la-datepick', ''); document.head.appendChild(sc); })();
// Installed on an iPhone or iPad (home screen): the height Safari gives the page leaves out the status bar, so
// the app stopped that much short of the bottom of the screen. Sized to the whole screen instead
// (only when the app has the full width, so not in Split View on an iPad).
(function () {
  var standalone = window.navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
  if (!standalone || !window.screen) return;
  var root = document.documentElement;
  root.classList.add('la-standalone');
  var fit = function () {
    var land = window.innerWidth > window.innerHeight;
    var w = land ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
    var h = land ? Math.min(screen.width, screen.height) : Math.max(screen.width, screen.height);
    if (Math.abs(window.innerWidth - w) <= 2 && h > window.innerHeight) root.style.setProperty('--la-app-h', h + 'px');
    else root.style.removeProperty('--la-app-h');
  };
  fit();
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', function () { setTimeout(fit, 300); });
})();
// Loading, as a terminal shows it: a braille spinner and a line about what the page is doing, typed out with a
// blinking cursor, then the next one. <la-spin topic="history"></la-spin> where content is on its way; the page's
// own content replaces it. Defined before the page loads, so it shows from the first paint.
(function() {
    if (!window.customElements || customElements.get('la-spin')) return;
    var LINES = {
        history: ['Gathering your sets…', 'Matching clips to their sessions…', 'Lining up the long forms…', 'Counting the vertical clips…', 'Checking the watermarks…', 'Reading the session dates…'],
        brand: ['Opening the Brand Kit…', 'Finding the logos…', 'Sorting fonts and artwork…', 'Loading the GIF animations…', 'Checking the watermark…'],
        contacts: ['Finding your contacts…', 'Matching artists and venues…', 'Sorting by name…'],
        accounts: ['Listing the client accounts…', 'Checking plans and payments…', 'Counting the logins…'],
        inbox: ['Opening the inbox…', 'Fetching the emails from Resend…', 'Looking for replies to approve…'],
        billing: ['Adding up this month…', 'Fetching the invoices from Stripe…', 'Checking what’s been paid…'],
        usage: ['Adding up every account…', 'Counting minutes streamed…', 'Measuring video stored…', 'Drawing the chart…'],
        stage: ['Loading the artist’s brand…', 'Finding the logos and fonts…'],
        stream: ['Preparing the stream address…', 'Fetching the stream key…'],
        page: ['Loading…', 'Almost there…']
    };
    // Braille dots, as npm and other command-line tools spin (never drawn as an emoji, unlike ✳ on iPhones)
    var FRAMES = ['\u280b', '\u2819', '\u2839', '\u2838', '\u283c', '\u2834', '\u2826', '\u2827', '\u2807', '\u280f'];
    // Pink in dark mode, orange in light mode
    var css = document.createElement('style');
    css.textContent = 'la-spin{--ls-c:var(--la-accent,#F472B6);display:flex;align-items:center;padding:18px 0;font:400 12px/1.4 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--ls-c)}' +
        'la-spin .ls-g{flex:none;width:14px;margin-right:10px;text-align:center;font-size:14px;line-height:1}' +
        'la-spin .ls-t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
        'la-spin .ls-k{display:inline-block;width:.6em;height:1.1em;margin-left:2px;vertical-align:-.2em;background:var(--ls-c);animation:ls-blink 1s steps(1) infinite}' +
        '@keyframes ls-blink{50%{opacity:0}}' +
        '@media (prefers-reduced-motion:reduce){la-spin .ls-k{animation:none}}' +
        'la-spin[center]{justify-content:center}la-spin[inset]{padding:18px 20px}';
    (document.head || document.documentElement).appendChild(css);
    var still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    customElements.define('la-spin', class extends HTMLElement {
        connectedCallback() {
            var lines = LINES[this.getAttribute('topic')] || LINES.page, i = 0, f = 0, n = 0, wait = 0;
            this.setAttribute('role', 'status');
            this.innerHTML = '<span class="ls-g" aria-hidden="true">' + FRAMES[0] + '</span><span class="ls-t"></span><span class="ls-k" aria-hidden="true"></span>';
            var g = this.firstChild, t = g.nextSibling;
            if (still) { t.textContent = lines[0]; return; }
            this._g = setInterval(function() { f = (f + 1) % FRAMES.length; g.textContent = FRAMES[f]; }, 80);
            // Types the line a letter at a time, holds it, then types the next
            this._t = setInterval(function() {
                if (wait) { wait--; return; }
                if (n < lines[i].length) { t.textContent = lines[i].slice(0, ++n); if (n === lines[i].length) wait = 50; return; }
                if (lines.length > 1) { i = (i + 1) % lines.length; n = 0; t.textContent = ''; }
            }, 35);
        }
        disconnectedCallback() { clearInterval(this._g); clearInterval(this._t); }
    });
})();
// A page of the site that opens in a new tab (the video player): in the a™ Mac app it opens in the same
// window instead (its Back returns). A second window over a full-screen a™ left the app black when it closed.
window.laOpenPage = function(url) {
    if (window.laApp) location.href = url;
    else window.open(url, '_blank');
};
// No right-click menu anywhere in the app (text fields keep theirs, to paste)
document.addEventListener('contextmenu', function(e) { var t = e.target; if (t && t.closest && t.closest('input, textarea, [contenteditable=""], [contenteditable="true"]')) return; e.preventDefault(); }, true);
// The accent colours (the Brand Kit's colours), in the order the dots show them
// No choice ('') is the original, which another dot already shows (neon green in dark, orange in light), so it has no
// dot of its own: the one it matches is ticked (laAccentDot)
var LA_ACCENTS = [['green', 'Neon green'], ['yellow', 'Yellow'], ['orange', 'Orange'], ['red', 'Red'], ['pink', 'Pink'], ['indigo', 'Indigo'], ['blue', 'Blue']];
function laAccentDot(a) { return a || (document.documentElement.classList.contains('dark') ? 'green' : 'orange'); }
// The breadcrumb's account name: the local / assets account shows its company name as written.
// Defined before the page loads: pages call it from their own scripts while still loading.
window.laSetBreadcrumb = function(el, name) {
    if (!el) return;
    var isLa = /^local\s*[\/-]?\s*assets\b/i.test(String(name || ''));
    el.textContent = isLa ? 'local / assets™' : name;
    el.classList.toggle('is-la', isLa);
};
document.addEventListener("DOMContentLoaded", () => {
    // Inject theme switcher CSS if not already present
    if (!document.getElementById('la-theme-switcher-css')) {
        var style = document.createElement('style');
        style.id = 'la-theme-switcher-css';
        style.textContent = `
            .la-theme-switcher{display:inline-grid;grid-template-columns:repeat(3,1fr);background:#111;border:1px solid #27272a;border-radius:9999px;padding:3px;gap:2px}
            .la-theme-switcher button{all:unset;display:inline-flex;align-items:center;justify-content:center;gap:0;font-family:'JetBrains Mono',monospace;font-size:10px;font-weight:500;line-height:14px;letter-spacing:.05em;text-transform:uppercase;padding:5px 10px;border-radius:9999px;cursor:pointer;color:rgba(255,255,255,.5);transition:color .3s ease-in-out,background-color .3s ease-in-out;white-space:nowrap;-webkit-user-select:none;user-select:none}
            .la-theme-switcher button:hover{color:rgba(255,255,255,.8)}
            .la-theme-switcher button[aria-checked="true"]{background:rgba(255,255,255,.08);color:#fff}
            .la-theme-switcher button .la-theme-icon{font-size:12px;display:inline-flex;max-width:0;opacity:0;overflow:hidden;transition:max-width .3s ease-in-out,opacity .3s ease-in-out,margin .3s ease-in-out;margin-right:0}
            .la-theme-switcher button[aria-checked="true"] .la-theme-icon{max-width:18px;opacity:1;margin-right:5px}
            .la-theme-switcher button span{margin-right:-.05em}
            html:not(.dark) .la-theme-switcher{background:#e4e4e7;border-color:#d4d4d8}
            html:not(.dark) .la-theme-switcher button{color:rgba(0,0,0,.55)}
            html:not(.dark) .la-theme-switcher button:hover{color:rgba(0,0,0,.8)}
            html:not(.dark) .la-theme-switcher button[aria-checked="true"]{background:rgba(0,0,0,.07);color:#18181b}
            .la-sign-in-btn{position:relative;isolation:isolate;overflow:hidden;height:36px;padding:0 18px;border-radius:999px;background:transparent;border:1px solid color-mix(in srgb,var(--la-text,#fafafa) 30%,transparent);color:var(--la-text,#fafafa);font:500 13px/1 'Helvetica Neue',Helvetica,Arial,sans-serif;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;transition:color .12s cubic-bezier(.2, 0, 0, 1),border-color .12s cubic-bezier(.2, 0, 0, 1),transform .15s ease}
            .la-sign-in-btn::before{content:"";position:absolute;inset:-1px;z-index:-1;border-radius:inherit;background:var(--la-text,#fafafa);transform:scaleX(0);transform-origin:left center;transition:transform .16s cubic-bezier(.2, 0, 0, 1);pointer-events:none}
            .la-sign-in-btn:active{transform:scale(.97)}
            @media (hover:hover){.la-sign-in-btn:hover{color:var(--la-bg,#000);border-color:var(--la-text,#fafafa)}.la-sign-in-btn:hover::before{transform:scaleX(1);transform-origin:left center}}
        `;
        document.head.appendChild(style);
    }

    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;

    const currentPath = window.location.pathname;
    const isActive = (path) => {
        return currentPath === path || currentPath.startsWith(path + '/') ? "active" : "text-zinc-400";
    };

    const saved = localStorage.getItem('la_theme') || 'dark';

    const _navRole = (() => {
        try { return JSON.parse(localStorage.getItem('la_admin') || 'null')?.role || 'admin'; }
        catch(_) { return 'admin'; }
    })();
    const _isClient = _navRole === 'client';

    // An artist given access to a venue's or label's account: only Overview, Calendar and Brand Kit
    var _isMember = (function() { try { return !!(JSON.parse(localStorage.getItem('la_admin') || '{}').member); } catch (_) { return false; } })();
    // A record label with access (or an account opened as one of its labels): Team (its artists) and Upload Asset
    // (its artists' sets) too
    var _isLabelMember = (function() { try { return /^label-/.test((JSON.parse(localStorage.getItem('la_admin') || '{}').member || {}).owner || ''); } catch (_) { return false; } })();
    if (_isMember && (_isLabelMember ? /^\/camera(\.html)?\/?$/ : /^\/(camera|assets)(\.html)?\/?$/).test(location.pathname) && !/^\/calendar/.test(location.pathname)) {
        if (!(location.pathname === '/camera' && new URLSearchParams(location.search).get('view') === 'calendar')) location.replace('/dashboard');
    }
    // A Viewer seat (Team): sees everything, changes nothing. Known from the last sign-in check (run() below), kept
    // with the sign-in so every page is view only from its first paint
    // (kept in its own key, la_viewer = the account it's a Viewer on: the sign-in record is rewritten by other
    // parts of the page, which could drop it)
    var _isViewer = (function() { try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); return !!a.venueSlug && localStorage.getItem('la_viewer') === a.venueSlug; } catch (_) { return false; } })();
    if (_isViewer) {
        document.documentElement.classList.add('la-viewer');
        if (/^\/(camera|assets|billing)(\.html)?\/?$/.test(location.pathname) && !(location.pathname === '/camera' && new URLSearchParams(location.search).get('view') === 'calendar')) location.replace('/dashboard');
    }
    var _memberHide = _isMember || _isViewer ? 'display:none !important' : '';
    // An Admin seat (Team): everything but Billing, which is the owners'
    var _isAdminSeat = (function() { try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); return a.role === 'admin' && !a.member; } catch (_) { return false; } })();
    if (_isAdminSeat && /^\/billing(\.html)?\/?$/.test(location.pathname)) location.replace('/dashboard');
    // An invited artist has Billing too: their plan, and one of their own to move to
    var _billingHide = _isAdminSeat || _isViewer ? 'display:none !important' : '';
    // An artist with access: their own name at the top and in the account menu (also for a sign-in from before)
    (function() { try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); if (a.member && a.member.name) { var n = String(a.member.name).toUpperCase(); if (a.venue !== n) { a.venue = n; localStorage.setItem('la_admin', JSON.stringify(a)); } localStorage.setItem('la_venue_name', n); } } catch (_) {} })();
    // The local / assets admin account has no Brand Kit (that's for clients)
    var _isAdminAcct = (function() { try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); return (a.venueSlug === 'local-assets-admin' || (function(c){ return /^local\s*[\/-]?\s*assets\b/i.test(String(c ? c.name : (a.venue || '')).trim()); })((a.venues || []).filter(function(v){ return v && v.slug === a.venueSlug; })[0])); } catch (_) { return false; } })();
    sidebar.innerHTML = `
        <div id="la-side-head" class="h-20 flex items-center justify-center px-8 border-b border-[#27272a] shrink-0" style="position:relative">
            <a href="/dashboard" class="la-logo-link h-5 w-24 flex" aria-label="local / assets™">
                <span class="la-logo" role="img" aria-label="local / assets™"></span>
            </a>
            <button onclick="toggleSidebar()" aria-label="Close menu" class="md:hidden text-zinc-400 hover:text-white transition-colors" style="position:absolute;right:20px;top:50%;transform:translateY(-50%);width:36px;height:36px;line-height:0;">
                <iconify-icon icon="solar:close-circle-linear" class="text-2xl"></iconify-icon>
            </button>
        </div>
        <nav class="flex-1 p-4 space-y-1 overflow-y-auto">
            <a href="/dashboard" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/dashboard')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg><span>Overview</span>
            </a>
            <a href="/calendar" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/calendar')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg><span>Calendar</span>
            </a>
            <a href="/camera" style="${_memberHide}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/camera')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="6" width="13.5" height="12" rx="2.5"/><path d="M16 10.5l5.5-3.2v9.4L16 13.5"/></svg><span>Camera Control</span>
            </a>
            <a href="/assets" style="${_isLabelMember && !_isViewer ? '' : _memberHide}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/assets')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15.5V4M7.5 8.5L12 4l4.5 4.5"/><path d="M4 15v3.5A2 2 0 0 0 6 20.5h12a2 2 0 0 0 2-2V15"/></svg><span>Upload Asset</span>
            </a>
            <a href="/brand" style="${_isAdminAcct ? 'display:none !important' : ''}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/brand')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.2 0 1.8-.8 1.8-1.8 0-.5-.2-.9-.5-1.3-.3-.3-.5-.8-.5-1.3 0-1 .8-1.8 1.8-1.8h2.1a3.8 3.8 0 0 0 3.8-3.8C20.5 6.9 16.7 3.5 12 3.5z"/><circle cx="7.6" cy="11.2" r="1"/><circle cx="10.4" cy="7.4" r="1"/><circle cx="15" cy="7.6" r="1"/></svg><span>Brand Kit</span>
            </a>
            <a href="/accounts" style="${_isAdminAcct ? '' : 'display:none !important'}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/accounts')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3 2.9-5 5.5-5s4.9 2 5.5 5"/><path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.4c1.6.7 2.7 2.4 3 4.6"/></svg><span>Accounts</span>
            </a>
            <a href="/inbox" style="${_isAdminAcct ? '' : 'display:none !important'}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/inbox')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 13.5l2.6-7.4A2 2 0 0 1 8 4.8h8a2 2 0 0 1 1.9 1.3l2.6 7.4V18a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 13.5h4.8l1.4 2.5h4.6l1.4-2.5h4.8"/></svg><span>Inbox</span><b id="la-inbox-n" style="margin-left:auto;display:none;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--la-accent);color:var(--la-accent-ink);font:700 10px/18px 'JetBrains Mono',monospace;text-align:center"></b>
            </a>
            <a href="/team" style="${_isAdminAcct || (_isMember && !_isLabelMember) ? 'display:none !important' : ''}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/team')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="16.5" cy="9" r="2.6"/><path d="M15.5 14.1a4.6 4.6 0 0 1 5 4.9"/></svg><span>Team</span>
            </a>
            <a href="/contacts" style="${_isAdminAcct ? 'display:none !important' : ''}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/contacts')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h3.2l1.6 4-2 1.3a11 11 0 0 0 4.9 4.9l1.3-2 4 1.6V17a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"/></svg><span>Contacts</span>
            </a>
            <a href="/docs" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/docs')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4.5h9.5L19 9v10.5H5z"/><path d="M14.5 4.5V9H19M8.5 13h7M8.5 16.5h5"/></svg><span>Docs</span>
            </a>
            <a href="/billing" style="${_billingHide}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/billing')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6.5 15h4"/></svg><span>Billing</span>
            </a>
            <a href="/profile" style="${_isAdminAcct ? 'display:none !important' : ''}" class="nav-link flex items-center gap-3 px-3 py-2 rounded-md transition-colors ${isActive('/profile')}">
                <svg class="nav-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><circle cx="9" cy="11" r="2.4"/><path d="M5.8 16.5c.7-1.6 1.9-2.5 3.2-2.5s2.5.9 3.2 2.5M14.5 9.5h3.5M14.5 13h3.5"/></svg><span>Profile</span>
            </a>
        </nav>
        <div class="px-4 pt-6 mt-4 flex flex-col items-center" style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 1.5rem)">
            <div class="la-theme-switcher" role="radiogroup" aria-label="Theme">
                <button type="button" role="radio" aria-checked="${saved === 'light' ? 'true' : 'false'}" data-theme="light">
                    
                    <span>Light</span>
                </button>
                <button type="button" role="radio" aria-checked="${saved === 'dark' || !['light','dark','auto'].includes(saved) ? 'true' : 'false'}" data-theme="dark">
                    
                    <span>Dark</span>
                </button>
                <button type="button" role="radio" aria-checked="${saved === 'auto' ? 'true' : 'false'}" data-theme="auto">
                    
                    <span>Auto</span>
                </button>
            </div>
            <div class="la-accent-dots" role="radiogroup" aria-label="Accent colour">
                ${LA_ACCENTS.map(function(a) { return '<button type="button" role="radio" data-accent="' + a[0] + '" aria-label="' + a[1] + '" title="' + a[1] + '" aria-checked="' + (laAccentDot(localStorage.getItem('la_accent') || '') === a[0]) + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>'; }).join('')}
                <button type="button" role="radio" data-accent-own aria-label="Your own colour (HEX)" title="Your own colour (HEX)" aria-checked="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>
            </div>
            <div class="la-accent-hex" hidden><input type="color" id="la-accent-pick" aria-label="Pick a colour"><input type="text" id="la-accent-hex" maxlength="7" placeholder="#RRGGBB" spellcheck="false" autocomplete="off" aria-label="HEX colour"></div>
            <div class="la-accent-save" hidden><button type="button" id="la-accent-save">Save colour</button><span id="la-accent-msg" role="status"></span></div>
        </div>
    `;

    // The admin's Inbox: how many unread emails, beside the menu link (checked every minute while on screen)
    window.laInboxBadge = function(n) { var b = document.getElementById('la-inbox-n'); if (b) { b.textContent = n > 99 ? '99+' : String(n || ''); b.style.display = n ? 'inline-block' : 'none'; } };
    if (_isAdminAcct && !window._laInboxPoll) {
        window._laInboxPoll = true;
        var _inboxCheck = function() {
            if (document.hidden || location.pathname.indexOf('/inbox') === 0) return;   // the Inbox page counts for itself
            var t = ''; try { t = JSON.parse(localStorage.getItem('la_admin') || '{}').webToken || ''; } catch (_) {}
            if (!t) return;
            fetch('/api/inbox?view=count', { headers: { Authorization: 'Bearer ' + t } }).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) { if (d) window.laInboxBadge(d.unread); }).catch(function() {});
        };
        _inboxCheck(); setInterval(_inboxCheck, 60000);
        document.addEventListener('visibilitychange', _inboxCheck);
    }

    // Initialize theme engine (event delegation — works for sidebar + any other switcher)
    if (!window._laThemeInit) {
        window._laThemeInit = true;

        function resolve(mode) {
            return mode === 'auto'
                ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
                : mode;
        }

        function apply(mode) {
            var resolved = resolve(mode);
            if (resolved === 'dark') document.documentElement.classList.add('dark');
            else document.documentElement.classList.remove('dark');
            localStorage.setItem('la_theme', mode);
            document.querySelectorAll('.la-theme-switcher button[data-theme]').forEach(function(b) {
                b.setAttribute('aria-checked', b.getAttribute('data-theme') === mode ? 'true' : 'false');
            });
            document.dispatchEvent(new CustomEvent('themechange'));
        }

        document.addEventListener('click', function(e) {
            var btn = e.target.closest('.la-theme-switcher button[data-theme]');
            if (btn) apply(btn.getAttribute('data-theme'));
        });

        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function() {
            if (localStorage.getItem('la_theme') === 'auto') apply('auto');
        });

        window._laApplyTheme = apply;

        // Accent colour: one of the Brand Kit's colours for every detail (buttons, links, the logo on hover, active menu item…).
        // A dot shows the colour; Save keeps it with the login, so every device shows it ('' = the original neon green).
        // This device remembers the saved one (la_accent) so pages open in it straight away.
        var _accSaved = ''; try { _accSaved = localStorage.getItem('la_accent') || ''; } catch (_) {}
        var _accToken = function() { try { return JSON.parse(localStorage.getItem('la_admin') || '{}').webToken || ''; } catch (_) { return ''; } };
        // Your own colour: a HEX code (#RRGGBB), with black or white text on it, whichever reads better
        var isHex = function(a) { return /^#[0-9a-f]{6}$/i.test(a || ''); };
        // Words on the accent: black or white, whichever reads; an orange always takes white
        var inkOf = function(h) { var n = parseInt(h.slice(1), 16), r = n >> 16, g = n >> 8 & 255, b = n & 255;
            var mx = Math.max(r, g, b), mn = Math.min(r, g, b), hue = mx === mn ? -1 : mx === r ? (60 * ((g - b) / (mx - mn)) + 360) % 360 : -1;
            if (hue >= 15 && hue <= 45 && mx - mn > 90) return '#ffffff';
            return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#000000' : '#ffffff'; };
        // Light theme: a colour too pale to read on white (neon, yellow, pastel) is darkened, same hue, until it does (3:1)
        var onWhite = function(h) {
            var rgb = [1, 3, 5].map(function(i) { return parseInt(h.substr(i, 2), 16); });
            var lum = function(c) { return c.map(function(v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }).reduce(function(s, v, i) { return s + v * [0.2126, 0.7152, 0.0722][i]; }, 0); };
            for (var k = 1; k > 0.2 && 1.05 / (lum(rgb.map(function(v) { return v * k; })) + 0.05) < 3; k -= 0.02) {}
            return '#' + rgb.map(function(v) { return ('0' + Math.round(v * k).toString(16)).slice(-2); }).join('');
        };
        function applyAccent(a) {
            a = a || '';
            var root = document.documentElement;
            if (a) root.setAttribute('data-accent', a); else root.removeAttribute('data-accent');
            if (isHex(a)) { var shown = root.classList.contains('dark') ? a : onWhite(a); root.style.setProperty('--la-accent', shown); root.style.setProperty('--la-accent-ink', inkOf(shown)); }
            else { root.style.removeProperty('--la-accent'); root.style.removeProperty('--la-accent-ink'); }
            document.querySelectorAll('.la-accent-dots button[data-accent]').forEach(function(b) { b.setAttribute('aria-checked', b.getAttribute('data-accent') === laAccentDot(a) ? 'true' : 'false'); });
            document.querySelectorAll('.la-accent-dots button[data-accent-own]').forEach(function(b) { b.setAttribute('aria-checked', isHex(a) ? 'true' : 'false'); if (isHex(a)) b.style.setProperty('--dot', a); });
            document.querySelectorAll('#la-accent-pick').forEach(function(i) { if (isHex(a)) i.value = a.toLowerCase(); });
            document.querySelectorAll('#la-accent-hex').forEach(function(i) { if (isHex(a) && document.activeElement !== i) i.value = a.toUpperCase(); });
            // Save shows while the colour on screen isn't the saved one
            document.querySelectorAll('.la-accent-save').forEach(function(r) { if (a !== _accSaved) { r.hidden = false; var m = r.querySelector('#la-accent-msg'); if (m) m.textContent = ''; } else if (!r.dataset.justSaved) r.hidden = true; });
            // Video players take a colour value, not the CSS variable
            var hex = getComputedStyle(document.documentElement).getPropertyValue('--la-accent').trim();
            if (hex) document.querySelectorAll('mux-player').forEach(function(m) { m.setAttribute('accent-color', hex); });
            document.dispatchEvent(new CustomEvent('accentchange'));
        }
        function hexRows(show) { document.querySelectorAll('.la-accent-hex').forEach(function(r) { r.hidden = !show; }); }
        // Typing a HEX code (# optional, 3 or 6 digits) or picking a colour shows it straight away; Save keeps it
        document.addEventListener('input', function(e) {
            if (e.target.id === 'la-accent-pick') { applyAccent(e.target.value.toLowerCase()); return; }
            if (e.target.id !== 'la-accent-hex') return;
            var v = e.target.value.trim().replace(/^#?/, '#');
            if (/^#[0-9a-f]{3}$/i.test(v)) v = '#' + v.slice(1).split('').map(function(c) { return c + c; }).join('');
            if (isHex(v)) applyAccent(v.toLowerCase());
        });
        function keepAccent(a) { _accSaved = a; try { if (a) localStorage.setItem('la_accent', a); else localStorage.removeItem('la_accent'); } catch (_) {} }
        document.addEventListener('click', function(e) {
            // Closed, the dots show only the chosen colour; clicking it opens them all, picking one closes them
            var btn = e.target.closest('.la-accent-dots button[data-accent]');
            var dots = btn && btn.parentNode;
            if (btn && !dots.classList.contains('open')) { dots.classList.add('open'); return; }
            if (btn) { applyAccent(btn.getAttribute('data-accent')); dots.classList.remove('open'); hexRows(false); return; }
            // Your own colour: opens the colour picker and the HEX box under the dots
            var own = e.target.closest('.la-accent-dots button[data-accent-own]');
            if (own && !own.parentNode.classList.contains('open')) { own.parentNode.classList.add('open'); return; }
            if (own) { hexRows(true); var hx = document.getElementById('la-accent-hex'); if (hx) hx.focus(); return; }
            if (!e.target.closest('.la-accent-dots, .la-accent-hex')) { document.querySelectorAll('.la-accent-dots.open').forEach(function(d) { d.classList.remove('open'); }); hexRows(false); }
            var save = e.target.closest('#la-accent-save');
            if (!save) return;
            var a = document.documentElement.getAttribute('data-accent') || '', row = save.parentNode, msg = row.querySelector('#la-accent-msg');
            save.disabled = true; if (msg) msg.textContent = 'Saving…';
            fetch('/api/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + _accToken() }, body: JSON.stringify({ accent: a }) })
                .then(function(r) { if (!r.ok) throw new Error(r.status); keepAccent(a); save.hidden = true; if (msg) msg.textContent = 'Saved on every device'; row.dataset.justSaved = '1';
                    setTimeout(function() { delete row.dataset.justSaved; save.hidden = false; if ((document.documentElement.getAttribute('data-accent') || '') === _accSaved) row.hidden = true; }, 2500); })
                .catch(function() { if (msg) msg.textContent = 'Could not save. Try again.'; })
                .then(function() { save.disabled = false; });
        });
        document.addEventListener('themechange', function() { applyAccent(document.documentElement.getAttribute('data-accent') || ''); });
        if (_accSaved) applyAccent(document.documentElement.getAttribute('data-accent') || _accSaved);
        // The colour saved with the login (from another device): shown here too, unless a new one is being tried
        if (_accToken()) fetch('/api/prefs', { headers: { Authorization: 'Bearer ' + _accToken() } }).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
            if (!d) return;
            d.accent = d.accent || '';
            // The account with 4K on in Accounts (the dashboard banner plays its 4K videos in full 4K)
            var k4 = d.video4k ? d.slug : '';
            try { if ((localStorage.getItem('la_4k') || '') !== k4) { localStorage.setItem('la_4k', k4); document.dispatchEvent(new Event('la-4k')); } } catch (_) {}
            if (d.accent === _accSaved) return;
            var showing = document.documentElement.getAttribute('data-accent') || '', trying = showing !== _accSaved;
            keepAccent(d.accent);
            if (!trying) applyAccent(d.accent);
        }).catch(function() {});
        window._laApplyAccent = applyAccent;
    }

    // --- Venue Name System (shared across all pages) ---
    var DEFAULT_VENUE = 'LOCAL / ASSETS™';

    window.getVenueName = function() {
        return localStorage.getItem('la_venue_name') || DEFAULT_VENUE;
    };

    // Fetch client profile for cookie-session users only.
    // Admin users authenticate via webToken (localStorage) — skip this call for them.
    var _adminToken = (function() {
        try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); return a.webToken || ''; } catch(e) { return ''; }
    })();
    if (!_adminToken) {
        fetch('/api/client-profile', { credentials: 'include' })
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(profile) {
                if (profile && profile.name) {
                    localStorage.setItem('la_venue_name', profile.name.toUpperCase());
                    window.applyVenueName();
                }
            })
            .catch(function() {});
    }

    window.applyVenueName = function() {
        var name = window.getVenueName().toUpperCase();
        var breadcrumb = document.getElementById('venue-breadcrumb');
        var tier = document.getElementById('venue-tier');
        window.laSetBreadcrumb(breadcrumb, name);
        if (tier) tier.textContent = String(name).toUpperCase();
        document.querySelectorAll('[data-venue-label]').forEach(function(el) {
            el.textContent = name;
        });
        window._updateAuthAvatar();
    };

    window.openVenueEditor = function() {
        var popover = document.getElementById('venue-popover');
        var input = document.getElementById('venue-input');
        if (!popover || !input) return;
        popover.classList.toggle('hidden');
        if (!popover.classList.contains('hidden')) {
            input.value = window.getVenueName();
            input.focus();
            input.style.borderColor = 'var(--la-accent)';
            input.setSelectionRange(input.value.length, input.value.length);
        }
    };

    window.closeVenueEditor = function() {
        var input = document.getElementById('venue-input');
        var isDark = document.documentElement.classList.contains('dark');
        if (input) input.style.borderColor = isDark ? '#27272a' : '#e4e4e7';
        var popover = document.getElementById('venue-popover');
        if (popover) popover.classList.add('hidden');
    };

    window.saveVenueName = function() {
        var input = document.getElementById('venue-input');
        if (!input) return;
        var name = input.value.trim();
        if (!name) return;
        localStorage.setItem('la_venue_name', name.toUpperCase());
        window.closeVenueEditor();
        window.applyVenueName();
        if (typeof fetchRecentUploads === 'function') fetchRecentUploads();
    };

    // Inject venue editor modal if not already present
    if (!document.getElementById('venue-popover')) {
        var popover = document.createElement('div');
        popover.id = 'venue-popover';
        popover.className = 'hidden fixed inset-0 z-50 flex items-center justify-center px-4';
        popover.innerHTML = '<div class="fixed inset-0 bg-black/90 backdrop-blur-sm" onclick="closeVenueEditor()"></div>'
            + '<div class="relative w-full max-w-sm bg-[#050505] border border-[#27272a] p-6">'
            + '<div class="flex items-center justify-between mb-6">'
            + '<span class="text-[10px] font-mono text-zinc-500 uppercase tracking-[0.3em]">Venue Configuration</span>'
            + '<button onclick="closeVenueEditor()" class="w-6 h-6 flex items-center justify-center text-zinc-600 hover:text-white transition-colors">'
            + '<iconify-icon icon="solar:close-circle-linear" class="text-base"></iconify-icon>'
            + '</button></div>'
            + '<label class="text-[9px] font-mono text-zinc-600 uppercase tracking-widest block mb-2">Venue Name</label>'
            + '<input id="venue-input" type="text" maxlength="40" style="outline:none;box-shadow:none" class="w-full bg-[#0a0a0a] border border-[#27272a] text-white text-sm font-mono px-4 py-3 focus:outline-none focus:ring-0 focus:border-[#39FF14] transition-colors placeholder:text-zinc-700 uppercase tracking-wider mb-6" placeholder="e.g. VENUE NAME" spellcheck="false" autocomplete="off" autocapitalize="characters">'
            + '<button onclick="saveVenueName()" class="w-full py-3 text-[10px] font-mono font-bold uppercase tracking-[0.3em] bg-[#39FF14] text-black hover:bg-white transition-colors">Save Changes</button>'
            + '</div>';
        document.body.appendChild(popover);
    }

    // Venue editor keyboard + outside-click handlers
    document.addEventListener('keydown', function(e) {
        var popover = document.getElementById('venue-popover');
        if (!popover) return;
        if (e.key === 'Enter' && !popover.classList.contains('hidden')) window.saveVenueName();
        if (e.key === 'Escape') window.closeVenueEditor();
    });

    document.addEventListener('click', function(e) {
        var popover = document.getElementById('venue-popover');
        var avatar = document.getElementById('venue-avatar');
        var inner = popover ? popover.querySelector('.max-w-sm') : null;
        if (popover && !popover.classList.contains('hidden') && inner && !inner.contains(e.target) && e.target !== avatar) {
            popover.classList.add('hidden');
        }
    });

    // ── Auth avatar (venue-avatar button, shared by all pages) ──────────
    var _SESSION_MS = 10 * 60 * 1000;

    window.LA_ADMIN_LOGOUT = function() {
        // Ends the sign-in on the server too, so a copy of its token stops working
        try {
            var t = (JSON.parse(localStorage.getItem('la_admin') || 'null') || {}).webToken;
            if (t) fetch('/api/switch-venue', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + t }, body: JSON.stringify({ signOut: true }) }).catch(function() {});
        } catch (_) {}
        localStorage.removeItem('la_admin');
        try { localStorage.removeItem('la_accent'); localStorage.removeItem('la_viewer'); } catch (_) {}   // each person's colour and seat are their own: not left for the next one
        var d = document.getElementById('la-auth-drop');
        if (d) d.remove();
        window.location.replace('/login.html');
    };

    function _getAdminSession() {
        try {
            var raw = localStorage.getItem('la_admin');
            if (!raw) return null;
            var d = JSON.parse(raw);
            if (!d || !d.ts || Date.now() - d.ts > _SESSION_MS) return null;
            return d;
        } catch(e) { return null; }
    }

    function _sessionTimeStr(ts) {
        var rem = Math.max(0, _SESSION_MS - (Date.now() - ts));
        var s = Math.ceil(rem / 1000);
        var m = Math.floor(s / 60);
        var ss = s % 60;
        return m + ':' + (ss < 10 ? '0' : '') + ss;
    }

    function _esc(v) {
        return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    }

    // Accounts listed in several venues (VENUES_CONFIG) can switch between them.
    // Phones: the logo starts on the left so the close button on the right never covers it
    if (!document.getElementById('la-side-css')) {
        var _sc = document.createElement('style');
        _sc.id = 'la-side-css';
        _sc.textContent = '@media (max-width:767px){#la-side-head{justify-content:flex-start !important;padding-left:24px !important;padding-right:64px !important}#la-side-head > a{width:auto !important;max-width:100%}#la-side-head > a img{width:auto !important;max-width:100%;object-position:left center}}';
        document.head.appendChild(_sc);
    }
    // Account menu (avatar): name and email, the accounts to switch to, log out
    var _LA_ICON = {
        venue: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 21V9l8-5 8 5v12"/><path d="M9 21v-6h6v6"/></svg>',
        artist: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 20.5c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/></svg>',
        label: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.5"/><path d="M12 6.5a5.5 5.5 0 0 0-5.5 5.5"/></svg>',
        management: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7.5" width="17" height="12" rx="2"/><path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5"/><path d="M3.5 12.5h17"/></svg>',
        admin: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l7 2.8v5.2c0 4.4-2.9 7.9-7 9-4.1-1.1-7-4.6-7-9V6.3l7-2.8z"/><path d="M9 12.2l2.2 2.2 4-4.2"/></svg>',   // admin: a shield
        check: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
        out: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4H5v16h5"/><path d="M14 8l4 4-4 4"/><path d="M18 12H9"/></svg>'
    };
    if (!document.getElementById('la-acct-css')) {
        var _acs = document.createElement('style');
        _acs.id = 'la-acct-css';
        _acs.textContent =
            '#la-auth-drop{font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;animation:laAcctIn .16s cubic-bezier(.22,1,.36,1)}' +
            '@keyframes laAcctIn{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}' +
            '.la-acct-head{padding:16px 18px 14px;border-bottom:1px solid var(--la-line,#3a3b40)}' +
            '.la-acct-name{font-size:15px;font-weight:600;color:var(--la-text,#fafafa);line-height:1.25;word-break:break-word}' +
            '.la-acct-mail{margin-top:4px;font-size:13px;color:var(--la-sub,#a1a1aa);word-break:break-all}' +
            '.la-acct-group{padding:4px 0}' +
            '.la-acct-group + .la-acct-group{border-top:1px solid var(--la-line,#3a3b40)}' +
            '.la-acct-row{display:flex;align-items:center;gap:12px;width:100%;padding:10px 18px;background:none;border:0;color:var(--la-text,#fafafa);font:400 14px/1.2 "Helvetica Neue",Helvetica,Arial,sans-serif;text-align:left;cursor:pointer;transition:background .12s ease}' +
            '.la-acct-row svg{width:17px;height:17px}' +
            '.la-acct-row svg{flex-shrink:0;color:var(--la-sub,#a1a1aa)}' +
            '.la-acct-row:hover:not(:disabled){background:color-mix(in srgb,var(--la-text,#fafafa) 6%,transparent)}' +
            '.la-acct-row.cur{cursor:default}' +
            '.la-acct-row.sub{padding-left:42px;font-size:.92em;color:var(--la-sub,#a1a1aa)}' +
            '.la-acct-row.sub svg{width:15px;height:15px}' +
            '.la-acct-row span{flex:1;min-width:0}' +
            '.la-acct-check{display:flex;margin-left:auto}' +
            '.la-acct-check svg{width:15px;height:15px;color:var(--la-accent, #39FF14)}';
        document.head.appendChild(_acs);
    }
    // Client names in capitals ("EXAMPLE VENUE"), the local / assets account as its wordmark
    function _niceName(n) {
        n = String(n || '').trim();
        if (/^local\s*[\/-]?\s*assets\b/i.test(n)) return 'local / assets™';
        return n.toUpperCase();
    }
    function _venueSwitcherHtml(session) {
        var venues = (Array.isArray(session.venues) ? session.venues.slice() : [])
            // local / assets (the admin account) first, then the clients A–Z
            .sort(function(a, b) {
                var aa = /^local\s*[\/-]?\s*assets\b/i.test(String(a.name || '').trim()) || a.slug === 'local-assets-admin';
                var bb = /^local\s*[\/-]?\s*assets\b/i.test(String(b.name || '').trim()) || b.slug === 'local-assets-admin';
                return (bb - aa) || String(a.name || '').localeCompare(String(b.name || ''));
            });
        if (venues.length < 2) return '';
        // An account's artists sit under it (the admin's menu); an artist's own choices stay as they are
        var parents = {}; venues.forEach(function(v) { if (!v.as) parents[v.slug] = true; });
        var ordered = [];
        venues.filter(function(v) { return !v.as || !parents[v.slug]; }).forEach(function(v) {
            ordered.push(v);
            // Its record labels first, then its artists, each A–Z
            if (!v.as) venues.filter(function(c) { return c.as && c.slug === v.slug; }).sort(function(a, b) { var la = /^label-/.test(a.as), lb = /^label-/.test(b.as); return (lb - la) || String(a.name).localeCompare(String(b.name)); }).forEach(function(c) { ordered.push(Object.assign({ sub: true }, c)); });
        });
        venues = ordered;
        var html = '<div data-la-switcher class="la-acct-group">';
        venues.forEach(function(v) {
            // The account itself is current only while not viewing it as one of its artists (so it can be chosen to go back)
            var current = v.slug === session.venueSlug && (v.as ? !!(session.member && session.member.owner === v.as) : !session.member);
            // Icon by what the account is: an artist, a venue, a record label, management, or local / assets itself
            var kind = v.type || (/^local\s*[\/-]?\s*assets\b/i.test(String(v.name || '')) || v.slug === 'local-assets-admin' ? 'admin' : 'venue');
            html += '<button type="button" class="la-acct-row' + (v.sub ? ' sub' : '') + (current ? ' cur' : '') + '" data-venue-slug="' + _esc(v.slug) + '" data-as="' + _esc(v.as || '') + '" onclick="window.LA_SWITCH_VENUE(this.dataset.venueSlug, this.dataset.as)"' + (current ? ' disabled aria-current="true"' : '') + '>' +
                (_LA_ICON[kind] || _LA_ICON.venue) + '<span>' + _esc(_niceName(v.name)) + '</span>' + (current ? '<i class="la-acct-check">' + _LA_ICON.check + '</i>' : '') + '</button>';
        });
        return html + '</div>';
    }

    // Keeps the sign-in fresh while a page is open (tokens last an hour); an expired one goes to sign-in
    var _refreshing = false;
    async function _refreshToken() {
        var session = _getAdminSession();
        if (!session || !session.webToken || _refreshing) return;
        // Only while someone is using a page: an idle browser runs out after 10 minutes like a closed one
        if (!_isApp() && Date.now() - _lastActive() > _SESSION_MS && !_mediaPlaying() && !_deviceBusy()) return;
        _refreshing = true;
        try {
            var res = await fetch('/api/switch-venue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.webToken },
                body: JSON.stringify({ refresh: true }),
            });
            if (res.status === 401) {
                window.location.replace('/login.html');   // signing in again always starts on the Overview
                return;
            }
            var data = await res.json().catch(function() { return {}; });
            var cur = _getAdminSession();
            if (res.ok && data.webToken && cur) {
                cur.webToken = data.webToken;
                // The session runs 10 minutes from the last real use (the apps: from now)
                cur.ts = _isApp() ? Date.now() : Math.min(Date.now(), Math.max(_lastActive(), cur.ts || 0));
                if ('member' in data) {
                    var was = cur.member ? cur.member.owner : '', now = data.member ? data.member.owner : '';
                    cur.member = data.member || null;
                    if (data.member) { cur.venue = String(data.member.name).toUpperCase(); localStorage.setItem('la_venue_name', cur.venue); }
                    if (was !== now) { localStorage.setItem('la_admin', JSON.stringify(cur)); location.reload(); return; }
                }
                // Their role here changed (Team): kept, and the page drawn again when what it shows changes
                if ('role' in data) {
                    var wasV = localStorage.getItem('la_viewer') === cur.venueSlug, nowV = !!data.viewer;
                    var roleRedraw = wasV !== nowV || (cur.role === 'admin') !== (data.role === 'admin');
                    cur.role = data.role || ''; cur.viewer = nowV;
                    if (nowV) localStorage.setItem('la_viewer', cur.venueSlug || ''); else localStorage.removeItem('la_viewer');
                    if (roleRedraw && !sessionStorage.getItem('la_role_redraw')) { sessionStorage.setItem('la_role_redraw', '1'); localStorage.setItem('la_admin', JSON.stringify(cur)); location.reload(); return; }
                }
                // Keep the venue switcher in step with the accounts that still exist
                if (Array.isArray(data.venues)) {
                    var changed = JSON.stringify(data.venues) !== JSON.stringify(cur.venues || []);
                    cur.venues = data.venues;
                    localStorage.setItem('la_admin', JSON.stringify(cur));
                    if (changed) { var sw = document.querySelector('[data-la-switcher]'); if (sw) sw.outerHTML = _venueSwitcherHtml(cur); }
                } else localStorage.setItem('la_admin', JSON.stringify(cur));
            }
        } catch (e) {} finally { _refreshing = false; }
    }
    // Banners go just under the page's top bar: above it they sat under the phone's status bar and were cut off
    function _placeBanner(main, el) {
        var bar = main.querySelector(':scope > header, :scope > .la-topbar');
        if (bar) bar.insertAdjacentElement('afterend', el); else main.insertBefore(el, main.firstChild);
    }
    // Video storage switched off (the green bar says so): the pages' own red "could not load" lines from it
    // (402, "lack of payment") aren't shown as well, now or when they come in later
    function _hideStorageErrors() {
        var bad = /\b402\b|lack of payment|payment_required/i;
        var sweep = function(root) {
            var w = document.createTreeWalker(root || document.body, NodeFilter.SHOW_TEXT), n, hide = [];
            while ((n = w.nextNode())) if (bad.test(n.nodeValue)) { var el = n.parentElement; if (el && el.id !== 'la-setup' && !el.closest('#la-setup') && el.textContent.length < 400) hide.push(el); }
            hide.forEach(function(el) { el.style.display = 'none'; });
        };
        sweep();
        try { new MutationObserver(function(ms) { ms.forEach(function(m) { m.addedNodes.forEach(function(x) { if (x.nodeType === 1) sweep(x); else if (x.nodeType === 3 && x.parentElement) sweep(x.parentElement); }); if (m.type === 'characterData' && m.target.parentElement) sweep(m.target.parentElement); }); }).observe(document.body, { childList: true, subtree: true, characterData: true }); } catch (e) {}
    }
    // An unpaid invoice pauses the account: a banner on every page with the way to pay
    (function _billingBanner() {
        var session = _getAdminSession();
        if (!session || !session.webToken || _isClient) return;
        fetch('/api/billing?status=1', { headers: { 'Authorization': 'Bearer ' + session.webToken } })
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(d) {
                if (d && (d.setupPending || d.storageOff) && !d.paused) {
                    var mn = document.querySelector('main');
                    if (mn && !document.getElementById('la-setup')) {
                        var sb = document.createElement('div');
                        sb.id = 'la-setup';
                        // Green while it's being set up; red when it's disabled (like the paused bar)
                        sb.style.cssText = 'padding:12px 20px;background:' + (d.setupPending ? '#14532d' : '#7f1d1d') + ';color:#fff;font:500 13px/1.4 Inter,system-ui,sans-serif;flex-shrink:0;z-index:45;';
                        if (!d.setupPending) sb.setAttribute('role', 'alert');
                        if (d.storageOff) _hideStorageErrors();
                        sb.innerHTML = d.setupPending
                            ? '<b style="font-weight:700">Welcome to local / assets™.</b> We\'re setting up your private video storage. You can set up your Brand Kit now; uploads and recordings open as soon as it\'s ready, and we\'ll email you.'
                            // Its video storage switched off (api/_storage-check.js): said the same way, never naming the host
                            : '<b style="font-weight:700">This account is disabled.</b> Sessions, uploads, recordings and clips are stopped. Email info@local-assets.com to switch it on again.';
                        _placeBanner(mn, sb);
                    }
                    return;
                }
                if (!d || !d.paused) return;
                var main = document.querySelector('main');
                if (!main || document.getElementById('la-paused')) return;
                var b = document.createElement('div');
                b.id = 'la-paused';
                b.setAttribute('role', 'alert');
                b.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 20px;background:#7f1d1d;color:#fff;font:500 13px/1.4 Inter,system-ui,sans-serif;flex-shrink:0;z-index:45;';
                if (d.byAdmin) { b.innerHTML = '<span><b style="font-weight:700">Account paused.</b> local / assets™ has paused this account, so uploads, clips, watermarks and publishing are stopped. Email info@local-assets.com to start it again.</span>'; _placeBanner(main, b); return; }
                b.innerHTML = '<span><b style="font-weight:700">Account paused.</b> Invoice ' + _esc(d.number || '') + ' is unpaid, so uploads, clips, watermarks and publishing are stopped until it is paid.</span>' +
                    (d.payUrl ? '<a href="' + _esc(d.payUrl) + '" target="_blank" rel="noopener" style="background:#fff;color:#7f1d1d;font-weight:700;padding:7px 14px;border-radius:8px;text-decoration:none;white-space:nowrap">Pay now</a>' : '<a href="/billing" style="color:#fff;text-decoration:underline">Billing</a>');
                _placeBanner(main, b);
            }).catch(function() {});
    })();
    // ── Signing out on time ──
    // In a browser the session lasts 10 minutes from the last time anyone used a page (any tab).
    // An expired or signed-out session sends every open page to sign-in: on a timer, when a tab comes back,
    // when another tab signs out, and when Back shows a page kept from before signing out.
    // The a™ apps stay signed in (the Mac app streams sets by itself); Log out still signs them out.
    function _isApp() { return !!window.laApp; }
    function _lastActive() { try { return Number(localStorage.getItem('la_active')) || 0; } catch (_) { return 0; } }
    // Someone watching: a video or audio playing with sound (the banner and previews loop muted by themselves)
    function _mediaPlaying() {
        var list = Array.prototype.slice.call(document.querySelectorAll('video, audio, mux-player'));
        return list.some(function(m) { return !m.paused && !m.ended && !m.muted && m.volume > 0; });
    }
    // This device is recording the decks or filming as one of the cameras (Record here / Film here), or still
    // uploading a set: it stays signed in like the Mac app, however long nobody touches it
    function _deviceBusy() {
        try { return !!((window.laDeckRec && window.laDeckRec.busy && window.laDeckRec.busy()) || (window.laCamRec && window.laCamRec.busy && window.laCamRec.busy())); } catch (_) { return false; }
    }
    var _markedAt = 0;
    function _markActive(e) {
        if (e && e.isTrusted === false) return;   // only a person's own input, not events a page makes
        var now = Date.now(); if (now - _markedAt < 15000) return; _markedAt = now;
        try { localStorage.setItem('la_active', String(now)); } catch (_) {}
    }
    var _signedInAtLoad = !!_getAdminSession();
    function _checkSignedIn() {
        if (!_signedInAtLoad) return;
        if (_getAdminSession()) return;
        try { localStorage.removeItem('la_admin'); } catch (_) {}
        window.location.replace('/login.html');   // signing in again always starts on the Overview
    }
    if (_signedInAtLoad) {
        _markActive();
        // Taps, clicks, keys and the wheel: not 'scroll', which pages also cause by themselves
        ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function(ev) { window.addEventListener(ev, _markActive, { passive: true, capture: true }); });
        setInterval(function() { if (_mediaPlaying() || _deviceBusy()) _markActive(null); _checkSignedIn(); }, 20000);
        window.addEventListener('storage', function(e) { if (e.key === 'la_admin' && !e.newValue) _checkSignedIn(); });
        window.addEventListener('pageshow', function(e) { if (e.persisted) _checkSignedIn(); });
    }
    setInterval(_refreshToken, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', function() { if (document.visibilityState === 'visible') { _checkSignedIn(); _refreshToken(); } });
    _refreshToken();
    // The account menu again from the server now (an artist or label added or deleted)
    window.LA_REFRESH_ACCOUNTS = function() { _refreshToken(); };

    window.LA_SWITCH_VENUE = async function(slug, as) {
        var session = _getAdminSession();
        if (!session) { window.LA_ADMIN_LOGOUT(); return; }
        try {
            var res = await fetch('/api/switch-venue', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (session.webToken || '') },
                body: JSON.stringify({ venueSlug: slug, as: as || '' }),
            });
            var data = await res.json().catch(function() { return {}; });
            if (!res.ok) { alert(data.error || 'Could not switch venue'); return; }
            session.webToken  = data.webToken;
            session.venue     = (data.venue || '').toUpperCase();
            session.venueSlug = data.venueSlug;
            session.member    = data.member || null;
            session.venues    = data.venues || session.venues;
            // Their role on the account they move to (Team): pages show it from the first paint
            session.role      = data.role || '';
            session.viewer    = !!data.viewer;
            if (data.viewer) localStorage.setItem('la_viewer', data.venueSlug || ''); else localStorage.removeItem('la_viewer');
            localStorage.setItem('la_admin', JSON.stringify(session));
            localStorage.setItem('la_venue_name', session.venue);
            Object.keys(localStorage).forEach(function(k) { if (k.indexOf('la_revenue_cache_v2') === 0) localStorage.removeItem(k); });
            window.location.replace('/dashboard');   // another account always opens on its Overview
        } catch (e) { alert('Could not switch venue'); }
    };

    function _toggleAuthDrop(session, btn) {
        var existing = document.getElementById('la-auth-drop');
        if (existing) {
            existing.remove();
            if (window._authDropInterval) clearInterval(window._authDropInterval);
            return;
        }

        var rect = btn.getBoundingClientRect();
        var drop = document.createElement('div');
        drop.id = 'la-auth-drop';
        drop.style.cssText = [
            'position:fixed',
            'top:' + (rect.bottom + 8) + 'px',
            'border-radius:8px',
            'overflow:hidden',
            'right:' + (window.innerWidth - rect.right) + 'px',
            'background:var(--la-raised, #0a0a0a)',
            'border:1px solid var(--la-line, #27272a)',
            'min-width:230px',
            'max-width:min(340px, calc(100vw - 24px))',
            'z-index:99999',
            'box-shadow:0 18px 44px -16px rgba(0,0,0,.55)',
        ].join(';');

        var venue = session.venue || localStorage.getItem('la_venue_name') || 'local / assets™';

        drop.innerHTML =
            '<div class="la-acct-head"><div class="la-acct-name">' + _esc(_niceName(venue)) + '</div><div class="la-acct-mail">' + _esc(session.email || '') + '</div></div>' +
            _venueSwitcherHtml(session) +
            '<div class="la-acct-group"><button type="button" class="la-acct-row" onclick="window.LA_ADMIN_LOGOUT()">' + _LA_ICON.out + '<span>Logout</span></button></div>';

        document.body.appendChild(drop);

        window._authDropInterval = setInterval(function() {
            var el = document.getElementById('la-drop-timer');
            if (!el) { clearInterval(window._authDropInterval); return; }
            var s2 = _getAdminSession();
            if (!s2) { window.LA_ADMIN_LOGOUT(); return; }
            el.textContent = _sessionTimeStr(s2.ts);
        }, 1000);

        setTimeout(function() {
            document.addEventListener('click', function _closeHandler(e) {
                var d = document.getElementById('la-auth-drop');
                if (d && !d.contains(e.target) && e.target !== btn) {
                    d.remove();
                    clearInterval(window._authDropInterval);
                    document.removeEventListener('click', _closeHandler);
                }
            });
        }, 50);
    }

    window._updateAuthAvatar = function() {
        var btn = document.getElementById('venue-avatar');
        if (!btn) return;

        var session = _getAdminSession();

        if (!session) {
            // Not logged in → "SIGN IN" pill
            btn.className = 'la-sign-in-btn';
            btn.style.cssText = '';
            btn.textContent = 'Sign in';
            btn.title = 'Sign in';
            btn.onclick = function(e) { e.stopPropagation(); window.location.href = '/login.html'; };
        } else {
            // Logged in → profile photo (or initial fallback)
            btn.className = 'shrink-0';   // the same picture on every page (each page's own classes differed: hover zoom, glow)
            // 36px: the same height as the notifications and camera boxes beside it
            btn.style.cssText = 'width:36px;height:36px;min-width:36px;border-radius:50%;overflow:visible;cursor:pointer;flex-shrink:0;position:relative;display:inline-flex;align-items:center;justify-content:center;padding:0;background:transparent;';
            btn.title = session.name || session.email || 'Account';
            var initial = '<span style="width:36px;height:36px;border-radius:50%;background:#3f3f46;box-shadow:0 0 0 1px var(--la-line,#3f3f46);display:inline-flex;align-items:center;justify-content:center;font-family:monospace;font-size:13px;font-weight:700;color:#fff;">' + _esc((session.name || session.email || 'A').charAt(0).toUpperCase()) + '</span>';

            if (session.picture) {
                // no-referrer: Google's profile photos can refuse a request that names the page (seen on phones), which
                // left a dark empty circle. If it still can't load, the initial instead
                btn.innerHTML = '<img src="' + _esc(session.picture) + '" referrerpolicy="no-referrer" style="display:block;width:36px;height:36px;max-width:none;border-radius:50%;object-fit:cover;border:1px solid var(--la-line,#27272a);box-sizing:border-box;transition:border-color .2s;" alt="">';
                var im = btn.firstChild;
                im.onmouseover = function() { im.style.borderColor = 'var(--la-accent)'; };
                im.onmouseout = function() { im.style.borderColor = 'var(--la-line,#27272a)'; };
                im.onerror = function() { btn.innerHTML = initial; };
                im.onload = function() { if (!im.naturalWidth) btn.innerHTML = initial; };
            } else {
                btn.innerHTML = initial;
            }

            btn.onclick = function(e) { e.stopPropagation(); _toggleAuthDrop(session, btn); };
            // Some pages write the account's first letter into this button once their data loads, which wiped the
            // photo (a dark circle with a letter hard to see, mostly on phones where the timing differs): put it back
            if (!btn._laKeep) {
                btn._laKeep = new MutationObserver(function() {
                    if (!btn.firstElementChild && _getAdminSession() && !btn.classList.contains('la-sign-in-btn')) window._updateAuthAvatar();
                });
                btn._laKeep.observe(btn, { childList: true });
            }
        }
    };

    window.applyVenueName();

    // Kick off an expiry watcher so the page redirects when session dies
    setInterval(function() {
        if (!_getAdminSession() && document.getElementById('venue-avatar')) {
            window._updateAuthAvatar();
        }
    }, 15000);
});
// The version under the sidebar follows the newest a™ release (apps/mac-latest.json), so it never goes stale.
// Inside a™ it's the version installed on this Mac (as in About a™), with a link to the newer one when there is one
(function() {
    function run() {
    if (!document.querySelector('[data-la-version]')) return;
    // The last version seen at once (no placeholder number), then the newest from the release file
    try { var seen = localStorage.getItem('la_version'); if (seen) document.querySelectorAll('[data-la-version]').forEach(function(el) { if (!el.textContent) el.textContent = seen; }); } catch (_) {}
    var mine = (/\)\s\S+\/(\d+(?:\.\d+)+)\sChrome\/.*Electron\//.exec(navigator.userAgent) || [])[1] || '';
    var newer = function(a, b) { a = a.split('.').map(Number); b = b.split('.').map(Number); for (var i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); } return false; };
    fetch('/apps/mac-latest.json', { cache: 'no-cache' }).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
        var latest = d && /^\d+(\.\d+)*$/.test(String(d.version || '')) ? String(d.version) : '';
        if (!latest && !mine) return;
        try { localStorage.setItem('la_version', 'V' + (mine || latest)); } catch (_) {}
        document.querySelectorAll('[data-la-version]').forEach(function(el) {
            el.textContent = 'V' + (mine || latest);
            if (mine && latest && newer(latest, mine)) {
                var a = document.createElement('a'); a.href = '/download'; a.textContent = ' · Update to ' + latest; a.style.color = 'var(--la-accent)';
                el.appendChild(a);
            }
        });
    }).catch(function() {});
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();

// The terms: the first time someone opens the dashboard they tick that they agree to the Terms of Service
// and have read the Privacy policy. Asked once per version (api/switch-venue.js keeps who agreed and when).
(function() {
    function session() { try { var d = JSON.parse(localStorage.getItem('la_admin') || 'null'); return d && d.webToken ? d : null; } catch (_) { return null; } }
    function post(token, body) {
        return fetch('/api/switch-venue', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token }, body: JSON.stringify(body) })
            .then(function(r) { return r.json().catch(function() { return {}; }).then(function(d) { d._status = r.status; return d; }); });
    }
    function ask(s, version, updated, next) {
        if (document.getElementById('la-terms')) return;
        var st = document.createElement('style');
        st.textContent = '#la-terms .lad-panel{width:480px}#la-terms .lat-eyebrow{font:500 10px/1 "JetBrains Mono",ui-monospace,monospace;letter-spacing:.24em;text-transform:uppercase;color:var(--la-dim,#7c8178);margin-bottom:14px}'
            + '#la-terms a{color:var(--la-text,#fafafa);text-decoration:underline;text-decoration-color:var(--la-accent, #39FF14);text-underline-offset:3px}'
            + '#la-terms .lat-check{display:flex;gap:12px;align-items:flex-start;margin-top:20px;padding:14px 16px;border:1px solid var(--la-line,#27272a);border-radius:16px;cursor:pointer;font-size:14px;line-height:1.5;color:var(--la-text,#fafafa)}'
            + '#la-terms .lat-check input{flex:none;width:18px;height:18px;margin-top:1px;accent-color:var(--la-accent, #39FF14);cursor:pointer}'
            + '#la-terms .lad-btn.primary[disabled]{opacity:.4;cursor:not-allowed;filter:none}'
            + '#la-terms .lat-err{margin-top:12px;font-size:13px;color:var(--la-bad,#ef4444);min-height:0}';
        document.head.appendChild(st);
        var wrap = document.createElement('div');
        wrap.className = 'lad-backdrop'; wrap.id = 'la-terms';
        wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-labelledby', 'la-terms-title');
        wrap.innerHTML = '<div class="lad-panel">'
            + '<p class="lat-eyebrow">' + (updated ? 'Updated terms' : 'Before you start') + '</p>'
            + '<h2 class="lad-title" id="la-terms-title">OUR TERMS</h2>'
            + (updated
                ? '<p class="lad-msg">We\'ve updated our <a href="/terms" target="_blank" rel="noopener">Terms of Service</a>: payments, cancellation and refunds now have their own section. Our <a href="/privacy" target="_blank" rel="noopener">Privacy policy</a> explains what we keep and why. Please agree to carry on.</p>'
                : '<p class="lad-msg">To use local / assets™, please agree to our <a href="/terms" target="_blank" rel="noopener">Terms of Service</a>. Our <a href="/privacy" target="_blank" rel="noopener">Privacy policy</a> explains what we keep and why. You only need to do this once.</p>')
            + '<label class="lat-check"><input type="checkbox" id="la-terms-tick"><span>I agree to the Terms of Service and have read the Privacy policy.</span></label>'
            + '<p class="lat-err" id="la-terms-err"></p>'
            + '<div class="lad-actions"><button type="button" class="lad-btn primary" id="la-terms-ok" disabled>Continue</button><button type="button" class="lad-btn ghost" id="la-terms-out">Logout</button></div>'
            + '</div>';
        document.body.appendChild(wrap);
        requestAnimationFrame(function() { wrap.classList.add('in'); });
        var tick = wrap.querySelector('#la-terms-tick'), ok = wrap.querySelector('#la-terms-ok'), err = wrap.querySelector('#la-terms-err');
        tick.addEventListener('change', function() { ok.disabled = !tick.checked; });
        wrap.querySelector('#la-terms-out').addEventListener('click', function() { if (window.LA_ADMIN_LOGOUT) window.LA_ADMIN_LOGOUT(); });
        ok.addEventListener('click', function() {
            if (!tick.checked) return;
            ok.disabled = true; err.textContent = '';
            var cur = session() || s;
            post(cur.webToken, { acceptTerms: version }).then(function(d) {
                if (!d.ok) { err.textContent = d.error || 'Could not save that. Try again.'; ok.disabled = false; return; }
                wrap.classList.remove('in'); setTimeout(function() { wrap.remove(); if (next) next(); }, 160);
            }).catch(function() { err.textContent = 'Could not save that. Check the connection and try again.'; ok.disabled = false; });
        });
    }
    // Signing up: the account picks its @username (others find it by it to add it), right after the terms
    function brand(token, body) {
        return fetch('/api/brand', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token }, body: JSON.stringify(body) })
            .then(function(r) { return r.json().catch(function() { return {}; }).then(function(d) { d._status = r.status; return d; }); });
    }
    function askUsername(s, suggest, forAccount, done) {
        if (document.getElementById('la-user')) return;
        var wrap = document.createElement('div');
        wrap.className = 'lad-backdrop'; wrap.id = 'la-user';
        wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-labelledby', 'la-user-title');
        var guess = String(suggest || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 30);
        wrap.innerHTML = '<div class="lad-panel" style="width:480px">'
            + '<p style="font:500 10px/1 \'JetBrains Mono\',ui-monospace,monospace;letter-spacing:.24em;text-transform:uppercase;color:var(--la-dim,#7c8178);margin-bottom:14px">One last step</p>'
            + '<h2 class="lad-title" id="la-user-title">PICK YOUR @USERNAME</h2>'
            + '<p class="lad-msg">' + (forAccount ? 'Your account\'s @username, and yours. ' : 'Everyone has their own. ') + 'Record labels, venues and artists find you by it to work with you. You\'re always asked before anyone adds you. You can change it later in Brand Kit.</p>'
            + '<div style="position:relative;margin-top:20px"><span style="position:absolute;left:16px;top:50%;transform:translateY(-50%);color:var(--la-dim,#7c8178);font-size:15px">@</span>'
            + '<input id="la-user-in" maxlength="30" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + guess + '" aria-label="@username" style="width:100%;box-sizing:border-box;padding:13px 16px 13px 32px;border-radius:14px;border:1px solid var(--la-line,#27272a);background:var(--la-bg,#000);color:var(--la-text,#fafafa);font-size:15px;outline:none"></div>'
            + '<p id="la-user-msg" style="margin-top:10px;font-size:13px;min-height:18px;color:var(--la-dim,#7c8178)">3 to 30 letters, numbers, dots or underscores.</p>'
            + '<div class="lad-actions"><button type="button" class="lad-btn primary" id="la-user-ok" disabled>Continue</button></div>'
            + '</div>';
        document.body.appendChild(wrap);
        requestAnimationFrame(function() { wrap.classList.add('in'); });
        var inp = wrap.querySelector('#la-user-in'), ok = wrap.querySelector('#la-user-ok'), msg = wrap.querySelector('#la-user-msg'), t = 0, free = '';
        var say = function(text, good, bad) { msg.textContent = text; msg.style.color = good ? 'var(--la-ok, #39FF14)' : bad ? 'var(--la-bad,#ef4444)' : 'var(--la-dim,#7c8178)'; };
        var check = function() {
            var u = inp.value.trim().replace(/^@+/, '').toLowerCase(); free = ''; ok.disabled = true; clearTimeout(t);
            if (!/^[a-z0-9](?:[a-z0-9._]{1,28})[a-z0-9]$/.test(u)) { say('3 to 30 letters, numbers, dots or underscores.', false, u.length >= 3); return; }
            say('Checking…');
            t = setTimeout(function() {
                brand((session() || s).webToken, { action: 'checkUsername', username: u, signup: true }).then(function(d) {
                    if (inp.value.trim().replace(/^@+/, '').toLowerCase() !== u) return;
                    if (d._status !== 200) { say('Could not check right now. Try again.', false, true); return; }
                    if (d.available) { free = u; ok.disabled = false; say('@' + u + ' is available', true); } else say('@' + u + ' is already taken', false, true);
                }).catch(function() { say('Could not check right now. Try again.', false, true); });
            }, 300);
        };
        inp.addEventListener('input', check);
        inp.addEventListener('keydown', function(e) { if (e.key === 'Enter' && !ok.disabled) ok.click(); });
        setTimeout(function() { var n = inp.value.length; inp.focus(); inp.setSelectionRange(n, n); }, 60);
        ok.addEventListener('click', function() {
            if (!free) return;
            ok.disabled = true;
            brand((session() || s).webToken, { action: 'setUsername', username: free, signup: true }).then(function(d) {
                if (d._status !== 200) { say(d.error || 'Could not save that. Try again.', false, true); ok.disabled = false; return; }
                wrap.classList.remove('in'); setTimeout(function() { wrap.remove(); if (done) done(); }, 160);
            }).catch(function() { say('Could not save that. Check the connection and try again.', false, true); ok.disabled = false; });
        });
        check();
    }
    // A venue or record label asks to add you (by @username or email): a popup on every page that stays until
    // you accept or decline, one request at a time
    var _linksAt = 0;
    function askLinks(s) {
        if (document.getElementById('la-link') || document.getElementById('la-terms') || document.getElementById('la-user')) return;
        _linksAt = Date.now();
        fetch('/api/brand?linkRequests=1', { headers: { 'Authorization': 'Bearer ' + (session() || s).webToken } })
            .then(function(r) { return r.ok ? r.json() : {}; }).then(function(d) {
                var q = (d.linkRequests || []).sort(function(a, b) { return (a.at || 0) - (b.at || 0); })[0];
                if (!q || document.getElementById('la-link')) return;
                var esc = function(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
                var from = esc(q.fromName), label = q.kind === 'label', venue = q.fromType === 'venue';
                var wrap = document.createElement('div');
                wrap.className = 'lad-backdrop'; wrap.id = 'la-link';
                wrap.setAttribute('role', 'alertdialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-labelledby', 'la-link-title');
                wrap.innerHTML = '<div class="lad-panel" style="width:480px">'
                    + '<p style="font:500 10px/1 \'JetBrains Mono\',ui-monospace,monospace;letter-spacing:.24em;text-transform:uppercase;color:var(--la-accent,#39FF14);margin-bottom:14px">' + (venue ? 'A venue' : 'A record label') + ' wants to add you</p>'
                    + '<h2 class="lad-title" id="la-link-title">' + from + '</h2>'
                    + '<p class="lad-msg">' + from + ' wants to add ' + esc(q.name) + (label ? ' as their record label' : ' as one of their artists') + '. Once you accept, you open ' + from + ' from your account menu: '
                    + (label ? 'the sets of the label\'s artists there' : 'the sets they record of you') + ', their calendar, and your Brand Kit folder, which they see too. Nothing changes until you accept.</p>'
                    + '<p id="la-link-err" style="margin-top:12px;font-size:13px;color:var(--la-bad,#ef4444);min-height:0"></p>'
                    + '<div class="lad-actions"><button type="button" class="lad-btn primary" id="la-link-yes">Accept</button><button type="button" class="lad-btn ghost" id="la-link-no">Decline</button></div>'
                    + '</div>';
                document.body.appendChild(wrap);
                requestAnimationFrame(function() { wrap.classList.add('in'); });
                // No way round it but an answer: Escape and clicks outside do nothing
                wrap.addEventListener('keydown', function(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); } }, true);
                var yes = wrap.querySelector('#la-link-yes'), no = wrap.querySelector('#la-link-no'), err = wrap.querySelector('#la-link-err');
                setTimeout(function() { yes.focus(); }, 60);
                var answer = function(accept) {
                    yes.disabled = no.disabled = true; err.textContent = '';
                    brand((session() || s).webToken, { action: 'answerLink', id: q.id, accept: accept }).then(function(r) {
                        // Answered (or already answered elsewhere): on to the next one
                        if (r._status !== 200 && r._status !== 404) { err.textContent = r.error || 'Could not save that. Try again.'; yes.disabled = no.disabled = false; return; }
                        wrap.classList.remove('in');
                        setTimeout(function() {
                            wrap.remove();
                            if (accept && r._status === 200 && window.laToast) window.laToast('Added to ' + q.fromName + '. Open it from the account menu');
                            if (window.LA_REFRESH_ACCOUNTS) window.LA_REFRESH_ACCOUNTS();
                            if (window.LA_LINKS_ANSWERED) window.LA_LINKS_ANSWERED();
                            if (window.LA_NOTES_REFRESH) window.LA_NOTES_REFRESH();
                            askLinks(s);
                        }, 160);
                    }).catch(function() { err.textContent = 'Could not save that. Check the connection and try again.'; yes.disabled = no.disabled = false; });
                };
                yes.addEventListener('click', function() { answer(true); });
                no.addEventListener('click', function() { answer(false); });
            }).catch(function() {});
    }
    function run() {
        var s = session();
        if (!s || /^\/(login|download|privacy|terms)(\.html)?$/.test(location.pathname)) return;
        post(s.webToken, { termsStatus: true }).then(function(d) {
            if (d._status !== 200 || !d.version) return;
            try {
                var a = JSON.parse(localStorage.getItem('la_admin') || '{}');
                // The role changed (Team): kept, and the page drawn again when what it shows changes (view only, Billing)
                var wasViewer = localStorage.getItem('la_viewer') === a.venueSlug;
                if (d.viewer) localStorage.setItem('la_viewer', a.venueSlug || ''); else localStorage.removeItem('la_viewer');
                if (wasViewer !== !!d.viewer || (a.role || '') !== (d.role || '')) {
                    var redraw = wasViewer !== !!d.viewer || (a.role === 'admin') !== (d.role === 'admin');
                    a.viewer = !!d.viewer; a.role = d.role || ''; localStorage.setItem('la_admin', JSON.stringify(a));
                    if (redraw && !sessionStorage.getItem('la_role_redraw')) { sessionStorage.setItem('la_role_redraw', '1'); location.reload(); return; }
                }
                sessionStorage.removeItem('la_role_redraw');
            } catch (_) {}
            // Terms first, then the @username, then any requests to add you
            var links = function() { askLinks(s); };
            var next = d.needsUsername ? function() { askUsername(s, d.suggest, d.forAccount, links); } : links;
            if (!d.accepted) ask(s, d.version, d.updated, next);
            else next();
        }).catch(function() {});
        // Coming back to the tab: any new request (at most once a minute)
        document.addEventListener('visibilitychange', function() { if (document.visibilityState === 'visible' && Date.now() - _linksAt > 60000 && session()) askLinks(session()); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();
// Who is on the platform (the admin's Accounts page, Online now): while a page is open and on screen it says so
// about once a minute, with the page and the kind of device. Nothing else is sent.
(function() {
    if (/^\/(login|download|privacy|terms|mimo)(\.html)?$/.test(location.pathname)) return;
    var ua = navigator.userAgent || '';
    var device = /iPhone|iPod/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
        : /Android/.test(ua) ? 'Android' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Other';
    var last = 0;
    function ping() {
        if (document.visibilityState !== 'visible' || Date.now() - last < 30000) return;
        var t = ''; try { t = JSON.parse(localStorage.getItem('la_admin') || '{}').webToken || ''; } catch (_) {}
        if (!t) return;
        last = Date.now();
        fetch('/api/switch-venue', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + t },
            body: JSON.stringify({ ping: { page: location.pathname.replace(/^\/|\.html$/g, '') || 'dashboard', device: device, app: !!(window.laApp && window.laApp.mac) || /Electron/.test(ua) } }) }).catch(function() {});
    }
    setTimeout(ping, 1500);
    setInterval(ping, 60000);
    document.addEventListener('visibilitychange', ping);
})();
// Notifications: a bell beside the account picture on every page. It opens like the account menu and lists what
// happened between accounts and people (asked to add you, accepted, declined, signed up, removed), newest first,
// from /api/brand?notifications=1. The red count is what came since "Mark all as read".
(function() {
    if (/^\/(login|download|privacy|terms|mimo)(\.html)?$/.test(location.pathname)) return;
    var notes = [], readAt = 0, busy = false, more = false, newCount = 0;   // the newest page or pages; more: older ones to see
    function token() { try { return JSON.parse(localStorage.getItem('la_admin') || '{}').webToken || ''; } catch (_) { return ''; } }
    function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function ago(t) {
        var s = Math.max(0, (Date.now() - t) / 1000);
        if (s < 60) return 'Just now';
        if (s < 3600) return Math.floor(s / 60) + (Math.floor(s / 60) === 1 ? ' minute ago' : ' minutes ago');
        if (s < 86400) return Math.floor(s / 3600) + (Math.floor(s / 3600) === 1 ? ' hour ago' : ' hours ago');
        if (s < 7 * 86400) return Math.floor(s / 86400) + (Math.floor(s / 86400) === 1 ? ' day ago' : ' days ago');
        return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    }
    var BELL = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>';
    if (!document.getElementById('la-bell-css')) {
        var st = document.createElement('style'); st.id = 'la-bell-css';
        // As the reference: a square bell with a grey count, a panel centred under it, rounded picture squares
        st.textContent =
            '#la-bell{position:relative;width:36px;height:36px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;background:var(--la-bg,#000);border:1px solid var(--la-line,#27272a);color:var(--la-text,#fafafa);cursor:pointer;transition:background .15s ease}' +
            '#la-bell:hover,#la-bell[aria-expanded="true"]{background:color-mix(in srgb,var(--la-text,#fafafa) 6%,var(--la-bg,#000))}' +
            '#la-bell-n{position:absolute;top:-8px;left:100%;transform:translateX(-50%);min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:6px;background:#d4d4d8;color:#18181b;font:600 11px/20px "Helvetica Neue",Helvetica,Arial,sans-serif;text-align:center}' +
            '#la-bell-drop{position:fixed;z-index:99999;width:320px;max-width:calc(100vw - 24px);max-height:min(520px,calc(100vh - 90px));display:flex;flex-direction:column;padding:4px;box-sizing:border-box;border-radius:12px;overflow:hidden;background:var(--la-raised,#18181b);border:1px solid var(--la-line,#27272a);box-shadow:0 10px 30px -10px rgba(0,0,0,.6);font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;animation:laBellIn .16s cubic-bezier(.22,1,.36,1)}' +
            '@keyframes laBellIn{from{opacity:0;transform:translateY(-4px) scale(.97)}to{opacity:1;transform:none}}' +
            '.la-bell-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:8px 12px}' +
            '.la-bell-head b{font-size:14px;font-weight:600;color:var(--la-text,#fafafa)}' +
            '.la-bell-all{all:unset;cursor:pointer;font-size:12px;font-weight:500;color:var(--la-text,#fafafa)}.la-bell-all:hover{text-decoration:underline}' +
            '.la-bell-sep{height:1px;margin:4px -4px;background:var(--la-line,#27272a)}' +
            '.la-bell-list{overflow-y:auto}' +
            '.la-bell-row{position:relative;display:flex;align-items:flex-start;gap:12px;width:100%;box-sizing:border-box;padding:8px 24px 8px 12px;border-radius:6px;background:none;border:0;text-align:left;color:color-mix(in srgb,var(--la-text,#fafafa) 80%,transparent);font:400 14px/1.43 "Helvetica Neue",Helvetica,Arial,sans-serif;cursor:pointer;transition:background .12s ease;text-decoration:none}' +
            '.la-bell-row:hover{background:color-mix(in srgb,var(--la-text,#fafafa) 7%,transparent)}' +
            '.la-bell-row b{font-weight:500;color:var(--la-text,#fafafa)}' +
            '.la-bell-av{flex:none;width:36px;height:36px;border-radius:8px;overflow:hidden;object-fit:cover;display:flex;align-items:center;justify-content:center;font:600 13px "Helvetica Neue",Helvetica,Arial,sans-serif;background:var(--la-chip,#27272a);color:var(--la-text,#fafafa)}' +
            '.la-bell-when{display:block;margin-top:4px;font-size:12px;color:var(--la-dim,#a1a1aa)}' +
            '.la-bell-dot{position:absolute;right:10px;top:50%;width:6px;height:6px;margin-top:-3px;border-radius:50%;background:var(--la-text,#fafafa)}' +
            '.la-bell-more{all:unset;display:block;box-sizing:border-box;width:100%;margin-top:4px;padding:10px 12px;border-radius:6px;text-align:center;font-size:13px;font-weight:500;color:var(--la-text,#fafafa);cursor:pointer}.la-bell-more:hover{background:color-mix(in srgb,var(--la-text,#fafafa) 7%,transparent)}.la-bell-more[disabled]{opacity:.6;cursor:default}' +
            '.la-bell-empty{padding:24px 12px;font-size:13px;color:var(--la-dim,#a1a1aa);text-align:center}';
        document.head.appendChild(st);
    }
    function unread() { return newCount; }
    function paintBell() {
        var b = document.getElementById('la-bell'); if (!b) return;
        var n = unread();
        b.innerHTML = BELL + (n ? '<span id="la-bell-n">' + (n > 99 ? '99+' : n) + '</span>' : '');
        b.setAttribute('aria-label', n ? 'Notifications, ' + n + ' new' : 'Notifications');
    }
    function load() {
        var t = token(); if (!t || busy || document.visibilityState !== 'visible') return;
        busy = true;
        // As many as are showing (at least the newest 10), so See more pages already opened stay
        fetch('/api/brand?notifications=1&limit=' + Math.min(50, Math.max(10, notes.length)), { headers: { 'Authorization': 'Bearer ' + t } })
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(d) { busy = false; if (!d) return; notes = d.notes || []; more = !!d.more; readAt = d.readAt || 0; newCount = d.unread || 0; paintBell(); if (document.getElementById('la-bell-drop')) paintDrop(); })
            .catch(function() { busy = false; });
    }
    function markRead() {
        readAt = Date.now(); newCount = 0; paintBell(); if (document.getElementById('la-bell-drop')) paintDrop();
        fetch('/api/brand', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token() }, body: JSON.stringify({ action: 'readNotifications' }) }).catch(function() {});
    }
    function paintDrop() {
        var d = document.getElementById('la-bell-drop'); if (!d) return;
        d.innerHTML = '<div class="la-bell-head"><b>Notifications</b>' + (unread() ? '<button type="button" class="la-bell-all" id="la-bell-all">Read</button>' : '') + '</div><div class="la-bell-sep" role="separator"></div>' +
            '<div class="la-bell-list">' + (notes.length ? notes.map(function(n) {
                var initial = String(n.who || '?').trim().charAt(0).toUpperCase();
                // The sender's profile picture (their Brand Kit one), else their initial
                var av = n.avatar ? '<img class="la-bell-av" src="' + esc(n.avatar) + '" alt="" width="36" height="36">' : '<span class="la-bell-av">' + esc(initial) + '</span>';
                return '<a class="la-bell-row" href="' + esc(n.href || '#') + '">' + av +
                    '<span><b>' + esc(n.who) + '</b>' + (n.handle && n.what.indexOf('@') < 0 ? ' (@' + esc(n.handle) + ')' : '') + ' ' + esc(n.what) + '.<span class="la-bell-when">' + ago(n.at) + '</span></span>' +
                    (n.at > readAt ? '<i class="la-bell-dot" aria-label="New"></i>' : '') + '</a>';
            }).join('') + (more ? '<button type="button" class="la-bell-more" id="la-bell-more">See more</button>' : '')
              : '<p class="la-bell-empty">Nothing yet. When a venue, record label or artist invites you, accepts, joins or adds new files, it shows here.</p>') + '</div>';
        // See more: the next 10, older ones, added below (the list keeps its place)
        var mb = d.querySelector('#la-bell-more');
        if (mb) mb.addEventListener('click', function(e) {
            e.stopPropagation(); mb.disabled = true; mb.textContent = 'Loading…';
            var list = d.querySelector('.la-bell-list'), top = list.scrollTop;
            fetch('/api/brand?notifications=1&offset=' + notes.length + '&limit=10', { headers: { 'Authorization': 'Bearer ' + token() } })
                .then(function(r) { return r.ok ? r.json() : null; })
                .then(function(x) {
                    if (!x) { mb.disabled = false; mb.textContent = 'See more'; return; }
                    var seen = {}; notes.forEach(function(n) { seen[n.id] = 1; });
                    notes = notes.concat((x.notes || []).filter(function(n) { return !seen[n.id]; })); more = !!x.more;
                    paintDrop(); var l2 = document.querySelector('#la-bell-drop .la-bell-list'); if (l2) l2.scrollTop = top;
                }).catch(function() { mb.disabled = false; mb.textContent = 'See more'; });
        });
        var all = d.querySelector('#la-bell-all'); if (all) all.addEventListener('click', function(e) { e.stopPropagation(); markRead(); });
        d.querySelectorAll('.la-bell-row').forEach(function(a) { a.addEventListener('click', function(e) { if (a.getAttribute('href') === '#') e.preventDefault(); markRead(); }); });
    }
    function toggle(b) {
        var d = document.getElementById('la-bell-drop');
        if (d) { d.remove(); b.setAttribute('aria-expanded', 'false'); return; }
        var acct = document.getElementById('la-auth-drop'); if (acct) acct.remove();
        var r = b.getBoundingClientRect();
        d = document.createElement('div'); d.id = 'la-bell-drop'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Notifications');
        document.body.appendChild(d);
        var w = d.offsetWidth, left = Math.min(Math.max(12, r.left + r.width / 2 - w / 2), window.innerWidth - w - 12);
        d.style.top = (r.bottom + 8) + 'px'; d.style.left = left + 'px'; b.setAttribute('aria-expanded', 'true');
        paintDrop(); load();
        setTimeout(function() {
            document.addEventListener('click', function close(e) {
                var x = document.getElementById('la-bell-drop');
                if (x && !x.contains(e.target) && !b.contains(e.target)) { x.remove(); b.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', close); }
                if (!x) document.removeEventListener('click', close);
            });
        }, 50);
    }
    // Beside the account picture, once someone is signed in (the picture comes in after sign-in, so keep looking)
    function place() {
        var av = document.getElementById('venue-avatar');
        if (!av || !token() || av.classList.contains('la-sign-in-btn')) { var old = document.getElementById('la-bell'); if (old && !token()) old.remove(); return; }
        if (document.getElementById('la-bell')) return;
        var b = document.createElement('button'); b.type = 'button'; b.id = 'la-bell'; b.setAttribute('aria-haspopup', 'dialog'); b.setAttribute('aria-expanded', 'false');
        av.parentNode.insertBefore(b, av);
        snug(b);
        b.addEventListener('click', function(e) { e.stopPropagation(); toggle(b); });
        paintBell(); load();
    }
    // 16px from the account picture on every page, whatever gap the page's header puts between its items
    function snug(b) {
        b = b || document.getElementById('la-bell'); if (!b || !b.parentNode) return;
        var g = parseFloat(getComputedStyle(b.parentNode).columnGap) || 0;
        b.style.marginRight = (16 - g) + 'px';
    }
    function start() {
        place();
        window.addEventListener('resize', function() { snug(); });
        setInterval(function() { place(); load(); }, 60000);
        setTimeout(place, 1500);
        document.addEventListener('visibilitychange', function() { if (document.visibilityState === 'visible') load(); });
        window.LA_NOTES_REFRESH = load;
        (window.LA_HEADER = window.LA_HEADER || []).push(place);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

// Cameras on every page: the box beside the bell, as in Camera Control's header. ON AIR while the cameras are
// recording a session (a calendar set, or Create a session), LIVE while they only stream, STANDBY otherwise.
// From /api/system-health?cams=1 every 5 s while the page is in view, at once when it comes back into view.
// Not for invited artists or viewers (the account's cameras aren't theirs), nor on Camera Control (its own box).
(function() {
    if (/^\/(login|download|privacy|terms|mimo)(\.html)?$/.test(location.pathname)) return;
    function token() { try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); return a.member ? '' : (a.webToken || ''); } catch (_) { return ''; } }
    var fed = 0;
    function css() {
        if (document.getElementById('la-osd-css')) return;
        var st = document.createElement('style'); st.id = 'la-osd-css';
        st.textContent =
            '#la-osd{display:none;align-items:center;gap:8px;height:36px;box-sizing:border-box;padding:0 12px;border-radius:9px;background:#0a0a0a;border:1px solid var(--la-line,#27272a);box-shadow:inset 0 0 10px rgba(0,0,0,.5);text-decoration:none;flex:none}' +
            '@media (min-width:768px){#la-osd.on{display:inline-flex}}' +
            'html.la-member #la-osd,html.la-viewer #la-osd{display:none!important}' +
            '#la-osd .o{display:inline-flex;align-items:center;gap:8px;font-family:"JetBrains Mono",monospace;font-size:10px;line-height:1;letter-spacing:.18em;text-transform:uppercase;white-space:nowrap}' +
            '#la-osd b{font-weight:700;color:var(--la-text,#fafafa)}' +
            '#la-osd i{width:8px;height:8px;border-radius:2px;background:#71717a;flex-shrink:0}' +
            '#la-osd .n{padding-left:8px;border-left:1px solid var(--la-line,#27272a);color:var(--la-dim,#71717a)}' +
            '#la-osd[data-state="live"] i{background:#ef4444;box-shadow:0 0 10px rgba(239,68,68,.75);animation:laOsd 1.6s ease-in-out infinite}' +
            '#la-osd[data-state="live"] b{color:#ef4444}' +
            '#la-osd[data-state="on"] i{background:var(--la-ok,#39FF14);box-shadow:0 0 8px color-mix(in srgb,var(--la-ok,#39FF14) 50%,transparent)}' +
            '#la-osd[data-state="stby"] i{background:#f59e0b;box-shadow:0 0 8px rgba(245,158,11,.5)}' +
            '#la-osd[data-state="nosig"] b,#la-osd[data-state="wait"] b{color:var(--la-dim,#71717a)}#la-osd .n:empty{display:none}' +
            // Light theme: like the buttons beside it (the page's background and line), not a black box
            'html:not(.dark) #la-osd{background:var(--la-bg,#fff);box-shadow:none}' +
            '@keyframes laOsd{50%{opacity:.35}}';
        document.head.appendChild(st);
    }
    function place() {
        if (document.getElementById('cam-osd') || document.getElementById('la-osd')) return document.getElementById('la-osd');
        var av = document.getElementById('venue-avatar');
        if (!av || !token() || av.classList.contains('la-sign-in-btn')) return null;
        css();
        var a = document.createElement('a'); a.id = 'la-osd'; a.href = '/camera'; a.title = 'Camera Control';
        a.innerHTML = '<span class="o"><i></i><b>Standby</b><span class="n"></span></span>';
        // Shown at once with the last state seen (kept in this browser), then only updated
        // Until the first reading: the last state seen in this browser, or Checking, as Camera Control starts
        var last = null; try { last = JSON.parse(localStorage.getItem('la_osd_last') || 'null'); } catch (_) {}
        show(a, last && last.state ? last : { n: 0, state: 'wait', label: 'Checking', count: '' });
        // First of the header's buttons: the camera box, System Status (Overview), notifications, the account picture
        var bell = document.getElementById('la-status-btn') || document.getElementById('la-bell');
        av.parentNode.insertBefore(a, bell && bell.parentNode === av.parentNode ? bell : av);
        // 10px before the bell on every page, whatever gap the page's header puts between its items
        var g = parseFloat(getComputedStyle(av.parentNode).columnGap) || 0;
        a.style.marginRight = (10 - g) + 'px';
        return a;
    }
    function show(a, st) {
        a.dataset.state = st.state; a.querySelector('b').textContent = st.label; a.querySelector('.n').textContent = st.count;
        a.classList.add('on');   // always, with No signal when the account has no cameras (as in Camera Control)
    }
    function paint(cams) {
        var a = place(); if (!a || !Array.isArray(cams)) return;
        var vid = cams.filter(function(c) { return c.kind !== 'audio'; });
        // Filmed on an iPad or phone (Film here) counts as live, and as on air while it records there
        var rec = vid.filter(function(c) { return c.here ? c.here.state === 'recording' : c.status === 'active' && c.recording; }).length, live = vid.filter(function(c) { return c.status === 'active' || !!c.here; }).length;
        var st = !vid.length ? { n: 0, state: 'nosig', label: 'No signal', count: '0 cam' }
            : { n: vid.length, state: rec ? 'live' : live ? 'on' : 'stby', label: rec ? 'On air' : live ? 'Live' : 'Standby', count: (rec || live) + '/' + vid.length + ' cam' };
        show(a, st);
        try { localStorage.setItem('la_osd_last', JSON.stringify(st)); } catch (_) {}
    }
    // A page that has just read the cameras (Overview's System Status) passes them in too
    window.LA_CAM_OSD = function(cams) { fed = Date.now(); paint(cams); };
    var busy = false;
    function load() {
        if (busy || document.hidden || document.getElementById('cam-osd') || !token() || Date.now() - fed < 4000) return;
        busy = true;
        fetch('/api/system-health?cams=1', { headers: { Authorization: 'Bearer ' + token() } }).then(function(r) { return r.ok ? r.json() : null; })
            .then(function(d) { if (d && d.cameras) paint(d.cameras); }).catch(function() {}).then(function() { busy = false; });
    }
    function start() { (window.LA_HEADER = window.LA_HEADER || []).push(place); place(); load(); setTimeout(place, 300); setInterval(load, 5000); document.addEventListener('visibilitychange', load); window.addEventListener('focus', load); setInterval(place, 3000); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

// ── System Status on every page: the button beside the bell and its panel, as on the Overview (which keeps its
// own, with the jobs running). Cameras and vertical clips from /api/system-health every 30 s while the page is in
// view; recordings from /api/list-assets every 2 min. Not for invited artists or viewers. ──
(function() {
    if (/^\/(login|download|privacy|terms|mimo|dashboard)(\.html)?$/.test(location.pathname) || location.pathname === '/') return;
    function token() { try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); return a.member ? '' : (a.webToken || ''); } catch (_) { return ''; } }
    var ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>';
    var CSS =
        '#la-status-btn{position:relative;width:36px;height:36px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;background:var(--la-bg,#000);border:1px solid var(--la-line,#27272a);color:var(--la-text,#fafafa);cursor:pointer;transition:background .15s ease;flex:none;padding:0}' +
        '#la-status-btn:hover,#la-status-btn[aria-expanded="true"]{background:color-mix(in srgb,var(--la-text,#fafafa) 6%,var(--la-bg,#000))}' +
        '#la-status-btn .la-status-dot{position:absolute;top:-4px;right:-4px;width:10px;height:10px;border-radius:50%;background:var(--la-dim,#71717a);box-shadow:0 0 0 2px var(--la-bg,#000)}' +
        '#la-status-btn[data-level="ok"] .la-status-dot{background:var(--la-ok,#39FF14)}#la-status-btn[data-level="busy"] .la-status-dot{background:var(--la-warn,#f59e0b)}#la-status-btn[data-level="bad"] .la-status-dot{background:var(--la-bad,#ef4444)}' +
        'html.la-member #la-status-btn,html.la-viewer #la-status-btn{display:none!important}' +
        '#la-status-drop{position:fixed;z-index:99999;width:340px;max-width:calc(100vw - 24px);max-height:calc(100vh - 90px);overflow-y:auto;box-sizing:border-box;border-radius:12px;background:var(--la-raised,#18181b);border:1px solid var(--la-line,#27272a);box-shadow:0 10px 30px -10px rgba(0,0,0,.6);font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;animation:laBellIn .16s cubic-bezier(.22,1,.36,1)}' +
        '#la-status-drop[hidden]{display:none}' +
        '#la-status-drop .sh-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border-bottom:1px solid var(--la-line,#27272a)}' +
        '#la-status-drop .sh-title{margin:0;font-size:13px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--la-text,#fafafa)}' +
        '#la-status-drop .sh-summary,#la-status-drop .sh-val{--c:var(--la-dim,#71717a);display:inline-flex;align-items:center;gap:7px;width:132px;font-size:11px;font-weight:500;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}' +
        '#la-status-drop .sh-summary{color:var(--la-text,#fafafa)}#la-status-drop .sh-val{color:var(--la-dim,#71717a)}' +
        '#la-status-drop [data-level="ok"]{--c:var(--la-ok,#39FF14)}#la-status-drop [data-level="busy"]{--c:var(--la-warn,#f59e0b)}#la-status-drop [data-level="bad"]{--c:var(--la-bad,#ef4444)}#la-status-drop [data-level="standby"]{--c:var(--la-warn,#f59e0b)}' +
        '#la-status-drop .sh-val[data-level="ok"],#la-status-drop .sh-val[data-level="busy"]{color:var(--la-text,#fafafa)}#la-status-drop .sh-val[data-level="bad"]{color:var(--la-bad,#ef4444)}#la-status-drop .sh-val[data-level="standby"]{color:var(--la-warn,#f59e0b)}' +
        '#la-status-drop .sh-dot{width:6px;height:6px;border-radius:50%;background:var(--c);flex-shrink:0}' +
        '#la-status-drop [data-level="busy"] .sh-dot{animation:laShPulse 1.6s ease-in-out infinite}@keyframes laShPulse{50%{opacity:.35}}' +
        '#la-status-drop .sh-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:12px;padding:11px 16px}' +
        '#la-status-drop .sh-row+.sh-row{border-top:1px solid var(--la-line,#27272a)}' +
        '#la-status-drop .sh-l{display:flex;flex-direction:column;gap:2px;min-width:0}' +
        '#la-status-drop .sh-name{font-size:13px;line-height:1.3;color:var(--la-text,#fafafa);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
        '#la-status-drop .sh-sub{font-size:12px;line-height:1.3;color:var(--la-dim,#71717a);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#la-status-drop .sh-sub:empty{display:none}' +
        '#la-status-drop .sh-detail{grid-column:1/-1;margin-top:6px;font-size:12px;line-height:1.5;color:var(--la-bad,#ef4444)}#la-status-drop .sh-detail:empty{display:none}' +
        '#la-status-drop .sh-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-top:1px solid var(--la-line,#27272a);font-size:12px;color:var(--la-dim,#71717a)}' +
        '#la-status-drop .sh-foot a{color:var(--la-text,#fafafa);text-decoration:none}@media (hover:hover){#la-status-drop .sh-foot a:hover{text-decoration:underline;text-underline-offset:3px}}';
    var ROW = function(k, name) { return '<div class="sh-row"><div class="sh-l"><span class="sh-name">' + name + '</span><span class="sh-sub" data-sub="' + k + '"></span></div><span class="sh-val" data-val="' + k + '"><span class="sh-dot"></span><span>—</span></span><div class="sh-detail" data-detail="' + k + '"></div></div>'; };
    var btn = null, drop = null, health = { cam: null, video: null, clips: null }, assetsAt = 0, busy = false;
    function row(k, level, text, sub, detail) {
        if (!drop) return;
        var v = drop.querySelector('[data-val="' + k + '"]'); v.dataset.level = level; v.lastChild.textContent = text;
        drop.querySelector('[data-sub="' + k + '"]').textContent = sub || '';
        drop.querySelector('[data-detail="' + k + '"]').textContent = level === 'bad' ? (detail || '') : '';
        health[k] = level; summary();
    }
    function summary() {
        var known = health.video !== null || health.clips !== null;
        var lv = !known ? '' : (health.video === 'bad' || health.clips === 'bad') ? 'bad' : (health.video === 'busy' || health.clips === 'busy') ? 'busy' : 'ok';
        var p = drop.querySelector('.sh-summary'); p.dataset.level = lv;
        p.lastChild.textContent = !lv ? 'Checking' : lv === 'bad' ? 'Needs attention' : lv === 'busy' ? 'Processing' : 'Operational';
        if (!lv) return;
        btn.dataset.level = lv; btn.title = 'System Status: ' + p.lastChild.textContent;
        drop.querySelector('[data-foot]').textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        try { localStorage.setItem('la_status_level', lv); } catch (_) {}
    }
    function get(url) { return fetch(url, { headers: { Authorization: 'Bearer ' + token() } }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; }); }
    function load(force) {
        if (busy || !btn || (document.hidden && !force) || !token()) return;
        busy = true;
        var jobs = [get('/api/system-health').then(function(d) {
            if (!d) return;
            var cams = d.cameras;
            if (Array.isArray(cams)) {
                if (window.LA_CAM_OSD) window.LA_CAM_OSD(cams);
                var on = cams.filter(function(c) { return c.status === 'active'; });
                if (!cams.length) row('cam', 'off', 'No signal', 'No cameras added');   // as the camera box says
                else row('cam', on.length ? 'ok' : 'standby', on.length ? 'Live' : 'Standby', on.length ? on.map(function(c) { return c.name; }).join(' · ') : cams.length + (cams.length === 1 ? ' camera' : ' cameras'));
            }
            var v = d.clips;
            if (v) {
                if (v.processing) row('clips', 'busy', 'Cutting', v.processing + (v.processing === 1 ? ' set' : ' sets') + ' in progress');
                else if (v.failed) row('clips', 'bad', v.failed + ' failed', 'Needs a retry', ((v.failedArtists || []).length ? v.failedArtists.join(', ') + ': ' : '') + 'press Make vertical clips on the session to try again.');
                else row('clips', 'ok', 'Up to date', v.done ? v.done + (v.done === 1 ? ' set' : ' sets') + ' cut today' : 'All sets');
            }
        })];
        // The recordings list is larger: read less often
        if (force || Date.now() - assetsAt > 120e3) jobs.push(get('/api/list-assets?t=' + Date.now()).then(function(d) {
            var list = Array.isArray(d) ? d : d && d.data; if (!list) return;
            assetsAt = Date.now();
            var failed = 0, preparing = 0;
            // Counted as the Overview counts them (removed in the last few minutes: still listed for a moment)
            var gone = {}; try { var g = JSON.parse(sessionStorage.getItem('la_removed') || '{}'); Object.keys(g).forEach(function(k) { if (Date.now() - g[k] < 5 * 60e3) gone[k] = 1; }); } catch (_) {}
            list.forEach(function(a) { if (a.source === 'blob' || gone[a.id]) return; if (a.status === 'errored') failed++; else if (a.status !== 'ready') preparing++; });
            if (failed) row('video', 'bad', failed + ' failed', 'Needs attention', 'Could not be processed (empty or damaged). Open the Overview to see which and remove them.');
            else if (preparing) row('video', 'busy', 'Processing', preparing + (preparing === 1 ? ' file' : ' files') + ' in progress');
            else row('video', 'ok', 'Ready', list.length ? 'All processed' : 'No sets yet');
        }));
        Promise.all(jobs).then(function() { busy = false; });
    }
    function close() { if (drop) drop.hidden = true; if (btn) btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', outside); }
    function outside(e) { if (drop && !drop.contains(e.target) && !btn.contains(e.target)) close(); }
    function open() {
        drop.hidden = false;
        var r = btn.getBoundingClientRect(), w = drop.offsetWidth;
        drop.style.top = (r.bottom + 8) + 'px';
        drop.style.left = Math.min(Math.max(12, r.left + r.width / 2 - w / 2), window.innerWidth - w - 12) + 'px';
        btn.setAttribute('aria-expanded', 'true');
        setTimeout(function() { document.addEventListener('click', outside); }, 50);
        load(true);
    }
    function place() {
        if (document.getElementById('la-status-btn') || document.querySelector('.sh-card')) return true;   // the Overview's own
        var bell = document.getElementById('la-bell'), av = document.getElementById('venue-avatar');
        if (!bell || !av || !token() || av.classList.contains('la-sign-in-btn')) return false;
        if (document.documentElement.classList.contains('la-member') || document.documentElement.classList.contains('la-viewer')) return true;
        if (!document.getElementById('la-status-css')) { var st = document.createElement('style'); st.id = 'la-status-css'; st.textContent = CSS; document.head.appendChild(st); }
        drop = document.createElement('div'); drop.id = 'la-status-drop'; drop.hidden = true;
        drop.setAttribute('role', 'dialog'); drop.setAttribute('aria-label', 'System Status');
        drop.innerHTML = '<div class="sh-head"><h3 class="sh-title">System status</h3><span class="sh-summary" data-level=""><span class="sh-dot"></span><span>Checking</span></span></div>'
            + ROW('cam', 'Cameras') + ROW('video', 'Recordings') + ROW('clips', 'Vertical clips')
            + '<div class="sh-foot"><span data-foot></span><a href="/dashboard">Open Overview</a></div>';
        document.body.appendChild(drop);
        btn = document.createElement('button'); btn.type = 'button'; btn.id = 'la-status-btn';
        btn.setAttribute('aria-haspopup', 'dialog'); btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-label', 'System Status');
        btn.innerHTML = ICON + '<span class="la-status-dot"></span>';
        // The camera box, System Status, notifications, the account picture; 10px apart as on the Overview
        bell.parentNode.insertBefore(btn, bell);
        var g = parseFloat(getComputedStyle(bell.parentNode).columnGap) || 0;
        btn.style.marginRight = (10 - g) + 'px';
        var osd = document.getElementById('la-osd'); if (osd && osd.parentNode === btn.parentNode) btn.parentNode.insertBefore(osd, btn);
        btn.addEventListener('click', function(e) { e.stopPropagation(); drop.hidden ? open() : close(); });
        try { var lv = localStorage.getItem('la_status_level'); if (lv) btn.dataset.level = lv; } catch (_) {}
        var lastW = window.innerWidth;
        window.addEventListener('resize', function() { if (window.innerWidth !== lastW) { lastW = window.innerWidth; close(); } });
        load(true);
        setInterval(load, 30000);
        document.addEventListener('visibilitychange', function() { if (!document.hidden) load(); });
        return true;
    }
    function start() { (window.LA_HEADER = window.LA_HEADER || []).push(place); if (!place()) { var tries = 0, iv = setInterval(function() { if (place() || ++tries > 200) clearInterval(iv); }, 100); } }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

// The header's items (notifications, System Status, the camera box) all go in together, in the same frame as the
// account picture, so the header doesn't shift once per item on every page load.
// Until then the account picture's group stays hidden (it starts as a plain circle and is rebuilt after load),
// then it fades in whole.
(function() {
    var running = false, html = document.documentElement;
    var signedIn = false;
    try { var s = JSON.parse(localStorage.getItem('la_admin') || '{}'); signedIn = !!(s.webToken && !s.member); } catch (_) {}
    if (signedIn && !/^\/(login|download|privacy|terms|mimo)(\.html)?$/.test(location.pathname)) {
        html.classList.add('la-hdr-wait');
        var st = document.createElement('style');
        st.textContent = '*:has(> #venue-avatar){transition:opacity .18s ease}html.la-hdr-wait *:has(> #venue-avatar){opacity:0;pointer-events:none}';
        (document.head || html).appendChild(st);
        setTimeout(reveal, 2500);   // never left hidden
    }
    // Only when still hidden: removing a class that isn't there still rewrites the attribute, and pages that
    // redraw on a class change (Brand Kit) would then set this off again, forever
    var mo = null;
    function reveal() { if (html.classList.contains('la-hdr-wait')) html.classList.remove('la-hdr-wait'); if (mo) { mo.disconnect(); mo = null; } }
    function done() {
        return document.getElementById('la-bell') && (document.getElementById('la-osd') || document.getElementById('cam-osd')) && (document.getElementById('la-status-btn') || document.querySelector('.sh-card') || /la-(member|viewer)/.test(html.className));
    }
    function all() {
        if (running) return;
        var av = document.getElementById('venue-avatar');
        if (!av) return;
        if (av.classList.contains('la-sign-in-btn')) return reveal();
        if (done()) return reveal();
        if (!window.LA_HEADER) return;
        running = true;
        try { window.LA_HEADER.forEach(function(f) { try { f(); } catch (_) {} }); } finally { running = false; }
        if (done()) reveal();
    }
    function start() {
        all();
        if (!document.getElementById('venue-avatar')) reveal();
        if (!html.classList.contains('la-hdr-wait')) return;   // already complete: nothing to watch
        mo = new MutationObserver(all);   // runs before the browser paints, so the items arrive with the picture
        mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
        setTimeout(function() { if (mo) { mo.disconnect(); mo = null; } }, 30000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

// The header's panels (account menu, notifications, System Status): one open at a time. A click on any of their
// buttons closes the other two first (caught on the way down, since each button stops its own click).
(function() {
    document.addEventListener('click', function(e) {
        var t = e.target && e.target.closest && e.target.closest('#venue-avatar, #la-bell, #la-status-btn');
        if (!t) return;
        if (t.id !== 'la-bell') { var bd = document.getElementById('la-bell-drop'); if (bd) bd.remove(); var b = document.getElementById('la-bell'); if (b) b.setAttribute('aria-expanded', 'false'); }
        if (t.id !== 'la-status-btn') { var sd = document.getElementById('la-status-drop'); if (sd) sd.hidden = true; var sb = document.getElementById('la-status-btn'); if (sb) sb.setAttribute('aria-expanded', 'false'); }
        if (t.id !== 'venue-avatar') { var ad = document.getElementById('la-auth-drop'); if (ad) { ad.remove(); if (window._authDropInterval) clearInterval(window._authDropInterval); } }
    }, true);
})();

// ── Plan places in every menu: a "+ New artist / venue / record label…" option checks how many the plan lets the
// account add (GET /api/brand?places=1). Full: the menu stays as it was and the plan that gives more is offered,
// paid and switched there and then (POST /api/billing changePlan); the option then goes through. ──
(function() {
    var _p = null, _at = 0;
    function token() { try { return JSON.parse(localStorage.getItem('la_admin') || 'null').webToken; } catch (_) { return null; } }
    function load(force) {
        var t = token(); if (!t || (!force && _p && Date.now() - _at < 60000)) return Promise.resolve(_p);
        return fetch('/api/brand?places=1', { headers: { Authorization: 'Bearer ' + t } }).then(function(r) { return r.ok ? r.json() : null; })
            .then(function(d) { if (d) { _p = d; _at = Date.now(); } return _p; }).catch(function() { return _p; });
    }
    var WORD = { artist: ['artist', 'artists'], label: ['record label', 'record labels'], venue: ['venue', 'venues'] };
    // Which kind a "+ New …" option adds: by its value (__newVenue) or its text (+ New record label…)
    function kindOf(sel) {
        var o = sel.options[sel.selectedIndex]; if (!o || !/^__new/.test(o.value)) return '';
        var t = (o.value + ' ' + o.textContent).toLowerCase();
        return /venue/.test(t) ? 'venue' : /label/.test(t) ? 'label' : /artist/.test(t) ? 'artist' : '';
    }
    function full(kind) {
        var p = _p && _p.places && _p.places[kind];
        return !!p && p.limit != null && p.used >= p.limit;
    }
    async function offer(kind, sel, value) {
        var p = _p.places[kind], w = WORD[kind], up = _p.upgrade, more = up && up.limits[kind];
        var gives = up && (more == null || more > p.limit);
        var have = 'Your plan includes ' + (p.limit === 0 ? 'no ' + w[1] : p.limit + ' ' + (p.limit === 1 ? w[0] : w[1])) + (p.limit ? ', and all ' + p.limit + ' are in use.' : '.');
        if (!gives) {
            if (window.laConfirm && await laConfirm({ title: 'Your plan is full', message: have + ' For more, write to info@local-assets.com and we\'ll set it up.', confirmText: 'Email us', cancelText: 'Close' }))
                location.href = 'mailto:info@local-assets.com?subject=' + encodeURIComponent('More ' + w[1]);
            return;
        }
        var money = '£' + (Math.round(up.price * 100) / 100).toFixed(up.price % 1 ? 2 : 0);
        var ok = window.laConfirm && await laConfirm({ title: 'Add more ' + w[1],
            message: have + ' ' + up.name + ' includes ' + (more == null ? 'unlimited ' + w[1] : more + ' ' + w[1]) + ', for ' + money + ' a month. Upgrade now and carry on.',
            confirmText: 'Upgrade', cancelText: 'Later' });
        if (!ok) return;
        try {
            var r = await fetch('/api/billing', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() }, body: JSON.stringify({ action: 'changePlan', plan: up.plan }) });
            var d = await r.json().catch(function() { return {}; });
            // No subscription yet (the Trial Month): the card is taken at Stripe's checkout, then back here
            if (d.url) { location.href = d.url; return; }
            if (r.status === 402 && d.payUrl) { window.open(d.payUrl, '_blank', 'noopener'); return; }
            if (!r.ok) throw new Error(d.error || r.status);
            await load(true);
            if (window.laToast) laToast('Upgraded to ' + (d.plan || up.name) + '. You can add more ' + w[1] + ' now');
            // The option they picked, now that there's room
            sel.value = value; sel.dispatchEvent(new Event('change', { bubbles: true }));
        } catch (e) { if (window.laAlert) laAlert('Could not upgrade: ' + e.message, { tone: 'error' }); }
    }
    // What a menu showed before, to go back to when the plan is full
    document.addEventListener('focusin', function(e) { if (e.target.tagName === 'SELECT') e.target.dataset.laPrev = e.target.value; }, true);
    document.addEventListener('pointerdown', function(e) { var s = e.target.closest && e.target.closest('select'); if (s) { s.dataset.laPrev = s.value; load(); } }, true);
    document.addEventListener('change', function(e) {
        var sel = e.target; if (!sel || sel.tagName !== 'SELECT') return;
        var kind = kindOf(sel);
        if (!kind) { sel.dataset.laPrev = sel.value; return; }
        if (!full(kind)) return;
        e.stopImmediatePropagation();
        var value = sel.value; sel.value = sel.dataset.laPrev && sel.dataset.laPrev !== value ? sel.dataset.laPrev : '';
        offer(kind, sel, value);
    }, true);
    if (token()) { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function() { load(); }); else load(); }
})();

// ── A Viewer seat: view only. Buttons and fields that change something are hidden on every page, and a press on one
// that is still there is stopped with a word (the server refuses it anyway: viewerAllowed in api/_venues.js) ──
(function() {
    // Known here, as the script loads (the side menu, drawn later, marks the page too): the account this login is
    // a Viewer on (la_viewer), the one it's signed in to now
    try { var a = JSON.parse(localStorage.getItem('la_admin') || '{}'); if (a.venueSlug && localStorage.getItem('la_viewer') === a.venueSlug) document.documentElement.classList.add('la-viewer'); } catch (_) {}
    if (!document.documentElement.classList.contains('la-viewer')) return;
    // Their own Profile (name and @username) is theirs to change
    if (/^\/profile(\.html)?\/?$/.test(location.pathname)) return;
    var st = document.createElement('style');
    st.textContent = 'html.la-viewer [data-up],html.la-viewer [data-del],html.la-viewer [data-delete],html.la-viewer [data-photo],html.la-viewer [data-move],html.la-viewer [data-edit-owner],html.la-viewer [data-org],html.la-viewer .bk-org-edit,' +
        'html.la-viewer #bk-add-owner,html.la-viewer #ct-edit,html.la-viewer [data-inv-new],html.la-viewer [data-inv-invite],html.la-viewer [data-inv-cancel],html.la-viewer [data-inv-resend],html.la-viewer [data-ct-invite],html.la-viewer [data-ct-feature],' +
        'html.la-viewer [data-tm-new],html.la-viewer [data-tm-seats],html.la-viewer .bk-wm-rows,html.la-viewer .bk-wm-foot,html.la-viewer [data-use-wm],html.la-viewer .bk-owner-handle-go,html.la-viewer .tm-acts,' +
        'html.la-viewer #bk-wm,html.la-viewer .se-edit,html.la-viewer .wm-restore,html.la-viewer .wm-apply,html.la-viewer .wm-master,html.la-viewer .wm-up,html.la-viewer .yt-dist-btn,html.la-viewer .sc-dist-btn,html.la-viewer .aud-del,html.la-viewer .tile-x,html.la-viewer [data-la-upload],' +
        'html.la-viewer #hero-move,html.la-viewer #hero-pick,html.la-viewer #revenue-indicators,html.la-viewer #revenue-connect-prompt,html.la-viewer [data-set-thumb],html.la-viewer [data-wm-video],html.la-viewer .del{display:none !important}' +
        'html.la-viewer .la-viewer-note{display:flex;align-items:center;gap:8px;margin:0 0 16px;padding:10px 14px;border:1px solid var(--la-line);border-radius:12px;font-size:12px;color:var(--la-sub)}';
    document.head.appendChild(st);
    // Words on a button that change something; download, open, play, look and close stay
    var CHANGE = /^\s*(\+|upload|delete|remove|cancel (artist|record label|label)|invite|add|edit|change|save|apply|watermark|set |use as|rename|move|connect|disconnect|reconnect|record|start|stop|send|publish|post|schedule|create|new |reset|restore|replace|retry|pause|resume|link|unlink|switch on|switch off|turn)/i;
    var SAFE = /download|open|play|view|watch|copy link|close|not now|keep|log out|see more|mark all/i;
    document.addEventListener('click', function(e) {
        var b = e.target.closest && e.target.closest('button, a.cam-btn, [role=button]');
        if (!b || b.closest('#sidebar, #la-bell-drop, #la-bell, .lad-panel, [id^="la-acct"], .la-acct-menu')) return;
        var t = (b.textContent || b.getAttribute('aria-label') || b.title || '').trim();
        if (!t || SAFE.test(t) || !CHANGE.test(t)) return;
        e.preventDefault(); e.stopImmediatePropagation();
        if (window.laToast) laToast('You\'re a Viewer on this account: you can open and download, not change anything.');
    }, true);
    // ...and out of sight: every button that changes something is hidden as pages draw them (by its words, its
    // title or label), and the on/off switches with them; menus, dialogs' Close and the account menu stay
    var hideChanges = function(root) {
        (root.querySelectorAll ? root : document).querySelectorAll('button, a.cam-btn, [role=button], label.la-switch, .wm-toggle, input[type=checkbox][role=switch]').forEach(function(b) {
            if (b.dataset.laSeen || b.closest('#sidebar, #la-bell-drop, #la-bell, .lad-panel, [id^="la-acct"], .la-acct-menu, .la-dialog-actions, .cam-dialog-close, [data-close]')) return;
            b.dataset.laSeen = '1';
            var t = (b.textContent || '').trim(), label = (b.getAttribute('aria-label') || b.title || '').trim();
            var sw = b.matches('label.la-switch, .wm-toggle, input[type=checkbox][role=switch]');
            if (sw || (CHANGE.test(t) && !SAFE.test(t)) || (!t && CHANGE.test(label) && !SAFE.test(label))) b.style.setProperty('display', 'none', 'important');
        });
    };
    var vScan = function() { hideChanges(document); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', vScan); else vScan();
    new MutationObserver(function(list) { for (var i = 0; i < list.length; i++) if (list[i].addedNodes.length) { vScan(); return; } }).observe(document.documentElement, { childList: true, subtree: true });
    // Switches and file pickers: read only (menus stay, for filters and going to a section)
    document.addEventListener('change', function(e) {
        var el = e.target; if (!el || el.closest('#sidebar, .lad-panel, .dc-search, [type=search]')) return;
        if (el.matches('input[type=checkbox], input[type=radio], input[type=file]')) {
            e.stopImmediatePropagation();
            if (el.type === 'checkbox' || el.type === 'radio') el.checked = !el.checked;
            if (window.laToast) laToast('You\'re a Viewer on this account: you can open and download, not change anything.');
        }
    }, true);
})();

// The page walkthrough (la-tour.js): opens the first time each page is seen, and from "Replay tour" in the menu
(function() {
    if (document.getElementById('la-tour-js')) return;
    var s = document.createElement('script'); s.id = 'la-tour-js'; s.src = '/la-tour.js?v=11'; s.async = true;
    document.head.appendChild(s);
})();

// Forms always start empty: the browser neither offers what was typed in them before nor puts it back on a refresh.
// For the platform's own fields (names, titles, venues, times…); sign-in, email, phone and password fields keep theirs.
(function() {
    var SKIP = /^(email|password|tel|hidden|checkbox|radio|file|range|color|submit|button|reset|image)$/;
    function fix(root) {
        if (!root || !root.querySelectorAll) return;
        var els = root.matches && root.matches('input, textarea') ? [root] : [];
        root.querySelectorAll('input:not([autocomplete]), textarea:not([autocomplete])').forEach(function(el) { els.push(el); });
        els.forEach(function(el) {
            if (el.hasAttribute('autocomplete') || SKIP.test((el.type || '').toLowerCase())) return;
            el.setAttribute('autocomplete', 'off');
        });
    }
    function start() {
        fix(document.body);
        new MutationObserver(function(ms) { ms.forEach(function(m) { m.addedNodes.forEach(function(n) { if (n.nodeType === 1) fix(n); }); }); })
            .observe(document.body, { childList: true, subtree: true });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
