// Dot grid that lights up around the pointer, as on the home, sign-in and download pages.
// Drawn only when something changes (the pointer moves, a resize), never in a loop, so the page stays quick.
(function () {
    var canvas = document.querySelector('.dot-grid-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d'), dots = [], mouse = { x: -1000, y: -1000 }, queued = false, glowing = false;
    var SPACING = 45, DOT_SIZE = 1.1, GLOW_RADIUS = 120, ACTIVE = '57, 255, 20', IDLE = '#161616';
    function init() {
        canvas.width = window.innerWidth; canvas.height = window.innerHeight; dots = [];
        for (var x = SPACING / 2; x < canvas.width; x += SPACING)
            for (var y = SPACING / 2; y < canvas.height; y += SPACING) dots.push({ x: x, y: y });
    }
    function draw() {
        queued = false;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        // Every dot in one path, then the ones near the pointer on top
        var near = [];
        ctx.fillStyle = IDLE;
        ctx.beginPath();
        for (var i = 0; i < dots.length; i++) {
            var d = dots[i], dx = mouse.x - d.x, dy = mouse.y - d.y, d2 = dx * dx + dy * dy;
            if (d2 < GLOW_RADIUS * GLOW_RADIUS) { near.push([d, Math.sqrt(d2)]); continue; }
            ctx.moveTo(d.x + DOT_SIZE, d.y); ctx.arc(d.x, d.y, DOT_SIZE, 0, Math.PI * 2);
        }
        ctx.fill();
        for (var j = 0; j < near.length; j++) {
            ctx.fillStyle = 'rgba(' + ACTIVE + ',' + (1 - near[j][1] / GLOW_RADIUS) + ')';
            ctx.beginPath(); ctx.arc(near[j][0].x, near[j][0].y, DOT_SIZE + 0.5, 0, Math.PI * 2); ctx.fill();
        }
        glowing = near.length > 0;
    }
    function redraw() { if (!queued) { queued = true; requestAnimationFrame(draw); } }
    function at(x, y) { mouse.x = x; mouse.y = y; redraw(); }
    window.addEventListener('mousemove', function (e) { at(e.clientX, e.clientY); }, { passive: true });
    window.addEventListener('touchmove', function (e) { at(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
    window.addEventListener('touchend', function () { at(-1000, -1000); });
    document.addEventListener('mouseleave', function () { if (glowing) at(-1000, -1000); });
    window.addEventListener('resize', function () { init(); redraw(); });
    init(); redraw();
})();
