/** The id deploymentFactsMiddleware gives a call an opening makes: what it is for, and the digest of the run's opener. */
const OPENING_CALL = /^[a-z]+_([0-9a-f]{24})$/;

/**
 * Runs the calls one opening makes one after another, in the order asked. After the jump they share one graph task that
 * names no tool call, so the platform takes each file read or write as exclusive and an overlap fails the run
 * (agent-engine-runner-shared 0.11.19 dist/workflow/activity.js acquireActivitySlot). Calls a model asks for get a task
 * each and may overlap.
 */
export function openingTurns(): <Result>(callId: string | undefined, run: () => Promise<Result>) => Promise<Result> {
  const last = new Map<string, Promise<unknown>>();
  return (callId, run) => {
    const digest = OPENING_CALL.exec(callId ?? "")?.[1];
    if (digest === undefined) return run();
    const result = (last.get(digest) ?? Promise.resolve()).then(run);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    last.set(digest, settled);
    void settled.then(() => last.get(digest) === settled && last.delete(digest));
    return result;
  };
}
