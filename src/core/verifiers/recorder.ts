import { attemptScopeKey } from "../attempts";
import { ArtifactError, type RunArtifactStore } from "../artifacts";
import type { ArtifactAttemptRow, AttemptVerification, OutcomeRow } from "../types";

/**
 * The verdict→artifact join (ADR-0002 amendment): attempt rows append at
 * record time with a ledger-assigned `attempt` number; verification runs after
 * the outcome, holding only an OutcomeRow (no attempt number). The recorder
 * tracks the last recorded attempt per (instanceId, epoch) scope — the
 * concluded attempt (single-shot retries fold forward; the agentic loop is one
 * row per epoch) — and writes the verdict through
 * `RunArtifactStore.appendVerification`, which appends to the append-only
 * `verifications.jsonl` and joins onto the in-memory row.
 */
export class VerificationRecorder {
  readonly #store: RunArtifactStore | null;
  readonly #attempts = new Map<string, number>();

  constructor(store: RunArtifactStore | null) {
    this.#store = store;
  }

  /** Called for every cost-enriched row as it is recorded (the ledger's onAttempt). */
  noteRecorded(row: ArtifactAttemptRow): void {
    this.#attempts.set(attemptScopeKey(row.instanceId, row.epoch), row.attempt);
  }

  /**
   * Records one verdict for the outcome just produced. Without a store there
   * is no artifact home for verdicts — they drop (the run still works; the
   * quality aggregates disclose their coverage). A verdict for a scope with no
   * recorded row is a wiring bug and refuses loudly.
   */
  record(row: OutcomeRow, verification: AttemptVerification): void {
    const attempt = this.#attempts.get(attemptScopeKey(row.instanceId, row.epoch));
    if (attempt === undefined) {
      throw new ArtifactError(
        `no recorded attempt row for instance ${row.instanceId} epoch ${row.epoch} — verdicts join onto recorded rows`,
      );
    }
    if (this.#store === null) {
      return;
    }
    this.#store.appendVerification(
      { instanceId: row.instanceId, epoch: row.epoch, attempt },
      verification,
    );
  }
}
