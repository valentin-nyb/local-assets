// Pricing: margin, plan allowances, 4K streaming and account discounts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceUsage, DEFAULT_RATES } from '../api/_billing.js';

const usage = (o = {}) => ({ storedMinutes: 0, deliveredMinutes: 0, delivered4KMinutes: 0, newMinutes: 0, liveMinutes: 0, fileBytes: 0, ...o });
const line = (p, key) => p.lines.find(l => l.key === key);

test('usage is priced at cost plus the margin', () => {
  const p = priceUsage(usage({ storedMinutes: 1000 }), DEFAULT_RATES, null);
  assert.equal(line(p, 'videoStorage').amount, 1000 * DEFAULT_RATES.videoStorage * (1 + DEFAULT_RATES.margin));
});

test('a plan\'s included minutes are not charged', () => {
  const plan = { price: 249, included: { storedMinutes: 10000, deliveredMinutes: 25000, fileGB: 1000 } };
  const p = priceUsage(usage({ storedMinutes: 9000, deliveredMinutes: 20000 }), DEFAULT_RATES, plan);
  assert.equal(p.usageTotal, 0);
  assert.equal(p.total, 249);
});

test('a discount comes off usage, never off the plan', () => {
  const plan = { price: 249, included: { storedMinutes: 0, deliveredMinutes: 0, fileGB: 0 } };
  const full = priceUsage(usage({ storedMinutes: 20000 }), DEFAULT_RATES, plan);
  const off = priceUsage(usage({ storedMinutes: 20000 }), DEFAULT_RATES, plan, 25);
  assert.equal(off.usageTotal, Math.round(full.usageTotal * 0.75 * 100) / 100);
  assert.equal(off.planAmount, 249);
  assert.equal(off.discount, 25);
  assert.equal(priceUsage(usage({ storedMinutes: 20000 }), DEFAULT_RATES, plan, 150).usageTotal, 0, 'capped at 100%');
  assert.equal(priceUsage(usage({ storedMinutes: 20000 }), DEFAULT_RATES, plan, -5).usageTotal, full.usageTotal, 'never below 0%');
});

test('4K streaming is its own line at its own rate, sharing the plan allowance', () => {
  const plan = { price: 249, included: { deliveredMinutes: 25000 } };
  const p = priceUsage(usage({ deliveredMinutes: 30000, delivered4KMinutes: 10000 }), DEFAULT_RATES, plan);
  const hd = line(p, 'videoDelivery'), k4 = line(p, 'videoDelivery4K');
  assert.equal(hd.quantity, 20000);
  assert.equal(k4.quantity, 10000);
  assert.ok(Math.abs(hd.billable + k4.billable - 5000) < 0.02, 'only the 5,000 minutes above the plan are billed');
  assert.equal(k4.rate, DEFAULT_RATES.videoDelivery4K);
});

test('no 4K line when nothing was watched in 4K', () => {
  const p = priceUsage(usage({ deliveredMinutes: 100 }), DEFAULT_RATES, null);
  assert.equal(line(p, 'videoDelivery4K'), undefined);
});

// Multi-camera edits: Live-Set and Enterprise only (and local / assets' own account)
test('only Live-Set, Enterprise and the admin account get the multi-camera edit', async () => {
  const { canMulticam } = await import('../api/_billing.js');
  const custom = [{ id: 'ent-club', name: 'Enterprise · Club', price: 12000, features: ['3 rooms'] }];
  const fake = (plan, plans = null, set = null) => ({
    get: async k => k === 'billing_plans' && plans ? JSON.stringify(plans) : null,
    hGet: async (k, f) => k === 'multicam_auto' ? set : null,
    hGetAll: async () => plan ? { venue: JSON.stringify({ plan }) } : {},
  });
  assert.equal(await canMulticam(fake('liveset-creative'), 'club'), true);
  assert.equal(await canMulticam(fake('liveset-distribution'), 'club'), false);
  assert.equal(await canMulticam(fake('starter-distribution'), 'club'), false);
  assert.equal(await canMulticam(fake('dj-trial'), 'club'), false);
  assert.equal(await canMulticam(fake(null), 'club'), false);
  assert.equal(await canMulticam(fake('ent-club', custom), 'club'), true);
  assert.equal(await canMulticam(fake(null), 'local-assets-admin'), true);
  // Admin → Accounts → Auto edit, whatever the plan
  assert.equal(await canMulticam(fake('starter-distribution', null, 'on'), 'club'), true);
  assert.equal(await canMulticam(fake('liveset-creative', null, 'off'), 'club'), false);
});

// The Artist plan: one camera, 12 recorded hours a month; camera recording above that goes on the invoice
import { planForType, TYPE_PLAN } from '../api/_billing.js';
test('the Artist plan includes 12 recorded hours from one camera, and bills camera recording above it', () => {
  const plan = planForType({ id: 'starter-distribution', name: 'Starter', price: 2750, included: {} }, 'artist');
  assert.equal(plan.cameraSlots, 1);
  assert.equal(plan.included.recordedMinutes, 720);
  const line = u => priceUsage(usage(u), DEFAULT_RATES, plan).lines.find(l => l.key === 'liveRecording');
  assert.equal(line({ liveMinutes: 600, liveVideoMinutes: 600 }).billable, 0);
  assert.equal(line({ liveMinutes: 900, liveVideoMinutes: 900 }).billable, 180);
  // Decks audio never counts towards the hours
  assert.equal(line({ liveMinutes: 1400, liveVideoMinutes: 700 }).billable, 0);
  // Labels and venues: camera recording stays included, any number of cameras
  const label = planForType({ id: 'starter-distribution', name: 'Starter', price: 2750, included: {} }, 'label');
  assert.equal(label.cameraSlots, 0);
  assert.equal(priceUsage(usage({ liveMinutes: 5000 }), DEFAULT_RATES, label).lines.find(l => l.key === 'liveRecording').billable, 0);
  assert.ok(TYPE_PLAN['starter-distribution'].artist.recordedMinutes);
});

// Mux storage cost by quality and resolution (mux.com/docs/pricing/overview): decks audio costs a tenth of 720p
import { muxCost } from '../api/_billing.js';
test('Mux storage is costed by resolution', () => {
  const stored = u => muxCost([u]).lines.find(l => l.label === 'Minutes stored').cost;
  assert.equal(stored({ storedMinutes: 1000, muxStore: { 'plus:1080p': 1000 } }), 3);
  assert.equal(stored({ storedMinutes: 1000, muxStore: { 'plus:audio-only': 1000 } }), 0.24);
  assert.equal(stored({ storedMinutes: 1000 }), 3);   // older usage: all at 1080p
});
