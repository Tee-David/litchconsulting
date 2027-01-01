import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { track, withoutSecrets } from "./error-tracker";
import { reportError } from "./report-error";

// A pretend tracker. It keeps every word that would leave the server.
const post = vi.fn(async (_url: string, _init: { headers: Record<string, string>; body: string }) => new Response("{}"));

/** An error as a database writes it: with what the person typed in the message and in the details. */
const personal = () => Object.assign(new Error('bad value "Ada Sample, passport A01234567" for ada@example.com, cookie litch=abc123, https://example.com/pay/secret-link-token'), { code: "22P02", detail: "Key (name)=(Ada Sample)" });

describe("an alert", () => {
  beforeEach(() => {
    post.mockClear();
    vi.stubGlobal("fetch", post);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SENTRY_DSN", "https://publickey@tracker.example/42");
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is not sent, and breaks nothing, when no address is set", () => {
    vi.stubEnv("SENTRY_DSN", "");
    reportError("enquiry not saved", personal());
    expect(post).not.toHaveBeenCalled();
  });

  it("says what failed and where in the code, with no personal detail", () => {
    reportError("enquiry not saved", personal());
    const [url, { headers, body }] = post.mock.calls[0];
    expect(url).toBe("https://tracker.example/api/42/envelope/");
    expect(headers["X-Sentry-Auth"]).toContain("sentry_key=publickey");
    for (const fact of ["enquiry not saved, code 22P02", '"function":"personal"', "error-tracker.test.ts"]) expect(body).toContain(fact);
    for (const secret of ["Ada", "Sample", "A01234567", "ada@example.com", "abc123", "secret-link-token"]) expect(body).not.toContain(secret);
  });

  it("keeps a database code that is only digits, and drops a code that is not one", () => {
    track("payment not saved", Object.assign(new Error("duplicate"), { code: "23505" }));
    track("file not found", Object.assign(new Error("missing"), { code: "ada@example.com" }));
    expect(post.mock.calls[0][1].body).toContain("payment not saved, code 23505");
    expect(post.mock.calls[1][1].body).not.toContain("ada@");
  });

  it("sends the code of an error that Drizzle wrapped, and none of the query's values", () => {
    const cause = Object.assign(new Error("duplicate key"), { code: "23505" });
    track("client not saved", new Error("Failed query: insert into client values ($1, $2)\nparams: Ada Sample,\n    at Sample Street (12 Main Road:1:2)", { cause }));
    const body = post.mock.calls[0][1].body;
    expect(body).toContain("client not saved, code 23505");
    for (const value of ["Ada", "insert into", "Street", "Main Road"]) expect(body).not.toContain(value);
  });

  it("keeps an id in the log and out of the alert", () => {
    reportError("reminder not sent", new Error("down"), "INV-0042");
    expect(console.error).toHaveBeenCalledWith("reminder not sent", "INV-0042", expect.any(Error));
    expect(post.mock.calls[0][1].body).not.toContain("INV-0042");
  });

  it("names the route by its pattern, and keeps the words of an error that JavaScript wrote", () => {
    track("nobody caught this", new TypeError("course.dates is not iterable"), "/pay/[token]");
    const alert = JSON.parse(post.mock.calls[0][1].body.split("\n")[2]);
    expect(alert.tags).toEqual({ where: "nobody caught this", page: "/pay/[token]" });
    expect(alert.exception.values[0]).toMatchObject({ type: "TypeError", value: "nobody caught this, course.dates is not iterable" });
  });

  it("goes out once when the same fault repeats", () => {
    for (let i = 0; i < 50; i++) reportError("settings not read: business", new Error("down"));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("never throws, even with a wrong address", () => {
    vi.stubEnv("SENTRY_DSN", "not an address");
    expect(() => reportError("invoice not sent", new Error("down"))).not.toThrow();
  });

  it("removes emails, addresses, long numbers and tokens from the words it keeps", () => {
    expect(withoutSecrets("ada@example.com opened https://example.com/x with 12345678 and eyJhbGciOiJIUzI1NiIsInR5cCI6")).toBe("[email] opened [address] with [removed] and [removed]");
  });
});
