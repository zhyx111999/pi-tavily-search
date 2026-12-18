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

- Keeps the full Search API parameter schema. Each response returns a short source index and the path to a session-local text report. Tool details contain only the path and source count.
- Preserves source order, available publication dates and links. Titles show up to 100 characters and the optional answer 240. Links longer than 240 characters are available in the report.
- Source excerpts replace punctuation and symbols with spaces, leaving words and digits in their original order. Above 300 normalized Unicode code points, the index samples about 100 each from the beginning, middle and end. Each cut uses the closest sentence or clause mark within 25 characters, then the closest space, then the original position. Equal distances favor retaining more text. Overlapping samples merge and separate samples use newlines. Read the report for exact text, numbers and version strings.
- Rotates the starting key between requests and attempts each configured key at most once per request.
- Retries authentication, quota/rate-limit, transient server, network and timeout failures.
- Rejects non-retryable HTTP failures immediately, including invalid request parameters.
- Propagates user cancellation, uses a 120-second timeout per attempt, and redacts Tavily keys in HTTP errors.

## Reading a source

Each `[offset+limit]` in the index uses the one-based line number and line count accepted by Pi's built-in `read` tool. For `[17+6]`, use the returned path with `offset=17` and `limit=6`. A separate `page[...]` range holds the page text when Tavily returns `raw_content`. Answers, images and response metadata also have their own ranges. Lines longer than 1,024 Unicode code points are wrapped so `read` can page through a long single-line response.

Pi removes the reports when the session shuts down normally, including on `/reload` or session changes. A conversation restored later can still show the short index but its temporary path will have expired.

## Focused test

With Node 24 and Pi installed globally via npm, run `node --test test/search-output.test.mjs`. This exercises the installed Pi loader and `read` tool with offline search fixtures.

Keep real search results, local settings and credentials out of this repository.
