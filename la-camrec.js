// A camera filmed on this device (an iPad, an iPhone, any browser): its built-in camera, or one plugged in, films
// each set like the venue's other cameras. A browser can't send a live stream to Cloud Storage itself, so the
// picture is kept on the device while it records (a few seconds at a time, so a reload or a crash loses nothing)
// and goes up as that camera's angle of the session when the set ends. Cameras never carry sound: the auto edit
// lines every angle up with the decks by the time filming started.
// While it films, other screens with Camera Control open see the picture live, straight from this device.
// window.laCamRec.open(slot) opens the panel from a camera card; .stream(slotId) is this device's picture for it.
(function() {
    if (window.laCamRec) return;
    var DB = 'la-camrec', STORE = 'chunks', META = 'sets';
    var st = { slot: null, stream: null, deviceId: '', label: '', quality: '4k', follow: false, seg: null, rec: null,
        cal: null, lastCmd: 0, uploading: false, wake: null, manualArtist: '' };
    try { st.quality = localStorage.getItem('la_camrec_q') || '4k'; } catch (_) {}

    // ── Storage on the device (IndexedDB): pieces of picture, and the sets waiting to go up ──
    var dbp = null;
    function db() {
        if (dbp) return dbp;
        dbp = new Promise(function(ok, bad) {
            var r = indexedDB.open(DB, 1);
            r.onupgradeneeded = function() { var d = r.result; d.createObjectStore(STORE, { autoIncrement: true }).createIndex('set', 'set'); d.createObjectStore(META, { keyPath: 'id' }); };
            r.onsuccess = function() { ok(r.result); }; r.onerror = function() { bad(r.error); };
        });
        return dbp;
    }
    function tx(store, mode, fn) {
        return db().then(function(d) { return new Promise(function(ok, bad) {
            var t = d.transaction(store, mode), out = fn(t.objectStore(store));
            t.oncomplete = function() { ok(out && out.result !== undefined ? out.result : out); }; t.onerror = function() { bad(t.error); };
        }); });
    }
    var putSet = function(s) { return tx(META, 'readwrite', function(o) { o.put(s); }); };
    var allSets = function() { return tx(META, 'readonly', function(o) { return o.getAll(); }); };
    function chunksOf(id) { return tx(STORE, 'readonly', function(o) { return o.index('set').getAll(id); }); }
    function dropSet(id) {
        return tx(STORE, 'readwrite', function(o) { var r = o.index('set').openCursor(IDBKeyRange.only(id)); r.onsuccess = function() { var c = r.result; if (c) { c.delete(); c.continue(); } }; })
            .then(function() { return tx(META, 'readwrite', function(o) { o.delete(id); }); });
    }
    var londonDay = function(ms) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(ms)); };
    var clock = function(ms) { return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); };
    var esc = function(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
    var deviceName = function() { var u = navigator.userAgent; return /iPad/.test(u) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad' : /iPhone/.test(u) ? 'iPhone' : /Android/.test(u) ? 'Android' : 'Computer'; };
    function headers() { var h = { 'Content-Type': 'application/json' }; if (st.slot && st.slot._venue) h['X-LA-Venue'] = st.slot._venue; return h; }

    // ── The camera ──
    var QUALITY = { '4k': { w: 3840, h: 2160, bps: 20e6, name: '4K' }, '1080': { w: 1920, h: 1080, bps: 8e6, name: '1080p' } };
    function cameras() {
        // Camera names are only listed once the camera may be used
        return navigator.mediaDevices.getUserMedia({ video: true }).then(function(s) { s.getTracks().forEach(function(t) { t.stop(); }); })
            .then(function() { return navigator.mediaDevices.enumerateDevices(); })
            .then(function(l) { return l.filter(function(d) { return d.kind === 'videoinput'; }); });
    }
    function openCamera(deviceId) {
        closeCamera();
        var q = QUALITY[st.quality] || QUALITY['4k'];
        return navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: deviceId ? { exact: deviceId } : undefined,
            width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: 30 } } })
        .then(function(stream) {
            st.stream = stream; st.deviceId = deviceId;
            var tr = stream.getVideoTracks()[0], set = tr && tr.getSettings ? tr.getSettings() : {};
            st.label = tr ? tr.label : ''; st.size = set.width && set.height ? set.width + '×' + set.height : '';
            Object.keys(peers).forEach(rtcDrop);   // listeners reconnect to the new picture
        });
    }
    // What it really films at, as people say it: 4K, 1080p, or the size
    function quality() {
        var m = /^(\d+)\u00d7(\d+)$/.exec(st.size || ''); if (!m) return (QUALITY[st.quality] || {}).name || '';
        var h = Math.min(+m[1], +m[2]);
        return h >= 2160 ? '4K' : h >= 1440 ? '1440p' : h >= 1080 ? '1080p' : h >= 720 ? '720p' : st.size;
    }
    function closeCamera() {
        Object.keys(peers).forEach(rtcDrop);
        if (st.stream) st.stream.getTracks().forEach(function(t) { t.stop(); });
        st.stream = null;
    }

    // ── Recording: compressed video (H.264 where the device has it), kept here 4 s at a time ──
    function recMime() {
        return ['video/mp4;codecs=avc1.640033', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=h264', 'video/webm;codecs=vp9', 'video/webm']
            .filter(function(m) { return window.MediaRecorder && MediaRecorder.isTypeSupported(m); })[0] || '';
    }
    function startSet(artist, setStart, setEnd, date, fromSession) {
        if (st.seg || !st.stream) return Promise.resolve();
        var mime = recMime(), q = QUALITY[st.quality] || QUALITY['4k'];
        if (!mime) { status('This browser can’t record video.', true); return Promise.resolve(); }
        var rec;
        try { rec = new MediaRecorder(st.stream, { mimeType: mime, videoBitsPerSecond: q.bps }); } catch (e) { status('Could not start recording: ' + (e.message || e), true); return Promise.resolve(); }
        var seg = st.seg = { id: 'cam-' + Date.now(), artist: String(artist || '').toUpperCase().trim(), date: date || londonDay(setStart || Date.now()),
            setStart: setStart || null, setEnd: setEnd || null, startedAt: Date.now(), bytes: 0, mime: rec.mimeType || mime, camera: camLabel(),
            input: st.label, size: st.size, state: 'recording', fromSession: !!fromSession };
        st.rec = rec;
        rec.ondataavailable = function(e) {
            if (!e.data || !e.data.size) return;
            seg.bytes += e.data.size;
            liveFeed(seg, e.data);
            tx(STORE, 'readwrite', function(o) { o.add({ set: seg.id, at: Date.now(), blob: e.data }); })
                .then(function() { return putSet(seg); })
                .catch(function(er) { seg.lossy = true; putSet(seg).catch(function() {}); status('Could not keep the recording on this device (is it full?): ' + (er && er.message || er), true); });
        };
        rec.onstop = function() {
            seg.endedAt = Date.now(); seg.state = 'ready';
            // Stopped by itself (iOS took the camera: a call, the screen locked, another app): what was filmed goes
            // up, and filming starts again for the rest of the set instead of the page still looking busy
            var unplanned = st.rec === rec;
            if (unplanned) { st.rec = null; st.seg = null; }
            putSet(seg).then(function() { render(); uploadAll(); });
            if (unplanned && !(seg.setEnd && Date.now() > seg.setEnd)) {
                status('Filming was interrupted on this device: starting again', true);
                openCamera(st.deviceId).then(function() { return startSet(seg.artist, seg.setStart, seg.setEnd, seg.date, seg.fromSession); })
                    .catch(function(e) { status('Filming stopped and could not start again: ' + (e && e.message || e) + '. Open the camera again.', true); });
            }
        };
        rec.onerror = function(e) { status('Filming error: ' + (e && e.error && e.error.message || 'the recorder stopped'), true); };
        // The moment filming starts, to line this angle up with the decks and the other cameras
        rec.onstart = function() { seg.startedAt = Date.now(); putSet(seg); };
        rec.start(4000);
        keepAwake(true);
        return putSet(seg).then(render);
    }
    function stopSet() {
        var rec = st.rec; st.rec = null; st.seg = null;
        if (rec && rec.state !== 'inactive') try { rec.stop(); } catch (_) {}
        if (!st.follow) keepAwake(false);
        render();
        return Promise.resolve();
    }
    // The camera's name in the session, like the venue's other cameras: the main one is MASTER
    // As the server labels a camera's recordings (api/_camera-recording.js): MASTER for the main camera of its
    // session's room (the one chosen, else the room's first), else its own name, never a word used for other
    // parts of a session, and with its number (CAM 02) when another camera has the same name
    function camLabel() {
        var s = st.slot || {}, up = function(v) { return String(v || '').trim().toUpperCase(); };
        var vids = (window._camsForRec || []).filter(function(c) { return c.kind !== 'audio'; });
        var me = vids.find(function(c) { return c.id === s.id; }) || s, cal = !!st.cal;
        var peers = vids.filter(function(c) {
            if (c === me) return true;
            if (!c.streamId) return false;
            if (up(me.room) || up(c.room)) return up(me.room) === up(c.room);
            return cal ? c.followCalendar !== false && me.followCalendar !== false : up(c.artist) === up(me.artist);
        });
        if (vids.indexOf(me) < 0) peers.push(me);
        var main = peers.find(function(c) { return c.main; }) || peers[0];
        if (main === me) return 'MASTER';
        var base = function(c) { return up(c.name).replace(/\s*\/\/\s*/g, ' - ').replace(/[^A-Z0-9 \-]/g, '').trim().slice(0, 30); };
        var b = base(me), no = 'CAM ' + String(Math.max(0, vids.indexOf(me)) + 1).padStart(2, '0');
        if (!b || ['MASTER', 'AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB', 'EDIT'].indexOf(b) >= 0) return no;
        return vids.some(function(c) { return c !== me && base(c) === b; }) ? b + ' - ' + no : b;
    }

    // ── Up to Cloud Storage as this camera's angle of the session (in 32 MB parts, so a dropped part is resent) ──
    var PART = 32 * 1024 * 1024;
    // The set going up now: its state and progress live here (the list is read from the device's storage)
    var live = {};
    function uploadAll() {
        if (st.uploading) { if (window.laToast) laToast('Already uploading: keep this page open'); return Promise.resolve(); }
        st.uploading = true;
        return allSets().then(function(sets) {
            var next = sets.filter(function(s) { return s.state === 'ready' || s.state === 'failed'; }).sort(function(a, b) { return a.startedAt - b.startedAt; });
            return next.reduce(function(p, s) { return p.then(function() { return uploadOne(s); }); }, Promise.resolve());
        }).then(function() { st.uploading = false; render(); }, function() { st.uploading = false; render(); });
    }
    // ── Up while filming: each 32 MB filmed goes up straight away into the set's upload link (its total size
    // not known yet), so when the set ends only the last part is left to send. Everything stays on the device
    // too until the whole set is up: a part that couldn't go now goes with the rest at the end.
    var LIVE = {};   // set id → { buf, bytes, sent, url, busy, off }
    function upLink(seg) {
        return laFetch('/api/get-upload-url', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artist: seg.artist, date: seg.date, camera: seg.camera || 'MASTER', at: seg.startedAt }) })
            .then(function(r) { return r.json().catch(function() { return {}; }).then(function(d) { if (!r.ok || !d.url) throw new Error(d.error || 'could not start the upload (' + r.status + ')'); return d.url; }); });
    }
    function liveFeed(seg, blob) {
        if (!seg.artist) return;
        var L = LIVE[seg.id] || (LIVE[seg.id] = { buf: [], bytes: 0, sent: 0, url: null, busy: null, off: false, fails: 0 });
        if (L.off) return;
        L.buf.push(blob); L.bytes += blob.size;
        // The connection can't keep up with the camera: stop holding parts in memory (the phone could close the
        // page); what's filmed from here goes up at the end, from the device's storage
        if (L.bytes > 4 * PART) { L.off = true; L.buf = []; L.bytes = 0; return; }
        livePump(seg);
    }
    function livePump(seg) {
        var L = LIVE[seg.id]; if (!L || L.busy || L.off || L.bytes < PART) return;
        var from = L.sent, part = new Blob(L.buf).slice(0, PART);
        L.busy = (L.url ? Promise.resolve(L.url) : upLink(seg)).then(function(url) {
            if (!L.url) { L.url = url; seg.upAt = Date.now(); }
            return new Promise(function(ok, bad) {
                var x = new XMLHttpRequest(); x.open('PUT', url);
                x.setRequestHeader('Content-Range', 'bytes ' + from + '-' + (from + PART - 1) + '/*');
                // 308: the storage says how much it has (Range); the part counts only if all of it arrived
                x.onload = function() { (x.status >= 200 && x.status < 300) || (x.status === 308 && rangeEnd(x) >= from + PART) ? ok() : bad(new Error('upload ' + x.status)); };
                x.onerror = function() { bad(new Error('the connection dropped')); };
                x.send(part);
            });
        }).then(function() {
            // The part's gone: kept on the device for the end, dropped from what's waiting here
            L.sent = from + PART; L.fails = 0;
            L.buf = [new Blob(L.buf).slice(PART)]; L.bytes -= PART;
            seg.upUrl = L.url; seg.sent = L.sent; seg.upLive = true;
            return putSet(seg);
        }, function() { if (++L.fails >= 5) L.off = true; })   // a weak connection: the rest goes at the end
        .then(function() { L.busy = null; setTimeout(function() { livePump(seg); }, L.fails ? 5000 * L.fails : 0); });
    }
    // How many bytes the storage has, from a 308's "Range: bytes=0-N" (0 when none)
    function rangeEnd(x) { var m = /bytes=0-(\d+)/.exec(x.getResponseHeader('Range') || ''); return m ? Number(m[1]) + 1 : 0; }
    function putPart(url, file, from, total, s) {
        var to = Math.min(from + PART, total);
        return new Promise(function(ok, bad) {
            var x = new XMLHttpRequest(); x.open('PUT', url);
            x.setRequestHeader('Content-Range', 'bytes ' + from + '-' + (to - 1) + '/' + total);
            x.upload.onprogress = function(e) { if (e.lengthComputable) { s.progress = Math.round((from + e.loaded) / total * 100); live[s.id] = { state: 'uploading', progress: s.progress }; renderSoon(); } };
            // 308: carry on from what the storage really has (its Range), which can be less than what was sent
            x.onload = function() {
                if (x.status >= 200 && x.status < 300) return ok(total);
                if (x.status === 308) { var got = rangeEnd(x); return got > from ? ok(Math.min(got, to)) : bad(new Error('the part didn\u2019t arrive')); }
                bad(new Error('upload failed (' + x.status + ')'));
            };
            x.onerror = function() { bad(new Error('the connection dropped')); };
            x.send(file.slice(from, to));
        });
    }
    function finish(url, total) {
        return new Promise(function(ok, bad) {
            var x = new XMLHttpRequest(); x.open('PUT', url);
            x.setRequestHeader('Content-Range', 'bytes */' + total);
            x.onload = function() { x.status >= 200 && x.status < 300 ? ok() : bad(new Error('upload failed (' + x.status + ')')); };
            x.onerror = function() { bad(new Error('the connection dropped')); };
            x.send();
        });
    }
    function uploadOne(s) {
        if (!s.artist) { s.state = 'failed'; s.error = 'No artist for this recording'; return putSet(s).then(render); }
        s.state = 'uploading'; s.progress = s.progress || 0; live[s.id] = { state: 'uploading', progress: s.progress }; render();
        // Sent while filming: the part going up now finishes first, and the rest carries on from there
        var L = LIVE[s.id];
        if (L) L.off = true;
        return Promise.resolve(L && L.busy).then(function() {
            if (L && L.url) { s.upUrl = L.url; s.sent = L.sent; s.upLive = true; s.upAt = s.upAt || Date.now(); }
            delete LIVE[s.id];
            return chunksOf(s.id);
        }).then(function(chunks) {
            chunks.sort(function(a, b) { return a.at - b.at; });
            if (!chunks.length) return dropSet(s.id);
            var file = new Blob(chunks.map(function(c) { return c.blob; }), { type: (s.mime || 'video/mp4').split(';')[0] });
            var total = file.size;
            // Carried on into the same upload link from the last part that went up (kept on the device), so a
            // closed page or a dropped connection never starts a long set again from 0
            var resume = s.upUrl && (s.upSize === total || (s.upLive && (s.sent || 0) <= total)) && s.upAt && Date.now() - s.upAt < 20 * 3600e3 ? Promise.resolve({ url: s.upUrl, from: s.sent || 0 }) : null;
            var fresh = function() {
                return laFetch('/api/get-upload-url', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ artist: s.artist, date: s.date, camera: s.camera || 'MASTER', at: s.startedAt }) })
                    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(d) { if (!r.ok || !d.url) throw new Error(d.error || 'could not start the upload (' + r.status + ')'); return d; }); })
                    .then(function(d) { s.upUrl = d.url; s.upSize = total; s.upAt = Date.now(); s.sent = 0; return putSet(s).then(function() { return { url: d.url, from: 0 }; }); });
            };
            return (resume || fresh())
                .then(function(d) {
                    var tries = 0, first = !!resume;
                    var go = function(from) {
                        // Everything was sent while filming: the link is told the full size, which ends the upload
                        // (asked again with its full size: only a "complete" answer counts, then the device copy may go)
                        if (from >= total) return finish(d.url, total);
                        return putPart(d.url, file, from, total, s).then(function(to) { first = false; tries = 0; s.sent = to; return putSet(s).then(function() { return go(to); }); }, function(e) {
                            // The saved link no longer takes parts (expired, or already finished): start a new one
                            if (first && resume) { first = false; return fresh().then(function(n) { d = n; return go(0); }); }
                            if (++tries > 5) throw e;
                            return new Promise(function(r) { setTimeout(r, 3000 * tries); }).then(function() { return go(from); });
                        });
                    };
                    return go(d.from || 0);
                })
                .then(function() {
                    delete live[s.id];
                    // Parts this device couldn't keep: what it had is uploaded, and its copy stays here, marked
                    if (s.lossy) { s.state = 'kept'; s.error = 'Uploaded, but part of this recording couldn\u2019t be kept on this device (storage full). Its copy stays here.'; return putSet(s); }
                    if (window.laToast) laToast(s.artist + ': ' + (s.camera || 'camera') + ' uploaded'); return dropSet(s.id);
                });
        }).catch(function(e) { delete live[s.id]; s.state = 'failed'; s.error = e.message || String(e); return putSet(s); }).then(render);
    }

    // ── Following the venue calendar, and sessions ──
    function tick() {
        return laFetch('/api/cameras').then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
            if (!d) return;
            st.cal = d.calendar || null; window._camsForRec = d.cameras || window._camsForRec;
            if (!st.follow || !st.stream || !(st.cal && st.cal.connected)) return render();
            var now = Date.now(), cal = st.cal || {}, cur = cal.current, next = (cal.upcoming || [])[0];
            if (st.seg && st.seg.setEnd && now > st.seg.setEnd) return stopSet();
            var set = cur && !(cur.endedAt && now > cur.endedAt) ? cur : next && now >= next.start ? next : null;
            if (!st.seg && set) startSet(set.artist, set.start, set.endedAt || set.end);
            else if (st.seg && set && st.seg.setStart === set.start) st.seg.setEnd = set.endedAt || set.end;
            render();
        }).catch(function() {});
    }
    // Every 3 s while on: this device tells the camera's card it's there (and filming), picks up Create a
    // session / Stop recording for this slot, and answers screens that want to see the picture
    function here() {
        if (!st.slot || !(st.follow || st.seg) || !st.stream) return;
        laFetch('/api/cameras', { method: 'POST', headers: headers(), body: JSON.stringify({ action: 'deckHere', id: st.slot.id, state: st.seg ? 'recording' : 'ready',
            input: (st.label || 'Camera') + ' \u00b7 ' + quality(), device: deviceName(), artist: st.seg ? st.seg.artist : '', level: 0 }) })
        .then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
            if (d && d.offers) { rtcAnswer(d.offers); setTimeout(here, 1000); }
            var cmd = d && d.cmd; if (!cmd || !(cmd.at > st.lastCmd)) return;
            st.lastCmd = cmd.at;
            if (cmd.op === 'start' && !st.seg && Date.now() - cmd.at < 8 * 3600e3) startSet(cmd.artist, null, null, cmd.date, true);
            if (cmd.op === 'stop' && st.seg && st.seg.fromSession) stopSet();
        }).catch(function() {});
    }
    setInterval(here, 3000);
    setInterval(function() { if (st.follow || st.seg || document.getElementById('cr-body')) tick(); }, 5000);

    // ── The picture live on other screens: a direct connection to each (up to 4) ──
    var peers = {};
    var STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
    function iceDone(pc) {
        return new Promise(function(ok) {
            if (pc.iceGatheringState === 'complete') return ok();
            var t = setTimeout(ok, 2500);
            pc.addEventListener('icegatheringstatechange', function() { if (pc.iceGatheringState === 'complete') { clearTimeout(t); ok(); } });
        });
    }
    function rtcDrop(lid) { var pc = peers[lid]; if (!pc) return; delete peers[lid]; try { pc.close(); } catch (_) {} }
    function rtcAnswer(offers) {
        if (!st.stream || !window.RTCPeerConnection || !st.slot) return;
        Object.keys(offers).forEach(function(lid) {
            if (peers[lid] || Object.keys(peers).length >= 4) return;
            var pc = peers[lid] = new RTCPeerConnection({ iceServers: STUN }), slot = st.slot;
            st.stream.getVideoTracks().forEach(function(t) {
                var snd = pc.addTrack(t, st.stream);
                // A preview, not the recording: at most about 2.5 Mbps each, so filming isn't slowed down
                try { var p = snd.getParameters(); p.encodings = p.encodings && p.encodings.length ? p.encodings : [{}]; p.encodings[0].maxBitrate = 2.5e6; p.encodings[0].scaleResolutionDownBy = (t.getSettings().width || 1920) > 1920 ? 2 : 1; snd.setParameters(p).catch(function() {}); } catch (_) {}
            });
            pc.addEventListener('connectionstatechange', function() {
                var c = pc.connectionState;
                if (c === 'failed' || c === 'closed') rtcDrop(lid);
                if (c === 'disconnected') setTimeout(function() { if (pc.connectionState !== 'connected') rtcDrop(lid); }, 8000);
            });
            setTimeout(function() { if (peers[lid] === pc && pc.connectionState !== 'connected') rtcDrop(lid); }, 30000);
            pc.setRemoteDescription({ type: 'offer', sdp: offers[lid] })
                .then(function() { return pc.createAnswer(); })
                .then(function(a) { return pc.setLocalDescription(a); })
                .then(function() { return iceDone(pc); })
                .then(function() {
                    var h = { 'Content-Type': 'application/json' }; if (slot._venue) h['X-LA-Venue'] = slot._venue;
                    return laFetch('/api/cameras', { method: 'POST', headers: h, body: JSON.stringify({ action: 'deckRtc', op: 'answer', id: slot.id, lid: lid, sdp: pc.localDescription.sdp }) });
                })
                .catch(function() { rtcDrop(lid); });
        });
    }

    function keepAwake(on) {
        if (!('wakeLock' in navigator)) return;
        if (on && !st.wake) navigator.wakeLock.request('screen').then(function(w) { st.wake = w; w.addEventListener('release', function() { st.wake = null; }); }).catch(function() {});
        if (!on && st.wake) { st.wake.release().catch(function() {}); st.wake = null; }
    }
    document.addEventListener('visibilitychange', function() { if (document.visibilityState === 'visible' && (st.seg || st.follow)) keepAwake(true); });
    window.addEventListener('beforeunload', function(e) { if (st.seg) { e.preventDefault(); e.returnValue = ''; } });

    // ── The panel, and the bar while it's on ──
    var css = document.createElement('style');
    css.textContent = '.cr-bar{position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom) + 70px);transform:translateX(-50%);z-index:90;display:flex;align-items:center;gap:12px;padding:10px 12px 10px 16px;border-radius:999px;background:var(--la-surface);border:1px solid var(--la-line);box-shadow:0 10px 30px rgba(0,0,0,.35);font-size:13px;color:var(--la-text);max-width:calc(100vw - 32px)}' +
        '.cr-bar b{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.cr-bar button{height:32px;padding:0 14px;border-radius:999px;border:1px solid var(--la-line);background:transparent;color:var(--la-text);font-size:12px;cursor:pointer}' +
        '.cr-dot{width:9px;height:9px;border-radius:50%;background:#ef4444;flex:none;animation:cr-p 1.2s ease-in-out infinite}.cr-dot.idle{background:var(--la-dim);animation:none}@keyframes cr-p{50%{opacity:.35}}' +
        '.cr-preview{width:100%;aspect-ratio:16/9;border-radius:12px;background:#000;object-fit:cover;margin-top:12px;display:block}' +
        '.cr-list{display:grid;gap:8px;margin-top:14px}.cr-item{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:10px 12px;border-radius:10px;background:var(--la-chip);font-size:12px}' +
        '.cr-note{font-size:12px;line-height:1.55;color:var(--la-dim);margin-top:10px}.cr-err{color:var(--la-bad)}' +
        '.cr-field{display:grid;gap:6px;margin-top:12px;font-size:12px;color:var(--la-dim)}.cr-field select,.cr-field input{height:40px;border-radius:10px;border:1px solid var(--la-line);background:var(--la-input);color:var(--la-text);padding:0 10px;font-size:14px}';
    document.head.appendChild(css);
    var bar = null, lastMsg = '';
    function status(msg, bad) { lastMsg = msg ? (bad ? '<span class="cr-err">' + esc(msg) + '</span>' : esc(msg)) : ''; render(); }
    function fmtLen(ms) { var s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); }
    function fmtSize(b) { return b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB'; }
    var _rs = 0;
    function renderSoon() { if (!_rs) _rs = setTimeout(function() { _rs = 0; render(); }, 700); }
    function render() {
        if (st.seg) {
            if (!bar) { bar = document.createElement('div'); bar.className = 'cr-bar'; document.body.appendChild(bar); bar.addEventListener('click', function(e) { if (e.target.closest('[data-cr-open]')) open(st.slot); if (e.target.closest('[data-cr-stop]')) disarm(); }); }
            bar.innerHTML = '<span class="cr-dot"></span><b>' + esc((st.slot && st.slot.name) || 'Camera') + ' · filming ' + esc(st.seg.artist || '') + ' · ' + fmtLen(Date.now() - st.seg.startedAt) + '</b>';
        } else if (bar) { bar.remove(); bar = null; }
        var body = document.getElementById('cr-body');
        if (!body) return;
        var v = body.querySelector('video.cr-preview'); if (v && st.stream && v.srcObject !== st.stream) { v.srcObject = st.stream; v.play().catch(function() {}); }
        allSets().then(function(sets) {
            var waiting = sets.filter(function(s) { return !st.seg || s.id !== st.seg.id; })
                .map(function(s) { return live[s.id] ? Object.assign({}, s, live[s.id]) : s; });
            var cal = st.cal || {}, cur = cal.current, next = (cal.upcoming || [])[0];
            var when = cur ? 'On now: ' + esc(cur.artist) + ', until ' + clock(cur.endedAt || cur.end) : next ? 'Next: ' + esc(next.artist) + ', ' + new Date(next.start).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' }) + ' ' + clock(next.start) : '';
            var el = body.querySelector('[data-cr-state]');
            if (el) el.innerHTML = st.seg ? 'Filming <b>' + esc(st.seg.artist || 'No artist') + '</b> · ' + fmtLen(Date.now() - st.seg.startedAt) + ' · ' + fmtSize(st.seg.bytes || 0)
                : st.follow ? 'On: filming starts with <b>Create a session</b> (tick this camera)' + (cal.connected ? ' and with every set in the calendar. ' + when : '.')
                : 'Turn it on to film with Create a session' + (cal.connected ? ' and every set in the calendar. ' + when : '.');
            var btns = body.querySelector('[data-cr-btns]');
            if (btns) btns.innerHTML = !st.stream ? '' : st.seg ? '<button type="button" class="cam-btn" data-cr="stop">Stop</button>'
                : '<button type="button" class="cam-btn primary" data-cr="' + (st.follow ? 'unfollow' : 'follow') + '">' + (st.follow ? 'Off' : 'On') + '</button>' +
                  (typeof window.openSession === 'function' ? '<button type="button" class="cam-btn" data-cr="session">Session</button>' : '');
            var list = body.querySelector('[data-cr-list]');
            if (list) list.innerHTML = waiting.length ? waiting.map(function(s) {
                var what = s.state === 'uploading' ? 'Uploading ' + (s.progress || 0) + '%' : s.state === 'kept' ? '<span class="cr-err">' + esc(s.error || '') + '</span>' : s.state === 'failed' ? '<span class="cr-err">Not uploaded: ' + esc(s.error || '') + '</span>' : s.state === 'recording' ? 'Stopped before the end (kept here)' : 'Waiting to upload';
                return '<div class="cr-item"><span><b>' + esc(s.artist || 'No artist') + '</b> · ' + esc(s.date) + ' · ' + fmtSize(s.bytes || 0) + '</span><span>' + what + '</span></div>';
            }).join('') + (waiting.some(function(s) { return s.state !== 'uploading'; }) ? '<button type="button" class="cam-btn" data-cr="upload">Upload</button>' : '') : '';
            var msg = body.querySelector('[data-cr-msg]'); if (msg) msg.innerHTML = lastMsg;
        });
    }
    // ── Linked once, like a camera on a Mac in This Mac: saved on this device, and on whenever Cameras is open ──
    var LINK = 'la_camrec_link';
    function savedLink() { try { return JSON.parse(localStorage.getItem(LINK) || 'null'); } catch (_) { return null; } }
    function saveLink(l) { try { if (l) localStorage.setItem(LINK, JSON.stringify(l)); else localStorage.removeItem(LINK); } catch (_) {} }
    function unlink() {
        saveLink(null); st.follow = false;
        var p = st.seg ? stopSet() : Promise.resolve();
        closeCamera(); keepAwake(false); render(); return p;
    }
    function link(slot, deviceId, label) {
        st.slot = slot; st.follow = true; st.lastCmd = 0;
        saveLink({ slotId: slot.id, venue: slot._venue || '', deviceId: deviceId, label: label, quality: st.quality });
        keepAwake(true); tick(); here();
    }
    function open(slot) {
        st.slot = slot || st.slot;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) { openCamDialog('Camera on this ' + deviceName(), '<p class="cam-dialog-text">This browser can’t use a camera.</p>'); return; }
        var L = savedLink(), linkedHere = L && st.slot && L.slotId === st.slot.id;
        openCamDialog('Camera on this ' + deviceName(), '<div id="cr-body">' +
            '<p class="cam-dialog-text">Choose this ' + deviceName() + '’s camera for <b>' + esc((st.slot && st.slot.name) || 'this camera') + '</b>. It’s saved: whenever Camera Control is open here, it’s live and films every session and calendar set, like the venue’s other cameras.</p>' +
            '<video class="cr-preview" autoplay muted playsinline></video>' +
            '<label class="cr-field"><span>Camera</span><select data-cr-in><option value="">Looking for cameras…</option></select></label>' +
            '<label class="cr-field"><span>Quality</span><select data-cr-q><option value="4k"' + (st.quality === '4k' ? ' selected' : '') + '>4K</option><option value="1080"' + (st.quality === '1080' ? ' selected' : '') + '>1080p (less space on the ' + deviceName() + ')</option></select></label>' +
            '<p class="cr-note" data-cr-size></p>' +
            '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px"><button type="button" class="cam-btn primary" data-cr="save">Save</button>' + (linkedHere ? '<button type="button" class="cam-btn" data-cr="unlink">Unlink</button>' : '') + '</div>' +
            '<p class="cr-note" data-cr-msg></p>' +
            '<div class="cr-list" data-cr-list></div>' +
            '<p class="cr-note">Keep Camera Control open on this ' + deviceName() + ', on charge: it films only while the page is showing (the screen stays on by itself). Each set goes up by itself when it ends.</p></div>');
        var body = document.getElementById('cr-body'), sel = body.querySelector('[data-cr-in]'), qsel = body.querySelector('[data-cr-q]');
        var showSize = function() { var n = body.querySelector('[data-cr-size]'); if (n) n.textContent = st.stream && st.size ? 'Picture: ' + st.size + (st.quality === '4k' && !/^3840/.test(st.size) ? ' (the most this camera gives here)' : '') : ''; };
        var fill = function() {
            return cameras().then(function(list) {
                var back = list.filter(function(d) { return /back|rear|environment/i.test(d.label); });
                var cur = st.deviceId && list.find(function(d) { return d.deviceId === st.deviceId; });
                var pick = cur || back[0] || list[0] || null;
                sel.innerHTML = list.length ? list.map(function(d, i) { return '<option value="' + esc(d.deviceId) + '"' + (d === pick ? ' selected' : '') + '>' + esc(d.label || 'Camera ' + (i + 1)) + '</option>'; }).join('') : '<option value="">No camera found</option>';
                if (!pick) return render();
                return (st.stream && st.deviceId === pick.deviceId ? Promise.resolve() : openCamera(pick.deviceId)).then(function() { showSize(); render(); });
            }).catch(function(e) { status('Could not open the camera: ' + (e && e.message || e) + '. Allow the camera for this site and try again.', true); });
        };
        fill();
        sel.addEventListener('change', function() {
            if (st.seg) { status('It’s filming a set: change the camera after it.', true); sel.value = st.deviceId; return; }
            openCamera(sel.value).then(function() { showSize(); render(); }).catch(function(e) { status('Could not open that camera: ' + (e && e.message || e), true); });
        });
        qsel.addEventListener('change', function() {
            if (st.seg) { status('It’s filming a set: change the quality after it.', true); qsel.value = st.quality; return; }
            st.quality = qsel.value; try { localStorage.setItem('la_camrec_q', st.quality); } catch (_) {}
            openCamera(st.deviceId).then(function() { showSize(); render(); });
        });
        body.addEventListener('click', function(e) {
            var b = e.target.closest('[data-cr]'); if (!b) return;
            if (b.dataset.cr === 'save') {
                if (!st.stream) { status('Choose a camera first.', true); return; }
                link(st.slot, st.deviceId, (sel.options[sel.selectedIndex] || {}).textContent || '');
                if (window.laToast) laToast((st.slot.name || 'Camera') + ': this ' + deviceName() + '’s camera is linked');
                if (typeof closeCamDialog === 'function') closeCamDialog();
                if (typeof loadCameras === 'function') setTimeout(loadCameras, 3500);
            }
            if (b.dataset.cr === 'unlink') { unlink(); if (window.laToast) laToast('Unlinked'); if (typeof closeCamDialog === 'function') closeCamDialog(); if (typeof loadCameras === 'function') setTimeout(loadCameras, 1000); }
            if (b.dataset.cr === 'upload') uploadAll();
        });
        tick(); render();
    }
    // Opened again (a reload, the next day): the saved camera comes back on by itself, once the camera's slot is known
    (function restore() {
        var L = savedLink(); if (!L || !navigator.mediaDevices) return;
        var tries = 0;
        (function wait() {
            var slot = (window._camsForRec || []).find(function(c) { return c.id === L.slotId; });
            if (!slot) { if (++tries < 40) setTimeout(wait, 1000); return; }
            if (slot.kind === 'audio') { saveLink(null); return; }
            st.quality = L.quality || st.quality;
            openCamera(L.deviceId).then(function() { link(slot, L.deviceId, L.label); render(); })
                .catch(function() { if (window.laToast) laToast((slot.name || 'Camera') + ': allow the camera to film here (tap Film here)'); });
        })();
    })();
    setInterval(function() { if (st.seg) render(); }, 1000);
    // Anything left from an earlier visit (the page closed while filming or uploading) goes up when the page opens
    if (window.indexedDB) setTimeout(function() {
        allSets().then(function(sets) {
            var left = sets.filter(function(s) { return s.state !== 'ready' && s.state !== 'failed' && s.state !== 'kept'; });
            return Promise.all(left.map(function(s) { s.state = 'ready'; return putSet(s); }));
        }).then(function() { return uploadAll(); }).catch(function() {});
    }, 5000);
    window.laCamRec = { open: open, busy: function() { return !!((st.stream && (st.follow || st.seg)) || st.uploading); }, stream: function(id) { return st.stream && st.slot && st.slot.id === id ? st.stream : null; },
        linked: function(id) { var L = savedLink(); return !!(L && L.slotId === id); } };
})();
