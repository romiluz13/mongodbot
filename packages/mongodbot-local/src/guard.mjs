const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

export function isLoopbackHttp(url) {
  const parsed = URL.parse(url);
  return parsed !== null && parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname);
}

// The Functions run as system, so they must never be pointed at a real cluster.
export function assertLoopbackStore(uri) {
  const refuse = (why) => new Error("state_store_not_loopback: " + why);
  const match = /^mongodb:\/\/(?:[^@/?]*@)?([^/?]+)/.exec(String(uri));
  if (!match) throw refuse("the URI is not a mongodb:// URI");
  for (const hostPort of match[1].split(",")) {
    const host = hostPort.startsWith("[") ? hostPort.slice(0, hostPort.indexOf("]") + 1) : hostPort.split(":")[0];
    if (!LOOPBACK.has(host.toLowerCase())) throw refuse("host " + host + " is not 127.0.0.1 or localhost");
  }
  // Without a direct connection the driver follows the replica set's own member list, and a proxy sends it elsewhere,
  // so the host check above would not hold. (The driver refuses loadBalanced beside directConnection by itself; egress.test.mjs holds it to that.)
  // Option names are case-insensitive.
  const query = String(uri).includes("?") ? String(uri).slice(String(uri).indexOf("?") + 1) : "";
  const options = new Map([...new URLSearchParams(query)].map(([name, value]) => [name.toLowerCase(), value.toLowerCase()]));
  if (options.get("directconnection") !== "true") throw refuse("the URI must set directConnection=true");
  if (options.has("proxyhost")) throw refuse("a proxyHost is not allowed");
}
