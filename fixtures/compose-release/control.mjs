// Mounted next to the published Runner's gRPC dependency in the Compose installation job.
import { copyFileSync, readFileSync } from "node:fs";
import * as grpc from "@grpc/grpc-js";
import { createAxMtlsFixture } from "./mtls.ts";
import { loadSubstrateControlServiceDefinition } from "./src/substrate/control.ts";

const { file } = createAxMtlsFixture("control.example.invalid");
for (const [port, mtls] of [[8443, true], [9443, false]]) {
  const server = new grpc.Server();
  server.addService(loadSubstrateControlServiceDefinition(), {
    GetActor(call, done) {
      const allowed = call.request.actor.atespace === "demo" &&
        (mtls || call.metadata.get("authorization")[0] === "Bearer fixture-token");
      done({ code: allowed ? grpc.status.NOT_FOUND : grpc.status.PERMISSION_DENIED });
    },
  });
  const tls = grpc.ServerCredentials.createSsl(readFileSync(file("ca.crt")), [{
    private_key: readFileSync(file("server.key")), cert_chain: readFileSync(file("server.crt")),
  }], mtls);
  await new Promise((resolve, reject) => {
    server.bindAsync("0.0.0.0:" + port, tls, error => error ? reject(error) : resolve());
  });
}
for (const name of ["ca.crt", "client.crt", "client.key"]) copyFileSync(file(name), "/client/" + name);
