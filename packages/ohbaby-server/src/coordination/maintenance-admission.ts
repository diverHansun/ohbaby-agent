import { createShutdownOptions, withinShutdown } from "ohbaby-agent";

export const MAINTENANCE_ADMISSION_MESSAGE =
  "The daemon is checking for active work before stopping. Try again shortly.";

/** A failed or late check never reports what it read, only why it failed. */
export type AdmissionReview<T> =
  | { readonly accepted: boolean; readonly value: T }
  | { readonly accepted: false; readonly failure: string };

/** Pausing admissions leaves existing tasks and their result streams intact. */
export class MaintenanceAdmission {
  private readonly pending = new Set<Promise<void>>();
  private paused = false;

  get isPaused(): boolean {
    return this.paused;
  }

  tryEnter(): (() => void) | undefined {
    if (this.paused) return undefined;
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.pending.add(pending);
    return () => {
      this.pending.delete(pending);
      complete();
    };
  }

  async check(
    requestSignal: AbortSignal,
    getReasons: () => Promise<readonly string[]>,
    accept: () => boolean,
  ): Promise<readonly string[]> {
    const review = await this.review(
      requestSignal,
      getReasons,
      (reasons) => !reasons.length && accept(),
    );
    if ("failure" in review) return [review.failure];
    if (review.accepted) return [];
    return review.value.length
      ? review.value
      : ["The daemon is already stopping."];
  }

  /** `accept` decides synchronously on what was just read, before admission
   * can reopen. */
  async review<T>(
    requestSignal: AbortSignal,
    read: () => Promise<T>,
    accept: (value: T) => boolean,
  ): Promise<AdmissionReview<T>> {
    if (this.paused)
      return {
        accepted: false,
        failure: "A daemon shutdown check is already in progress.",
      };
    this.paused = true;
    let accepted = false;
    const timeout = createShutdownOptions(5_000);
    const signal = AbortSignal.any([requestSignal, timeout.signal]);
    try {
      const value = await withinShutdown(
        { ...timeout, signal },
        "Idle shutdown check",
        async () => {
          await Promise.all(this.pending);
          signal.throwIfAborted();
          return read();
        },
      );
      signal.throwIfAborted();
      accepted = accept(value);
      return { accepted, value };
    } catch (error) {
      return {
        accepted: false,
        failure:
          signal.aborted || Date.now() >= timeout.deadlineAt
            ? "The idle shutdown check timed out or was canceled. Try again."
            : `Unable to check daemon activity: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      if (!accepted) this.paused = false;
    }
  }
}
