// Agent Engine refuses an invoke request that carries `message` both at the top level and inside `payload`
// (agent-engine-runner-shared aer.ts). The platform also needs the top-level message, because
// the agent builds its input message from it (atlas-agents-core prepareAgentInput).
const NO_DUPLICATE = "payload.message is set (the platform refuses a request with message in both places)";

export function invokeBodyProblems(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return ["the body is not an object"];
  const problems = [];
  if (typeof body.message !== "string" || body.message === "") problems.push("top-level message is missing");
  if (body.payload !== undefined) {
    if (body.payload === null || typeof body.payload !== "object" || Array.isArray(body.payload)) problems.push("payload is not an object");
    else if (Object.hasOwn(body.payload, "message")) problems.push(NO_DUPLICATE);
  }
  return problems;
}
