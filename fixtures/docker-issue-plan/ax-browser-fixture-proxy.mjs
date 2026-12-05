import { createServer } from "node:http";

const url = "http://browser-publisher-fixture.invalid/";
const proxy = createServer((request, reply) => {
  if (request.url !== url || request.headers.authorization || request.headers.cookie) {
    reply.writeHead(403).end();
    return;
  }
  reply.setHeader("Content-Type", "text/html");
  reply.end("<title>Independent AX browser</title><h1>Publisher frame</h1>");
});
proxy.listen(0, "127.0.0.1", () => process.stdout.write(proxy.address().port + "\n"));
