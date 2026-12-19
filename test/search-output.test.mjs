import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Exercise the installed Pi loader and native read tool with offline web fixtures.
const sdk = join(execSync("npm root -g", { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist");
const extension = fileURLToPath(new URL("../tavily-search.ts", import.meta.url));

async function fixture(t, respond) {
  const agent = await mkdtemp(join(tmpdir(), "pi-search-test-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agent, { recursive: true });
  });
  await writeFile(join(agent, "tavily-api-keys.json"), JSON.stringify({ apiKeys: ["one", "two"] }));
  const { loadExtensions } = await import(pathToFileURL(join(sdk, "core/extensions/loader.js")));
  const { createReadTool } = await import(pathToFileURL(join(sdk, "index.js")));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const params = JSON.parse(body);
    requests.push(params);
    return respond(params);
  });
  async function session() {
    const { extensions, errors } = await loadExtensions([extension], agent);
    assert.deepEqual(errors, []);
    const { tools, handlers } = extensions[0];
    assert.deepEqual([...tools.keys()], ["tavily_search"]);
    const tool = tools.get("tavily_search").definition;
    const close = () => handlers.get("session_shutdown")[0]({ reason: "quit" });
    t.after(close);
    return { search: (params) => tool.execute("test", params), close };
  }
  return { session, requests, read: createReadTool(agent) };
}

test("date selection never sends a relative period with either explicit date", async (t) => {
  const { session, requests } = await fixture(t, () => Response.json({ results: [] }));
  const { search } = await session();
  const common = { query: "example", max_results: 0, include_domains: ["example.org"], include_raw_content: false };
  const start_date = "2026-01-01", end_date = "2026-02-01", time_range = "year";
  for (const [input, expected] of [
    [{ time_range, start_date, end_date }, { start_date, end_date }],
    [{ time_range, start_date }, { start_date }],
    [{ time_range, end_date }, { end_date }],
    [{ time_range, start_date: "", end_date: "  " }, { time_range }],
    [{ start_date: ` ${start_date} `, end_date }, { start_date, end_date }],
    [{ time_range: "w" }, { time_range: "w" }],
    [{}, {}],
  ]) {
    const before = requests.length;
    const output = await search({ ...common, ...input });
    assert.deepEqual(requests.slice(before), [{ ...common, ...expected }]);
    assert.equal(output.content[0].text, "No matching sources.");
    assert.deepEqual(output.details, { count: 0 });
  }
});

test("ordinary results preserve complete evidence without a file or duplicate snippet", async (t) => {
  const content = "开".repeat(240) + "\n| GDP | -4.3% | +0.7 | v24.13.0 |\n" + "𠮷".repeat(300);
  const url = "https://example.org/" + "a".repeat(300);
  const title = "技术说明".repeat(50);
  const published_date = "2026-09-21";
  const other = "不同片段，增速 4.7%。";
  const data = {
    results: [
      { title, url, published_date, content, score: 0.123, raw_content: null },
      { title: "Mirror", url: "https://example.org/2", content },
      { title, url, content: other },
    ],
    request_id: "internal-id",
  };
  const { session } = await fixture(t, () => Response.json(data));
  const { search } = await session();
  for (const query of ["one", "two"]) {
    const result = await search({ query });
    const text = result.content[0].text;
    assert.deepEqual(result.details, { count: 3 });
    assert.equal(text.split(content).length, 2);
    assert.ok(text.includes(`${published_date} ${title}\n${url}\n${content}`));
    assert.ok(text.includes("https://example.org/2\nSame snippet as [1]"));
    assert.ok(text.includes(`${url}\n${other}`));
    assert.doesNotMatch(text, /internal-id|0\.123|raw_content|read \[/);
  }
});

test("requested extras and paged raw text remain accessible across concurrent searches", async (t) => {
  const page = "🎼文".repeat(14000);
  const data = {
    answer: "Answer: 3.14%",
    results: [
      { title: "A", url: "https://example.org/a", content: "a1", raw_content: page },
      { title: "B", url: "https://example.org/b", content: "b2", raw_content: "second\npage", favicon: "https://example.org/icon" },
    ],
    images: [{ url: "https://example.org/image", description: "image-text" }], usage: { credits: 1 },
  };
  const { session, read } = await fixture(t, () => Response.json(data));
  const a = await session();
  const b = await session();
  const params = { query: "fixture", include_answer: true, include_raw_content: "text", include_images: true, include_image_descriptions: true, include_favicon: true, include_usage: true };
  const [first, second, other] = await Promise.all([a.search(params), a.search(params), b.search(params)]);
  const { path } = first.details;
  assert.notEqual(path, second.details.path);
  assert.notEqual(dirname(path), dirname(other.details.path));
  const text = first.content[0].text;
  assert.ok(text.includes(path));
  for (const part of [data.answer, "image-text", "credits", "https://example.org/icon", "a1", "b2"]) assert.ok(text.includes(part));
  assert.doesNotMatch(JSON.stringify(first), /🎼|second/);
  const spans = [...text.matchAll(/page\[(\d+)\+(\d+)\]/g)].map(([, offset, limit]) => ({ path, offset: +offset, limit: +limit }));
  assert.equal(spans.length, 2);
  const lines = (await readFile(path, "utf8")).split("\n");
  assert.equal(lines.slice(1, spans[0].limit).join(""), page);
  const chunk = await read.execute("read", { ...spans[0], limit: 3 });
  assert.match(chunk.content[0].text, /^## Page 1\n🎼文/);
  const source = await read.execute("read", spans[1]);
  assert.match(source.content[0].text, /^## Page 2\nsecond\npage/);
  await a.close();
  await assert.rejects(access(dirname(path)), { code: "ENOENT" });
  await access(other.details.path);
  await b.close();
  await assert.rejects(access(dirname(other.details.path)), { code: "ENOENT" });
});

test("overflows preserve source boundaries and point to the remaining text", async (t) => {
  const { session, read } = await fixture(t, ({ query }) => Response.json({ results: [
    { title: "First", url: "https://example.org/1", content: "full first snippet" },
    { title: "Long", url: "https://example.org/2", content: query === "lines" ? "data\n".repeat(2200) : "文".repeat(24000), raw_content: "raw page" },
    { title: "Last", url: "https://example.org/3", content: "last snippet" },
  ] }));
  const { search } = await session();
  for (const query of ["bytes", "lines"]) {
    const result = await search({ query, include_raw_content: true });
    const text = result.content[0].text;
    assert.ok(text.includes("full first snippet"));
    assert.doesNotMatch(text, /example.org\/2|last snippet/);
    const offset = +text.match(/More results from line (\d+)/)[1];
    const path = result.details.path;
    const output = await read.execute("read", { path, offset, limit: 4 });
    assert.match(output.content[0].text, /^## Remaining results\n\[2\] Long/);
    assert.ok((await readFile(path, "utf8")).endsWith("last snippet"));
  }
});

test("invalid responses and HTTP 400 never repeat a paid request", async (t) => {
  const { session, requests } = await fixture(t, ({ query }) => query === "invalid" ? new Response("invalid JSON") : new Response("bad parameter", { status: 400 }));
  const { search } = await session();
  await assert.rejects(search({ query: "invalid" }), SyntaxError);
  await assert.rejects(search({ query: "bad" }), /HTTP 400/);
  assert.equal(requests.length, 2);
});
