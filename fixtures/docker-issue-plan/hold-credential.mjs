#!/usr/bin/env node
import { writeFileSync } from "node:fs";

writeFileSync(process.env.CI_AGENT_FIXTURE_CREDENTIAL_MARKER, "running\n");
setInterval(() => {}, 1000);
