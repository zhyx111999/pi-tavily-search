# Pi Tavily Search

`tavily-search.ts` retains the `tavily_search` interface and rotating key logic. `requestBody` trims date fields and sends either explicit dates or a relative range. A nonempty date takes precedence. The serialized body is shared across attempts.

`searchReport` formats complete, ranked snippets with their dates, titles and links. Exact repeated snippets refer to their first occurrence within the response. The formatter preserves different snippets for a shared URL. It includes returned answers, images, favicons and usage.

`SearchFiles` creates a session-local file only for raw pages or results beyond Pi's output limits. It keeps leading entries intact and provides line ranges for `read`. Details contain the source count and, when present, the file path. Concurrent searches have separate files. `session_shutdown` removes the directory. Parsing and storage happen outside the HTTP retry loop.
