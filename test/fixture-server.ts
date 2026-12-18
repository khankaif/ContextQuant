// Stdio MCP server with one tool that returns a large synthetic issue-search page.
// Upstream for the end-to-end proxy test.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const items = Array.from({ length: 100 }, (_, i) => ({
  url: `https://api.github.com/repos/a/b/issues/${i + 1}`,
  number: i + 1,
  title: `Crash when parsing config file variant ${i + 1}`,
  user: { login: `user${i % 4}`, id: 50 + i },
  body: `Steps to reproduce ${i + 1}. `.repeat(40),
}));

const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "search_issues", description: "Search issues", inputSchema: { type: "object", properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: "text", text: JSON.stringify({ total_count: 100, items }) }],
}));

await server.connect(new StdioServerTransport());
