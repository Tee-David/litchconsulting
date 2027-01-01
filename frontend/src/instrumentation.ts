import type { Instrumentation } from "next";

/** Next.js calls this for any error that no code caught, in a page, a route or an action. It has already written it to the log. */
export const onRequestError: Instrumentation.onRequestError = async (error, _request, context) => {
  if (process.env.NEXT_RUNTIME === "nodejs") (await import("./lib/error-tracker")).track("nobody caught this", error, context.routePath);
};
