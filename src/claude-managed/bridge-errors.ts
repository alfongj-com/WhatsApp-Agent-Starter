import { WhatsAppError } from '../whatsapp.ts';
import { anthropicStatus } from './managed.ts';

export class CycleEnded extends Error {}
export class StorageFailure extends Error {}

export function backoff(failures: number) {
  return Math.min(5000 * 2 ** Math.min(failures - 1, 4), 60_000);
}

export function serviceError(operation: string, error: unknown) {
  const status = error instanceof WhatsAppError ? error.status : anthropicStatus(error);
  return operation + ': ' + (status ? 'HTTP ' + status : 'request failed');
}

export function budgetEnded(error: unknown) {
  // Anthropic wraps a fetch rejection in APIConnectionError.
  return error instanceof CycleEnded || (error instanceof Error && error.cause instanceof CycleEnded);
}

export function isRetryableSendError(error: unknown): error is WhatsAppError {
  return error instanceof WhatsAppError && (
    error.canRetrySend || error.status === 401 || (error.status === 400 && error.apiCode === 100)
  );
}

export function pollRetryDelay(error: unknown, failures: number) {
  const retryAfter = error instanceof WhatsAppError
    ? Math.max(error.retryAfter ?? 0, error.status === 409 ? 30_000 : 0)
    : 42_000;
  return Math.max(backoff(failures), retryAfter);
}
