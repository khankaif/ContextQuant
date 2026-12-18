#!/usr/bin/env node
import { parseArgs } from "util";
import { readFileSync } from "fs";
import { ProxyConfigSchema, ResponseStore, runProxy, shapeToolText, type ProxyConfig } from "./proxy.ts";
import pkg from "../package.json";

const USAGE = `usage:
  cq proxy [--budget N] [--config file.json] -- <command> [args...]
  cq proxy [--budget N] [--config file.json] --url <url> [--header "Name: value"]...
                    wrap any MCP server (local command or remote URL); its tool results come back shaped
  cq shape <file|-> [--budget N] [--config file.json] [--tool name]
                    print what the proxy would send for one saved tool result`;

const { values: o, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    budget: { type: "string" },
    config: { type: "string" },
    url: { type: "string" },
    header: { type: "string", multiple: true },
    tool: { type: "string" },
  },
});

function fail(msg: string): never {
  console.error(`${msg}\n${USAGE}`);
  process.exit(1);
}

// --config file, then --budget on top.
function config(): ProxyConfig {
  let cfg: ProxyConfig = {};
  if (o.config) {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(o.config, "utf8"));
    } catch (e) {
      fail(`bad config ${o.config}: ${(e as Error).message}`);
    }
    const parsed = ProxyConfigSchema.safeParse(json);
    if (!parsed.success) fail(`bad config ${o.config}: ${parsed.error.message}`);
    cfg = parsed.data;
  }
  if (o.budget !== undefined) {
    const budget = Number(o.budget);
    if (!Number.isInteger(budget) || budget < 256) fail("--budget must be an integer of at least 256");
    cfg = { ...cfg, budget_tokens: budget };
  }
  return cfg;
}

const [cmd, arg] = positionals;

if (cmd === "proxy") {
  const [command, ...args] = positionals.slice(1);
  if (!command && !o.url) fail("missing the MCP server: put its command after --, or pass --url");
  if (command && o.url) fail("pass either --url or a command after --, not both");
  const headers: Record<string, string> = {};
  for (const h of o.header ?? []) {
    const i = h.indexOf(":");
    if (i < 1) fail(`bad --header (want "Name: value"): ${h}`);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  await runProxy(o.url ? { url: o.url, headers } : { command: command!, args }, config(), pkg.version);
} else if (cmd === "shape") {
  if (!arg) fail("missing input file");
  const input = readFileSync(arg === "-" ? 0 : arg, "utf8");
  const tool = o.tool ?? "tool";
  const r = shapeToolText(input, tool, config(), new ResponseStore(1));
  console.log(r?.text ?? input);
  console.error(r ? `${tool}: ${r.before} → ${r.after} tokens (o200k)` : "passed through unchanged");
} else {
  fail(cmd ? `unknown command: ${cmd}` : "missing command");
}
