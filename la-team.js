// Team members (the Team page): the people who sign in to the whole account, each an Admin (manages the account) or
// a Viewer (opens and downloads, changes nothing), the seats the plan has, and adding more at £5 a month (api/team.js).
// Uses laFetch, esc, laToast and the dialog of la-invites.js.
(function() {
    var css = '' +
        '.tm-section{margin:72px 0 0}' +
        '.tm-role{display:inline-block;min-width:72px;box-sizing:border-box;text-align:center;padding:2px 8px;border-radius:999px;font-size:11px;border:1px solid var(--la-line);color:var(--la-dim)}' +
        '.tm-role.ok{border-color:var(--la-ok);color:var(--la-ok)}' +
        '.tm-pick{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:8px}' +
        '.tm-pick button{all:unset;box-sizing:border-box;cursor:pointer;padding:12px 14px;border-radius:12px;border:1px solid var(--la-line);display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:600;color:var(--la-text)}' +
        '.tm-pick button small{font-size:11px;font-weight:400;line-height:1.45;color:var(--la-dim)}' +
        '.tm-pick button[aria-pressed="true"]{border-color:var(--la-accent);background:color-mix(in srgb,var(--la-accent) 8%,transparent)}' +
        '.tm-step{display:flex;align-items:center;gap:14px;justify-content:center;margin:6px 0 4px}' +
        '.tm-step button{width:40px;height:40px;border-radius:12px;border:1px solid var(--la-line);background:none;color:var(--la-text);font-size:20px;cursor:pointer}' +
        '.tm-step b{min-width:48px;text-align:center;font-size:34px;font-weight:700;color:var(--la-text)}' +
        '.tm-cmp{border:1px solid var(--la-line);border-radius:12px;overflow:hidden}' +
        '.tm-cmp-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 14px}' +
        '.tm-cmp-row+.tm-cmp-row{border-top:1px solid var(--la-line)}' +
        '.tm-cmp-row.on{background:color-mix(in srgb,var(--la-text) 4%,transparent)}' +
        '.tm-cmp-k{display:block;font-size:13px;font-weight:600;color:var(--la-text)}' +
        '.tm-cmp-sub{display:block;margin-top:2px;font-size:11px;color:var(--la-dim)}' +
        '.tm-cmp-row.on .tm-cmp-sub{color:var(--la-ok)}' +
        '.tm-cmp-v{font-size:15px;font-weight:600;color:var(--la-text);white-space:nowrap}' +
        '.tm-cmp-v small{font-size:11px;font-weight:400;color:var(--la-dim)}' +
        '@media (max-width:620px){.tm-pick{grid-template-columns:1fr;grid-auto-flow:row}}';
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    var _d = null;
    var ROLE = {
        owner: ['Owner', 'Everything: Camera Control, uploads, Brand Kit, Team and Billing.'],
        admin: ['Admin', 'Manages Camera Control, uploads, Brand Kit and Team. Not Billing.'],
        viewer: ['Viewer', 'Opens and downloads the sets, clips, calendar and Brand Kit. Changes nothing.'],
    };
    var dlg = function() { return window.laTeamDialog; };
    var post = async function(body) {
        var r = await laFetch('/api/team', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        var d = await r.json().catch(function() { return {}; }); if (!r.ok) throw new Error(d.error || r.status);
        return d;
    };

    async function load() {
        // On Contacts there's no Team members section: the team is still read, for the contacts' Invite to sign up
        var box = document.getElementById('tm-members');
        try {
            var r = await laFetch('/api/team?t=' + Date.now(), { cache: 'no-store' });
            if (r.status === 403) { if (box) box.hidden = true; return; }   // an artist with access
            var d = await r.json(); if (!r.ok) throw new Error(d.error || r.status);
            _d = d; paint();
        } catch (e) { if (box) { box.hidden = false; box.innerHTML = '<p class="bk-inv-empty">Could not load your team. Try again in a moment.</p>'; } }
    }

    function paint() {
        window.laTeamState = _d;
        document.dispatchEvent(new Event('la-team'));   // the contacts show who is on the team now
        if (!document.getElementById('tm-members')) return;
        var box = document.getElementById('tm-members'), s = _d.seats, admin = _d.me.role !== 'viewer';
        var full = s.used >= s.total;
        var cards = _d.members.map(function(m) {
            var name = m.username ? '@' + m.username : m.email.split('@')[0];
            var ini = (m.username || m.email).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
            var role = (ROLE[m.role] || ROLE.admin)[0];
            var acts = [];
            // An admin doesn't change or remove an owner
            if (admin && !m.owner && (m.role !== 'owner' || _d.me.role === 'owner')) {
                if (!m.username) acts.push('<button type="button" class="cam-btn ghost" data-tm-resend="' + esc(m.email) + '"><span>Resend</span></button>');
                acts.push('<button type="button" class="cam-btn ghost" data-tm-role="' + esc(m.email) + '"><span>Change role</span></button>');
                if (m.email !== _d.me.email) acts.push('<button type="button" class="cam-btn ghost" data-tm-rm="' + esc(m.email) + '"><span>Remove</span></button>');
            }
            return '<div class="tm-card"><span class="tm-av">' + (m.avatar ? '<img' + (m.avatarLogo ? ' class="logo"' : '') + ' src="' + esc(m.avatar) + '" alt="">' : esc(ini)) + '</span>' +
                '<span class="tm-name">' + esc(name) + '</span>' +
                '<div class="tm-lines">' + (m.name ? '<span>' + esc(m.name) + '</span>' : '') + '<span>' + esc(m.email) + '</span></div>' +
                '<div style="margin-top:8px">' + (m.owner ? '<span class="tm-role ok">Account owner</span>' : m.username ? '<span class="tm-role ok">Signed up</span>' : '<span class="tm-role">Invite sent</span>') + '</div>' +
                '<span class="tm-rule"></span>' +
                '<span class="tm-big word">' + role + '</span><span class="tm-label">' + (m.role === 'viewer' ? 'Opens and downloads' : m.role === 'owner' ? 'Runs everything, Billing too' : 'Manages the account, not Billing') + '</span>' +
                (acts.length ? '<div class="tm-acts">' + acts.join('') + '</div>' : '') + '</div>';
        });
        box.hidden = false;
        // The page's own heading: what it is, then Team members with its seats, and a line on who they are
        // Seats cost money: an owner's (Billing is theirs)
        var btns = (_d.me.role === 'owner' ? '<button type="button" class="cam-btn ghost" data-tm-seats><span>' + (_d.trial ? 'More seats' : 'Add seats') + '</span></button>' : '') +
            '<button type="button" class="cam-btn primary" data-tm-new' + (full ? ' disabled title="Every seat is taken"' : '') + '><span>Invite team member</span></button>';
        box.innerHTML = '<p class="ct-eyebrow">Who you work with</p><div class="bk-inv-head" style="margin-top:6px"><h3>Team members</h3><div class="bk-inv-places">' +
                '<span class="bk-inv-place' + (full ? ' full' : '') + '"><b>' + s.used + '</b> of ' + s.total + ' seats</span>' +
                (s.extra ? '<span class="bk-inv-place">' + s.included + ' with your plan · ' + s.extra + ' added</span>' : '') + '</div>' +
                (admin ? '<span class="bk-inv-btns tm-btns-wide">' + btns + '</span>' : '') +
            '</div>' +
            '<p class="ct-sub">The people who sign in to this account: Admins manage it, Viewers open and download.</p>' +
            // Phones: the buttons under that line instead
            (admin ? '<div class="bk-inv-btns tm-btns-phone">' + btns + '</div>' : '') +
            '<div class="ct-grid">' + cards.join('') + '</div>' +
            (s.used === 0 ? '<p class="bk-inv-empty">Invite the people who work with you: each one signs in with Google and picks their own @username. Your plan has ' + s.total + ' seats.</p>' : '');
        if (!admin) return;
        box.querySelectorAll('[data-tm-new]').forEach(function(b) { b.addEventListener('click', function() { openInvite(); }); });
        box.querySelectorAll('[data-tm-seats]').forEach(function(b) { b.addEventListener('click', openSeats); });
        box.querySelectorAll('[data-tm-resend]').forEach(function(b) { b.addEventListener('click', async function() {
            b.disabled = true;
            try { var d = await post({ action: 'resend', email: b.dataset.tmResend }); laToast(d.emailed ? 'Invite sent again' : 'Could not send the email. Try again later'); }
            catch (e) { laToast('Could not send: ' + e.message); }
            b.disabled = false;
        }); });
        box.querySelectorAll('[data-tm-role]').forEach(function(b) { b.addEventListener('click', function() { openRole(b.dataset.tmRole); }); });
        box.querySelectorAll('[data-tm-rm]').forEach(function(b) { b.addEventListener('click', function() { openRemove(b.dataset.tmRm); }); });
    }

    // Owner, Admin or Viewer side by side (Owner only offered by an owner)
    function picker(role) {
        return '<div class="tm-pick" id="tm-pick">' + (_d.me.role === 'owner' ? ['owner', 'admin', 'viewer'] : ['admin', 'viewer']).map(function(k) {
            return '<button type="button" data-k="' + k + '" aria-pressed="' + (k === role) + '">' + ROLE[k][0] + '<small>' + ROLE[k][1] + '</small></button>';
        }).join('') + '</div>';
    }
    function wirePicker(onPick) {
        document.querySelectorAll('#tm-pick button').forEach(function(b) { b.addEventListener('click', function() {
            document.querySelectorAll('#tm-pick button').forEach(function(x) { x.setAttribute('aria-pressed', x === b); });
            onPick(b.dataset.k);
        }); });
    }

    function openInvite(pre) {
        var role = 'admin', left = _d.seats.total - _d.seats.used;
        dlg().open('Invite a team member',
            '<form id="tm-form" class="cam-form">' +
            '<label>Their email<input name="email" type="email" required placeholder="name@example.com" autocomplete="off" autocapitalize="off" spellcheck="false"></label>' +
            '<label>Role</label>' + picker(role) +
            '<p class="bk-meta">They get an email to sign in with Google and pick their own @username. ' + left + ' of ' + _d.seats.total + ' seats left.</p>' +
            '<p id="tm-error" class="cam-form-error"></p>' +
            '<div class="cam-form-actions"><button type="button" class="cam-btn ghost" data-close>Cancel</button><button type="submit" class="cam-btn primary">Send invite</button></div></form>');
        wirePicker(function(k) { role = k; });
        var form = document.getElementById('tm-form');
        if (pre) form.email.value = pre;
        setTimeout(function() { form.email.focus(); }, 50);
        form.addEventListener('submit', async function(e) {
            e.preventDefault();
            var btn = form.querySelector('[type=submit]'), err = document.getElementById('tm-error'); err.textContent = ''; btn.disabled = true; btn.textContent = 'Sending…';
            try {
                var email = form.email.value.trim(), d = await post({ action: 'add', email: email, role: role });
                _d = Object.assign(_d, d); dlg().close(); paint();
                laToast(d.emailed ? 'Invite sent to ' + email : email + ' added. They can sign in with Google using that email');
            } catch (er) { btn.disabled = false; btn.textContent = 'Send invite'; err.textContent = er.message; }
        });
    }

    function openRole(email) {
        var m = _d.members.filter(function(x) { return x.email === email; })[0]; if (!m) return;
        var role = m.role;
        dlg().open('Role of ' + (m.username ? '@' + m.username : email),
            '<div class="cam-form">' + picker(role) + '<p id="tm-error" class="cam-form-error"></p>' +
            '<div class="cam-form-actions"><button type="button" class="cam-btn ghost" data-close>Cancel</button><button type="button" class="cam-btn primary" id="tm-role-go">Save</button></div></div>');
        wirePicker(function(k) { role = k; });
        document.getElementById('tm-role-go').addEventListener('click', async function() {
            var btn = this; btn.disabled = true;
            try { var d = await post({ action: 'role', email: email, role: role }); _d = Object.assign(_d, d); dlg().close(); paint(); laToast((m.username ? '@' + m.username : email) + ' is now ' + (role === 'viewer' ? 'a Viewer' : role === 'owner' ? 'an Owner' : 'an Admin')); }
            catch (e) { btn.disabled = false; document.getElementById('tm-error').textContent = e.message; }
        });
    }

    function openRemove(email) {
        var m = _d.members.filter(function(x) { return x.email === email; })[0]; if (!m) return;
        var who = m.username ? '@' + m.username : email;
        dlg().open('Remove ' + who + '?',
            '<ul class="bk-cancel-list"><li>They can\'t sign in to this account any more, straight away.</li><li>Their seat is free for someone else.</li><li>Their own @username isn\'t affected.</li></ul>' +
            '<p id="tm-error" class="cam-form-error"></p>' +
            '<div class="cam-form-actions"><button type="button" class="cam-btn ghost" data-close>Keep</button><button type="button" class="cam-btn primary" id="tm-rm-go">Remove</button></div>');
        document.getElementById('tm-rm-go').addEventListener('click', async function() {
            var btn = this; btn.disabled = true;
            try { var d = await post({ action: 'remove', email: email }); _d = Object.assign(_d, d); dlg().close(); paint(); laToast(who + ' removed from the team'); }
            catch (e) { btn.disabled = false; document.getElementById('tm-error').textContent = e.message; }
        });
    }

    // More seats: on the Trial Month, by moving to a paid plan; otherwise £5 a month each, charged now for the rest of the month
    function openSeats() {
        var s = _d.seats;
        if (_d.trial || !_d.canBuy) {
            // Where they are, and what a paid plan gives: a small comparison, then one way on
            var row = function(k, v, sub, on) {
                return '<div class="tm-cmp-row' + (on ? ' on' : '') + '"><div><span class="tm-cmp-k">' + k + '</span>' + (sub ? '<span class="tm-cmp-sub">' + sub + '</span>' : '') + '</div><span class="tm-cmp-v">' + v + '</span></div>';
            };
            dlg().open('Team seats',
                '<p class="cam-dialog-text">' + (_d.trial ? 'You\'re using ' + s.used + ' of the ' + s.total + ' seats on the Trial Month. Move to a paid plan for more.' : 'Seats are added to a monthly plan. Choose a plan first.') + '</p>' +
                '<div class="tm-cmp">' +
                    row(_d.trial ? 'Trial Month' : 'Your account', s.total + ' seats', 'Current', true) +
                    row('Paid plans', '5 seats', 'Included') +
                    row('Extra seats', '£' + _d.seatPrice + '<small> / month</small>', 'Each, on any paid plan') +
                '</div>' +
                '<div class="cam-form-actions" style="margin-top:20px"><button type="button" class="cam-btn ghost" data-close>Not now</button><a class="cam-btn primary" href="/billing">View plans</a></div>');
            return;
        }
        var n = s.extra, min = Math.max(0, s.used - s.included);
        var body = function() {
            return 'Your plan has ' + s.included + ' seats. Each extra seat is £' + _d.seatPrice + ' a month.<br><b style="color:var(--la-text)">' + (s.included + n) + ' seats · £' + (n * _d.seatPrice) + ' a month for extra seats</b>';
        };
        dlg().open('Team seats',
            '<p class="cam-dialog-text" id="tm-seat-txt">' + body() + '</p>' +
            '<div class="tm-step"><button type="button" id="tm-minus" aria-label="One fewer">−</button><b id="tm-n">' + n + '</b><button type="button" id="tm-plus" aria-label="One more">+</button></div>' +
            '<p class="bk-meta" style="text-align:center">extra seats</p>' +
            '<p class="bk-meta" style="margin-top:12px">Added seats are charged now for the rest of this month, then monthly with your plan. Fewer seats are credited on your next invoice.</p>' +
            '<p id="tm-error" class="cam-form-error"></p>' +
            '<div class="cam-form-actions"><button type="button" class="cam-btn ghost" data-close>Cancel</button><button type="button" class="cam-btn primary" id="tm-seat-go">Save</button></div>');
        var show = function() { document.getElementById('tm-n').textContent = n; document.getElementById('tm-seat-txt').innerHTML = body(); };
        document.getElementById('tm-minus').addEventListener('click', function() { if (n > min) { n--; show(); } });
        document.getElementById('tm-plus').addEventListener('click', function() { if (n < 100) { n++; show(); } });
        document.getElementById('tm-seat-go').addEventListener('click', async function() {
            if (n === s.extra) { dlg().close(); return; }
            var btn = this; btn.disabled = true; btn.textContent = 'Saving…';
            try { var d = await post({ action: 'seats', extra: n }); _d = Object.assign(_d, d); dlg().close(); paint(); laToast('You have ' + _d.seats.total + ' team seats'); }
            catch (e) { btn.disabled = false; btn.textContent = 'Save'; document.getElementById('tm-error').textContent = e.message; }
        });
    }

    // A contact invited from their card (team.html)
    window.laTeamInvite = function(email) {
        if (!_d) return;
        if (_d.seats.used >= _d.seats.total) { if (_d.me.role === 'owner') openSeats(); else laToast('Every seat is taken. Ask an owner of the account to add seats.'); return; }
        openInvite(email);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load); else load();
})();
