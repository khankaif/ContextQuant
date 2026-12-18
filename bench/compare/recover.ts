// A scripted MCP client. The replay server reads a saved GitHub search from disk.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { QUERIES } from "./queries.ts";

const client = new Client({ name: "recovery-demo", version: "1" });
const bun = process.execPath;
await client.connect(new StdioClientTransport({
  command: bun,
  args: ["src/cli.ts", "proxy", "--", bun, "bench/compare/replay-server.ts"],
}));

async function call(name: string, args: Record<string, unknown>) {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const block = result.content[0];
  assert(block?.type === "text" && !result.isError, `Expected a text result from ${name}`);
  return block.text;
}

try {
  const query = QUERIES.find((q) => q.name === "rust-bugs")!;
  console.log("Who opened Rust issue #165316?");
  const first = await call("search_issues", { q: query.q, per_page: 30 });
  console.log(first.split("\n").find((line) => line.startsWith("# search_issues:")));
  assert(!first.includes('"number":165316'), "Expected the issue on a later page");

  // Follow the proxy's hint so the same demo works when the page size changes.
  const hint = first.match(/call contextquant_more with handle="(r\d+)" and offset=(\d+)/);
  assert(hint, "Expected another page");
  const next = await call("contextquant_more", {
    handle: hint[1], offset: Number(hint[2]), fields: ["number", "user.login"],
  });
  const rows = next.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const issue = rows.find((row) => row.number === 165316);
  assert.equal(issue?.user.login, "qwaz");
  console.log(`Recovered from the saved result: #${issue.number} was opened by ${issue.user.login}.`);
} finally {
  await client.close();
}
