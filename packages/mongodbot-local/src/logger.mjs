// The runner's only log path. It prints allow-listed scalar fields and nothing else: never a Function's arguments
// or return value, never a Telegram message text, and any secret that does slip into a field is redacted.
const FIELDS = ["trigger", "function", "ok", "ms", "outcome", "executionId", "reason", "error", "cause", "minute", "killed", "count", "port", "code", "note"];

// A field is cut at FIELD_CUT characters. An error notice, which holds a child's last words, has a bound of its own: the runner
// shapes a notice to fit ERROR_CUT so that the log shows all of it.
export const FIELD_CUT = 200;
export const ERROR_CUT = 400;

export function redactor(secrets = []) {
  const hidden = secrets.filter((secret) => typeof secret === "string" && secret.length >= 4).flatMap((secret) => [secret, encodeURIComponent(secret)]);
  return (text) => hidden.reduce((out, secret) => out.split(secret).join("<redacted>"), text);
}

export function createLogger({ write = (line) => process.stdout.write(line + "\n"), secrets = [] } = {}) {
  const redact = redactor(secrets);
  return {
    log(event, fields = {}) {
      const parts = [new Date().toISOString(), event];
      for (const name of FIELDS) {
        const value = fields[name];
        if (value === undefined || value === null || !["string", "number", "boolean"].includes(typeof value)) continue;
        // Redact before the cut, so a secret the cut splits cannot print its first characters.
        parts.push(name + "=" + redact(String(value).replace(/\s+/g, " ")).slice(0, name === "error" ? ERROR_CUT : FIELD_CUT));
      }
      write(redact(parts.join(" ")));
    },
  };
}
