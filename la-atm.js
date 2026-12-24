// Atm: our audio interface for the decks (the mixer's booth out in, USB to an iPad, iPhone or Mac).
// Free with the paid Venue and Label plans; more are £55 each. A spinning 3D Atm (CSS only, no library) with
// what it is and does, used on the home page (under the plans), the Docs (The decks) and Camera Control (Buy).
// window.laAtm.mount(el) draws it in place; window.laAtm.open() shows it in its own box.
// Only what's known about it is shown: no made-up specs.
(function() {
    if (window.laAtm) return;
    var PRICE = 55;
    var FACTS = [
        ['In', 'The mixer’s booth out, by RCA (gold sockets)'],
        ['Out', 'USB to an iPad, iPhone or Mac'],
        ['Records', 'The decks as each session’s HQ audio, set by set'],
        ['Included', 'Free with the paid Venue and Label plans'],
        ['More', '£' + PRICE + ' each']
    ];
    var css = '' +
        ':root{--atm-text:#fafafa;--atm-sub:#a1a1aa;--atm-line:#27272a;--atm-bg:#0a0a0a;--atm-accent:#39FF14}html:not(.dark){--atm-text:#09090b;--atm-sub:#52525b;--atm-line:#e4e4e7;--atm-bg:#fff;--atm-accent:#FF7A00}' +
        '.atm{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:32px;align-items:center;color:var(--la-text,var(--atm-text))}' +
        '@media (max-width:760px){.atm{grid-template-columns:1fr;gap:20px}}' +
        '.atm-scene{position:relative;height:280px;perspective:900px;display:flex;align-items:center;justify-content:center;border:1px solid var(--la-line,var(--atm-line));border-radius:16px;background:radial-gradient(ellipse at 50% 70%,color-mix(in srgb,var(--la-accent,var(--atm-accent)) 10%,transparent),transparent 65%);overflow:hidden}' +
        '.atm-box{--w:250px;--h:60px;--d:168px;position:relative;width:var(--w);height:var(--h);transform-style:preserve-3d;animation:atm-spin 16s linear infinite}' +
        '.atm-scene:hover .atm-box{animation-play-state:paused}' +
        '@keyframes atm-spin{from{transform:rotateX(-30deg) rotateY(0)}to{transform:rotateX(-30deg) rotateY(360deg)}}' +
        '@media (prefers-reduced-motion:reduce){.atm-box{animation:none;transform:rotateX(-30deg) rotateY(-35deg)}}' +
        '.atm-f{position:absolute;box-sizing:border-box;background:linear-gradient(180deg,#f06512 0 47%,#9a3304 47% 53%,#e2560a 53%);display:flex;align-items:center;justify-content:center;backface-visibility:hidden}' +
        '.atm-front,.atm-back{width:var(--w);height:var(--h);gap:22px}' +
        '.atm-front{transform:translateZ(calc(var(--d)/2))}' +
        '.atm-back{transform:rotateY(180deg) translateZ(calc(var(--d)/2));background:linear-gradient(180deg,#e85d0e 0 47%,#8f2f03 47% 53%,#d64f08 53%)}' +
        '.atm-left,.atm-right{width:var(--d);height:var(--h);left:calc((var(--w) - var(--d))/2);background:linear-gradient(180deg,#ec6110 0 47%,#952f03 47% 53%,#dc5209 53%)}' +
        '.atm-left{transform:rotateY(-90deg) translateZ(calc(var(--w)/2))}' +
        '.atm-right{transform:rotateY(90deg) translateZ(calc(var(--w)/2))}' +
        '.atm-top,.atm-bottom{width:var(--w);height:var(--d);top:calc((var(--h) - var(--d))/2);border-radius:12px}' +
        '.atm-top{transform:rotateX(90deg) translateZ(calc(var(--h)/2));background:radial-gradient(ellipse at 30% 25%,#ff7a24,#f2600c 70%)}' +
        '.atm-bottom{transform:rotateX(-90deg) translateZ(calc(var(--h)/2));background:#b94506}' +
        '.atm-rca{width:26px;height:26px;border-radius:50%;background:radial-gradient(circle,#1a1a1a 0 16%,var(--c) 18% 40%,#f3e6b4 44%,#c9ae62 60%,#7d6630 74%,#e9d9a0 86%);box-shadow:0 2px 3px rgba(0,0,0,.28)}' +
        '.atm-rca.w{--c:#f4f4f5}.atm-rca.r{--c:#dc2626}' +
        '.atm-usb{width:16px;height:16px;border-radius:50%;background:repeating-radial-gradient(circle,#2a2a2a 0 2px,#111 2px 4px);box-shadow:0 2px 3px rgba(0,0,0,.35)}' +
        '.atm-foot{position:absolute;width:30px;height:30px;border-radius:50%;background:repeating-radial-gradient(circle at 50% 50%,#e0560a 0 1px,#d24c06 1px 2px);box-shadow:inset 0 2px 3px rgba(90,25,0,.45),0 1px 0 rgba(255,170,110,.5)}' +
        '.atm-foot.a{top:12px;left:12px}.atm-foot.b{top:12px;right:12px}.atm-foot.c{bottom:12px;left:12px}.atm-foot.d{bottom:12px;right:12px}' +
        '.atm-hole{position:absolute;left:50%;width:8px;height:8px;margin-left:-4px;border-radius:50%;background:radial-gradient(circle,#444 0 30%,#111 60%);box-shadow:0 1px 1px rgba(0,0,0,.4)}' +
        '.atm-hole.a{top:14px}.atm-hole.b{bottom:14px}' +
        '.atm-mark{display:flex;align-items:center;gap:14px}' +
        '.atm-logo{position:relative;width:66px;height:74px;background:rgba(120,35,0,.45);-webkit-mask:url(/logos/a-white-large.png) center/contain no-repeat;mask:url(/logos/a-white-large.png) center/contain no-repeat;filter:drop-shadow(0 1px 0 rgba(255,255,255,.7))}.atm-tm{align-self:flex-start;margin:4px 0 0 -10px;font:700 9px/1 Helvetica,Arial,sans-serif;color:rgba(120,35,0,.5)}' +
        '.atm-url{font:400 15px/1 Georgia,"Times New Roman",serif;color:rgba(120,35,0,.5);text-shadow:0 1px 0 rgba(255,170,110,.5);letter-spacing:.02em;writing-mode:vertical-rl;transform:rotate(180deg)}' +
        '.atm-shadow{position:absolute;left:50%;bottom:44px;width:240px;height:30px;margin-left:-120px;border-radius:50%;background:radial-gradient(closest-side,rgba(0,0,0,.55),transparent);filter:blur(4px)}' +
        '.atm-k{font:500 10px/1 "JetBrains Mono",monospace;letter-spacing:.2em;text-transform:uppercase;color:var(--la-accent,var(--atm-accent));margin:0}' +
        '.atm-t{font:800 26px/1.1 "Helvetica Neue",Helvetica,Arial,sans-serif;text-transform:uppercase;margin:8px 0 8px}' +
        '.atm-p{color:var(--la-sub,var(--atm-sub));font-size:14px;line-height:1.55;margin:0 0 16px}' +
        '.atm-dl{display:grid;grid-template-columns:auto 1fr;gap:10px 16px;margin:0 0 20px;font-size:14px}' +
        '.atm-dl dt{font:500 10px/1.9 "JetBrains Mono",monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--la-sub,var(--atm-sub))}' +
        '.atm-dl dd{margin:0;color:var(--la-text,var(--atm-text))}' +
        '.atm-buy{display:flex;align-items:center;gap:12px;flex-wrap:wrap}' +
        '.atm-qty{display:inline-flex;align-items:center;border:1px solid var(--la-line,var(--atm-line));border-radius:10px;height:40px}' +
        '.atm-qty button{all:unset;cursor:pointer;width:36px;height:40px;display:inline-flex;align-items:center;justify-content:center;font-size:18px}' +
        '.atm-qty span{min-width:24px;text-align:center;font-weight:600}' +
        '.atm-go{display:inline-flex;align-items:center;height:40px;padding:0 18px;border-radius:10px;background:var(--la-accent,var(--atm-accent));color:#fff;font-weight:600;font-size:14px;text-decoration:none}' +
        '.atm-note{width:100%;margin:4px 0 0;font-size:12px;color:var(--la-sub,var(--atm-sub))}' +
        '.atm-wrap{position:fixed;inset:0;z-index:9500;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.7);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}' +
        '.atm-wrap.open{display:flex}' +
        '.atm-panel{position:relative;width:min(920px,100%);max-height:calc(100vh - 32px);overflow:auto;box-sizing:border-box;padding:28px;border-radius:18px;border:1px solid var(--la-line,var(--atm-line));background:var(--la-bg,var(--atm-bg))}' +
        '@media (max-width:760px){.atm-panel{padding:20px 16px}}' +
        '.atm-x{all:unset;cursor:pointer;position:absolute;top:12px;right:14px;width:32px;height:32px;display:flex;align-items:center;justify-content:center;font-size:22px;color:var(--la-sub,var(--atm-sub));z-index:1}';

    function style() {
        if (document.getElementById('la-atm-css')) return;
        var s = document.createElement('style'); s.id = 'la-atm-css'; s.textContent = css; document.head.appendChild(s);
    }
    function mail(q) {
        return 'mailto:info@local-assets.com?subject=' + encodeURIComponent('Atm order: ' + q + ' × Atm audio interface (£' + q * PRICE + ')') +
            '&body=' + encodeURIComponent('Hi, I’d like to order ' + q + ' Atm audio interface' + (q > 1 ? 's' : '') + ' at £' + PRICE + ' each (£' + q * PRICE + ').\n\nAccount:\nDelivery address:\n');
    }
    function html() {
        var dl = FACTS.map(function(f) { return '<dt>' + f[0] + '</dt><dd>' + f[1] + '</dd>'; }).join('');
        return '<div class="atm">' +
            '<div class="atm-scene" aria-label="The Atm audio interface, turning">' +
                '<div class="atm-shadow"></div>' +
                '<div class="atm-box">' +
                    // The long side: the four RCA sockets (gold)
                    '<div class="atm-f atm-front"><span class="atm-rca w"></span><span class="atm-rca r"></span><span class="atm-rca w"></span><span class="atm-rca r"></span></div>' +
                    '<div class="atm-f atm-back"></div>' +
                    // The short side: the USB cable coming out
                    '<div class="atm-f atm-left"></div><div class="atm-f atm-right"><span class="atm-usb"></span></div>' +
                    // The back plate: the a\u2122 logo and local-assets.com, four feet, two screws
                    '<div class="atm-f atm-top"><span class="atm-foot a"></span><span class="atm-foot b"></span><span class="atm-foot c"></span><span class="atm-foot d"></span><span class="atm-hole a"></span><span class="atm-hole b"></span>' +
                        '<span class="atm-mark"><span class="atm-url">local-assets.com</span><span class="atm-logo" aria-hidden="true"></span><span class="atm-tm" aria-hidden="true">\u2122</span></span></div>' +
                    '<div class="atm-f atm-bottom"></div>' +
                '</div>' +
            '</div>' +
            '<div>' +
                '<p class="atm-k">Our audio interface</p>' +
                '<h3 class="atm-t">Atm</h3>' +
                '<p class="atm-p">The mixer’s sound, straight into local / assets™. Plug the booth out into the Atm and the Atm into an iPad, iPhone or Mac: every set’s decks are recorded as its HQ audio, and its clips and long form get the real mix.</p>' +
                '<dl class="atm-dl">' + dl + '</dl>' +
                '<div class="atm-buy"><div class="atm-qty"><button type="button" aria-label="Fewer" data-atm-q="-1">−</button><span data-atm-n>1</span><button type="button" aria-label="More" data-atm-q="1">+</button></div>' +
                '<a class="atm-go" data-atm-go href="' + mail(1) + '">Order · £' + PRICE + '</a>' +
                '<p class="atm-note">We reply with a payment link and the delivery date.</p></div>' +
            '</div>' +
        '</div>';
    }
    function wire(root) {
        var n = 1;
        root.addEventListener('click', function(e) {
            var b = e.target.closest('[data-atm-q]'); if (!b || !root.contains(b)) return;
            n = Math.max(1, Math.min(20, n + Number(b.getAttribute('data-atm-q'))));
            root.querySelector('[data-atm-n]').textContent = n;
            var go = root.querySelector('[data-atm-go]'); go.href = mail(n); go.textContent = 'Order · £' + n * PRICE;
        });
    }
    function mount(el) { if (!el) return; style(); el.innerHTML = html(); wire(el); }
    function open() {
        style();
        var w = document.getElementById('la-atm-wrap');
        if (!w) {
            w = document.createElement('div'); w.id = 'la-atm-wrap'; w.className = 'atm-wrap';
            w.innerHTML = '<div class="atm-panel" role="dialog" aria-modal="true" aria-label="Atm audio interface"><button type="button" class="atm-x" aria-label="Close">×</button><div class="atm-body"></div></div>';
            document.body.appendChild(w);
            w.addEventListener('click', function(e) { if (e.target === w || e.target.closest('.atm-x')) close(); });
            document.addEventListener('keydown', function(e) { if (e.key === 'Escape' && w.classList.contains('open')) close(); });
        }
        var body = w.querySelector('.atm-body'); var fresh = body.cloneNode(false); body.parentNode.replaceChild(fresh, body); mount(fresh);
        w.classList.add('open'); document.body.style.overflow = 'hidden';
    }
    function close() { var w = document.getElementById('la-atm-wrap'); if (w) w.classList.remove('open'); document.body.style.overflow = ''; }
    window.laAtm = { mount: mount, open: open, close: close, price: PRICE };
    // <div data-la-atm></div> anywhere on a page draws it there; [data-la-atm-open] buttons open the box
    function auto() { document.querySelectorAll('[data-la-atm]').forEach(function(el) { if (!el.dataset.atmOn) { el.dataset.atmOn = '1'; mount(el); } }); }
    document.addEventListener('click', function(e) { if (e.target.closest('[data-la-atm-open]')) { e.preventDefault(); open(); } });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto); else auto();
})();
