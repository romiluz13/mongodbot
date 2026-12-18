import http from "node:http";

export const GATEWAY_PORT = 8790;

// Whoever holds the gateway's port is the running runner. It is taken before anything is read or written, so a second
// start finds the first one and changes nothing, and the gateway then serves on the very server that took it.
export function claimRunner(port = GATEWAY_PORT) {
  const server = http.createServer((req, res) => res.writeHead(503).end());
  return new Promise((resolve, reject) => {
    server.once("error", (err) => reject(err.code === "EADDRINUSE" ? new Error("port_in_use: 127.0.0.1:" + port + ". Another program or a running MongoDBot holds this port, so nothing was changed. If it is MongoDBot, stop it first (pnpm run local:stop); otherwise free the port and start again") : err));
    server.listen(port, "127.0.0.1", () => {
      server.removeAllListeners("error");
      resolve(server);
    });
  });
}
