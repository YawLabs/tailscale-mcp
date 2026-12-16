/**
 * Per-request context carried through AsyncLocalStorage: the MCP SDK hands each
 * tool call an `extra.signal` AbortSignal that fires when the client cancels the
 * call. The API client and local CLI runner read it from here so a cancelled
 * call's retries and backoff sleeps stop instead of running out the full budget.
 */

import { AsyncLocalStorage } from "node:async_hooks";

type RequestContext = {
  signal?: AbortSignal;
};

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Error text for a call the MCP client cancelled. Lives here so api.ts and
 * local-cli-runner.ts share one wording without importing each other.
 */
export const REQUEST_CANCELLED_ERROR = "Request cancelled by the client.";

/** Run `fn` with `signal` visible to currentRequestSignal() inside its async chain. */
export function runWithRequestSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return storage.run({ signal }, fn);
}

/** The signal of the request in context, or undefined outside any request. */
export function currentRequestSignal(): AbortSignal | undefined {
  return storage.getStore()?.signal;
}

/** True when the given signal exists and has already been aborted. */
export function cancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
