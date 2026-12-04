// consolidation-plan-2026-11「1.6 的 MR 拆分」C5: the output filter's embedding calls (and the decryption of a gateway's
// key) moved verbatim from modules/project-profile/embedding-client.ts into the kernel's model-embeddings.ts. The module
// keeps only the error class and the limits (a class re-created in the module would break `instanceof`); since C5b it
// reaches the calls through the model credential port, never by importing them.
import { describe, expect, it } from "vitest";

import * as kernel from "../apps/server/src/model-embeddings.ts";
import * as profile from "../apps/server/src/modules/project-profile/embedding-client.ts";

describe("embedding calls served by the kernel (1.6 C5, C5b)", () => {
  it("keeps the module's error class and limits the kernel's own", () => {
    expect(profile.EmbeddingUnavailableError).toBe(kernel.EmbeddingUnavailableError);
    expect(profile.EMBEDDING_BATCH_SIZE).toBe(64);
    expect(profile.EMBEDDING_TIMEOUT_MS).toBe(15_000);
    expect(new profile.EmbeddingUnavailableError("x")).toBeInstanceOf(kernel.EmbeddingUnavailableError);
    expect(new kernel.EmbeddingUnavailableError("x").name).toBe("EmbeddingUnavailableError");
  });

  it("no longer hands the calls themselves to the module: it reaches them through the model credential port (C5b)", () => {
    for (const name of ["embedTexts", "listEmbeddingModels", "readLimitedText"]) {
      expect(name in profile, name).toBe(false);
      expect(typeof (kernel as Record<string, unknown>)[name], name).toBe("function");
    }
  });
});
