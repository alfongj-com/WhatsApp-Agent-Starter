import type { ModelMessage } from 'ai';
import type { InboundMessage } from './whatsapp.ts';
import { WhatsAppError, WhatsAppRequestNotStarted } from './whatsapp.ts';

type Phase = 'new' | 'processing' | 'ready' | 'sending';
export type InboxItem = { message: InboundMessage; phase: Phase; reply?: string };
export type PollState = {
  agent?: string;
  offset?: number;
  startedAt?: number;
  inbox: InboxItem[];
  history: Record<string, ModelMessage[][]>;
};

export function enqueueBatch(state: PollState, batch: { agent: string; offset: number; messages: InboundMessage[] }) {
  if (state.agent && state.agent !== batch.agent) {
    throw new Error('This data directory belongs to a different WhatsApp agent.');
  }
  state.agent = batch.agent;
  state.offset = batch.offset;
  state.inbox = batch.messages.filter(message => message.type !== 'reaction' &&
    (state.startedAt === undefined || Number(message.timestamp) >= state.startedAt))
    .map(message => ({ message, phase: 'new' }));
}
type Reply = { text: string; messages?: ModelMessage[] };

export async function processNext(
  state: PollState,
  save: () => Promise<void>,
  respond: (message: InboundMessage, history: ModelMessage[]) => Promise<Reply>,
  send: (message: InboundMessage, text: string) => Promise<void>,
) {
  const item = state.inbox[0];
  if (!item) return;
  const { message } = item;
  if (item.phase === 'new') {
    item.phase = 'processing';
    await save();
    const history = state.history[message.from] ?? [];
    const result = await respond(message, history.flat());
    const user = message.text?.body;
    if (user && result.messages) {
      const turn: ModelMessage[] = [{ role: 'user', content: user }, ...result.messages];
      state.history[message.from] = [...history, turn].slice(-8);
    }
    item.reply = Array.from(result.text).slice(0, 4096).join('');
    item.phase = 'ready';
    await save();
  }
  if (item.phase === 'processing') {
    // The model may have already made a checkout call before the process stopped.
    item.reply = 'I was interrupted while handling that request. Ask me to check your checkout status before trying again.';
    item.phase = 'ready';
    await save();
  }
  if (item.phase === 'ready' && item.reply) {
    item.phase = 'sending';
    await save();
    try {
      await send(message, item.reply);
    } catch (error) {
      if (error instanceof WhatsAppRequestNotStarted ||
          (error instanceof WhatsAppError && (error.canRetrySend || [401, 403].includes(error.status) ||
            (error.status === 400 && error.apiCode === 100)))) {
        item.phase = 'ready';
        await save();
        throw error;
      }
      // After a timeout, the first send may have succeeded. Avoid duplicate replies.
      console.warn('WhatsApp reply failed or delivery was uncertain', error instanceof WhatsAppError ? error.status : '');
    }
  } else if (item.phase === 'sending') {
    console.warn('Skipping a reply whose delivery could not be confirmed after restart');
  }
  state.inbox.shift();
  await save();
}
