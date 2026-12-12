import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { connect } from "node:tls";

const address = process.argv[2];
assert(isIP(address), "expected the disposable router Pod address");
const socket = connect({
  host: address,
  port: 8444,
  servername: "reference-preparer.example.invalid",
  ca: readFileSync("/run/reference-client/ca.pem"),
  cert: readFileSync("/run/reference-client/accepted.pem"),
  key: readFileSync("/run/reference-client/accepted.key"),
});

let connected = false;
socket.once("connect", () => { connected = true; });
socket.setTimeout(10_000, () => socket.destroy(new Error("direct source check timed out")));
try {
  const error = await new Promise((resolve, reject) => {
    socket.once("error", resolve);
    socket.once("secureConnect", () => reject(new Error("router accepted a valid certificate from the wrong source")));
  });
  assert(connected, "the disallowed source must reach the router's TCP listener");
  assert.equal(error.code, "ECONNRESET");
  console.log("preparer ingress rejected a valid certificate from a different direct source");
} finally {
  socket.destroy();
}
