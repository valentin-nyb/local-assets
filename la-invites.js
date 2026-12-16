// Artists and labels (the Team page): every artist and record label a venue or label works with, how far each
// got (invite sent, signed up, linked), the places the plan has left, and inviting or cancelling them. The data is
// the Brand Kit's (GET /api/brand), so each one's Brand Kit folder stays in Brand Kit. Needs laFetch and esc.
(function() {
    var css = '' +
        '.bk-invites{margin:72px 0 0}' +
        '.bk-inv-head{display:flex;align-items:center;justify-content:space-between;gap:12px 20px;flex-wrap:wrap}' +
        '.bk-inv-head h3{margin:0;font-size:26px;font-weight:400;line-height:1.2;color:var(--la-text)}' +
        '.bk-inv-places{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--la-dim)}' +
        '.bk-inv-place{padding:7px 14px;border:1px solid var(--la-line);border-radius:999px;white-space:nowrap}' +
        '.bk-inv-place b{color:var(--la-text);font-weight:600}' +
        '.bk-inv-place.full{border-color:var(--la-accent);color:var(--la-accent)}.bk-inv-place.full b{color:var(--la-accent)}' +
        '.bk-inv-full{font-size:12px;color:var(--la-dim)}.bk-inv-full a{color:var(--la-accent)}' +
        '.bk-inv-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.6fr) 220px;align-items:center;gap:8px 16px;padding:12px 18px;font-size:13px}' +
        '.bk-inv-row+.bk-inv-row{border-top:1px solid var(--la-line)}' +
        '.bk-inv-name{font-weight:500;color:var(--la-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.bk-inv-name small{display:block;font-weight:400;font-size:11px;color:var(--la-dim)}' +
        '.bk-inv-who{min-width:0;text-align:left;color:var(--la-sub)}.bk-inv-who div{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.bk-inv-st{display:inline-block;min-width:88px;box-sizing:border-box;text-align:center;padding:4px 12px;border-radius:999px;font-size:11px;border:1px solid var(--la-line);color:var(--la-dim)}' +
        '.bk-inv-st.ok{border-color:var(--la-ok);color:var(--la-ok)}' +
        '.bk-inv-acts{display:flex;gap:8px;justify-content:flex-end}.bk-inv-acts .cam-btn{height:32px;padding:0 12px;font-size:12px}' +
        '.bk-inv-x{all:unset;cursor:pointer;padding:0 4px;color:var(--la-dim)!important}.bk-inv-x:hover{color:var(--la-accent)}' +
        '.bk-inv-head .cam-btn{margin-left:auto}' +
        '.bk-inv-btns{margin-left:auto;display:flex;gap:8px;flex-wrap:wrap}.bk-inv-btns .cam-btn{margin-left:0}' +
        // Phones: the title and its count on one line, the buttons a row of their own under them, smaller and even
        '@media (max-width:640px){.bk-inv-btns,.bk-inv-head>.cam-btn{order:3;flex:1 1 100%;margin:4px 0 0}' +
            '.bk-inv-btns{flex-wrap:nowrap}.bk-inv-btns .cam-btn{flex:1 1 0;min-width:0}' +
            '.bk-inv-head .cam-btn,.tm-btns-phone .cam-btn{height:40px;padding:0 14px;font-size:13px;justify-content:center}.bk-inv-head .cam-btn span,.tm-btns-phone .cam-btn span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
            // …only on a computer, tablet or the app: on a phone they aren't shown
            '.bk-inv-btns,.bk-inv-head>.cam-btn{display:none!important}}' +
        '.tm-btns-phone{display:none!important}' +
        '.bk-inv-part+.bk-inv-part{margin-top:72px}' +
        '.bk-inv-empty{margin-top:24px;padding:28px 20px;border:1px dashed var(--la-line);border-radius:16px;line-height:1.6;font-size:13px;color:var(--la-dim)}' +
        '.bk-cancel-list{margin:4px 0 8px;padding-left:18px;list-style:disc;display:flex;flex-direction:column;gap:6px;font-size:14px;line-height:1.45;color:var(--la-sub)}.bk-cancel-list b{color:var(--la-text);font-weight:500}' +
        '@media (max-width:640px){.bk-inv-row{grid-template-columns:minmax(0,1fr)}.bk-inv-acts{justify-content:flex-start}}' +
        // The dialog, as Brand Kit's
        '.cam-dialog{position:fixed;inset:0;z-index:100;background:var(--la-overlay);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px}' +
        '.cam-dialog.hidden{display:none}' +
        '.cam-dialog-panel{width:460px;max-width:100%;max-height:calc(100vh - 32px);overflow:auto;background:var(--la-raised);border:1px solid var(--la-line);border-radius:16px;padding:20px;box-shadow:var(--la-shadow)}' +
        '.cam-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px}' +
        '.cam-dialog-title{font-size:16px;font-weight:600;color:var(--la-text)}' +
        '.cam-dialog-text{font-size:13px;line-height:1.55;color:var(--la-sub);margin-bottom:14px}' +
        '.cam-icon-btn{width:32px;height:32px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;background:none;border:none;color:var(--la-sub);cursor:pointer;font-size:18px}' +
        '.cam-form{display:flex;flex-direction:column;gap:14px}' +
        '.cam-form label{display:flex;flex-direction:column;gap:6px;font-size:12px;font-weight:500;color:var(--la-text-2)}' +
        '.cam-form [hidden]{display:none !important}' +
        '.cam-form input,.cam-form select{height:40px;border-radius:10px;border:1px solid var(--la-line);background:var(--la-input);color:var(--la-text);padding:0 12px;font-size:14px;outline:none}' +
        '.cam-form input:focus,.cam-form select:focus{border-color:var(--la-accent)}' +
        '.cam-form-error{font-size:12px;color:var(--la-bad)}' +
        '.cam-form-actions{display:flex;justify-content:flex-end;gap:8px}' +
        '.bk-meta{font-size:11px;color:var(--la-dim);margin-top:2px}' +
        '.bk-seg{display:inline-flex;padding:3px;gap:2px;border-radius:10px;background:var(--la-chip)}' +
        '.bk-seg button{height:30px;padding:0 12px;border-radius:7px;border:none;background:none;color:var(--la-sub);font:500 12px Inter,ui-sans-serif,system-ui,sans-serif;cursor:pointer}' +
        '.bk-seg button[aria-pressed="true"]{background:var(--la-raised);color:var(--la-text);box-shadow:0 1px 2px rgba(0,0,0,.25)}';
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    var _invites = [], _photos = {}, _logos = {}, _firstLogo = {}, _places = null, _kits = {}, _labels = [], _artistLabels = {}, _orgType = 'venue';
    var post = async function(body) {
        var r = await laFetch('/api/brand', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        var d = await r.json().catch(function() { return {}; }); if (!r.ok) throw new Error(d.error || r.status);
        return d;
    };
    var slugify = function(name) { return String(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60); };
    var changed = function() { if (window.LA_REFRESH_ACCOUNTS) window.LA_REFRESH_ACCOUNTS(); return load(); };

    function dialog() {
        var d = document.getElementById('cam-dialog');
        if (d) return d;
        d = document.createElement('div'); d.id = 'cam-dialog'; d.className = 'cam-dialog hidden';
        d.innerHTML = '<div class="cam-dialog-panel" role="dialog" aria-modal="true"><div class="cam-dialog-head"><span class="cam-dialog-title" id="cam-dialog-title"></span><button type="button" class="cam-icon-btn" aria-label="Close" data-close>×</button></div><div id="cam-dialog-body"></div></div>';
        d.addEventListener('click', function(e) { if (e.target === d || e.target.closest('[data-close]')) closeDialog(); });
        document.body.appendChild(d);
        return d;
    }
    function openDialog(title, html) { var d = dialog(); document.getElementById('cam-dialog-title').textContent = title; document.getElementById('cam-dialog-body').innerHTML = html; d.classList.remove('hidden'); }
    function closeDialog() { var d = document.getElementById('cam-dialog'); if (d) d.classList.add('hidden'); }
    document.addEventListener('keydown', function(e) { if (e.key === 'Escape') closeDialog(); });

    async function load() {
        var box = document.getElementById('bk-invites'); if (!box) return;
        try {
            var r = await laFetch('/api/brand?t=' + Date.now(), { cache: 'no-store' });
            var d = await r.json(); if (!r.ok) throw new Error(d.error || r.status);
            // Only a venue's or label's own team: not an artist with access, nor an artist's own account
            _orgType = d.orgType || 'venue';
            if (!d.member && _orgType === 'artist') { paintWorksWith(box, (d.connected && d.connected.accounts) || []); return; }
            // A record label with access (or the account opened as one of its labels): the label's artists
            if (d.member && /^label-/.test(d.member.owner || '')) { paintLabelArtists(box, d); return; }
            if (d.member || !d.places) { box.hidden = true; return; }
            _invites = d.invites || []; _places = d.places; _artistLabels = d.artistLabels || {};
            _kits = {}; (d.kits || []).forEach(function(k) { _kits[k] = true; });
            _photos = d.ownerPhotos || {};
            _logos = {}; _firstLogo = {};
            (d.files || []).forEach(function(f) {
                if (f.category === 'logos' && /\.(png|jpe?g|webp|gif|svg)$/i.test(f.name || f.url.split('?')[0])) { _logos[f.url] = true; if (!_firstLogo[f.owner]) _firstLogo[f.owner] = f.url; }
            });
            var names = d.ownerNames || {};
            _labels = _invites.filter(function(v) { return v.kind === 'label'; }).map(function(v) { return { key: v.owner, name: v.name || names[v.owner] || v.owner }; });
            paint();
        } catch (e) { box.hidden = false; box.innerHTML = '<p class="bk-inv-empty">Could not load your artists and labels. Try again in a moment.</p>'; }
    }

    // An artist's own account: the venues and record labels it works with (they invited it or linked its
    // @username), as cards like the team's. Theirs to manage, so nothing to change here.
    function paintWorksWith(box, list) {
        var card = function(a) {
            var ini = String(a.name).replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).map(function(w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase() || '?';
            // As Brand Kit shows it: a photo fills the circle; a logo sits whole inside it
            var isLogo = false; try { isLogo = /\/logos\//.test(decodeURIComponent(a.photo || '')); } catch (_) {}
            var pic = a.photo && window.laMux ? '<img' + (isLogo ? ' class="logo"' : '') + ' src="' + esc(laMux(a.photo).replace('/api/media?', '/api/media?p=2&')) + '" alt="" loading="lazy" onerror="this.parentNode.textContent=\'' + esc(ini) + '\'">' : esc(ini);
            return '<div class="tm-card"><span class="tm-av">' + pic + '</span>' +
                '<span class="tm-name">' + esc(a.name) + '</span>' +
                '<div style="margin-top:10px"><span class="bk-inv-st ok">Linked</span></div>' +
                '<span class="tm-rule"></span>' +
                '<span class="tm-big word">' + (a.kind === 'label' ? 'Record label' : 'Venue') + '</span>' +
                '<span class="tm-label">' + (a.kind === 'label' ? 'Releases your sets' : 'Records your sets') + '</span></div>';
        };
        box.hidden = false;
        box.innerHTML = '<div class="bk-inv-part"><div class="bk-inv-head"><h3>Venues and labels</h3>' +
            (list.length ? '<div class="bk-inv-places"><span class="bk-inv-place"><b>' + list.length + '</b> linked</span></div>' : '') + '</div>' +
            '<p class="ct-sub">The venues and record labels you work with: they record and share your sets, and you see them in Distribution History and Brand Kit.</p>' +
            (list.length ? '<div class="ct-grid">' + list.map(card).join('') + '</div>'
                : '<p class="bk-inv-empty">No venues or labels yet. When one invites you or adds your @username, it shows here.</p>') + '</div>';
    }

    // A record label's artists (its Brand Kit folders in this account): theirs to see and upload sets for. The account
    // invites and removes artists, so nothing to change here.
    function paintLabelArtists(box, d) {
        var names = d.ownerNames || {}, photos = d.ownerPhotos || {}, logos = {}, first = {};
        (d.files || []).forEach(function(f) { if (f.category === 'logos') { logos[f.url] = true; if (!first[f.owner]) first[f.owner] = f.url; } });
        var list = ((d.member && d.member.artists) || []).map(function(o) { return { owner: o, name: String(names[o] || o.replace(/^artist-/, '').replace(/-/g, ' ')).toUpperCase() }; })
            .sort(function(a, b) { return a.name.localeCompare(b.name); });
        var card = function(a) {
            var ini = a.name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).map(function(w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase() || '?';
            var src = photos[a.owner] || first[a.owner], isLogo = !!src && !!logos[src];
            var pic = src && window.laMux ? '<img' + (isLogo ? ' class="logo"' : '') + ' src="' + esc(laMux(src).replace('/api/media?', '/api/media?p=2&')) + '" alt="" loading="lazy" onerror="this.parentNode.textContent=\'' + esc(ini) + '\'">' : esc(ini);
            return '<div class="tm-card"><span class="tm-av">' + pic + '</span>' +
                '<span class="tm-name">' + esc(a.name) + '</span>' +
                '<div style="margin-top:10px"><span class="bk-inv-st ok">On ' + esc(d.member.name) + '</span></div>' +
                '<span class="tm-rule"></span>' +
                '<span class="tm-big word">Artist</span><span class="tm-label">You see and upload their sets</span></div>';
        };
        box.hidden = false;
        box.innerHTML = '<div class="bk-inv-part"><div class="bk-inv-head"><h3>Artists</h3>' +
            (list.length ? '<div class="bk-inv-places"><span class="bk-inv-place"><b>' + list.length + '</b> on the label</span></div>' : '') + '</div>' +
            '<p class="ct-sub">The artists on ' + esc(d.member.name) + ': you see their sets in Distribution History and upload new ones in Upload Asset.</p>' +
            (list.length ? '<div class="ct-grid">' + list.map(card).join('') + '</div>'
                : '<p class="bk-inv-empty">No artists on this label yet. They\'re added to it in the Brand Kit.</p>') + '</div>';
    }

    function paint() {
        var box = document.getElementById('bk-invites');
        var place = function(kind, word) {
            var p = _places[kind]; if (!p || p.limit === 0) return '';
            var full = p.limit != null && p.used >= p.limit;
            return '<span class="bk-inv-place' + (full ? ' full' : '') + '"><b>' + p.used + '</b> of ' + (p.limit == null ? 'unlimited' : p.limit) + ' ' + word + '</span>';
        };
        // Newest first: whoever was just added or invited is at the top (older ones without a date, by name)
        var newest = _invites.slice().sort(function(a, b) { return (b.addedAt || 0) - (a.addedAt || 0) || a.name.localeCompare(b.name); });
        var card = function(v) {
            var lines = [], st, acts = [];
            var waiting = v.people.filter(function(p) { return !p.username; });
            var handle = v.linked || (v.waiting && v.waiting.username) || (v.people.filter(function(p) { return p.username; })[0] || {}).username;
            if (handle) lines.push('<span>@' + esc(handle) + '</span>');
            v.people.forEach(function(p) { lines.push('<span>' + esc(p.email) + (v.people.length > 1 ? ' <button type="button" class="bk-inv-x" title="Remove this email" data-inv-rm="' + esc(v.owner) + '" data-email="' + esc(p.email) + '">×</button>' : '') + '</span>'); });
            if (v.linked) st = '<span class="bk-inv-st ok">Linked</span>';
            else if (v.waiting) st = '<span class="bk-inv-st">Waiting to accept</span>';
            else if (v.people.length) {
                st = waiting.length < v.people.length ? '<span class="bk-inv-st ok">Signed up</span>' : '<span class="bk-inv-st">Invite sent</span>';
                if (waiting.length) acts.push('<button type="button" class="cam-btn ghost" data-inv-resend="' + esc(v.owner) + '"><span>Resend</span></button>');
                // Signed up with their own @username but not linked yet: ask them to link (linked once they accept)
                if (handle) acts.unshift('<button type="button" class="cam-btn primary" data-inv-link="' + esc(handle) + '" data-owner="' + esc(v.owner) + '" data-name="' + esc(v.name) + '"><span>Link</span></button>');
            } else { st = '<span class="bk-inv-st">Not invited</span>'; lines.push('<span>Brand Kit folder only</span>'); acts.push('<button type="button" class="cam-btn ghost" data-inv-invite="' + esc(v.owner) + '"><span>Invite</span></button>'); }
            acts.push('<button type="button" class="cam-btn ghost" data-inv-cancel="' + esc(v.owner) + '"><span>Cancel</span></button>');
            var ini = String(v.name).replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).map(function(w) { return w[0] || ''; }).join('').slice(0, 2).toUpperCase() || '?';
            // Their profile picture as Brand Kit shows it: a photo fills the circle; a logo (picked, or a label's
            // only picture) sits whole inside it
            var src = _photos[v.owner] || _firstLogo[v.owner], isLogo = !!src && !!_logos[src];
            var pic = src && window.laMux ? '<img' + (isLogo ? ' class="logo"' : '') + ' src="' + esc(laMux(src).replace('/api/media?', '/api/media?p=2&')) + '" alt="" loading="lazy">' : esc(ini);
            return '<div class="tm-card"><span class="tm-av">' + pic + '</span>' +
                '<span class="tm-name">' + esc(v.name) + '</span>' +
                '<div class="tm-lines">' + lines.join('') + '</div>' +
                '<div style="margin-top:8px">' + st + '</div>' +
                '<span class="tm-rule"></span>' +
                '<div class="tm-acts">' + acts.join('') + '</div></div>';
        };
        box.hidden = false;
        // Artists, then record labels: each its own heading, places and invite
        var part = function(kind, title, word, btn, empty, sub) {
            var p = _places[kind]; if (!p || p.limit === 0) { if (!newest.some(function(v) { return v.kind === kind; })) return ''; }
            var full = !!(p && p.limit != null && p.used >= p.limit);
            var mine = newest.filter(function(v) { return v.kind === kind; }).map(card);
            return '<div class="bk-inv-part"><div class="bk-inv-head"><h3>' + title + '</h3><div class="bk-inv-places">' + place(kind, word) + '</div>' +
                (full ? '<span class="bk-inv-full">Your plan is full. <a href="/billing">More places in Billing</a></span>' : '') +
                '<button type="button" class="cam-btn primary" data-inv-new="' + kind + '"' + (full ? ' disabled' : '') + '><span>' + btn + '</span></button></div>' +
                '<p class="ct-sub">' + sub + '</p>' +
                (mine.length ? '<div class="ct-grid">' + mine.join('') + '</div>' : '<p class="bk-inv-empty">' + empty + '</p>') + '</div>';
        };
        box.innerHTML = part('artist', 'Artists', 'artists', 'Invite artist', 'No artists yet. Invite your first: they get an email to sign up and pick their own @username.',
                'The artists who play here: each one opens and downloads their own sets and clips, and keeps their own Brand Kit.') +
            part('label', 'Labels', 'record labels', 'Invite label', 'No record labels yet. Invite one: they see the sets of all their artists.',
                'The record labels you work with: each one opens and downloads the sets of all their artists.');
        box.querySelectorAll('[data-inv-new]').forEach(function(b) { b.addEventListener('click', function() { openInvite(b.dataset.invNew); }); });
        box.querySelectorAll('[data-inv-invite]').forEach(function(b) { b.addEventListener('click', function() {
            var v = _invites.filter(function(x) { return x.owner === b.dataset.invInvite; })[0]; if (v) openInvite(v.kind, _artistLabels[v.owner], { owner: v.owner, name: v.name });
        }); });
        box.querySelectorAll('[data-inv-rm]').forEach(function(b) { b.addEventListener('click', async function() {
            b.disabled = true;
            try { await post({ action: 'revokeAccess', owner: b.dataset.invRm, email: b.dataset.email }); await changed(); laToast(b.dataset.email + ' no longer has access'); }
            catch (e) { b.disabled = false; laToast('Could not remove: ' + e.message); }
        }); });
        box.querySelectorAll('[data-inv-resend]').forEach(function(b) { b.addEventListener('click', async function() {
            b.disabled = true;
            try { await post({ action: 'resendInvite', owner: b.dataset.invResend }); laToast('Invite sent again'); }
            catch (e) { laToast('Could not send: ' + e.message); }
            b.disabled = false;
        }); });
        box.querySelectorAll('[data-inv-link]').forEach(function(b) { b.addEventListener('click', async function() {
            b.disabled = true;
            try { await post({ action: 'requestLink', username: b.dataset.invLink, owner: b.dataset.owner }); await changed(); laToast(b.dataset.name + ' is asked to link: linked once they accept'); }
            catch (e) { b.disabled = false; laToast('Could not ask: ' + e.message); }
        }); });
        box.querySelectorAll('[data-inv-cancel]').forEach(function(b) { b.addEventListener('click', function() { openCancel(b.dataset.invCancel); }); });
    }

    // Invite by email (they sign up and pick their own @username), or ask someone already on local / assets™ by
    // their @username (added once they accept)
    function openInvite(kind, inLabel, pre) {
        var labels = _labels;
        kind = kind === 'label' ? 'label' : 'artist';
        openDialog('Invite an artist or label',
            '<form id="bk-add-form" class="cam-form">' +
            '<div class="bk-seg" role="group" id="bk-add-kind" style="align-self:flex-start;width:max-content"><button type="button" data-k="artist" aria-pressed="' + (kind === 'artist') + '">Artist</button><button type="button" data-k="label" aria-pressed="' + (kind === 'label') + '">Record label</button></div>' +
            '<label>' + (pre ? 'Their email' : 'Email or @username') + '<input name="email" required placeholder="' + (pre ? 'name@example.com' : 'name@example.com or @username') + '" autocomplete="off" autocapitalize="off" spellcheck="false"></label><p id="bk-add-found" class="bk-meta" hidden></p>' +
            '<label id="bk-add-name-wrap"><span id="bk-add-name-l">Artist name</span><input name="name" maxlength="60" autocomplete="off" value="' + esc(pre ? pre.name : '') + '"' + (pre ? ' readonly' : '') + '></label>' +
            '<label id="bk-add-label-wrap">Record label<select name="label"><option value="">No record label</option>' +
                labels.map(function(l) { return '<option value="' + esc(l.key) + '"' + (l.key === inLabel ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('') + '</select></label>' +
            '<p id="bk-add-note" class="bk-meta"></p>' +
            '<p id="bk-add-error" class="cam-form-error"></p>' +
            '<div class="cam-form-actions"><button type="button" class="cam-btn ghost" data-close>Cancel</button><button type="submit" class="cam-btn primary">Send invite</button></div></form>');
        var form = document.getElementById('bk-add-form');
        var handleOf = function() { return form.email.value.trim().replace(/^@+/, '').toLowerCase(); };
        var handleMode = function() { var v = form.email.value.trim(); return !pre && !!v && (v[0] === '@' || v.indexOf('@') < 0); };
        var paint = function() {
            var lab = kind === 'label';
            document.getElementById('bk-add-name-l').textContent = lab ? 'Record label name' : 'Artist name';
            form.name.placeholder = lab ? 'e.g. Example Records' : 'e.g. DJ Name';
            document.getElementById('bk-add-label-wrap').hidden = lab || !labels.length;
            document.getElementById('bk-add-note').textContent = (handleMode() ? 'They\'re asked first, in their Brand Kit and by email, and added once they accept. ' : 'They get an email to sign up with Google and pick their own @username. Already on local / assets™? They\'re asked first and added once they accept. ') +
                (lab ? 'They see the sets and clips of all the label\'s artists, the calendar and the label\'s Brand Kit folder.' : 'They see only their own sets and clips, the calendar and their Brand Kit folder.');
            document.querySelectorAll('#bk-add-kind button').forEach(function(b) { b.setAttribute('aria-pressed', b.dataset.k === kind); });
        };
        var btnText = function() { form.querySelector('[type=submit]').textContent = handleMode() ? 'Send request' : 'Send invite'; };
        // An @username: found as they type; their name comes from their own account
        var findT = 0, found = null;
        form.email.addEventListener('input', function() {
            var h = handleMode(), u = handleOf(), out = document.getElementById('bk-add-found');
            document.getElementById('bk-add-name-wrap').hidden = h;
            if (!pre) document.getElementById('bk-add-kind').hidden = h;   // their account says what they are
            paint(); if (h) document.getElementById('bk-add-label-wrap').hidden = !labels.length;
            btnText();
            clearTimeout(findT); found = null; out.hidden = !h || u.length < 3; out.style.color = ''; out.textContent = '';
            if (!h || !/^[a-z0-9](?:[a-z0-9._]{1,28})[a-z0-9]$/.test(u)) return;
            findT = setTimeout(async function() {
                var r = await laFetch('/api/brand', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'findUsername', username: u }) }).catch(function() { return null; });
                var d = r ? await r.json().catch(function() { return {}; }) : {};
                if (handleOf() !== u) return;
                out.hidden = false;
                // Found: green; no one with it: red; anything else (can't be added, offline): grey
                if (r && r.ok && d.found) { found = d.found; out.style.color = 'var(--la-ok)'; out.textContent = '@' + d.found.username + ' · ' + d.found.name + ' · ' + (d.found.kind === 'label' ? 'Record label' : 'Artist'); }
                else { out.style.color = r && r.status === 404 ? 'var(--la-bad)' : 'var(--la-dim)'; out.textContent = r && r.status === 404 ? 'No one has @' + u + ' yet. Invite them by email instead.' : (d.error || 'Could not look that up'); }
            }, 300);
        });
        document.querySelectorAll('#bk-add-kind button').forEach(function(b) { b.addEventListener('click', function() { kind = b.dataset.k; paint(); form.name.focus(); }); });
        if (pre) document.getElementById('bk-add-kind').hidden = true;
        paint(); btnText();
        setTimeout(function() { form.email.focus(); }, 50);
        form.addEventListener('submit', async function(e) {
            e.preventDefault();
            var errEl = document.getElementById('bk-add-error'); errEl.textContent = '';
            var nm = form.name.value.trim(), email = form.email.value.trim();
            if (!email) { errEl.textContent = 'Enter their email or @username'; return; }
            var btn = form.querySelector('[type=submit]');
            if (handleMode()) {
                if (!found || found.username !== handleOf()) { errEl.textContent = 'No one found with @' + handleOf(); return; }
                btn.disabled = true; btn.textContent = 'Sending…';
                try {
                    await post({ action: 'requestLink', username: found.username, label: (found.kind === 'artist' && form.label && form.label.value) || undefined });
                    closeDialog(); await load();
                    laToast('Request sent to @' + found.username + ': ' + found.name + ' is added once they accept');
                } catch (er) { btn.disabled = false; btnText(); errEl.textContent = 'Could not send: ' + er.message; }
                return;
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { errEl.textContent = 'Enter a full email, or an @username'; return; }
            if (!slugify(nm)) { errEl.textContent = 'Enter the ' + (kind === 'label' ? 'record label' : 'artist') + ' name'; return; }
            var owner = pre ? pre.owner : kind + '-' + slugify(nm);
            var inLab = kind === 'artist' && form.label ? form.label.value : '';
            btn.disabled = true; btn.textContent = 'Sending…';
            try {
                var d = await post({ action: 'inviteByEmail', owner: owner, name: nm, email: email, label: inLab || undefined });
                closeDialog(); await changed();
                laToast(d.requested ? nm + ' is already on local / assets™ (@' + d.username + '): they\'re added once they accept'
                    : d.emailed ? nm + ' added. Invite sent to ' + email : nm + ' added. ' + email + ' can sign up with Google using that email');
            } catch (er) { btn.disabled = false; btnText(); errEl.textContent = 'Could not add: ' + er.message; }
        });
    }

    function openCancel(owner) {
        var v = _invites.filter(function(x) { return x.owner === owner; })[0]; if (!v) return;
        // What cancelling does, one line each, for this artist or label as they stand
        var p = _places && _places[v.kind], who = v.kind === 'label' ? 'record label' : 'artist', lines = [];
        if (v.waiting) lines.push('Your invite to <b>@' + esc(v.waiting.username) + '</b> is withdrawn.');
        if (v.people.length || v.linked) lines.push('They lose access to your account straight away: your calendar, their sets here and their Brand Kit folder.');
        lines.push('Their place on your plan is freed' + (p && p.limit != null ? ': ' + p.used + ' of ' + p.limit + ' ' + who + 's becomes ' + (p.used - 1) + ' of ' + p.limit + '.' : '.'));
        lines.push(_kits[v.owner] ? 'Their Brand Kit is unlinked from your account. It stays theirs, with nothing kept here.' : 'The Brand Kit folder you made for them is removed from your list.');
        if (v.linked) lines.push('Their own local / assets™ account and @username aren\'t affected.');
        else if (v.people.length) lines.push('If no other venue or label works with them, they have 10 days to move to a plan of their own. If they don\'t, their Brand Kit and @username are deleted.');
        openDialog('Cancel ' + v.name + '?',
            '<p class="cam-dialog-text">If you cancel ' + esc(v.name) + ':</p><ul class="bk-cancel-list">' + lines.map(function(l) { return '<li>' + l + '</li>'; }).join('') + '</ul>' +
            '<p id="bk-cancel-error" class="cam-form-error"></p>' +
            '<div class="cam-form-actions"><button type="button" class="cam-btn ghost" data-close>Keep</button><button type="button" class="cam-btn primary" id="bk-cancel-go">Cancel ' + who + '</button></div>');
        document.getElementById('bk-cancel-go').addEventListener('click', async function() {
            var btn = this; btn.disabled = true;
            try { await post({ action: 'cancelInvite', owner: owner }); closeDialog(); await changed(); laToast(v.name + ' cancelled'); }
            catch (e) { btn.disabled = false; document.getElementById('bk-cancel-error').textContent = 'Could not cancel: ' + e.message; }
        });
    }

    // Team members (la-team.js) use the same dialog
    window.laTeamDialog = { open: openDialog, close: closeDialog };
    window.LA_LINKS_ANSWERED = function() { load(); };   // a request answered in the popup: the list changes
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load); else load();
})();
