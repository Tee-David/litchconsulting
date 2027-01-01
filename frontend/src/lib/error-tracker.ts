import { randomUUID } from "node:crypto";

/*
 * Sends an alert to Sentry when the server has a SENTRY_DSN. Without one, nothing is sent.
 *
 * It builds the alert by hand, from a short list of safe facts, and posts it to the address that Sentry documents
 * for this. So no client detail can leave by accident, and the site needs no extra package.
 *
 * It has no "server-only" line, because the seed script loads lib/auth.ts outside Next.js.
 */

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** Text with no email, web address, long number or token in it. */
export const withoutSecrets = (s: string) =>
  s.replace(/\S+@\S+/g, "[email]").replace(/https?:\/\/\S+/g, "[address]").replace(/\S*\d{5,}\S*|[\w-]{24,}/g, "[removed]").slice(0, 200);

/** Where in the code it happened: function, file and line. A stack starts with the message, so that is taken out first. */
function frames(error: Error) {
  return text(error.stack).replace(text(error.message), "").split("\n").flatMap((line) => {
    const m = line.match(/^\s+at (?:(.*?) \()?(?:file:\/\/)?([^()]+):(\d+):(\d+)\)?$/);
    if (!m) return [];
    const filename = m[2].replace(process.cwd() + "/", "");
    return [{ function: m[1] || "?", filename, lineno: Number(m[3]), colno: Number(m[4]), in_app: !/^node:|node_modules/.test(filename) }];
  }).reverse();
}

/**
 * The facts of one alert. An error's message can hold what a person typed (Drizzle writes a query's values in it), so it stays in the server's log, and
 * the alert has the error's kind and code. Only the errors that JavaScript writes itself keep their words, because
 * those name code, such as "x is not a function".
 */
export function alertOf(where: string, e: unknown, page?: string) {
  const error = e instanceof Error ? e : new Error("Not an Error object");
  // A code is short capitals and digits, such as 23505 or ECONNREFUSED. Anything else is not sent.
  // Drizzle wraps a database error, so the code can be on the cause.
  const { code: own, cause } = error as { code?: unknown; cause?: { code?: unknown } };
  const given = text(own) || text(cause?.code);
  const code = /^[A-Z0-9_]{1,40}$/.test(given) ? given : "";
  const words = ["TypeError", "ReferenceError", "RangeError"].includes(error.name) ? withoutSecrets(error.message) : "";
  return {
    event_id: randomUUID().replaceAll("-", ""),
    timestamp: Date.now() / 1000,
    platform: "node",
    level: "error",
    environment: process.env.NODE_ENV,
    tags: { where, page },
    exception: { values: [{ type: withoutSecrets(error.name), value: [where, code && `code ${code}`, words].filter(Boolean).join(", "), stacktrace: { frames: frames(error) } }] },
  };
}

/** One fault can fail every request. The same alert goes out once in 5 minutes at most, so a bad hour stays readable. */
const QUIET_MS = 5 * 60_000;
const lastSent = new Map<string, number>();

/** `page` is the pattern of the route, such as /pay/[token], never the address someone opened. It never throws and never makes anyone wait. */
export function track(where: string, error: unknown, page?: string): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  try {
    const alert = alertOf(where, error, page), same = JSON.stringify([page, alert.exception.values[0].type, alert.exception.values[0].value]);
    if (Date.now() - (lastSent.get(same) ?? -QUIET_MS) < QUIET_MS) return;
    lastSent.set(same, Date.now());
    // A DSN is https://KEY@HOST/PROJECT.
    const u = new URL(dsn);
    void fetch(`${u.protocol}//${u.host}/api${u.pathname}/envelope/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope", "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${u.username}, sentry_client=litch/1.0` },
      body: [{ event_id: alert.event_id }, { type: "event" }, alert].map((x) => JSON.stringify(x)).join("\n"),
      signal: AbortSignal.timeout(5_000),
    }).catch((e) => console.error("alert not sent", (e as Error)?.message));
  } catch (e) {
    console.error("alert not sent", (e as Error)?.message);
  }
}
