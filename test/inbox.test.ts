import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enqueueBatch, processNext, type InboxItem, type PollState } from '../src/vercel-ai/inbox.ts';
import { whatsapp, WhatsAppError, WhatsAppRequestNotStarted } from '../src/whatsapp.ts';

const message = { id: 'wamid.1', from: 'user:1', type: 'text', text: { body: 'Order a book' } };
const save = async () => {};
const noResponse = async () => assert.fail('Must not rerun the agent');

function withInbox(phase: InboxItem['phase'], reply?: string): PollState {
  return { offset: 10, history: {}, inbox: [{ message, phase, reply }] };
}

test('interrupted checkout receives a recovery reply without another tool call', async () => {
  const state = withInbox('processing');
  const replies: string[] = [];
  await processNext(state, save, noResponse, async (_, text) => { replies.push(text); });
  assert.match(replies[0], /checkout status/);
  assert.equal(state.inbox.length, 0);
});

test('a known rate limit retries the saved reply and keeps the same offset', async () => {
  const state = withInbox('ready', 'Checkout started');
  const rateLimit = new WhatsAppError(429, undefined, '5');
  await assert.rejects(processNext(state, save, noResponse, async () => { throw rateLimit; }), rateLimit);
  assert.equal(state.inbox[0].phase, 'ready');
  await processNext(state, save, noResponse, async (_, text) => assert.equal(text, 'Checkout started'));
  assert.equal(state.offset, 10);
  assert.equal(state.inbox.length, 0);
});

test('an uncertain send is not replayed on restart', async () => {
  const state = withInbox('sending', 'Checkout started');
  await processNext(state, save, noResponse, async () => assert.fail('Must not resend'));
  assert.equal(state.inbox.length, 0);
});

test('a rejected WhatsApp key leaves the reply available after rotation', async () => {
  const state = withInbox('ready', 'Checkout started');
  const unauthorized = new WhatsAppError(401, undefined, null);
  await assert.rejects(processNext(state, save, noResponse, async () => { throw unauthorized; }), unauthorized);
  assert.equal(state.inbox[0].phase, 'ready');
});

test('a 400 invalid-token response leaves the saved reply ready to send', async () => {
  const state = withInbox('ready', 'Checkout started');
  const client = whatsapp('old-key', async () => Response.json({ error: { code: 100 } }, { status: 400 }));
  await assert.rejects(processNext(state, save, noResponse, (item, reply) =>
    client.reply(item, reply, new AbortController().signal)), WhatsAppError);
  assert.equal(state.inbox[0].phase, 'ready');
});

test('shutdown before the WhatsApp fetch leaves the saved reply ready to send', async () => {
  const state = withInbox('ready', 'Checkout started');
  const controller = new AbortController();
  controller.abort();
  const client = whatsapp('fixture', async () => assert.fail('Request must never start'));
  await assert.rejects(processNext(state, save, noResponse, (item, reply) =>
    client.reply(item, reply, controller.signal)), WhatsAppRequestNotStarted);
  assert.equal(state.inbox[0].phase, 'ready');
});

test('the initial backlog advances the cursor and keeps messages sent since startup', () => {
  const state: PollState = { startedAt: 100, offset: 0, history: {}, inbox: [] };
  enqueueBatch(state, { offset: 5, agent: 'agent', messages: [
    { ...message, id: 'old', timestamp: '99' },
    { ...message, id: 'new', timestamp: '100' },
  ] });
  assert.equal(state.offset, 5);
  assert.deepEqual(state.inbox.map(item => item.message.id), ['new']);
});
