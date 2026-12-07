import { setTimeout as sleep } from 'node:timers/promises';
import { respond } from './agent.ts';
import { processNext, type PollState } from './inbox.ts';
import { isMentaConnected, MentaSignInRequired } from './menta.ts';
import { lockWorker, readData, validateStorageKey, writeData } from './storage.ts';
import { whatsapp, WhatsAppError } from './whatsapp.ts';

const stateFile = 'poller.enc';
const key = process.env.WHATSAPP_AGENT_API_KEY?.trim();
if (!key) throw new Error('Set WHATSAPP_AGENT_API_KEY before starting the poller.');
if (!process.env.AI_GATEWAY_API_KEY?.trim()) {
  throw new Error('Set AI_GATEWAY_API_KEY before starting the poller.');
}
validateStorageKey();
const lock = await lockWorker();
if (!lock) throw new Error('Another poller or Menta setup request is using this data directory.');

const shutdown = new AbortController();
const { signal } = shutdown;
for (const event of ['SIGINT', 'SIGTERM'] as const) {
  process.once(event, () => shutdown.abort());
}

const client = whatsapp(key);
let nextPollAt = 0;
let nextSendAt = 0;
let nextStatusAt = 0;

try {
  if (!await isMentaConnected()) throw new Error('Connect Menta with npm run setup before starting the poller.');
  const state: PollState = await readData<PollState>(stateFile) ?? { inbox: [], history: {} };
  const save = () => writeData(stateFile, state);
  console.log('Listening for WhatsApp messages.');
  let delay = 0;
  while (!signal.aborted) {
    try {
      if (state.inbox.length === 0) {
        await sleep(Math.max(0, nextPollAt - Date.now()), undefined, { signal });
        nextPollAt = Date.now() + 4200;
        const batch = await client.updates(state.offset, signal);
        if (batch) {
          if (state.agent && state.agent !== batch.agent) {
            throw new Error('This data directory belongs to a different WhatsApp agent.');
          }
          state.agent = batch.agent;
          state.offset = batch.offset;
          state.inbox = batch.messages.filter(message => message.type !== 'reaction')
            .map(message => ({ message, phase: 'new' }));
          await save();
        }
      } else {
        await processNext(state, save, async (message, history) => {
          if (!message.text?.body.trim()) {
            return { text: 'This starter handles text messages. Send me a text with what you’d like to order or check.' };
          }
          if (Date.now() >= nextStatusAt) {
            nextStatusAt = Date.now() + 5200;
            await client.read(message, signal).catch(() => {});
          }
          try {
            return await respond([...history, { role: 'user', content: message.text.body }],
              AbortSignal.any([signal, AbortSignal.timeout(180_000)]));
          } catch (error) {
            if (signal.aborted) throw error;
            if (error instanceof MentaSignInRequired) {
              return { text: 'Menta needs you to sign in again. Reconnect it on the setup page, then message me here.' };
            }
            console.warn('Agent request failed', error instanceof Error ? error.name : '');
            return { text: 'I couldn’t finish that request. If you were checking out, ask me to check the status before trying again.' };
          }
        }, async (message, reply) => {
          await sleep(Math.max(0, nextSendAt - Date.now()), undefined, { signal });
          nextSendAt = Date.now() + 5200;
          await client.reply(message, reply, signal);
        });
      }
      delay = 0;
    } catch (error) {
      if (signal.aborted) break;
      if (!(error instanceof WhatsAppError)) {
        if (!(error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'))) throw error;
      } else if ([400, 401, 403, 404].includes(error.status)) {
        throw error;
      }
      delay = Math.min((delay || 2500) * 2, 60_000);
      const retryAfter = error instanceof WhatsAppError ? error.retryAfter ?? 0 : 0;
      console.warn('WhatsApp request failed', error instanceof WhatsAppError ? error.status : 'network error');
      await sleep(Math.min(Math.max(delay, retryAfter), 2_147_483_647), undefined, { signal });
    }
  }
} catch (error) {
  if (!signal.aborted) throw error;
} finally {
  lock.close();
}
