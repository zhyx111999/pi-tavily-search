import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Use the installed Pi loader and read tool. All web responses are local fixtures.
const sdk = join(execSync("npm root -g", { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist");
const extension = fileURLToPath(new URL("../tavily-search.ts", import.meta.url));

test("Tavily returns an index and supports selective reads for one session", async (t) => {
  const agent = await mkdtemp(join(tmpdir(), "pi-search-test-"));
  t.after(() => rm(agent, { recursive: true }));
  process.env.PI_CODING_AGENT_DIR = agent;
  await writeFile(join(agent, "tavily-api-keys.json"), JSON.stringify({ apiKeys: ["one", "two"] }));
  const { loadExtensions } = await import(pathToFileURL(join(sdk, "core/extensions/loader.js")));
  const { createReadTool } = await import(pathToFileURL(join(sdk, "index.js")));
  const read = createReadTool(agent);
  const page = "🎼文".repeat(14000);
  const head = "开".repeat(100);
  const middle = "𠮷".repeat(100);
  const tail = "尾".repeat(100);
  const full = head + "收尾。" + "左".repeat(80) + "，开" + middle + "合；" + "右".repeat(80) + "！开始" + tail;
  const sample = {
    query: "fixture",
    results: [
      { title: "一", url: "https://example.org/1", content: full, raw_content: page },
      { title: "二", url: "https://example.org/2", published_date: "2026-09-21", content: "second\r\nmultiline" },
    ],
    answer: "B".repeat(300) + "answer-tail",
    images: [{ url: "https://example.org/picture", description: "image-text" }],
    usage: { credits: 1 },
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const params = JSON.parse(body);
    requests.push(params);
    if (params.query === "invalid") return new Response("invalid JSON");
    if (params.query === "empty") return Response.json({ results: [] });
    return Response.json(sample);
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

  const a = await session();
  const b = await session();
  const params = { query: "fixture", include_raw_content: "text", include_images: true, include_usage: true };
  const [first, second, other] = await Promise.all([a.search(params), a.search(params), b.search({ query: "empty" })]);
  const { path } = first.details;
  assert.deepEqual(requests[0], params);
  assert.deepEqual(first.details, { path, count: 2 });
  assert.notEqual(path, second.details.path);
  assert.notEqual(dirname(path), dirname(other.details.path));
  assert.match(other.content[0].text, /No matching sources/);
  const index = first.content[0].text;
  assert.doesNotMatch(index, /左|右|answer-tail|image-text|🎼|credits/);
  assert.ok(index.includes(`\n${head}收尾\n开${middle}合\n开始${tail}\n`));
  assert.ok(index.includes("\nsecond multiline\n"));
  assert.ok(index.includes(path));
  assert.ok(index.includes("2026-09-21"));
  assert.ok(index.includes(sample.results[1].url));
  const spans = [...index.matchAll(/\[(\d+)\+(\d+)\]/g)].map(([, offset, limit]) => ({ path, offset: +offset, limit: +limit }));
  assert.equal(spans.length, 6);
  const source = await read.execute("read", spans[3]);
  assert.match(source.content[0].text, /^## Source 2\n/);
  assert.match(source.content[0].text, /second\nmultiline/);
  assert.doesNotMatch(source.content[0].text, /🎼|image-text/);
  const lines = (await readFile(path, "utf8")).split("\n");
  const section = ({ offset, limit }) => lines.slice(offset, offset + limit - 1).join("");
  assert.equal(section(spans[0]), sample.answer);
  assert.ok(section(spans[1]).endsWith(full));
  assert.equal(section(spans[2]), page);
  assert.match(section(spans[4]), /image-text/);
  assert.match(section(spans[5]), /credits/);
  const chunk = await read.execute("read", { ...spans[2], limit: 3 });
  assert.match(chunk.content[0].text, /^## Page 1\n🎼文/);
  for (const [content, expected] of [
    [head + middle + tail, head + middle + tail],
    ["「新闻」：你好，世界！ A/B... C—D？", "新闻 你好 世界 A B C D"],
    ["| <`Node.js`> + v24.13.0 | 增长48.5% 🗜️ 👩‍💻 = $20 |", "Node js v24 13 0 增长48 5 20"],
    [head + middle + "x" + tail, head + middle + "\n" + tail],
    [head + "x" + middle + "y" + tail, head + "\n" + middle + "\n" + tail],
    [head + "句末。" + middle + "。" + tail, head + "句末 " + middle + " " + tail],
    ["A".repeat(98) + "," + "x".repeat(100) + "." + middle + "!" + "z".repeat(100) + "?" + tail,
      "A".repeat(98) + "\n" + middle + "\n" + tail],
    ["A".repeat(99) + "1.2 end." + "x".repeat(93) + middle + "y".repeat(100) + tail,
      "A".repeat(99) + "1 2 end\n" + middle + "\n" + tail],
  ]) {
    sample.results[0].content = content;
    const result = await a.search(params);
    const excerpt = result.content[0].text.split("https://example.org/1\n")[1].split("\n2. [")[0];
    assert.equal(excerpt, expected);
    assert.doesNotMatch(excerpt, /[\p{P}\p{S}\u200D\uFE0F]/u);
  }
  const beforeInvalid = requests.length;
  await assert.rejects(a.search({ query: "invalid" }), SyntaxError);
  assert.equal(requests.length, beforeInvalid + 1, "invalid payload must not retry paid searches");
  await a.close();
  await assert.rejects(access(dirname(path)), { code: "ENOENT" });
  await access(other.details.path);
  await b.close();
  await assert.rejects(access(dirname(other.details.path)), { code: "ENOENT" });
});
