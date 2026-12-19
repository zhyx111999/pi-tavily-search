import { mkdtempSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool, getAgentDir, truncateHead, withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
const timeRange = StringEnum(["day", "week", "month", "year", "d", "w", "m", "y"] as const, {
  description: "Relative period. Omit with start_date or end_date. Explicit dates take precedence.",
});
const answerMode = Type.Union([Type.Boolean(), StringEnum(["basic", "advanced"] as const)]);
const rawContentMode = Type.Union([Type.Boolean(), StringEnum(["markdown", "text"] as const)]);

function requestBody(params: { query: string; start_date?: string; end_date?: string; [key: string]: unknown }) {
  const { query, time_range, start_date, end_date, ...options } = params;
  const text = query.trim();
  if (!text) throw new Error("Tavily query must not be empty");
  const start = start_date?.trim();
  const end = end_date?.trim();
  return JSON.stringify({
    ...options,
    query: text,
    start_date: start || undefined,
    end_date: end || undefined,
    time_range: start || end ? undefined : time_range || undefined,
  });
}

type SearchResponse = {
  results: {
    title: string;
    url: string;
    published_date?: string | null;
    content?: string | null;
    raw_content?: string | null;
    favicon?: string | null;
  }[];
  answer?: string | null;
  images?: unknown[];
  usage?: unknown;
};

// Store large extras separately. Ranges are one-based, as expected by Pi's read tool.
function appendSection(lines: string[], label: string, text: string): string {
  const start = lines.length;
  lines.push(`## ${label}`);
  for (const line of text.split(/\r\n?|\n/)) {
    if (line.length <= 1024) {
      lines.push(line);
    } else {
      for (const chunk of line.matchAll(/.{1,1024}/gsu)) lines.push(chunk[0]);
    }
  }
  return `[${start + 1}+${lines.length - start}]`;
}

function searchReport({ results, answer, images, usage }: SearchResponse) {
  const lines: string[] = [];
  const blocks: string[] = [];
  const snippets = new Map<string, number>();
  if (answer) blocks.push(`Answer\n${answer}`);
  for (const [i, hit] of results.entries()) {
    const id = i + 1;
    const header = [`[${id}]`, hit.published_date, hit.title];
    if (hit.raw_content) header.push(`page${appendSection(lines, `Page ${id}`, hit.raw_content)}`);
    const source = [header.filter(Boolean).join(" "), hit.url];
    if (hit.content) {
      const first = snippets.get(hit.content);
      if (first === undefined) {
        snippets.set(hit.content, id);
        source.push(hit.content);
      } else {
        source.push(`Same snippet as [${first}]`);
      }
    }
    if (hit.favicon) source.push(`Icon ${hit.favicon}`);
    blocks.push(source.join("\n"));
  }
  if (!results.length) blocks.push("No matching sources.");
  if (images?.length) blocks.push(`Images\n${JSON.stringify(images)}`);
  if (usage != null) blocks.push(`Usage ${JSON.stringify(usage)}`);
  return { blocks, lines };
}

class SearchFiles {
  private directory?: string;
  private sequence = 0;

  async save(body: string, signal?: AbortSignal) {
    const data: SearchResponse = JSON.parse(body);
    if (!Array.isArray(data.results)) throw new Error("Tavily response is missing the results array");
    const { blocks, lines } = searchReport(data);
    const count = data.results.length;
    const text = blocks.join("\n\n");
    if (!lines.length && !truncateHead(text).truncated) {
      return { content: [{ type: "text" as const, text }], details: { count } };
    }

    this.directory ??= mkdtempSync(join(tmpdir(), "pi-tavily-"));
    const path = join(this.directory, `${++this.sequence}.txt`);
    const link = `read [offset+limit] ${path}`;
    let output = `${text}\n\n${link}`;
    if (truncateHead(output).truncated) {
      // Preserve complete leading results and put the remainder in the same report.
      const footer = `More results from line ${lines.length + 1}\n${link}`;
      const visible: string[] = [];
      for (const block of blocks) {
        if (truncateHead([...visible, block, footer].join("\n\n")).truncated) break;
        visible.push(block);
      }
      appendSection(lines, "Remaining results", blocks.slice(visible.length).join("\n\n"));
      output = [...visible, footer].join("\n\n");
    }
    await withFileMutationQueue(path, () => writeFile(path, lines.join("\n"), { signal }));
    return { content: [{ type: "text" as const, text: output }], details: { path, count } };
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
    "Search the web. Returns ranked links, dates when available and complete Tavily snippets. Only extra pages and oversized results need read.",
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
    if (signal?.aborted) throw new Error("Tavily search cancelled");
    const bodyToSend = requestBody(params);
    const apiKeys = loadApiKeys();
    const startIndex = nextKeyIndex % apiKeys.length;
    nextKeyIndex = (startIndex + 1) % apiKeys.length;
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
          body: bodyToSend,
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
