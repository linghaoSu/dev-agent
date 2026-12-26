// Mounted next to the published Runner's gRPC dependency in the Compose installation job.
import { readFileSync } from "node:fs";
import * as grpc from "@grpc/grpc-js";
import { loadSubstrateControlServiceDefinition } from "./src/substrate/control.ts";

for (const [port, mtls] of [[8443, true], [9443, false]]) {
  const server = new grpc.Server();
  server.addService(loadSubstrateControlServiceDefinition(), {
    GetActor(call, done) {
      const allowed = call.request.actor.atespace === "demo" &&
        (mtls || call.metadata.get("authorization")[0] === "Bearer fixture-token");
      done({ code: allowed ? grpc.status.NOT_FOUND : grpc.status.PERMISSION_DENIED });
    },
  });
  const tls = grpc.ServerCredentials.createSsl(readFileSync("/tls/ca.crt"), [{
    private_key: readFileSync("/tls/server.key"), cert_chain: readFileSync("/tls/server.crt"),
  }], mtls);
  await new Promise((resolve, reject) => {
    server.bindAsync("0.0.0.0:" + port, tls, error => error ? reject(error) : resolve());
  });
}
console.log("Control ready");
