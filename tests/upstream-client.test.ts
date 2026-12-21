import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createUpstreamClient, listUpstreamTools } from "../src/services/upstream-client.js";
import { createServer } from "./fixtures/output-schema-server.mjs";

async function connect(client: Client): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("upstream client", () => {
  it("reproduces the SDK failure: one uncompilable output schema fails the whole tools/list", async () => {
    const client = await connect(new Client({ name: "plain", version: "1.0.0" }));
    await expect(client.listTools()).rejects.toThrow(
      "can't resolve reference #/$defs/ScreenInstance"
    );
    await client.close();
  });

  it("lists every tool and drops only the output schema that cannot be compiled", async () => {
    const client = await connect(createUpstreamClient({ name: "test", version: "1.0.0" }));
    const tools = await listUpstreamTools(client, "fixture");

    expect(tools.map((tool) => tool.name)).toEqual(["broken", "valid"]);
    expect(tools[0]).not.toHaveProperty("outputSchema");
    expect(tools[0].inputSchema).toEqual({ type: "object", properties: {} });
    expect(tools[1].outputSchema).toMatchObject({ required: ["count"] });
    await client.close();
  });

  it("passes the tool's results through and keeps validating the valid schemas", async () => {
    const client = await connect(createUpstreamClient({ name: "test", version: "1.0.0" }));
    await listUpstreamTools(client, "fixture");

    const broken = await client.callTool({ name: "broken", arguments: {} });
    expect(broken.structuredContent).toEqual({ screens: [{ id: "s1" }] });
    // The schema was dropped, so a result without structuredContent is not an error either
    const text = await client.callTool({ name: "broken", arguments: { textOnly: true } });
    expect(text).toEqual({ content: [{ type: "text", text: "Found 3 screens" }] });

    expect((await client.callTool({ name: "valid", arguments: {} })).structuredContent).toEqual({
      count: 1,
    });
    await expect(client.callTool({ name: "valid", arguments: { count: "x" } })).rejects.toThrow(
      "does not match the tool's output schema"
    );
    await expect(client.callTool({ name: "valid", arguments: { textOnly: true } })).rejects.toThrow(
      "has an output schema but did not return structured content"
    );
    await client.close();
  });

  it("lists tools of other clients unchanged", async () => {
    const tools = [{ name: "t", inputSchema: { type: "object" as const } }];
    const client = { listTools: async () => ({ tools }) } as unknown as Client;
    expect(await listUpstreamTools(client, "other")).toBe(tools);
  });
});
