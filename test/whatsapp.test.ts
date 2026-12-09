import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  splitWhatsAppText, whatsapp, WHATSAPP_MAX_TEXT_LENGTH, WhatsAppError, WhatsAppRequestNotStarted,
} from '../src/whatsapp.ts';

test('splitWhatsAppText preserves short, empty, and exact 4096-character messages', () => {
  assert.deepEqual(splitWhatsAppText(''), []);
  assert.deepEqual(splitWhatsAppText('hello'), ['hello']);
  const exact = 'x'.repeat(WHATSAPP_MAX_TEXT_LENGTH);
  assert.deepEqual(splitWhatsAppText(exact), [exact]);
});

test('splitWhatsAppText handles 4096 boundary, whitespace preference, and surrogate pairs', () => {
  const withEmoji = 'a'.repeat(4095) + '🌖' + 'z'.repeat(10);
  const emojiChunks = splitWhatsAppText(withEmoji);
  assert.equal(emojiChunks.join(''), withEmoji);
  assert.equal(emojiChunks[0].length, 4095);
  assert.ok(emojiChunks[1].startsWith('🌖'));

  const withSpace = 'a'.repeat(3900) + ' ' + 'b'.repeat(300);
  const spaceChunks = splitWhatsAppText(withSpace);
  assert.equal(spaceChunks.join(''), withSpace);
  assert.equal(spaceChunks[0], 'a'.repeat(3900) + ' ');
  assert.equal(spaceChunks[1], 'b'.repeat(300));

  const withNewline = 'a'.repeat(3800) + ' ' + 'c'.repeat(100) + '\n' + 'b'.repeat(300);
  const newlineChunks = splitWhatsAppText(withNewline);
  assert.equal(newlineChunks.join(''), withNewline);
  assert.equal(newlineChunks[0], 'a'.repeat(3800) + ' ' + 'c'.repeat(100) + '\n');

  const unbroken = 'a'.repeat(5000);
  const hardChunks = splitWhatsAppText(unbroken);
  assert.equal(hardChunks.join(''), unbroken);
  assert.equal(hardChunks[0].length, WHATSAPP_MAX_TEXT_LENGTH);
  assert.equal(hardChunks[1].length, 5000 - WHATSAPP_MAX_TEXT_LENGTH);
});

test('WhatsAppError parses Retry-After and computes retryability', t => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  t.mock.timers.enable({ apis: ['Date'], now });

  const rateLimited = new WhatsAppError(429, 130429, '12');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.apiCode, 130429);
  assert.equal(rateLimited.retryAfter, 12_000);
  assert.equal(rateLimited.canRetrySend, true);

  const temporaryOutage = new WhatsAppError(503, 131016, new Date(now + 45_000).toUTCString());
  assert.equal(temporaryOutage.retryAfter, 45_000);
  assert.equal(temporaryOutage.canRetrySend, true);

  const pastDate = new WhatsAppError(503, 999999, new Date(now - 10_000).toUTCString());
  assert.equal(pastDate.retryAfter, 0);
  assert.equal(pastDate.canRetrySend, false);

  const invalidRetryAfter = new WhatsAppError(500, undefined, 'not-a-date');
  assert.equal(invalidRetryAfter.retryAfter, undefined);
  assert.equal(invalidRetryAfter.canRetrySend, false);
});

test('whatsapp client parses updates, handles 204, sends replies, and surfaces errors', async () => {
  const requests: { url: string; method: string; auth: string | null; body?: unknown; redirect?: RequestRedirect }[] = [];
  let mode: '204' | '200' | '429' | '502-text' = '204';
  const client = whatsapp('wa-secret', async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      redirect: init?.redirect,
    });
    if (url.includes('/updates')) {
      if (mode === '204') return new Response(null, { status: 204 });
      if (mode === '200') {
        return Response.json({
          next_offset: 7,
          entry: [{
            id: 'agent-1',
            changes: [{
              value: {
                messages: [{
                  id: 'wamid.1', from: 'user:42', type: 'text', timestamp: '1700000000', text: { body: 'Hi' },
                }],
              },
            }],
          }],
        });
      }
      if (mode === '429') {
        return Response.json({ error: { code: 130429 } }, { status: 429, headers: { 'Retry-After': '3' } });
      }
      return new Response('bad gateway', { status: 502 });
    }
    return Response.json({});
  });

  const controller = new AbortController();
  assert.equal(await client.updates(undefined, controller.signal), undefined);
  assert.equal(requests[0].auth, 'Bearer wa-secret');
  assert.equal(requests[0].redirect, 'error');
  assert.ok(!requests[0].url.includes('offset='));

  mode = '200';
  const batch = await client.updates(5, controller.signal, 25);
  assert.deepEqual(batch, {
    offset: 7,
    agent: 'agent-1',
    messages: [{ id: 'wamid.1', from: 'user:42', type: 'text', timestamp: '1700000000', text: { body: 'Hi' } }],
  });
  assert.ok(requests[1].url.includes('offset=5'));
  assert.ok(requests[1].url.includes('limit=25'));

  await client.read(batch!.messages[0], controller.signal);
  assert.deepEqual(requests[2].body, {
    messaging_product: 'whatsapp',
    status: 'read',
    message_id: 'wamid.1',
    typing_indicator: { type: 'text' },
  });

  await client.reply(batch!.messages[0], 'Hello back', controller.signal);
  assert.deepEqual(requests[3].body, {
    messaging_product: 'whatsapp',
    to: 'user:42',
    type: 'text',
    text: { body: 'Hello back' },
    context: { message_id: 'wamid.1' },
  });

  await client.send('user:42', 'Unquoted', controller.signal);
  assert.deepEqual(requests[4].body, {
    messaging_product: 'whatsapp',
    to: 'user:42',
    type: 'text',
    text: { body: 'Unquoted' },
  });

  mode = '429';
  await assert.rejects(
    () => client.updates(7, controller.signal),
    (error: unknown) => error instanceof WhatsAppError && error.status === 429 && error.apiCode === 130429 && error.retryAfter === 3000,
  );

  mode = '502-text';
  await assert.rejects(
    () => client.updates(7, controller.signal),
    (error: unknown) => error instanceof WhatsAppError && error.status === 502 && error.apiCode === undefined,
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => client.updates(7, aborted.signal), WhatsAppRequestNotStarted);
});
