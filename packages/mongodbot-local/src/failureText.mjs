// What a request that failed says for itself, once. Node's fetch throws a TypeError "fetch failed" and keeps the reason, the
// code and the host or address, in `cause` (an AggregateError when it tried several addresses); a request cut off by
// AbortSignal.timeout has none. `host` is the one the caller asked for, which a timeout never names.
export function failureText(error, host) {
  const message = String(error?.message ?? error);
  const timedOut = error?.name === "TimeoutError";
  // Only a request that failed is described. An error that wraps one (the reader's, a command's) already says what it
  // means, and its cause's words would be a second description after the first.
  if (!timedOut && !(error?.name === "TypeError" && error.cause)) return message;
  const cause = error?.cause;
  const inner = cause?.errors?.[0] ?? cause;
  const address = inner?.address ? inner.address + (inner.port ? ":" + inner.port : "") : undefined;
  const where = host ?? inner?.hostname ?? address;
  const named = (code) => (typeof code === "string" && code ? code : undefined);
  const why = named(cause?.code) ?? named(inner?.code) ?? (timedOut ? "timed out" : undefined) ?? (cause?.message || undefined);
  if (!where && !why) return message;
  return message + " (" + [where, why].filter(Boolean).join(": ") + ")";
}
