# Pi Tavily Search

Personal maintenance repository for the existing `tavily_search` Pi extension.
No Pi core or third-party package source is modified.

## Deployment

The deployed extension is `~/.pi/agent/extensions/tavily-search.ts`.
Copy this repository's `tavily-search.ts` to that path and run `/reload` in Pi.
The extension uses Pi's bundled SDK; no separate SDK installation is required.

## Credentials

Credentials live only in `~/.pi/agent/tavily-api-keys.json`, outside this repository.
If `PI_CODING_AGENT_DIR` is set, the file is read from that agent directory instead.
Its shape is an object with an `apiKeys` array of non-empty strings.

Do not commit the real key file, credentials, or session transcripts. Use user-private
filesystem permissions. The key file is read on every search request, so subsequent
key changes do not require a plugin reload.

## Behavior

- A nonempty `start_date` or `end_date` takes precedence over `time_range`. Blank date fields are omitted. The extension resolves this before the first HTTP request.
- Results include each source's rank, available publication date, title, URL and full Tavily `content` in source order. Punctuation, signs, versions, numbers and table line breaks stay intact. Exactly identical snippets within one response refer to the first occurrence. Different snippets at the same URL stay separate.
- Answers, images, favicons and usage are shown when present. Internal scores, request IDs and the response envelope stay out of the model context. Ordinary results require no temporary file or extra tool call.
- Rotates the starting key between requests and attempts each configured key at most once per request.
- Retries authentication, quota/rate-limit, transient server, network and timeout failures.
- Rejects non-retryable HTTP failures immediately, including invalid request parameters.
- Propagates user cancellation, uses a 120-second timeout per attempt, and redacts Tavily keys in HTTP errors.

## Reading additional material

When Tavily returns `raw_content`, the matching source includes a `page[offset+limit]` reference. For `page[17+6]`, use the report path with Pi's `read` tool, `offset=17` and `limit=6`. These numbers are the one-based starting line and line count.

If the inline results exceed Pi's default output limit of 50 KiB or 2,000 lines, the extension keeps complete leading entries and supplies the starting line of the remaining entries in the same file. The report wraps very long lines every 1,024 Unicode code points so `read` can page through them.

Pi removes these files at normal session shutdown, including `/reload` and session changes. Saved transcripts retain inline results. Temporary paths expire on shutdown.

## Focused test

With Node 24 and Pi installed globally via npm, run `node --test test/search-output.test.mjs`. This exercises the installed Pi loader and `read` tool with offline search fixtures.

Keep real search results, local settings and credentials out of this repository.
