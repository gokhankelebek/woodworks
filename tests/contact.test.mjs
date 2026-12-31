import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import handler from '../api/contact.js';

test('HTML submissions redirect only after successful delivery; failures stay on contact', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 'test-only';
  const response = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; }, redirect(code, url) { this.code = code; this.url = url; } });
  try {
    let sends = 0;
    globalThis.fetch = async () => { sends++; return { ok: true }; };
    const success = response();
    await handler({ method: 'POST', headers: {}, body: { name: 'Test', phone: '555-0100' } }, success);
    assert.equal(success.code, 303);
    assert.equal(success.url, '/thank-you/');
    assert.equal(sends, 1);
    const invalid = response();
    await handler({ method: 'POST', headers: {}, body: {} }, invalid);
    assert.equal(invalid.url, '/contact/?error=1');
    assert.equal(sends, 1);
    delete process.env.RESEND_API_KEY;
    const failure = response();
    await handler({ method: 'POST', headers: {}, body: { name: 'Test', phone: '555-0100' } }, failure);
    assert.equal(failure.url, '/contact/?error=1');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
  }
});

test('client records a lead only when the server confirms success', async () => {
  const source = readFileSync(new URL('../src/components/ContactForm.astro', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1].replace(/import .*?;/, '');
  for (const [ok, body, expected] of [[true, { ok: true }, 1], [true, { ok: true, counted: false }, 0], [false, { ok: false }, 0], [true, { ok: false }, 0]]) {
    let submit;
    let leads = 0;
    let sent;
    const status = { hidden: true };
    const success = { hidden: true, scrollIntoView() {} };
    const button = { disabled: false };
    const form = { action: '/api/contact', reportValidity: () => true, querySelector: (s) => s === '.form-status' ? status : button, addEventListener: (_, cb) => { submit = cb; } };
    vm.runInNewContext(ts.transpile(source), {
      document: { querySelector: (s) => s === '.contact-form' ? form : success },
      location: { search: '' }, URLSearchParams,
      FormData: class { *[Symbol.iterator]() { yield ['name', 'Test']; yield ['phone', '555-0100']; } },
      performance: { now: () => 41234.5 },
      fetch: async (_, init) => { sent = JSON.parse(init.body); return { ok, json: async () => body }; },
      completeInquiry: () => { leads++; },
    });
    await submit({ preventDefault() {} });
    assert.equal(leads, expected);
    assert.equal(sent.elapsed_ms, 41235);
    assert.equal(success.hidden, body.counted !== false);
    if (body.ok === false) { assert.equal(status.hidden, false); assert.equal(button.disabled, false); }
  }
});

test('lead navigation works with blocked GTM and runs only once', async () => {
  const { completeInquiry } = await import('../src/lib/analytics.ts');
  const originalWindow = globalThis.window;
  try {
    const destinations = [];
    let timeout;
    globalThis.window = { dataLayer: [], setTimeout: (cb) => { timeout = cb; }, location: { assign: (url) => destinations.push(url) } };
    completeInquiry();
    const event = window.dataLayer[0];
    assert.equal(event.event, 'generate_lead');
    assert.deepEqual(Object.keys(event).sort(), ['event', 'eventCallback', 'eventTimeout', 'form_id']);
    timeout();
    event.eventCallback();
    assert.deepEqual(destinations, ['/thank-you/']);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test('events also go to our own GA4 property, without GTM callback fields', async () => {
  const { trackEvent, completeInquiry } = await import('../src/lib/analytics.ts');
  const originalWindow = globalThis.window;
  try {
    const sent = [];
    globalThis.window = { dataLayer: [], setTimeout: () => {}, location: { assign() {} }, gtag: (...args) => sent.push(args) };
    trackEvent({ event: 'phone_click', page_path: '/', link_placement: 'header' });
    completeInquiry();
    assert.deepEqual(sent, [
      ['event', 'phone_click', { page_path: '/', link_placement: 'header', send_to: 'own' }],
      ['event', 'generate_lead', { form_id: 'project_inquiry', send_to: 'own' }],
    ]);
    assert.equal(window.dataLayer[0].event, 'phone_click');
    assert.equal(typeof window.dataLayer[1].eventCallback, 'function');
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test('trapped and suspicious inquiries are not counted, and only trapped ones are not delivered', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 'test-only';
  const real = { name: 'Test', phone: '(702) 555-0100', email: 'test@example.com', message: 'Like https://example.com/kitchen', elapsed_ms: 45000 };
  const send = async (body) => {
    const emails = [];
    globalThis.fetch = async (_, init) => { emails.push(JSON.parse(init.body)); return { ok: true }; };
    const res = { status(code) { this.code = code; return this; }, json(b) { this.body = b; } };
    await handler({ method: 'POST', headers: { accept: 'application/json' }, body }, res);
    assert.equal(res.code, 200);
    return { body: res.body, emails };
  };
  try {
    const good = await send(real);
    assert.deepEqual(good.body, { ok: true });
    assert.equal(good.emails.length, 2);
    assert.match(good.emails[0].subject, /^New project inquiry/);

    const { elapsed_ms, ...olderPage } = real;
    assert.deepEqual((await send(olderPage)).body, { ok: true });

    const trapped = await send({ ...real, company: 'Acme' });
    assert.deepEqual(trapped.body, { ok: true, counted: false });
    assert.equal(trapped.emails.length, 0);

    for (const change of [{ elapsed_ms: 900 }, { name: 'Win https://example.com' }, { phone: '123' }, { message: '<a href="https://example.com">x</a>' }]) {
      const flagged = await send({ ...real, ...change });
      assert.deepEqual(flagged.body, { ok: true, counted: false });
      assert.equal(flagged.emails.length, 1, 'delivered to us, no auto-reply');
      assert.match(flagged.emails[0].subject, /^\[Possible spam\] /);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
  }
});
