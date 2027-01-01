import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { VIR_SERVER_INSTRUCTIONS, createVirServer } from "./server.js";
import { VIR_TOOLS } from "./tools.js";

describe("server instructions", () => {
  // Claude Code cuts longer text without a warning: at 4,096 characters, and
  // at 2,048 before v2.1.296. Stay under the older limit.
  it("fits under Claude Code's cut-off, older versions included", () => {
    expect(VIR_SERVER_INSTRUCTIONS.length).toBeLessThan(2048);
  });

  it("reaches a client when it connects", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createVirServer();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      expect(client.getInstructions()).toBe(VIR_SERVER_INSTRUCTIONS);
    } finally {
      await client.close();
    }
  });

  it("names only real tools, and the cost and contradicted rules", () => {
    const named = VIR_SERVER_INSTRUCTIONS.match(/\bvir_[a-z_]+\b/g) ?? [];
    expect(named).toContain("vir_query");
    for (const tool of named) expect(VIR_TOOLS).toContain(tool);
    expect(VIR_SERVER_INSTRUCTIONS).toContain("synthesize: false");
    expect(VIR_SERVER_INSTRUCTIONS).toMatch(/billed/);
    expect(VIR_SERVER_INSTRUCTIONS).toMatch(/contradicted/);
  });
});
