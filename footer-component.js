(function () {
  // The last version seen (kept by version() below), so the footer never shows a made-up number first
  let VERSION = ''; try { VERSION = localStorage.getItem('la_version') || ''; } catch (_) {}
  const YEAR = new Date().getFullYear();

  // Same look as the app: Helvetica Neue text, JetBrains Mono labels, pill buttons, the logo with the
  // green sweep on hover (as in the side menu)
  const CSS = `
    #la-footer { background:#050505; border-top:1px solid rgba(255,255,255,.08); padding:56px 32px 0; color:#fafafa;
      font-family:'Helvetica Neue', Helvetica, Arial, sans-serif; }
    #la-footer .lf-wrap { max-width:1152px; margin:0 auto; }
    #la-footer .lf-top { display:grid; grid-template-columns:minmax(0, 1.4fr) repeat(3, minmax(0, 1fr)); gap:40px; padding-bottom:48px; }
    #la-footer .lf-logo { display:block; width:168px; height:28px; }
    #la-footer .lf-logo span { display:block; width:100%; height:100%;
      -webkit-mask:url(/logos/White@2x.png) left center / contain no-repeat; mask:url(/logos/White@2x.png) left center / contain no-repeat;
      background:linear-gradient(90deg, #39FF14 0 50%, #fafafa 50% 100%); background-size:200% 100%; background-position:100% 0;
      transition:background-position .16s cubic-bezier(.2, 0, 0, 1); }
    #la-footer .lf-logo:hover span, #la-footer .lf-logo:focus-visible span { background-position:0 0; }
    /* The logo types itself in, letter by letter, as the dashboard's "Loading sets…" (typeLogo below) */
    #la-footer .lf-logo { position:relative; }
    #la-footer .lf-logo.lf-typing > span:first-child { clip-path:inset(0 calc(100% - var(--lf-x, 0%)) 0 0); }
    #la-footer .lf-k, #la-footer .lf-g { position:absolute; top:50%; left:var(--lf-x, 0%); pointer-events:none; }
    #la-footer .lf-k { width:7px; height:19px; margin:-9.5px 0 0 4px; background:#39FF14; animation:lf-blink 1s steps(1) infinite; }
    #la-footer .lf-g { margin:-7px 0 0 16px; font:400 13px/1 'JetBrains Mono', ui-monospace, monospace; color:#39FF14; }
    #la-footer .lf-logo:not(.lf-typing) .lf-g { display:none; }
    html:not(.dark) #la-footer .lf-k { background:#FF7A00; }
    html:not(.dark) #la-footer .lf-g { color:#FF7A00; }
    @keyframes lf-blink { 50% { opacity:0; } }
    #la-footer .lf-tag { margin:16px 0 0; max-width:300px; font-size:14px; line-height:1.55; color:#a1a1aa; }
    #la-footer .lf-btn { display:inline-flex; align-items:center; justify-content:center; height:40px; padding:0 18px; margin-top:22px;
      border-radius:999px; border:1px solid rgba(250,250,250,.3); color:#fafafa; font-size:14px; font-weight:500; text-decoration:none;
      transition:background .25s, color .25s, border-color .25s; }
    #la-footer .lf-btn:hover { background:#39FF14; border-color:#39FF14; color:#000; }
    #la-footer .lf-h { margin:4px 0 16px; font:500 10px/1.3 'JetBrains Mono', ui-monospace, monospace; letter-spacing:.2em; text-transform:uppercase; color:#71717a; }
    #la-footer .lf-col a { display:block; width:max-content; max-width:100%; padding:5px 0; font-size:14px; color:#d4d4d8; text-decoration:none; transition:color .15s; }
    #la-footer .lf-col a:hover { color:#39FF14; }
    #la-footer .lf-bottom { display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; padding:18px 0 22px;
      border-top:1px solid rgba(255,255,255,.06); font:500 10px/1.4 'JetBrains Mono', ui-monospace, monospace; letter-spacing:.18em; text-transform:uppercase; color:#52525b; }
    #la-footer .lf-status { display:inline-flex; align-items:center; gap:10px; }
    #la-footer .lf-dot { width:6px; height:6px; border-radius:50%; background:#39FF14; box-shadow:0 0 8px #39FF14; animation:lf-pulse 2s cubic-bezier(.4,0,.6,1) infinite; }
    #la-footer .lf-status b { font-weight:500; color:#39FF14; }
    /* Light theme: a light footer, black words, the orange accent (as the rest of the light pages) */
    html:not(.dark) #la-footer { background:#ffffff; border-top-color:#e4e4e7; color:#09090b; }
    html:not(.dark) #la-footer .lf-logo span { background-image:linear-gradient(90deg, #FF7A00 0 50%, #09090b 50% 100%); }
    html:not(.dark) #la-footer .lf-tag { color:#52525b; }
    html:not(.dark) #la-footer .lf-btn { background:transparent; border-color:rgba(9,9,11,.25); color:#09090b; }
    html:not(.dark) #la-footer .lf-btn:hover { background:#FF7A00; border-color:#FF7A00; color:#fff; }
    html:not(.dark) #la-footer .lf-col a { color:#27272a; }
    html:not(.dark) #la-footer .lf-col a:hover { color:#FF7A00; }
    html:not(.dark) #la-footer .lf-bottom { border-top-color:#e4e4e7; color:#71717a; }
    html:not(.dark) #la-footer .lf-dot { background:#FF7A00; box-shadow:0 0 8px #FF7A00; }
    html:not(.dark) #la-footer .lf-status b { color:#FF7A00; }
    @keyframes lf-pulse { 0%,100% { opacity:1; } 50% { opacity:.3; } }
    @media (prefers-reduced-motion: reduce) { #la-footer .lf-logo span { transition:none; } #la-footer .lf-dot { animation:none; } }
    @media (max-width: 900px) { #la-footer .lf-top { grid-template-columns:repeat(3, minmax(0, 1fr)); } #la-footer .lf-brand { grid-column:1 / -1; } }
    @media (max-width: 560px) { #la-footer { padding:44px 16px 0; } #la-footer .lf-top { grid-template-columns:1fr 1fr; gap:32px 20px; } }
  `;

  const HTML = `
    <footer id="la-footer">
      <div class="lf-wrap">
        <div class="lf-top">
          <div class="lf-brand">
            <a href="/" class="lf-logo" aria-label="local / assets™ home"><span role="img" aria-label="local / assets™"></span></a>
            <p class="lf-tag">Every set recorded, branded and ready to share: the full set in 4K, HQ audio, vertical clips and thumbnails.</p>
            <a href="mailto:info@local-assets.com" class="lf-btn">Talk to us</a>
          </div>
          <nav class="lf-col" aria-label="Product">
            <p class="lf-h">Product</p>
            <a href="/">Home</a>
            <a href="/login">Log in</a>
            <a href="/dashboard">Dashboard</a>
            <a href="/help">Help</a>
          </nav>
          <nav class="lf-col" aria-label="Legal">
            <p class="lf-h">Legal</p>
            <a href="/privacy">Privacy policy</a>
            <a href="/terms">Terms of service</a>
          </nav>
          <div class="lf-col">
            <p class="lf-h">Contact</p>
            <a href="mailto:info@local-assets.com">info@local-assets.com</a>
          </div>
        </div>
        <div class="lf-bottom">
          <span>© ${YEAR} LOCAL / ASSETS LTD · Registered in England and Wales, company no. 17559431 · 66 Paul Street, London EC2A 4NA</span>
          <span class="lf-status"><span class="lf-dot" aria-hidden="true"></span>Local / Assets™ <span data-la-version>${VERSION}</span> <b>// Connected</b></span>
        </div>
      </div>
    </footer>
  `;

  function inject() {
    if (!document.getElementById('la-footer-css')) {
      const style = document.createElement('style');
      style.id = 'la-footer-css';
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    const placeholder = document.getElementById('la-footer-placeholder');
    if (placeholder) {
      placeholder.outerHTML = HTML;
    } else {
      const existing = document.getElementById('la-footer');
      if (existing) existing.remove();
      document.body.insertAdjacentHTML('beforeend', HTML);
    }
  }

  // The version follows the newest a™ release (apps/mac-latest.json), so it never goes stale. Inside a™ it's the
  // version installed on this Mac (as in About a™), with a link to the newer one when there is one
  function version() {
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

  // The logo types itself in, letter by letter, each time the footer comes into view: a blinking block and the
  // dashboard's spinner (⠋⠙⠹…) lead it, as "Loading sets…" on the last session banner. EDGES: where each letter of
  // logos/White@2x.png ends (l o c a l / a s s e t s ™), as a share of its width, measured from the image.
  var EDGES = [37, 167, 283.5, 398.5, 468.5, 591.5, 724.5, 838.5, 951.5, 1074, 1156.5, 1293.5, 1328].map(function(x) { return x / 1328 * 100; });
  var FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  function typeLogo() {
    var logo = document.querySelector('#la-footer .lf-logo');
    if (!logo || !('IntersectionObserver' in window)) return;
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    logo.insertAdjacentHTML('beforeend', '<i class="lf-k" aria-hidden="true"></i><i class="lf-g" aria-hidden="true">' + FRAMES[0] + '</i>');
    var k = logo.querySelector('.lf-k'), g = logo.querySelector('.lf-g'), timers = [];
    var stop = function() { timers.forEach(clearInterval); timers.forEach(clearTimeout); timers = []; };
    var play = function() {
      stop();
      var n = 0, f = 0;
      logo.classList.add('lf-typing'); logo.style.setProperty('--lf-x', '0%'); k.style.display = '';
      timers.push(setInterval(function() { f = (f + 1) % FRAMES.length; g.textContent = FRAMES[f]; }, 80));
      timers.push(setInterval(function() {
        if (n < EDGES.length) { logo.style.setProperty('--lf-x', EDGES[n++] + '%'); return; }
        // All in: the spinner goes, the block blinks a little, then only the logo is left
        stop(); logo.classList.remove('lf-typing');
        timers.push(setTimeout(function() { k.style.display = 'none'; }, 2000));
      }, 110));
    };
    // Hidden until it types in; out of view it goes back to empty, so it never shows whole first
    var reset = function() { stop(); k.style.display = 'none'; logo.classList.add('lf-typing'); logo.style.setProperty('--lf-x', '0%'); };
    reset();
    new IntersectionObserver(function(es) {
      es.forEach(function(e) { if (e.isIntersecting) play(); else reset(); });
    }, { threshold: 0.6 }).observe(logo);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function() { inject(); version(); typeLogo(); });
  else { inject(); version(); typeLogo(); }
})();
