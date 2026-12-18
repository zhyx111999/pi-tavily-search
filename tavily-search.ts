import { mkdtempSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool, getAgentDir, withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TAVILY_API_URL = "https://api.tavily.com/search";
const RETRYABLE_STATUS_CODES = new Set([401, 408, 429, 432, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 120_000;
let nextKeyIndex = 0;

// Read on every request so changing the private key file does not require a reload.
function loadApiKeys(): string[] {
  const configPath = join(getAgentDir(), "tavily-api-keys.json");
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    // JSON parser errors can contain secret input; never forward them to the model.
    throw new Error(`Cannot read Tavily key configuration: ${configPath}`);
  }

  if (!config || typeof config !== "object" || !("apiKeys" in config)) {
    throw new Error("Tavily key configuration must contain an apiKeys array");
  }
  const keys = config.apiKeys;
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string" && key.trim())) {
    throw new Error("Tavily apiKeys must be a non-empty array of non-empty strings");
  }
  return [...new Set(keys.map((key: string) => key.trim()))];
}

class TavilyHttpError extends Error {
  constructor(readonly status: number, body: string) {
    const safeBody = body.replace(/tvly-[A-Za-z0-9_-]+/g, "[REDACTED]").slice(0, 1000);
    super(`Tavily HTTP ${status}: ${safeBody}`);
  }
}

const searchDepth = StringEnum(["basic", "advanced", "fast", "ultra-fast"] as const);
const topic = StringEnum(["general", "news", "finance"] as const);
const timeRange = StringEnum(["day", "week", "month", "year", "d", "w", "m", "y"] as const);
const answerMode = Type.Union([Type.Boolean(), StringEnum(["basic", "advanced"] as const)]);
const rawContentMode = Type.Union([Type.Boolean(), StringEnum(["markdown", "text"] as const)]);

type SearchResponse = {
  results: {
    title: string;
    url: string;
    published_date?: string | null;
    content?: string | null;
    raw_content?: string | null;
  }[];
  answer?: string | null;
  images?: unknown[];
};

function singleLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function preview(text: string, length: number): string {
  const chars = Array.from(singleLine(text).slice(0, 2 * length + 1));
  return chars.length > length ? chars.slice(0, length).join("") + "…" : chars.join("");
}

function sourceExcerpt(content: string): string {
  const chars = Array.from(singleLine(content));
  const width = 100;
  const clean = (from: number, to: number) =>
    singleLine(chars.slice(from, to).join("").replace(/[\p{P}\p{S}\u200D\uFE0E\uFE0F\u20E3]+/gu, " "));
  if (chars.length <= 3 * width) return clean(0, chars.length);

  // Resolve cuts before stripping punctuation. On ties keep more of the passage.
  function cut(target: number, outward: 1 | -1) {
    let space: number | undefined;
    for (let distance = 0; distance <= 25; distance++) {
      for (const i of [target + outward * distance, target - outward * distance]) {
        const ch = chars[i];
        if (ch === " ") space ??= i;
        if (!/[\p{Sentence_Terminal},，、;；:：…—]/u.test(ch)) continue;
        if (/[.,:]/u.test(ch) && /\d/u.test(chars[i - 1]) && /\d/u.test(chars[i + 1])) continue;
        return i;
      }
    }
    return space ?? target;
  }

  const middle = Math.floor((chars.length - width) / 2);
  const gaps = [
    [cut(width, 1), cut(middle, -1)],
    [cut(middle + width, 1), cut(chars.length - width, -1)],
  ];
  const parts: string[] = [];
  let start = 0;
  for (const [end, next] of gaps) {
    // Nearby cuts can meet or overlap. Keep shared text only once.
    if (end >= next || !clean(end, next)) continue;
    parts.push(clean(start, end));
    start = next;
  }
  parts.push(clean(start, chars.length));
  return parts.filter(Boolean).join("\n");
}

// One-based offsets and line counts match Pi's read tool, including after wrapping.
function searchReport({ results, answer, images, ...metadata }: SearchResponse) {
  const lines: string[] = [];
  const index: string[] = [];
  function section(label: string, text: string) {
    const start = lines.length;
    lines.push(`## ${label}`);
    for (const line of text.split(/\r\n?|\n/)) {
      // A single minified page can otherwise exceed read's 50 KiB byte limit.
      if (line.length <= 1024) {
        lines.push(line);
      } else {
        for (const chunk of line.matchAll(/.{1,1024}/gsu)) lines.push(chunk[0]);
      }
    }
    return `[${start + 1}+${lines.length - start}]`;
  }

  if (answer) index.push(`${section("Answer", answer)} Answer — ${preview(answer, 240)}`);
  for (const [i, { content, raw_content, ...source }] of results.entries()) {
    const body = JSON.stringify(source, null, 2);
    const span = section(`Source ${i + 1}`, content ? `${body}\n${content}` : body);
    const raw = raw_content ? ` page${section(`Page ${i + 1}`, raw_content)}` : "";
    const url = source.url.length <= 240 ? source.url : "(long URL in file)";
    const title = [source.published_date, preview(source.title, 100)].filter(Boolean).join(" · ");
    const excerpt = content ? sourceExcerpt(content) : "";
    index.push(`${i + 1}. ${span}${raw} ${title}\n${url}${excerpt ? `\n${excerpt}` : ""}`);
  }
  if (!results.length) index.push("No matching sources.");
  if (images?.length) index.push(`${section("Images", JSON.stringify(images, null, 2))} ${images.length} images`);
  index.push(`${section("Metadata", JSON.stringify(metadata, null, 2))} Metadata`);
  return { text: lines.join("\n"), index: index.join("\n") };
}

class SearchFiles {
  private directory?: string;
  private sequence = 0;

  async save(body: string, signal?: AbortSignal) {
    const data: SearchResponse = JSON.parse(body);
    if (!Array.isArray(data.results)) throw new Error("Tavily response is missing the results array");
    const report = searchReport(data);
    this.directory ??= mkdtempSync(join(tmpdir(), "pi-tavily-"));
    const path = join(this.directory, `${++this.sequence}.txt`);
    await withFileMutationQueue(path, () => writeFile(path, report.text, { signal }));
    const text = `read [offset+limit] ${path}\n${report.index}`;
    return { content: [{ type: "text" as const, text }], details: { path, count: data.results.length } };
  }

  async clear() {
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}

const tavilySearch = (files: SearchFiles) => defineTool({
  name: "tavily_search",
  label: "Tavily Search",
  description:
    "Search the web. Excerpts strip punctuation and symbols and sample about 100 characters each from the start, middle and end. Use read [offset+limit] for exact text, numbers and page content.",
  promptSnippet: "Search the live web with Tavily using its full Search API",
  promptGuidelines: [
    "Use tavily_search when current web information, documentation, facts, or sources are needed.",
    "Use tavily_search include_domains or exclude_domains to constrain source selection when appropriate.",
    "Use tavily_search include_raw_content only when the answer needs page text beyond snippets.",
  ],
  parameters: Type.Object({
    query: Type.String({ description: "The search query." }),
    search_depth: Type.Optional(searchDepth),
    chunks_per_source: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
    max_results: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
    topic: Type.Optional(topic),
    time_range: Type.Optional(timeRange),
    start_date: Type.Optional(Type.String({ description: "Start date in YYYY-MM-DD format." })),
    end_date: Type.Optional(Type.String({ description: "End date in YYYY-MM-DD format." })),
    include_answer: Type.Optional(answerMode),
    include_raw_content: Type.Optional(rawContentMode),
    include_images: Type.Optional(Type.Boolean()),
    include_image_descriptions: Type.Optional(Type.Boolean()),
    include_favicon: Type.Optional(Type.Boolean()),
    include_domains: Type.Optional(Type.Array(Type.String())),
    exclude_domains: Type.Optional(Type.Array(Type.String())),
    country: Type.Optional(Type.String({ description: "Country code used to boost local results." })),
    auto_parameters: Type.Optional(Type.Boolean()),
    exact_match: Type.Optional(Type.Boolean()),
    include_usage: Type.Optional(Type.Boolean()),
    safe_search: Type.Optional(Type.Boolean()),
  }),

  async execute(_toolCallId, params, signal, onUpdate) {
    const query = params.query.trim();
    if (!query) throw new Error("Tavily query must not be empty");
    if (signal?.aborted) throw new Error("Tavily search cancelled");

    const apiKeys = loadApiKeys();
    const startIndex = nextKeyIndex % apiKeys.length;
    nextKeyIndex = (startIndex + 1) % apiKeys.length;
    const payload = Object.fromEntries(
      Object.entries({ ...params, query }).filter(([, value]) => value !== undefined),
    );
    let lastError: unknown;

    // Each request visits every configured key at most once, even under concurrency.
    for (let attempt = 0; attempt < apiKeys.length; attempt += 1) {
      if (signal?.aborted) throw new Error("Tavily search cancelled");
      const keyIndex = (startIndex + attempt) % apiKeys.length;
      const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      onUpdate?.({ content: [{ type: "text", text: `Searching Tavily (attempt ${attempt + 1})...` }], details: undefined });
      let body: string;
      try {
        const response = await fetch(TAVILY_API_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKeys[keyIndex]}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(payload),
          signal: requestSignal,
        });
        body = await response.text();
        if (!response.ok) throw new TavilyHttpError(response.status, body);
      } catch (error) {
        if (signal?.aborted) throw new Error("Tavily search cancelled");
        if (error instanceof TavilyHttpError) {
          if (!RETRYABLE_STATUS_CODES.has(error.status)) throw error;
          lastError = error;
        } else {
          lastError = new Error(timeoutSignal.aborted ? "Tavily request timed out" : "Tavily network request failed");
        }
        if (attempt + 1 < apiKeys.length) await delay(500, undefined, { signal });
        continue;
      }

      // Local parsing and file errors must not retry a successful paid search.
      return files.save(body, signal);
    }

    throw new Error(`Tavily search failed after ${apiKeys.length} key attempts: ${String(lastError)}`);
  },
});

export default function tavilyExtension(pi: ExtensionAPI) {
  const files = new SearchFiles();
  pi.on("session_shutdown", () => files.clear());
  pi.registerTool(tavilySearch(files));
}
