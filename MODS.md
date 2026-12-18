# Pi Tavily Search

`tavily-search.ts` keeps the `tavily_search` parameters and rotating API key logic. Search responses are presented as a compact index with a reference to a session-local text report. The index includes stable, one-based `read` ranges for each source, its optional page text, answers, images and metadata. Pi tool details store only the report path and result count.

Source excerpts preserve up to 300 Unicode code points of normalized `content`. Longer excerpts take 100 each from the beginning, center and end, marking only omitted spans with an ellipsis. The report retains the entire source.

Each extension instance owns its temporary directory. Concurrent searches write separate files. `session_shutdown` removes that directory. Parsing and saving happen outside the request retry loop so local errors never repeat a paid search.
