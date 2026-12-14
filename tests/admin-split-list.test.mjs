// The admin's all-clients video list (nav-component.js, la-split-list; api/list-assets.js ?split / ?client):
// asked for a client at a time, at most six at once, and joined in client order into the one list pages expect.
// Everyone else's answer, and the ?only=thumbs list, pass through untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../nav-component.js', import.meta.url), 'utf8');
const code = src.slice(src.indexOf('// ── The admin\'s video list'), src.indexOf('// ── end la-split-list ──'));
const wait = ms => new Promise(r => setTimeout(r, ms));

// A page with the wrapper loaded; `server` answers what the site would
function page(server) {
  const seen = [];
  let open = 0, most = 0;
  const window = {
    async fetch(url, init) {
      seen.push({ url, init }); open++; most = Math.max(most, open);
      try { await wait(5); return server(new URL(url, 'https://local-assets.com')); } finally { open--; }
    },
  };
  vm.runInNewContext(code, { window, location: { href: 'https://local-assets.com/dashboard', origin: 'https://local-assets.com' }, URL, Response, Promise, console });
  return { fetch: (...a) => window.fetch(...a), seen, most: () => most };
}
const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });

test('admin: 40 clients asked one at a time (6 at once), joined in order', async () => {
  const slugs = Array.from({ length: 40 }, (_, i) => 'client-' + i);
  const p = page(u => {
    if (u.searchParams.get('split')) return json({ split: slugs.map(slug => ({ slug, name: slug.toUpperCase() })) }, { 'X-LA-Split': '1' });
    const c = u.searchParams.get('client');
    return json([{ id: c + '-a', _venue: c }, { id: c + '-b', _venue: c }]);
  });
  const res = await p.fetch('/api/list-assets?t=1', { headers: { Authorization: 'Bearer x' } });
  const list = await res.json();
  assert.equal(list.length, 80);
  assert.equal(list[0].id, 'client-0-a');
  assert.equal(list.at(-1).id, 'client-39-b');
  assert.ok(p.most() <= 6, `at most 6 at once, saw ${p.most()}`);
  // Each request carried the page's own sign-in
  assert.ok(p.seen.every(s => s.init?.headers?.Authorization === 'Bearer x'));
});

test('admin: a client whose list fails is left out, the rest still shown', async () => {
  const p = page(u => {
    if (u.searchParams.get('split')) return json({ split: [{ slug: 'a' }, { slug: 'broken' }, { slug: 'b' }] }, { 'X-LA-Split': '1' });
    if (u.searchParams.get('client') === 'broken') return new Response('{}', { status: 502 });
    return json([{ id: u.searchParams.get('client') }]);
  });
  const errs = console.warn; console.warn = () => {};
  try { assert.deepEqual((await (await p.fetch('/api/list-assets')).json()).map(a => a.id), ['a', 'b']); }
  finally { console.warn = errs; }
});

test('a client account: its own list, exactly as the site sent it', async () => {
  const p = page(() => json([{ id: 'mine' }]));
  const res = await p.fetch('/api/list-assets?t=2');
  assert.deepEqual(await res.json(), [{ id: 'mine' }]);
  assert.equal(p.seen.length, 1);
});

test('other requests are not touched', async () => {
  const p = page(() => json([]));
  await p.fetch('/api/list-assets?only=thumbs');
  await p.fetch('/api/cameras');
  assert.deepEqual(p.seen.map(s => s.url), ['/api/list-assets?only=thumbs', '/api/cameras']);
});
