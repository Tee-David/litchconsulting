import { track } from "./error-tracker";

/**
 * For a failure on the server that code caught. It writes the error to the log, as before, and raises an alert.
 * `where` is a fixed phrase, because it leaves the server. Put an id or a number in `logOnly`, which does not.
 */
export function reportError(where: string, error: unknown, ...logOnly: unknown[]) {
  console.error(where, ...logOnly, error);
  track(where, error);
}
