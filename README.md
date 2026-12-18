# ContextQuant

**How can an AI agent answer a question when the tool result is too large to read?**

ContextQuant is a TypeScript proxy for the Model Context Protocol (MCP), the interface agents use
to call tools. It gives the agent a smaller view of a JSON result, tells it what was omitted, and
lets it ask for specific rows or fields from the original. It runs locally without a second model.

Built by [@khankaif](https://github.com/khankaif) · [Install](#quick-start) ·
[How it works](#how-it-works) · [Benchmarks](#results) · [Release status](#status)

## One search, two tool calls

**Who opened Rust issue #165316?** In a saved GitHub search, the answer is in the last row.

```text
GitHub reports 4,647 matches
  └─ The search returns 30 issues               97,609 tokens
       ├─ The agent sees the first 20            7,904 tokens
       └─ It asks for number and user.login on rows 21–30
             → #165316 was opened by qwaz
```

The second call reads the proxy's saved copy. To reach the 31st issue in the search, the agent would
need another GitHub request. That boundary matters when an agent claims it checked every result.

Run the [scripted MCP client](bench/compare/recover.ts) from the repository root with Bun.
After installation the demo runs offline, with no API key, model or live GitHub account.

```sh
bun install --frozen-lockfile
bun bench/compare/recover.ts
```

## What the experiments changed

| Question | Evidence | Engineering decision |
|---|---|---|
| Do shorter strings cost fewer tokens? | My [C prototype](https://github.com/khankaif/ContextQuant/tree/only-c) replaced common keys with symbols. On a 4 MB fixture, o200k token usage rose 1.6%. | Count tokens directly and select fields. |
| Can the first response fit in context? | Five recorded GitHub searches went from 373,363 to 37,883 tokens in total, **89.9% smaller**. Some rows and fields were omitted. | Reserve space for instructions on how to retrieve missing data. |
| When does this help an agent? | Without a shell, agents answered **105/108** runs correctly through the proxy. Raw results often became inaccessible files. With a shell, both approaches scored **71/72** and raw files plus `jq` cost less than half as much. | Target clients that cannot run code on saved results. |

The [agent study](#results) repeated 12 questions across two searches. It measures the whole
client setup. Whether omission notices alone reduce guessing is still an open question.

<details>
<summary>Watch a second example with 30 VS Code issues</summary>

![Terminal recording: one GitHub search for 30 vscode bugs prints 82,843 tokens of raw JSON; the same search through ContextQuant prints 7,795 tokens, with notes saying what was cut and how to get it back](media/demo.gif)

<sub>Real GitHub data, recorded with [vhs](https://github.com/charmbracelet/vhs) from <code>media/demo.tape</code>.</sub>

</details>

## The problem

MCP tools often return far more than the agent needs. One GitHub `search_issues` call for 30 issues is
about 70,000 tokens: every issue body, about 60 API links per issue, and the same author metadata
repeated 30 times. To answer "which open auth bugs are unassigned?" the agent needs four fields:
number, title, labels and assignee.

Here are three common ways a client can handle oversized results.

| What the client does | What goes wrong |
|---|---|
| Puts the whole result in context | Fills the context window and adds work on later turns |
| Truncates it, or keeps only some fields | The agent can't tell what's missing, so it guesses or searches again |
| Saves it to a file | Useful with `jq`, but some clients give the agent no way to read the file |

ContextQuant sends a smaller view with notes about the omitted data.

## How it works

ContextQuant forwards calls to the wrapped server unchanged. It rewrites eligible results and
handles `contextquant_more` locally.

```
agent (Claude Code, any MCP client)
   │   tool call ──────────────► passes through unchanged
   ▼
ContextQuant proxy ──────────────► wrapped MCP server (GitHub, Jira, a database…)
   │   ◄─────────────────────────  70k-token JSON result
   │
   │   1. find the list of records in the JSON
   │   2. pick the fields worth keeping (short values stay; long text and API links go)
   │   3. print fields that are the same in every record once, not 30 times
   │   4. fit as many records as the token budget allows (default 8,000)
   │   5. write a header saying what was left out and how to get it
   │   6. keep the original in memory under a handle, e.g. "r1"
   ▼
agent reads ~6k tokens, and can call contextquant_more("r1", …) for anything cut
```

What the agent reads for 18 GitHub issues (37,903 tokens raw, 5,556 through ContextQuant):

```
# contextquant: handle="r1" holds the full response · contextquant_more(handle, offset, fields) returns cut records or left-out fields
# search_issues: showing 18 of 18 · total_count=18 · incomplete_results=false
# same in every record: user.type="User" · state="open" · locked=false · …
# empty (null) in every record: closed_at, milestone, …
# left out fields: body, +66 URL/ID fields
{"html_url":"https://github.com/modelcontextprotocol/typescript-sdk/issues/2510","number":2510,"title":"Mid-session re-auth after refresh-token expiry dead-ends: …","labels":[{"name":"bug",…}],…}
…
```

Each header line tells the agent something it would otherwise have to guess:

| Line | What it tells the agent |
|---|---|
| `showing 18 of 18` | How many records came back and how many are shown |
| `same in every record: …` | Values shared by all records, printed once; nothing is missing |
| `empty (null) in every record: …` | Fields that exist but are empty, so "nobody is assigned" is an answer, not a gap |
| `left out fields: body, …` | Fields removed from the rows; `contextquant_more(handle, fields=["number","body"])` returns them |
| `12 records not shown · call contextquant_more with handle="r1" and offset=18` | Records cut to fit the budget, with the exact call for the next page |
| `facets=[20 items] not shown · call contextquant_more with handle="r1" and path="facets"` | A second list next to the records, named only by its size, with the call that returns it |

Note lines are the proxy's own channel: key names and values from the data are escaped there, so a
tool result can't print a line that passes for a note.

An empty assignee and an omitted assignee lead to different answers. The first means nobody
is assigned. The second means the agent needs to ask for the field.

Plain text, errors, JSON without a record list, columnar tables without row keys and results
that wouldn't get smaller pass through unchanged. If a tool returns structured content, the
proxy preserves the result unless the content duplicates a JSON text block and the tool
has no declared output schema. The [proxy tests](test/proxy.test.ts) cover both cases.

## Use cases

It fits tools that return **many records when the agent needs a few fields from each**, for agents
that can't run code on a saved result. Apart from the GitHub row, the numbers below come from
[synthetic fixtures](bench/usecases.ts) shaped like each API's response. Run `bun bench/usecases.ts`
to measure token counts and check whether the selected fields survived. These are offline tests
without an agent.

| Role | Tool or API | What the agent asks | Saved (records per page) | Verdict |
|---|---|---|---|---|
| Developer, triage | GitHub `search_issues` (live data) | Which open auth bugs are unassigned? | 90% over 5 searches (20–30 of 30) | Fits by default |
| SRE / platform | `kubectl get pods -o json` | Which pods are crash-looping, and on which node? | 87% (11 of 40); with a fields list 93% (40 of 40) | Fits by default |
| Support / finance | Stripe `GET /v1/charges` | Which charges failed today, and why? | 83% (21 of 50); with a fields list 90% (50 of 50) | Fits by default |
| Backend developer | Postgres `SELECT *` on a wide table | Which users signed up this month and are still pending? | 67% (29 of 50); with a fields list 87% (50 of 50) | Fits by default |
| On-call developer | Sentry issue list | What are the top unresolved errors, and who owns them? | 32% (22 of 25) | Fits by default, small saving |
| Backend developer | Elasticsearch / OpenSearch log search | What errors did checkout log, and why? | 61% (50 of 50), but stack traces and `trace.id` are left out; with a fields list 60% (26 of 50) | Fits with config |
| Backend developer | CloudWatch Logs, JSON log lines | Why is the orders Lambda failing? | 66%, but `message` (the log line) is left out; with a fields list 65% (48 of 100) | Fits with config |

"Fits by default" means the benchmark found its chosen fields in the rows shown. The agent may
need several calls to see every record. On the synthetic Kubernetes example, **one of three**
crash-looping pods appears on the first page with automatic fields. Selecting eight fields fits
all 40 pods, including all three failures, in 4,284 tokens. The benchmark also reports savings
against minified JSON to separate out whitespace.

<details>
<summary>Log configuration examples and cases where shaping works poorly</summary>

The configs for the two log cases (in `contextquant.json`, see Configuration):

```json
{
  "tools": {
    "es_search": { "fields": ["_source.@timestamp", "_source.log.level", "_source.service.name", "_source.message",
                              "_source.error.type", "_source.error.stack_trace", "_source.trace.id"] },
    "filter_log_events": { "fields": ["timestamp", "message"] }
  }
}
```

Why logs need one: the automatic rule leaves out text fields averaging over 200 characters and ids
nested inside objects. On log search that drops stack traces and trace ids, and when the log line
itself is a JSON string (CloudWatch with structured logging) it drops the log line. Each cut is
declared and recoverable, but an agent would need a second call for the field it came for.

It doesn't fit:

- **Prose, code or plain-text logs.** It only works on JSON lists of records.
- **Loki's raw `query_range` and OTLP traces.** The record is a label set (Loki) or a service
  (OTLP), each holding many lines or spans (75 and 30 on the fixtures), so the agent gets one stream
  or one service per page (1 of 4) and nothing inside it is cut. A server that returns one record per
  log line or span should fit better; that isn't measured.
- **OLAP aggregates.** A GROUP BY result is already dense: 6% saved on a ClickHouse `FORMAT JSON`
  fixture, all of it whitespace, and the output is 3% larger than the same JSON minified.
- **BigQuery's REST rows** (`rows[].f[].v`). Rows are positional and the column names sit in
  `schema`, which the notes show only by size (one call away). The saving is whitespace only.
- **Columnar results** (a column list plus arrays of values, as ClickHouse `JSONCompact` returns;
  Trino, Snowflake and Databricks SQL APIs use the same idea, not fixture-tested). They pass through
  untouched, so a big one is not cut down either.
- **Coding agents with a shell, if cost is the goal.** Raw results saved to a file plus `jq` were as
  accurate and about 2× cheaper. ContextQuant was faster there, but not cheaper.
- **Tools whose every field is needed every time.** Mark them `skip` in the config.
- **Hiding secrets.** It is not a redaction layer: on the Postgres fixture a `password_hash` column is
  short, so it stays.

</details>

## Quick start

### Install with Bash on macOS or Linux

From a checkout of this repository, use [Bun](https://bun.sh) to build once. The installed
`cq` runs without npm, Node or Bun. The wrapped server still needs its own dependencies.

```bash
bash install.sh
export PATH="$HOME/.local/bin:$PATH"
cq shape bench/compare/payloads/rust-bugs.txt --tool search_issues
```

The [installer](install.sh) puts `cq` in `~/.local/bin` and leaves existing executables and shell
profiles alone. To reinstall, move the existing binary aside first. To uninstall, delete
`~/.local/bin/cq`. The PATH change above lasts for the current shell.

For MCP, use the absolute path the installer prints as the client's command. Put `proxy` and
`--` before the original server command and arguments. For example, the equivalent shell command is

```bash
"$HOME/.local/bin/cq" proxy -- /path/to/your-mcp-server
```

The `shape` command previews what a tool response would look like. Its in-memory handles expire
when the command exits. Use a running proxy for follow-up calls.

### Published package (v0.3.1)

Needs Node 20+. Put ContextQuant in front of any MCP server's own command. In the client's MCP
config (Claude Desktop's `claude_desktop_config.json` and most other clients use this format):

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "contextquant", "proxy", "--", "npx", "-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." }
    }
  }
}
```

The measured benefit is for agents that can't run code on a saved result. In Claude Code, which has a
shell, it buys fewer turns and faster answers, not lower cost (see Results):

```bash
claude mcp add --env GITHUB_PERSONAL_ACCESS_TOKEN=ghp_... github-cq \
  -- npx -y contextquant proxy -- npx -y @modelcontextprotocol/server-github
```

Any MCP client works the same way: `npx -y contextquant proxy -- <the server's command>`.
Remote (HTTP) servers use `--url`:

```bash
npx -y contextquant proxy --url https://api.githubcopilot.com/mcp/ --header "Authorization: Bearer ghp_..."
```

Environment variables (API tokens) pass through to the wrapped server. Each shaped call logs its
saving to stderr, e.g. `contextquant search_issues: 37903 → 5556 tokens (o200k)`.

## Configuration (optional)

```bash
npx -y contextquant proxy --budget 8000 --config contextquant.json -- <server command>
```

```json
{
  "budget_tokens": 8000,
  "long_text_chars": 200,
  "keep_responses": 50,
  "timeout_seconds": 600,
  "tools": {
    "search_issues": { "fields": ["number", "title", "labels.name", "assignee.login"], "counts": ["labels.name"] },
    "get_file_contents": { "skip": true }
  }
}
```

| Key | Meaning (values above are the defaults) |
|---|---|
| `budget_tokens` | Max tokens per result, counted with o200k (an OpenAI tokenizer). 8,000 aims below Claude Code's 10,000-token warning with room to spare, but Claude counts tokens differently, so that is an estimate, not a guarantee |
| `long_text_chars` | Text fields averaging more characters than this are left out |
| `keep_responses` | How many original responses `contextquant_more` can still reach |
| `tools.<name>.fields` | Fields to keep for that tool, replacing the automatic choice |
| `tools.<name>.counts` | Adds value counts over all records, so the agent reads counts instead of counting rows |
| `tools.<name>.skip` | Pass that tool's results through unchanged |

## Results

Token counts use a real tokenizer (o200k). All data is live GitHub results, captured once
(2026-11-08) and replayed byte for byte so every option sees the same input. The captured inputs are
in [`bench/compare/payloads/`](bench/compare/payloads) (1.2 MB of public issue data), so the size
numbers can be re-run without a GitHub token.

**Size.** Five searches of 30 issues each (MCP SDK, bun, vscode, rust, next.js):

The [benchmark](bench/compare/compare.ts) checks whether issue numbers, title prefixes, assignee
logins and total counts appear in the output. This measures selected values visible on the first
call. It does not verify every field or whether each value is attached to the right issue.

| | Tokens | Facts visible to the agent |
|---|---|---|
| Raw JSON | 373,363 | 100% |
| ContextQuant | 37,883 (−90%) | 90%; the rest declared and one call away |
| [mcp-trunc-proxy](https://github.com/marco-jardim/mcp_trunc_proxy) | 9,165 | ~3%; the rest behind its grep tool |
| [headroom](https://github.com/headroomlabs-ai/headroom) | 312,290 | 99%; compressed 2 of the 5 |

The reference server pretty-prints. Against the same JSON minified (324,727 tokens) the saving is
88%, so whitespace is a small part of it.

**Overhead.** Shaping one captured result (215–302 KB) takes a median of 92–147 ms under Bun 1.3 and
122–191 ms under Node 26, on an Apple M4 Pro (warm tokenizer, 21 runs each;
`bun bench/compare/compare.ts --latency`). On the largest, about 60 of the 147 ms is counting the raw
result's tokens for the stderr line and the "did it get smaller" check. The extra stdio hop through the
proxy isn't included.

**Accuracy.** 12 questions about two of those searches, graded in code, 3 runs each, on Claude Haiku,
Claude Sonnet and Gemini 3.8 Flash (`eval/github-agent.ts`, results in `eval/results/`).

**Without a shell**, the clients saved large raw responses to files. Claude could not open
those files (0/72). Flash used agy's file reader to answer 19/36. The comparison includes
the effect of giving the agent access to the data. The “confidently wrong” column follows
the original review of the [saved answers](eval/results/github).
The automated summary labels some explicit refusals as wrong when the last paragraph
doesn't match its abstention check.

| | Correct | Confidently wrong | What reached the model |
|---|---|---|---|
| Raw JSON | 19/108 | 0 | A file path: Claude couldn't open it, Flash read parts of it with agy's file reader |
| **ContextQuant** | **105/108** | **0** | ~8k tokens inline, cuts declared, a recovery tool |
| mcp-trunc-proxy | 93/108 | 6 | A preview and a grep tool; its grep returns JSON lines without saying which record they belong to |

**With a read-only shell** (`jq`, `grep`, `head`…), the original comparison ran each question
three times on each of the two Claude models.
The saved logs also include a fourth Haiku repeat for raw and ContextQuant from a later budget
experiment, so `bun eval/github-agent.ts summary` includes more runs for those two settings.

| | Correct | Turns (Sonnet) | Cost, all runs |
|---|---|---|---|
| Raw JSON | 71/72 | 3.9 | **$1.22** |
| ContextQuant | 71/72 | **2.7** | $2.97 |
| mcp-trunc-proxy | 71/72 | 7.0 | $2.41 |

With a shell, raw is cheapest: the big result stays in a file and `jq` pulls out only what's needed,
while ContextQuant's ~8k tokens sit in the context and are re-read every turn. A smaller budget didn't
fix that. The sample covers only [12 questions](eval/github-agent.ts) from two searches.

## Compared to other tools

| | What it reduces | How |
|---|---|---|
| **ContextQuant** | JSON tool results from any MCP server | Picks fields, prints shared values once, declares every cut, recovery tool |
| [mcp-trunc-proxy](https://github.com/marco-jardim/mcp_trunc_proxy) | Large MCP tool results | Stores them, returns head/tail lines and a grep tool |
| [headroom](https://github.com/headroomlabs-ai/headroom) | All agent context: JSON, code, logs, history | Content-aware compressors, originals retrievable |
| [rtk](https://github.com/rtk-ai/rtk) | Shell command output | Per-command filters |
| [TOON](https://github.com/toon-format/toon) | JSON in prompts | A more compact notation for the same data |

## Code map

```
src/
  proxy.ts      MCP proxy: wraps a server, shapes each result, serves contextquant_more
  shape.ts      the core: records → kept fields → budget → header + rows
  auto.ts       automatic field choice (what counts as long text or a machine link)
  tokens.ts     token counting (o200k)
  cli.ts        command line: proxy, and shape (one saved result through the proxy's path)
  index.ts      library entry point
bench/compare/  captured GitHub results, replayed to compare tools by tokens (and --latency)
  recover.ts    scripted MCP client that follows a paging hint and verifies the answer
bench/usecases.ts  synthetic fixtures for other APIs (logs, SQL, OLAP, kubectl, Sentry, Stripe, traces)
eval/           agent accuracy eval on the replayed results
test/           unit, stress and end-to-end proxy tests
install.sh      build and install the standalone proxy
```

Also usable as a library from JavaScript: `import { shape } from "contextquant"`, then
`shape(responseText, { fields: "auto", maxTokens: 4000 })`. That works from a package built from this
repo (`bun run build:node`, then `npm pack`), not from 0.3.1 on npm, which has no library entry point.
No TypeScript declarations are shipped.

## Development

Needs [Bun](https://bun.sh) 1.1+.

```bash
bun install
bun test                     # unit, stress and end-to-end proxy tests
bunx tsc --noEmit -p .
bun bench/compare/recover.ts  # read the last issue through two local MCP calls
bun src/cli.ts shape bench/compare/payloads/vscode-bugs.txt --tool search_issues   # what the agent would get
bun bench/usecases.ts        # synthetic fixtures for other APIs, with key-field checks
bun bench/compare/compare.ts # replay the captured GitHub results (capture.ts re-captures live)
bun bench/compare/compare.ts --latency
bun run build:node           # dist/cli.js and dist/index.js, for Node
```

## Status

The last release is v0.3.1. Feature development is paused. The [silent-trimming comparison](test/silent-arm.test.ts)
removes both the omission notices and the recovery tool. It has unit tests but no agent results yet.

The repo is ahead of npm. `npx -y contextquant` runs 0.3.1, which still has the commands removed here
(`cq gateway`, `cq gen`, `cq bench`, and the ID-alias and TSV options of `cq shape`) and lacks the
changes made since. This checkout adds recovery for
sibling lists with `path`, escaping for note lines, support for keys that contain dots,
pass-through for columnar results, and a library entry point.

The first version was a C dictionary compressor ([`only-c` branch](https://github.com/khankaif/ContextQuant/tree/only-c)).
On the payment fixture, token counts fell 4.2% with cl100k and rose 1.6% with o200k.
The inconsistent result led to the current field selection approach.

## License

MIT
