export interface RetryOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  isRetriable?: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, nextDelayMs: number) => void;
}

export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

/** A failure worth trying again, with the wait the server asked for when it named one. */
export class TransientError extends Error {
  constructor(message: string, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "TransientError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultIsRetriable(err: unknown): boolean {
  return !(err instanceof PermanentError);
}

export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const initialDelay = opts.initialDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  const isRetriable = opts.isRetriable ?? defaultIsRetriable;

  let attempt = 0;
  let lastError: unknown;

  while (attempt < maxAttempts) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      attempt++;
      if (attempt >= maxAttempts || !isRetriable(err)) throw err;
      const baseDelay = Math.min(initialDelay * Math.pow(2, attempt - 1), maxDelay);
      const jitter = baseDelay * 0.25 * (Math.random() * 2 - 1);
      // Never sooner than the server asked, and never longer than the ceiling: the run has a time limit.
      const asked = err instanceof TransientError ? (err.retryAfterSeconds ?? 0) * 1000 : 0;
      const nextDelay = Math.min(Math.max(0, Math.round(baseDelay + jitter), asked), maxDelay);
      if (opts.onRetry) opts.onRetry(err, attempt, nextDelay);
      await sleep(nextDelay);
    }
  }

  throw lastError;
}
