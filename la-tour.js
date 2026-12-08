/* la-tour.js — a walkthrough for each page.
   A spotlight moves (spring) to each part of the page, with a card beside it: title, text, progress dots, Back / Next.
   Esc closes it, ← → and Enter step through, Tab stays in the card.
   It opens by itself the first time a page is seen (per browser), and again from "Replay tour" in the menu.
   Loaded on every signed-in page by nav-component.js. Steps whose part isn't on screen for this account are left out. */
(function () {
    if (window.laTour) return;

    // ── The steps, per page ──────────────────────────────────────────────
    // target: a selector, a list of them (the first one on screen is used) or a function returning the element.
    // No target: the card sits in the middle of the screen.
    var byId = function (id) { return function () { return document.getElementById(id); }; };
    var cardOf = function (id) { return function () { var e = document.getElementById(id); return e && e.parentElement; }; };
    var REPLAY = { target: '#la-tour-btn', title: 'Replay any time', content: 'Each page has its own tour. Open it again from here.', placement: 'top' };

    var TOURS = {
        dashboard: [
            { title: 'Welcome to local / assets™', content: 'Take the 30-second tour and we’ll show you around. You can leave any time with Esc.', placement: 'center' },
            { target: '#live-feed-hero', title: 'What’s on stage', content: 'The set on stage now, or your latest one. Open it to go to Camera Control.', placement: 'bottom' },
            { target: '.kpi-grid', title: 'Your numbers', content: 'Sessions, cloud storage, revenue from your channels and your next event, all at a glance.', placement: 'bottom' },
            { target: cardOf('recent-sets-list'), title: 'Distribution History', content: 'Every recorded set lands here as a session: the 4K long form, HQ audio, vertical clips and thumbnails, ready to download or share.', placement: 'top' },
            { target: '#la-status-btn', title: 'System Status', content: 'Cameras, recordings and clips. Open it from here; a green dot means everything is running.', placement: 'bottom' },
            REPLAY,
        ],
        camera: [
            { title: 'Camera Control', content: 'Your cameras, the decks’ sound and the recordings, all on one page. Here’s what each part does.', placement: 'center' },
            { target: '#cam-head-actions', title: 'Add a camera', content: 'Connect a camera you already have: a DJI, a phone or any camera that streams RTMP. More cameras can be added in Billing.', placement: 'bottom' },
            { target: '#cam-relay', title: 'Remote control', content: 'Shows whether a™ is running on the venue’s Mac, so PTZ cameras can be moved and zoomed from anywhere.', placement: 'bottom' },
            { target: '#cam-djlink', title: 'Live Tracklist', content: 'The tracks played on the venue’s decks, picked up by a™ on the venue’s Mac. Each recorded set keeps its tracklist.', placement: 'bottom' },
            { target: '#rec-bar', title: 'Record a session', content: function () { return 'Start a recording any time, without the calendar: choose the artist, session name and which cameras record. Stop and save puts it in Distribution History.' + (document.querySelector('#rec-pri:not(.hidden)') ? ' Camera priority sets which cameras the auto edit and the Overview banner show first.' : ''); }, placement: 'bottom' },
            { target: '#mc-box', title: 'Auto edit', content: function () { return 'When a session is filmed by two or more cameras, it appears here. Create auto edit cuts every angle into one set, lined up with the decks’ sound and changing shot on the music’s phrases.' + (document.querySelector('#rec-pri:not(.hidden)') ? ' Camera priority, in Record a session, chooses which cameras it shows most.' : ''); }, placement: 'bottom' },
            { target: '#unsaved-box', title: 'Not saved', content: 'Anything streamed while no session was running. Save it under who played before it expires.', placement: 'bottom' },
            { target: '#cam-grid', title: 'Your cameras', content: function () { return window.laHasPtz ? 'Each camera’s live picture and status. STANDBY means it’s ready and waiting for a set. Open a PTZ camera to move, zoom or frame it.' : 'Each camera’s live picture and status. STANDBY means it’s ready and waiting for a set; the colour bars stay until its picture arrives.'; }, placement: 'auto' },
            { target: '#cam-grid .cam-onstage', title: 'On stage', content: 'Who the camera records now and what it makes: the recording, and the vertical clips if they’re on. Click it to change the artist or session.', placement: 'auto' },
            { target: '#cam-grid [data-act="setup"]', title: 'Stream URL & key', content: 'The address and key to paste into the camera’s app (DJI Mimo, Larix, OBS), with step-by-step help for each camera. Edit renames it or changes what it records.', placement: 'auto' },
            { target: '#cam-empty', title: 'How it works', content: 'Each camera records every set. When the set ends, the clips are made for the artist on stage.', placement: 'auto' },
            { target: '#deck-section', title: 'Decks audio', content: 'Connect the mixer and its sound becomes each set’s HQ audio. It also keeps every camera in sync with the music in the auto edit.', placement: 'top' },
            { target: '#mac-section', title: 'This Mac', content: 'The cameras and sound inputs plugged into this Mac. Link each one to a camera above and a™ streams it when a set starts.', placement: 'top' },
            { target: '#rmac-wrap', title: 'Your other Macs', content: 'The venue’s other Macs running a™: see and change what each one sends, from anywhere.', placement: 'top' },
            { target: '#sidebar a.nav-link[href="/calendar"]', title: 'Who plays when', content: 'Connect your calendar and every event records itself.', placement: 'right' },
        ],
        calendar: [
            { title: 'Calendar', content: 'Each event is a set: the cameras record it for the DJ on stage, from start to finish.', placement: 'center' },
            { target: ['#cal-source', '#cal-form'], title: 'Connect your calendar', content: 'Paste your calendar’s iCal link. It’s checked every minute for new events.', placement: 'bottom' },
            { target: '#cal-find', title: 'Where’s the link?', content: 'Step by step for Google Calendar and Apple Calendar.', placement: 'bottom' },
            { target: '#cal-sched', title: 'Coming up', content: 'The next sets and when the cameras record. Nothing to press on the night.', placement: 'top' },
        ],
        assets: [
            { title: 'Upload a set', content: 'Add a recording you made yourself. Everything else is made from it.', placement: 'center' },
            { target: '.ing-fields', title: 'Who, where and when', content: 'The artist, the venue, the record label and the date. They name the session and its files.', placement: 'bottom' },
            { target: '#node-video', title: 'Add the recording', content: 'Drag the file here, or choose it. MP4 or MOV, up to 4K.', placement: 'top' },
            { target: '#upload-btn', title: 'Upload', content: 'It goes straight to Cloud Storage. The HQ audio, vertical clips and thumbnails show up in Distribution History.', placement: 'top' },
        ],
        brand: [
            { title: 'Brand Kit', content: 'Logos, artwork, covers and guidelines, so the team always uses the right files.', placement: 'center' },
            { target: '.bk-toolbar .cam-actions', title: 'Add files and people', content: 'Upload files, or invite an artist or record label to keep their own.', placement: 'bottom' },
            { target: '#bk-wm', title: 'Watermark', content: 'Your logo or name on every vertical clip. Preview it before it goes out.', placement: 'bottom' },
            { target: '#bk-owners', title: 'Everyone’s files', content: 'Yours, each venue’s and each artist’s, grouped by who they belong to.', placement: 'top' },
        ],
        team: [
            { title: 'Team', content: 'Who works on this account, and what each of them can do.', placement: 'center' },
            { target: '#tm-members', title: 'People on your account', content: 'Invite someone by email and pick their role. A Viewer can open and download, not change anything.', placement: 'bottom' },
            { target: '#bk-invites', title: 'Artists and labels', content: 'Give artists and record labels access to their own sets and files.', placement: 'top' },
        ],
        contacts: [
            { title: 'Contacts', content: 'The people to call or email about your sessions.', placement: 'center' },
            { target: '#ct-list', title: 'Who to call', content: 'Call or email straight from the card.', placement: 'top' },
            { target: '#ct-edit', title: 'Edit contacts', content: 'Add managers, bookers and engineers. Feature one to show it on your artists’ overview.', placement: 'bottom' },
        ],
        billing: [
            { title: 'Billing', content: 'Your plan and what you use, billed in one place. An itemised invoice is sent on the 1st of each month.', placement: 'center' },
            { target: '#bl-plans-offer', title: 'Your plan', content: 'What\u2019s included, and the other plans. Open it to change plan or add a camera.', placement: 'bottom' },
            { target: '#blm-plans', title: 'An account of your own', content: 'Upload your own sets and publish to your channels. Your Brand Kit comes with you.', placement: 'top' },
            { target: function () { var e = document.getElementById('bl-invoices'); return e && e.closest('section'); }, title: 'Invoices', content: 'Every invoice, to open or download together.', placement: 'bottom' },
            { target: '#bl-paycard', title: 'Payment', content: 'Pay automatically by card on the 1st, or get each invoice by email.', placement: 'bottom' },
            { target: '#bl-cards', title: 'Your invoice so far', content: 'Your estimated invoice, your plan and how much of it you\u2019ve used. It updates as your sets are recorded and watched.', placement: 'bottom' },
            { target: '#bl-chart-box', title: 'Usage over time', content: 'Video storage, streaming and file storage, month by month. Open Usage this month below for each item of the invoice.', placement: 'top' },
            REPLAY,
        ],
        profile: [
            { title: 'Profile', content: 'How you show up on sessions, clips and the Brand Kit.', placement: 'center' },
            { target: '.pf-id', title: 'Your picture', content: 'A square photo or logo.', placement: 'bottom' },
            { target: '#pf-form', title: 'Your details', content: 'Name, @username and what you play. They fill in your sessions for you.', placement: 'top' },
        ],
        docs: [
            { title: 'Docs', content: 'Everything local / assets™ does, step by step.', placement: 'center' },
            { target: ['#dc-q', '#dc-pick'], title: 'Search', content: 'Type a word to find the right section.', placement: 'bottom' },
            { target: '#dc-toc', title: 'Contents', content: 'Jump to any section.', placement: 'right' },
        ],
        accounts: [
            { title: 'Client accounts', content: 'Every venue, artist and record label account.', placement: 'center' },
            { target: '#ac-online', title: 'Who’s online', content: 'The accounts using local / assets™ right now, and who was on recently.', placement: 'bottom' },
            { target: '#ac-req', title: 'Requests', content: 'New sign-ups and requests waiting for you.', placement: 'bottom' },
            { target: '.ac-tools', title: 'Find an account', content: 'Search, then open one to edit it, manage its logins or pause it.', placement: 'bottom' },
        ],
        inbox: [
            { title: 'Inbox', content: 'Every email to info@local-assets.com, and the replies sent from here.', placement: 'center' },
            { target: '#ib-tabs', title: 'Folders', content: 'Inbox, alerts, archive, sent, spam and trash.', placement: 'bottom' },
            { target: '#ib-list', title: 'Conversations', content: 'Newest first. Unread ones are in bold.', placement: 'right' },
            { target: '#ib-view', title: 'Read and reply', content: 'Open a conversation to read it and answer.', placement: 'left' },
        ],
    };

    function pageKey() {
        var p = location.pathname.replace(/\.html$/, '').replace(/\/$/, '');
        if (/^\/calendar/.test(p) || (p === '/camera' && new URLSearchParams(location.search).get('view') === 'calendar')) return 'calendar';
        p = p.replace(/^\//, '');
        return TOURS[p] ? p : '';
    }

    // ── Looks (matches the site's light and dark themes) ─────────────────
    var CSS = '' +
        '.lat-root{position:fixed;inset:0;z-index:9990;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}' +
        '.lat-catch{position:absolute;inset:0}' +
        '.lat-dim{position:absolute;inset:0;pointer-events:none}' +
        '.lat-spot{position:absolute;pointer-events:none;border-radius:12px;outline-offset:2px}' +
        '.lat-spot>span{position:absolute;inset:0;border-radius:12px}' +
        '.lat-card{position:absolute;box-sizing:border-box;width:320px;max-width:calc(100vw - 24px);border-radius:16px;border:1px solid;padding:16px;box-shadow:0 25px 50px -12px rgba(0,0,0,.2);transform-origin:center;will-change:transform,opacity,left,top}' +
        '.lat-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}' +
        '.lat-title{margin:0;font-size:14px;font-weight:600;line-height:1.375;letter-spacing:0;text-transform:none;font-family:inherit}' +
        '.lat-x{all:unset;box-sizing:border-box;margin:-4px -4px 0 0;padding:4px;border-radius:6px;line-height:0;cursor:pointer;transition:background-color .15s,color .15s}' +
        '.lat-x svg{width:16px;height:16px}' +
        '.lat-body{margin-top:6px;font-size:13px;line-height:1.625}' +
        '.lat-foot{margin-top:16px;display:flex;align-items:center;justify-content:space-between}' +
        '.lat-dots{display:flex;align-items:center;gap:6px}' +
        '.lat-dots i{display:block;height:6px;width:6px;border-radius:999px;transition:all .3s}' +
        '.lat-dots i.on{width:16px}' +
        '.lat-btns{display:flex;align-items:center;gap:6px}' +
        '.lat-back,.lat-next{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;border-radius:8px;font-size:12.5px;font-weight:500;line-height:1.4;cursor:pointer;transition:background-color .15s,color .15s;white-space:nowrap}' +
        '.lat-back{padding:6px 10px}.lat-next{padding:6px 12px}' +
        '.lat-back svg,.lat-next svg{width:14px;height:14px}.lat-back svg{transform:rotate(180deg)}' +
        '.lat-next:focus-visible{box-shadow:0 0 0 2px var(--lat-card),0 0 0 4px var(--lat-ink)}' +
        /* tablets and computers: a little bigger (phones keep the compact card) */
        '@media (min-width:640px){.lat-card{width:380px;padding:20px;border-radius:18px}.lat-title{font-size:15.5px}.lat-body{margin-top:8px;font-size:14px}.lat-foot{margin-top:20px}.lat-back,.lat-next{font-size:13.5px}.lat-back{padding:7px 12px}.lat-next{padding:7px 14px}.lat-x svg{width:18px;height:18px}}' +
        /* light */
        '.lat-root{--lat-card:#fff;--lat-ink:#18181b}' +
        '.lat-card{background:#fff;border-color:#e4e4e7}.lat-title{color:#18181b}.lat-body{color:#71717a}' +
        '.lat-x{color:#a1a1aa}.lat-x:hover{background:#f4f4f5;color:#52525b}' +
        '.lat-dots i{background:#e4e4e7}.lat-dots i.on{background:#18181b}' +
        '.lat-back{color:#71717a}.lat-back:hover{background:#f4f4f5;color:#3f3f46}' +
        '.lat-next{background:#18181b;color:#fff}.lat-next:hover{background:#3f3f46}' +
        /* dark */
        '.lat-root.lat-dark{--lat-card:#18181b;--lat-ink:#f4f4f5}' +
        '.lat-root.lat-dark .lat-card{background:#18181b;border-color:#27272a}.lat-root.lat-dark .lat-title{color:#fafafa}.lat-root.lat-dark .lat-body{color:#a1a1aa}' +
        '.lat-root.lat-dark .lat-x:hover{background:#27272a;color:#d4d4d8}' +
        '.lat-root.lat-dark .lat-dots i{background:#3f3f46}.lat-root.lat-dark .lat-dots i.on{background:#f4f4f5}' +
        '.lat-root.lat-dark .lat-back{color:#a1a1aa}.lat-root.lat-dark .lat-back:hover{background:#27272a;color:#e4e4e7}' +
        '.lat-root.lat-dark .lat-next{background:#f4f4f5;color:#18181b}.lat-root.lat-dark .lat-next:hover{background:#fff}' +
        /* the menu's Replay tour */
        '.la-tour-replay{all:unset;box-sizing:border-box;display:block;width:100%;max-width:220px;margin:0 auto 16px;text-align:center;border:1px solid #27272a;border-radius:12px;padding:8px 12px;font:500 12.5px Inter,ui-sans-serif,system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;color:#a1a1aa;cursor:pointer;transition:background-color .15s,color .15s}' +
        '.la-tour-replay:hover{background:rgba(39,39,42,.6);color:#e4e4e7}' +
        'html:not(.dark) .la-tour-replay{border-color:#e4e4e7;color:#52525b}html:not(.dark) .la-tour-replay:hover{background:#fafafa;color:#18181b}';

    var ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    var ICON_ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

    // ── A spring (stiffness 320, damping 32, mass 0.7), one value at a time ──
    function Spring(v) { this.x = v; this.v = 0; this.to = v; }
    Spring.prototype.step = function (dt) {
        var a = (-170 * (this.x - this.to) - 30 * this.v) / 0.7;
        this.v += a * dt; this.x += this.v * dt;
        if (Math.abs(this.x - this.to) < 0.01 && Math.abs(this.v) < 0.01) { this.x = this.to; this.v = 0; return false; }
        return true;
    };
    Spring.prototype.jump = function (v) { this.x = this.to = v; this.v = 0; };

    var reduce = function () { return window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches; };
    var seenKey = function (k) { return 'la_tour:' + k; };
    var store = {
        get: function (k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
        set: function (k, v) { try { localStorage.setItem(k, v); } catch (_) {} },
    };

    function onScreen(el) {
        if (!el || !el.isConnected || el.hidden) return false;
        var cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        var r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        if (r.right <= 0 || r.left >= window.innerWidth) return false;   // e.g. the menu, slid away on a phone
        return true;
    }
    function resolve(target) {
        if (!target) return null;
        var list = typeof target === 'function' ? [target()] : [].concat(target).map(function (s) { return document.querySelector(s); });
        for (var i = 0; i < list.length; i++) if (onScreen(list[i])) return list[i];
        return null;
    }

    // ── The tour ──────────────────────────────────────────────────────────
    var S = null;   // the open tour

    function start(key, opts) {
        key = key || pageKey();
        var all = TOURS[key];
        if (!all || S) return false;
        var steps = all.filter(function (s) { return !s.target || resolve(s.target); });
        if (steps.length < 2) return false;
        injectCss();

        var root = document.createElement('div');
        root.className = 'lat-root';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.innerHTML =
            '<div class="lat-catch"></div><div class="lat-dim"></div><div class="lat-spot" hidden><span></span></div>' +
            '<div class="lat-card"><div class="lat-top"><h3 class="lat-title"></h3><button type="button" class="lat-x" aria-label="Close tour">' + ICON_X + '</button></div>' +
            '<div class="lat-body"></div><div class="lat-foot"><div class="lat-dots" aria-hidden="true"></div>' +
            '<div class="lat-btns"><button type="button" class="lat-back">' + ICON_ARROW + 'Back</button><button type="button" class="lat-next" data-tour-primary></button></div></div></div>';
        root.querySelectorAll('button').forEach(function (b) { b.dataset.laSeen = '1'; });   // a Viewer's page leaves these alone
        document.body.appendChild(root);

        S = {
            key: key, steps: steps, i: 0, root: root, opts: opts || {},
            dim: root.querySelector('.lat-dim'), spot: root.querySelector('.lat-spot'), card: root.querySelector('.lat-card'),
            sp: { t: new Spring(0), l: new Spring(0), w: new Spring(0), h: new Spring(0) },
            cp: { l: new Spring(0), t: new Spring(0), s: new Spring(0.96), o: new Spring(0) },
            drawn: null, place: null, moved: 0, lastTop: null,
            hadSpot: false, placedCard: false, fade: 0, t0: performance.now(), last: performance.now(), raf: 0, el: null,
            prevFocus: document.activeElement,
        };
        root.querySelector('.lat-catch').addEventListener('click', function () {});
        root.querySelector('.lat-x').addEventListener('click', skip);
        root.querySelector('.lat-back').addEventListener('click', back);
        root.querySelector('.lat-next').addEventListener('click', next);
        S.card.addEventListener('click', function (e) { e.stopPropagation(); });
        window.addEventListener('keydown', onKey, true);
        show(0);
        S.raf = requestAnimationFrame(frame);
        return true;
    }

    function show(i) {
        S.i = i;
        var st = S.steps[i], n = S.steps.length, last = i === n - 1;
        S.card.querySelector('.lat-title').textContent = st.title;
        S.card.querySelector('.lat-body').textContent = typeof st.content === 'function' ? st.content() : st.content;
        S.root.setAttribute('aria-label', st.title);
        S.card.querySelector('.lat-dots').innerHTML = S.steps.map(function (_, j) { return '<i' + (j === i ? ' class="on"' : '') + '></i>'; }).join('');
        S.card.querySelector('.lat-back').style.display = i === 0 ? 'none' : '';
        S.card.querySelector('.lat-next').innerHTML = last ? 'Done' : 'Next' + ICON_ARROW;
        S.el = resolve(st.target);
        // Scroll to the part first, in one go, so the spotlight makes one glide to it (a smooth scroll while the
        // spotlight also moved swung it twice and flipped the card about: the tour looked hectic on long pages)
        if (S.el) {
            var er = S.el.getBoundingClientRect(), vh0 = window.innerHeight;
            if (er.top < 64 || er.bottom > vh0 - 24) S.el.scrollIntoView({ behavior: 'auto', block: er.height > vh0 * 0.55 ? 'start' : 'center', inline: 'nearest' });
        }
        // The new step starts where the last one is drawn: offsets from the new place, gliding to 0
        S.place = null; S.lastTop = null; S.moved = performance.now();
        if (S.drawn) {
            var L0 = layout(), D = S.drawn;
            if (L0.r && D.spot) {
                var t0 = { t: L0.r.top - L0.pad, l: L0.r.left - L0.pad, w: L0.r.width + L0.pad * 2, h: L0.r.height + L0.pad * 2 };
                for (var k0 in t0) { S.sp[k0].jump(D.spot[k0] - t0[k0]); S.sp[k0].to = 0; }
            } else S.hadSpot = false;
            S.cp.l.jump(D.left - L0.left); S.cp.t.jump(D.top - L0.top); S.cp.l.to = 0; S.cp.t.to = 0;
        }
        setTimeout(function () { var b = S && S.card.querySelector('[data-tour-primary]'); if (b) b.focus({ preventScroll: true }); }, 40);
    }

    function layout() {
        var st = S.steps[S.i], vw = window.innerWidth, vh = window.innerHeight;
        var pad = st.padding != null ? st.padding : 8, gap = 14;
        var el = S.el && S.el.isConnected ? S.el : null;
        var r = el ? el.getBoundingClientRect() : null;
        var cw = S.card.offsetWidth, ch = S.card.offsetHeight;

        var place = S.place || st.placement || 'auto';
        if (!r) place = 'center';
        if (r && !S.place) {
            var room = { bottom: r.bottom + pad + gap + ch < vh - 12, top: r.top - pad - gap - ch > 12, right: r.right + pad + gap + cw < vw - 12, left: r.left - pad - gap - cw > 12 };
            var flip = { bottom: 'top', top: 'bottom', right: 'left', left: 'right' };
            if (room[place] === false) place = room[flip[place]] ? flip[place] : 'auto';
            if (place === 'auto' && !room.bottom && !room.top && !room.right && !room.left) place = 'inside';
        }
        if (place === 'auto' && r) {
            if (r.top + r.height + gap + ch < vh) place = 'bottom';
            else if (r.top - gap - ch > 0) place = 'top';
            else if (r.left + r.width + gap + cw < vw) place = 'right';
            else place = 'left';
        }
        var left = vw / 2 - cw / 2, top = vh / 2 - ch / 2;
        if (r) {
            var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            if (place === 'bottom') { left = cx - cw / 2; top = r.bottom + gap + pad; }
            else if (place === 'top') { left = cx - cw / 2; top = r.top - gap - pad - ch; }
            else if (place === 'right') { left = r.right + gap + pad; top = cy - ch / 2; }
            else if (place === 'left') { left = r.left - gap - pad - cw; top = cy - ch / 2; }
            else if (place === 'inside') { left = cx - cw / 2; top = Math.min(r.bottom, vh) - 24 - ch; }   // taller than the screen: over its foot
        }
        left = Math.min(Math.max(12, left), vw - 12 - cw);
        top = Math.min(Math.max(12, top), vh - 12 - ch);
        return { r: r, pad: pad, left: left, top: top, place: place };
    }

    function frame(now) {
        if (!S) return;
        var dt = Math.min(0.05, (now - S.last) / 1000); S.last = now;
        var L = layout(), rm = reduce();
        var dark = document.documentElement.classList.contains('dark');
        S.root.classList.toggle('lat-dark', dark);
        var ink = dark ? 'rgba(4,4,6,0.78)' : 'rgba(17,17,20,0.64)';

        // The whole layer fades in (0.2s)
        S.fade = rm ? 1 : Math.min(1, (now - S.t0) / 200);
        S.root.style.opacity = S.fade;

        // Spotlight: the dark wash with a hole round the part of the page
        if (L.r) {
            var tgt = { t: L.r.top - L.pad, l: L.r.left - L.pad, w: L.r.width + L.pad * 2, h: L.r.height + L.pad * 2 };
            if (!S.hadSpot || rm) for (var k in S.sp) S.sp[k].jump(0);
            S.hadSpot = true;
            for (var k2 in S.sp) S.sp[k2].step(dt);
            var sp = { t: tgt.t + S.sp.t.x, l: tgt.l + S.sp.l.x, w: tgt.w + S.sp.w.x, h: tgt.h + S.sp.h.x };
            S.spot.hidden = false; S.dim.style.background = 'transparent';
            S.spot.style.top = sp.t + 'px'; S.spot.style.left = sp.l + 'px';
            S.spot.style.width = Math.max(0, sp.w) + 'px'; S.spot.style.height = Math.max(0, sp.h) + 'px';
            // Still scrolling? The card's side (above / below) is fixed once it has been still a moment
            if (S.lastTop == null || Math.abs(L.r.top - S.lastTop) > 0.5) S.moved = now;
            S.lastTop = L.r.top;
            if (!S.place && now - S.moved > 120) S.place = L.place;
            S.spot.style.boxShadow = '0 0 0 9999px ' + ink;
            S.spot.style.outline = dark ? '1px solid rgba(255,255,255,0.14)' : '1px solid rgba(255,255,255,0.85)';
            S.spot.firstChild.style.boxShadow = dark ? '0 0 0 1px rgba(255,255,255,0.22), 0 8px 40px rgba(0,0,0,0.5)' : '0 0 0 1px rgba(0,0,0,0.06), 0 8px 40px rgba(0,0,0,0.18)';
        } else {
            S.hadSpot = false;
            S.spot.hidden = true; S.dim.style.background = ink;
        }

        // The card: springs to its place, and in from 96% the first time
        if (!S.placedCard || rm) { S.cp.l.jump(0); S.cp.t.jump(0); S.placedCard = true; }
        S.cp.s.to = 1; S.cp.o.to = 1;
        if (rm) { S.cp.s.jump(1); S.cp.o.jump(1); }
        for (var k3 in S.cp) S.cp[k3].step(dt);
        var cl = L.left + S.cp.l.x, ct = L.top + S.cp.t.x;
        S.card.style.left = cl + 'px'; S.card.style.top = ct + 'px';
        S.drawn = { left: cl, top: ct, spot: L.r ? sp : null };
        S.card.style.opacity = Math.max(0, Math.min(1, S.cp.o.x));
        S.card.style.transform = 'scale(' + S.cp.s.x + ')';

        S.raf = requestAnimationFrame(frame);
    }

    function next() { if (!S) return; if (S.i === S.steps.length - 1) close(true); else show(S.i + 1); }
    function back() { if (S && S.i > 0) show(S.i - 1); }
    function skip() { close(false); }

    function close(finished) {
        if (!S) return;
        var s = S; S = null;
        cancelAnimationFrame(s.raf);
        window.removeEventListener('keydown', onKey, true);
        store.set(seenKey(s.key), '1');
        s.root.style.transition = 'opacity .2s'; s.root.style.opacity = '0';
        s.root.style.pointerEvents = 'none';
        setTimeout(function () { s.root.remove(); }, reduce() ? 0 : 200);
        try { if (s.prevFocus && s.prevFocus.focus) s.prevFocus.focus({ preventScroll: true }); } catch (_) {}
        if (finished && s.opts.onFinish) s.opts.onFinish();
    }

    function onKey(e) {
        if (!S) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); skip(); }
        else if (e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); next(); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); back(); }
        else if (e.key === 'Tab') {
            var f = [].filter.call(S.card.querySelectorAll('button'), function (b) { return b.style.display !== 'none'; });
            if (!f.length) return;
            var first = f[0], lastB = f[f.length - 1];
            if (!S.card.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
            else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); lastB.focus(); }
            else if (!e.shiftKey && document.activeElement === lastB) { e.preventDefault(); first.focus(); }
        }
    }

    function injectCss() {
        if (document.getElementById('la-tour-css')) return;
        var s = document.createElement('style'); s.id = 'la-tour-css'; s.textContent = CSS;
        document.head.appendChild(s);
    }

    // ── "Replay tour" in the menu ─────────────────────────────────────────
    function addReplay() {
        if (!pageKey() || document.getElementById('la-tour-btn')) return;
        var sw = document.querySelector('#sidebar .la-theme-switcher');
        if (!sw) return;
        injectCss();
        var b = document.createElement('button');
        b.type = 'button'; b.id = 'la-tour-btn'; b.className = 'la-tour-replay'; b.textContent = 'Replay tour';
        b.dataset.laSeen = '1';
        b.addEventListener('click', function () {
            // On a phone the menu slides over the page: close it first
            var side = document.getElementById('sidebar');
            if (side && window.innerWidth < 768 && !side.classList.contains('-translate-x-full') && typeof window.toggleSidebar === 'function') window.toggleSidebar();
            setTimeout(function () { start(); }, 60);
        });
        sw.parentNode.insertBefore(b, sw);
    }

    // ── The first time on a page: once it has loaded, and nothing else is open ──
    function busy() {
        if (document.querySelector('.lad-panel, .ladd-panel')) return true;
        if ([].some.call(document.querySelectorAll('[aria-modal="true"], dialog[open]'), function (d) { return onScreen(d); })) return true;
        if ([].some.call(document.querySelectorAll('la-spin'), onScreen)) return true;
        var side = document.getElementById('sidebar');
        if (side && window.innerWidth < 768 && !side.classList.contains('-translate-x-full')) return true;
        return false;
    }
    function autoStart() {
        var key = pageKey();
        if (!key || store.get(seenKey(key))) return;
        var a = {}; try { a = JSON.parse(localStorage.getItem('la_admin') || '{}'); } catch (_) {}
        if (!a.webToken) return;
        var tries = 0;
        (function wait() {
            if (S || store.get(seenKey(key))) return;
            if (busy() && tries++ < 30) return setTimeout(wait, 500);
            if (!busy()) start(key);
        })();
    }

    function boot() {
        addReplay();
        setTimeout(autoStart, 650);
        // The menu can be drawn again (account switch): put the button back
        var side = document.getElementById('sidebar');
        if (side) new MutationObserver(addReplay).observe(side, { childList: true });
    }

    window.laTour = { start: start, close: function () { close(false); }, tours: TOURS, reset: function (k) { try { localStorage.removeItem(seenKey(k || pageKey())); } catch (_) {} } };
    if (document.readyState === 'complete') boot(); else window.addEventListener('load', boot);
})();
