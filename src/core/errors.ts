/** Configuration/auth problems that must fail before any spend happens. */
export class ResolverConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResolverConfigError";
  }
}

export class TransportFailedError extends Error {
  readonly instanceId: string;
  readonly epoch: number;

  constructor(message: string, instanceId: string, epoch: number) {
    super(message);
    this.name = "TransportFailedError";
    this.instanceId = instanceId;
    this.epoch = epoch;
  }
}

export class AbortRunError extends Error {
  readonly instanceId: string;
  readonly epoch: number;

  constructor(message: string, instanceId: string, epoch: number) {
    super(message);
    this.name = "AbortRunError";
    this.instanceId = instanceId;
    this.epoch = epoch;
  }
}

/**
 * The request no longer fits the model's context window (the gateway's 400
 * `context_length_exceeded`, local pre-check or normalized upstream).
 *
 * Not retryable — retrying cannot shrink the conversation — and not a
 * run-level failure either: an agent loop that grew past its window is the
 * epoch's own outcome (ADR-0007 has no token cap; token spend is the measured
 * quantity). The loop concludes the epoch; the runner records the row for a
 * tool-free call that overflowed on its own.
 */
export class ContextOverflowError extends Error {
  readonly instanceId: string;
  readonly epoch: number;

  constructor(message: string, instanceId: string, epoch: number) {
    super(message);
    this.name = "ContextOverflowError";
    this.instanceId = instanceId;
    this.epoch = epoch;
  }
}
