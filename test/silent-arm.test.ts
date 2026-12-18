import { expect, test } from "bun:test";
import { silentTrim } from "../eval/github-agent.ts";
import { ResponseStore, shapeToolText } from "../src/proxy.ts";

// The silent arm must differ from the cq arm only in what is declared: same rows, no notes about cuts.
const items = Array.from({ length: 30 }, (_, i) => ({
  url: `https://api.github.com/repos/a/b/issues/${i + 1}`,
  number: i + 1,
  title: `Crash ${i + 1}`,
  state: "open",
  assignee: null,
  body: "Steps to reproduce. ".repeat(60),
}));
const page = JSON.stringify({ total_count: 4647, items });

test("silent arm: the cq arm's rows and data, with every declaration removed", () => {
  const cq = shapeToolText(page, "search_issues", { budget_tokens: 600 }, new ResponseStore())!.text;
  const silent = silentTrim(page);
  const rows = (t: string) => t.split("\n").filter((l) => l.startsWith("{"));
  expect(rows(silent)).toEqual(rows(shapeToolText(page, "search_issues", {}, new ResponseStore())!.text));
  expect(silent.split("\n").filter((l) => l.startsWith("#"))).toEqual(["# total_count=4647", '# same in every record: state="open"']);
  expect(cq).toMatch(/left out fields|empty \(null\)|not shown|contextquant_more/);
  expect(silent).not.toMatch(/left out|empty|not shown|showing|contextquant|handle/);
});
