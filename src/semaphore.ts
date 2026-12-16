/**
 * Slot limiter with a FIFO queue and direct slot hand-off, shared by api.ts's
 * TAILSCALE_MAX_CONCURRENT cap and the local tailscale CLI runner's spawn cap.
 *
 * Slot hand-off, not decrement-then-increment: the releasing caller hands its
 * slot to the longest-waiting queued caller directly, so the in-flight counter
 * never dips in the gap between "one call finished" and "the waiter resumes" --
 * a fresh arrival in that microtask window would otherwise take the slot too and
 * push real concurrency past the limit. A slot granted by hand-off never
 * changes the counter; only a release with nobody waiting decrements it.
 */

export type SlotAcquireResult = {
  granted: boolean;
  /** 0 for an immediate grant (no queueing); the time queued otherwise. */
  waitedMs: number;
};

export type SlotLimiter = {
  /**
   * Take a slot, waiting up to `maxWaitMs` behind the current holders. Returns
   * false on timeout, on abort of `signal`, or when dropped by reset(); the
   * waiter has left the queue and holds no slot, so the caller must not call
   * release(). A signal that aborts in the same tick as a grant still resolves
   * true -- the slot WAS handed over, so the caller must release it.
   * `limit` is the cap for THIS call -- api.ts reads TAILSCALE_MAX_CONCURRENT
   * per call, so it can change between calls.
   */
  acquire(limit: number, maxWaitMs: number, signal?: AbortSignal): Promise<boolean>;
  /** Same as acquire, with the time spent queueing so the caller can name it. */
  acquireResult(limit: number, maxWaitMs: number, signal?: AbortSignal): Promise<SlotAcquireResult>;
  /** Release the held slot, handing it to the longest-waiting caller if any. */
  release(): void;
  /** Clear the counter and the queue. Test-only. */
  reset(): void;
};

export function createSlotLimiter(): SlotLimiter {
  let inFlight = 0;
  // Each entry carries its own grant and cancel, so a waiter that times out,
  // aborts or is dropped by reset() can be removed from the queue and a hand-off
  // can never be delivered to a caller that already gave up. The hand-off and
  // the clearTimeout in grant() run in the same synchronous step, and both arms
  // guard on the entry's settled flag, so a waiter either receives a slot or
  // leaves the queue, never both.
  const queue: Array<{ grant: () => void; cancel: () => void }> = [];

  function acquireResult(limit: number, maxWaitMs: number, signal?: AbortSignal): Promise<SlotAcquireResult> {
    // Already aborted: never queue and hold no slot.
    if (signal?.aborted) return Promise.resolve({ granted: false, waitedMs: 0 });
    if (inFlight < limit) {
      inFlight++;
      return Promise.resolve({ granted: true, waitedMs: 0 });
    }
    const startedAt = Date.now();
    return new Promise<SlotAcquireResult>((resolve) => {
      let settled = false;
      const entry = {
        grant: (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ granted: true, waitedMs: Date.now() - startedAt });
        },
        cancel: (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ granted: false, waitedMs: Date.now() - startedAt });
        },
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        const i = queue.indexOf(entry);
        if (i !== -1) queue.splice(i, 1);
        entry.cancel();
      };
      const timer = setTimeout(
        () => {
          if (settled) return;
          const i = queue.indexOf(entry);
          if (i !== -1) queue.splice(i, 1);
          entry.cancel();
        },
        Math.max(0, maxWaitMs),
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(entry);
    });
  }

  return {
    acquireResult,

    acquire(limit: number, maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
      return acquireResult(limit, maxWaitMs, signal).then((r) => r.granted);
    },

    release(): void {
      const next = queue.shift();
      if (next)
        next.grant(); // slot passes straight to the waiter; inFlight is unchanged
      else inFlight--;
    },

    reset(): void {
      // Settle queued waiters as timed-out so no timer outlives the reset.
      for (const waiter of queue.splice(0)) waiter.cancel();
      inFlight = 0;
    },
  };
}
