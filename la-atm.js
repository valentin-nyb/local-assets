// a™: our audio interface for the decks (the mixer's booth out in, USB to an iPad, iPhone or Mac).
// Free with the paid Venue and Label plans; more are £55 each. A spinning 3D a™ (CSS only, no library) with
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
        '.atm-scene{position:relative;height:320px;perspective:900px;display:flex;align-items:center;justify-content:center;border:1px solid var(--la-line,var(--atm-line));border-radius:16px;background:radial-gradient(ellipse at 50% 70%,color-mix(in srgb,var(--la-accent,var(--atm-accent)) 10%,transparent),transparent 65%);overflow:hidden}' +
        '.atm-box{--w:250px;--h:60px;--d:168px;position:relative;width:var(--w);height:var(--h);transform-style:preserve-3d;animation:atm-spin 16s linear infinite}' +
        '.atm-scene:hover .atm-box{animation-play-state:paused}' +
        '.atm-gl{position:absolute;inset:0;width:100%;height:100%;cursor:grab;touch-action:pan-y}.atm-gl:active{cursor:grabbing}.atm-scene.gl .atm-box,.atm-scene.gl .atm-shadow{display:none}' +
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
        '.atm-t{font:800 26px/1.1 "Helvetica Neue",Helvetica,Arial,sans-serif;text-transform:none;margin:8px 0 8px}' +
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
        return 'mailto:info@local-assets.com?subject=' + encodeURIComponent('a™ audio interface order: ' + q + ' × (£' + q * PRICE + ')') +
            '&body=' + encodeURIComponent('Hi, I’d like to order ' + q + ' a™ audio interface' + (q > 1 ? 's' : '') + ' at £' + PRICE + ' each (£' + q * PRICE + ').\n\nAccount:\nDelivery address:\n');
    }
    function html() {
        var dl = FACTS.map(function(f) { return '<dt>' + f[0] + '</dt><dd>' + f[1] + '</dd>'; }).join('');
        return '<div class="atm">' +
            '<div class="atm-scene" aria-label="The a™ audio interface, turning">' +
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
                '<p class="atm-k">Made by local / assets™</p>' +
                '<h3 class="atm-t">a™ audio interface</h3>' +
                '<p class="atm-p">The mixer’s sound, straight into local / assets™. Plug the booth out into the a™ and the a™ into an iPad, iPhone or Mac: every set’s decks are recorded as its HQ audio, and its clips and long form get the real mix.</p>' +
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
    // The real a™ audio interface in WebGL (three.js from the CDN): the two-part orange case with rounded edges, the
    // a™ logo and local-assets.com pressed into the plate, four feet, two screws, the four RCA sockets (white, red) on
    // the long side and the cable's ribbed sleeve at one end. It turns by itself and can be dragged. If WebGL or the
    // library can't load, the CSS box above stays.
    var THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
    function plateCanvas(logo, bump) {
        // The plate seen from above: x = the long side (canvas right = the end away from the cable), canvas top = the side away from the sockets
        var W = 1400, H = 980, c = document.createElement('canvas'); c.width = W; c.height = H;
        var g = c.getContext('2d'), mark = bump ? '#000' : 'rgba(150,38,0,.6)';
        g.fillStyle = bump ? '#fff' : 'rgba(0,0,0,0)'; g.fillRect(0, 0, W, H);
        // Feet: recessed circles with the print's rings
        [[150, 150], [W - 150, 150], [150, H - 150], [W - 150, H - 150]].forEach(function(p) {
            for (var r = 82; r > 0; r -= 7) { g.beginPath(); g.arc(p[0], p[1], r, 0, 7); g.fillStyle = bump ? (r % 14 ? '#333' : '#555') : (r % 14 ? 'rgba(160,40,0,.45)' : 'rgba(160,40,0,.32)'); g.fill(); }
        });
        // local-assets.com along the side away from the sockets
        g.save(); g.translate(W / 2 + 20, 250); g.rotate(Math.PI); g.fillStyle = mark; g.font = '500 84px "Helvetica Neue", Helvetica, Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('local-assets.com', 0, 0); g.restore();
        // The a™ logo, upright toward the far end
        if (logo) {
            var lw = 300, lh = lw * logo.height / logo.width, o = document.createElement('canvas'); o.width = lw; o.height = lh;
            var og = o.getContext('2d'); og.drawImage(logo, 0, 0, lw, lh); og.globalCompositeOperation = 'source-in'; og.fillStyle = mark; og.fillRect(0, 0, lw, lh);
            g.save(); g.translate(W / 2 + 40, H / 2 + 120); g.rotate(Math.PI / 2); g.drawImage(o, -lw / 2, -lh / 2); g.restore();
            g.save(); g.translate(W / 2 + 230, H / 2 + 330); g.rotate(Math.PI / 2); g.fillStyle = mark; g.font = '700 48px Helvetica, Arial, sans-serif'; g.fillText('™', 0, 0); g.restore();
        }
        return c;
    }
    function upgrade(scene) {
        if (!scene || scene.dataset.gl) return; scene.dataset.gl = '1';
        try { var t = document.createElement('canvas'); if (!(t.getContext('webgl2') || t.getContext('webgl'))) return; } catch (e) { return; }
        var logo = new Image(); logo.src = '/logos/a-white-large.png';
        var logoReady = new Promise(function(ok) { logo.onload = function() { ok(logo); }; logo.onerror = function() { ok(null); }; });
        Promise.all([import(THREE_URL), logoReady]).then(function(r) { build(scene, r[0], r[1]); }).catch(function() {});
    }
    function build(scene, THREE, logo) {
        var L = 100, D = 70, Hh = 13, GAP = 0.7, R = 4;   // mm: length, depth, each half's height, the seam, corner radius
        var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.9;
        renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
        var cv = renderer.domElement; cv.className = 'atm-gl';
        var world = new THREE.Scene();
        // Soft studio light for the reflections: a dim room with bright panels, baked once
        var pm = new THREE.PMREMGenerator(renderer), room = new THREE.Scene();
        room.add(new THREE.Mesh(new THREE.BoxGeometry(60, 60, 60), new THREE.MeshBasicMaterial({ color: 0x1c1c1c, side: THREE.BackSide })));
        [[0, 28, 0, 40, 40, 2.2], [-28, 8, 10, 30, 20, 2.4], [28, 12, -10, 30, 20, 1.6], [0, 10, 28, 30, 16, 1.4]].forEach(function(p) {
            var m = new THREE.Mesh(new THREE.PlaneGeometry(p[3], p[4]), new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 1, 1).multiplyScalar(p[5]), side: THREE.DoubleSide }));
            m.position.set(p[0], p[1], p[2]); m.lookAt(0, 0, 0); room.add(m);
        });
        world.environment = pm.fromScene(room, 0.03).texture;
        var cam = new THREE.PerspectiveCamera(26, 1, 1, 2000); cam.position.set(140, 128, 186); cam.lookAt(0, 8, 0);
        var sun = new THREE.DirectionalLight(0xffffff, 1.1); sun.position.set(-40, 150, 110); sun.castShadow = true;
        sun.shadow.mapSize.set(1024, 1024); Object.assign(sun.shadow.camera, { left: -90, right: 90, top: 90, bottom: -90, near: 10, far: 400 }); sun.shadow.radius = 6;
        world.add(sun, new THREE.AmbientLight(0xffffff, 0.15));
        var ground = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), new THREE.ShadowMaterial({ opacity: 0.45 }));
        ground.rotation.x = -Math.PI / 2; ground.position.y = -0.01; ground.receiveShadow = true; world.add(ground);
        var dev = new THREE.Group(); world.add(dev);
        // The case: two rounded halves (PLA, satin orange) with a dark seam between
        var pla = new THREE.MeshStandardMaterial({ color: 0xff5a0c, roughness: 0.62, metalness: 0 });
        function half(y) {
            var s = new THREE.Shape(), w = L / 2 - 1, d = D / 2 - 1, r = R;
            s.moveTo(-w + r, -d); s.lineTo(w - r, -d); s.quadraticCurveTo(w, -d, w, -d + r); s.lineTo(w, d - r); s.quadraticCurveTo(w, d, w - r, d);
            s.lineTo(-w + r, d); s.quadraticCurveTo(-w, d, -w, d - r); s.lineTo(-w, -d + r); s.quadraticCurveTo(-w, -d, -w + r, -d);
            var g = new THREE.ExtrudeGeometry(s, { depth: Hh - 2, bevelEnabled: true, bevelThickness: 1, bevelSize: 1, bevelSegments: 5, curveSegments: 16 });
            g.rotateX(-Math.PI / 2); g.translate(0, y + 1, 0);
            var m = new THREE.Mesh(g, pla); m.castShadow = true; m.receiveShadow = true; dev.add(m);
        }
        half(0); half(Hh + GAP);
        var seam = new THREE.Mesh(new THREE.BoxGeometry(L - 3, GAP + 0.2, D - 3), new THREE.MeshStandardMaterial({ color: 0x2a0c00, roughness: 0.9 }));
        seam.position.y = Hh + GAP / 2; dev.add(seam);
        var top = 2 * Hh + GAP;
        // The plate's markings: colour and a bump map from the same drawing, so they look pressed in
        var map = new THREE.CanvasTexture(plateCanvas(logo, false)); map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 8;
        var bmp = new THREE.CanvasTexture(plateCanvas(logo, true));
        var plate = new THREE.Mesh(new THREE.PlaneGeometry(L - 6, D - 6), new THREE.MeshStandardMaterial({ map: map, bumpMap: bmp, bumpScale: 0.6, transparent: true, roughness: 0.7, polygonOffset: true, polygonOffsetFactor: -2 }));
        plate.rotation.x = -Math.PI / 2; plate.position.y = top + 0.02; plate.receiveShadow = true; dev.add(plate);
        // Two black screws on the middle line, near each end
        var screwM = new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.35, metalness: 0.8 });
        [-1, 1].forEach(function(k) {
            var sc = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, 0.8, 24), screwM); sc.position.set(k * (L / 2 - 9), top + 0.2, 0); dev.add(sc);
            var slot = new THREE.Mesh(new THREE.BoxGeometry(3, 0.3, 0.6), new THREE.MeshStandardMaterial({ color: 0x000000 })); slot.position.set(k * (L / 2 - 9), top + 0.65, 0); dev.add(slot);
        });
        // Four RCA sockets on the long side, at the seam: gold barrel, coloured insulator, the hole
        var gold = new THREE.MeshStandardMaterial({ color: 0xe8c063, roughness: 0.22, metalness: 1 });
        [['w', -4], ['r', 10], ['w', 24], ['r', 38]].forEach(function(j) {
            var grp = new THREE.Group(); grp.position.set(j[1], Hh + GAP / 2, D / 2); dev.add(grp);
            var barrel = new THREE.Mesh(new THREE.CylinderGeometry(4.1, 4.1, 9, 40, 1, true), gold); barrel.rotation.x = Math.PI / 2; barrel.position.z = 4.5; barrel.castShadow = true; grp.add(barrel);
            var collar = new THREE.Mesh(new THREE.CylinderGeometry(5, 5, 2.2, 40), gold); collar.rotation.x = Math.PI / 2; collar.position.z = 1.1; grp.add(collar);
            var ins = new THREE.Mesh(new THREE.CylinderGeometry(3.5, 3.5, 1, 40), new THREE.MeshStandardMaterial({ color: j[0] === 'r' ? 0xd81e1e : 0xf2f2f2, roughness: 0.45 }));
            ins.rotation.x = Math.PI / 2; ins.position.z = 8.6; grp.add(ins);
            var hole = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.4, 1.2, 24), new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 1 }));
            hole.rotation.x = Math.PI / 2; hole.position.z = 8.75; grp.add(hole);
        });
        // The cable out of the near end: a ribbed black sleeve, then the cable
        var rubber = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.7 });
        var cab = new THREE.Group(); cab.position.set(-L / 2, Hh + GAP / 2, 0); dev.add(cab);
        for (var i = 0; i < 9; i++) { var rib = new THREE.Mesh(new THREE.TorusGeometry(3.2 - i * 0.12, 0.9, 12, 32), rubber); rib.rotation.y = Math.PI / 2; rib.position.x = -2 - i * 2.2; rib.castShadow = true; cab.add(rib); }
        var core = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 3, 22, 24), rubber); core.rotation.z = Math.PI / 2; core.position.x = -11; cab.add(core);
        var curve = new THREE.CatmullRomCurve3([new THREE.Vector3(-22, 0, 0), new THREE.Vector3(-40, -3, 4), new THREE.Vector3(-58, -Hh - GAP / 2 + 1.6, 16), new THREE.Vector3(-90, -Hh - GAP / 2 + 1.6, 40)]);
        var wire = new THREE.Mesh(new THREE.TubeGeometry(curve, 64, 1.6, 16), rubber); wire.castShadow = true; cab.add(wire);
        // Centre it, then size, turn and draw
        dev.position.set(0, 0, 0);
        scene.appendChild(cv); scene.classList.add('gl');
        var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
        var angle = -0.7, vel = 0, dragging = false, lastX = 0, visible = true, last = performance.now();
        function size() { var w = scene.clientWidth, h = scene.clientHeight; if (!w || !h) return; renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); }
        size(); if (window.ResizeObserver) new ResizeObserver(size).observe(scene);
        if (window.IntersectionObserver) new IntersectionObserver(function(e) { visible = e[0].isIntersecting; if (visible) { last = performance.now(); requestAnimationFrame(frame); } }).observe(scene);
        cv.addEventListener('pointerdown', function(e) { dragging = true; lastX = e.clientX; cv.setPointerCapture(e.pointerId); });
        cv.addEventListener('pointermove', function(e) { if (!dragging) return; var dx = e.clientX - lastX; lastX = e.clientX; angle += dx * 0.01; vel = dx * 0.01; });
        cv.addEventListener('pointerup', function() { dragging = false; });
        cv.addEventListener('pointercancel', function() { dragging = false; });
        function frame(now) {
            if (!visible || !cv.isConnected) return;
            var dt = Math.min(0.05, (now - last) / 1000); last = now;
            if (!dragging) { vel *= 0.94; angle += vel + (reduce ? 0 : dt * 0.35); }
            dev.rotation.y = angle; renderer.render(world, cam);
            requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
    }
    function mount(el) { if (!el) return; style(); el.innerHTML = html(); wire(el); upgrade(el.querySelector('.atm-scene')); }
    function open() {
        style();
        var w = document.getElementById('la-atm-wrap');
        if (!w) {
            w = document.createElement('div'); w.id = 'la-atm-wrap'; w.className = 'atm-wrap';
            w.innerHTML = '<div class="atm-panel" role="dialog" aria-modal="true" aria-label="a™ audio interface"><button type="button" class="atm-x" aria-label="Close">×</button><div class="atm-body"></div></div>';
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
