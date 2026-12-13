import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEvent } from '../functions/_lib/events/validation.js';
import { NOW, DAY } from './helpers.js';

const base = { slug: 'run-rave', title: 'Run Rave', starts_at: NOW + 7 * DAY, ticket_types: [{ name: 'Standard', price_rupees: 300 }], status: 'draft' };
const smallDataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(2000);

test('accepts an uploaded image as a data: URL', () => {
  const r = validateEvent({ ...base, image_url: smallDataUrl }, {});
  assert.equal(r.ok, true);
  assert.equal(r.value.image_url, smallDataUrl);
});

test('still accepts https links and /paths', () => {
  assert.equal(validateEvent({ ...base, image_url: 'https://cdn.example.com/a.jpg' }, {}).ok, true);
  assert.equal(validateEvent({ ...base, image_url: '/images/events/run.jpg' }, {}).ok, true);
});

test('rejects a data URL that is too large', () => {
  const huge = 'data:image/jpeg;base64,' + 'A'.repeat(1_500_000);
  const r = validateEvent({ ...base, image_url: huge }, {});
  assert.equal(r.ok, false);
  assert.ok(r.errors.image_url);
});

test('rejects a non-url string and an over-long link', () => {
  assert.equal(validateEvent({ ...base, image_url: 'just some text' }, {}).ok, false);
  assert.equal(validateEvent({ ...base, image_url: 'https://e.com/' + 'a'.repeat(600) }, {}).ok, false);
});

test('an empty image is allowed (no banner)', () => {
  const r = validateEvent({ ...base, image_url: '' }, {});
  assert.equal(r.ok, true);
  assert.equal(r.value.image_url, null);
});
