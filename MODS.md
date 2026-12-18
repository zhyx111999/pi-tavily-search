# Pi Tavily Search

`tavily-search.ts` keeps the `tavily_search` parameters and rotating API key logic. Search responses are presented as a compact index with a reference to a session-local text report. The index includes stable, one-based `read` ranges for each source, its optional page text, answers, images and metadata. Pi tool details store only the report path and result count.

`sourceExcerpt` samples about 100 characters each from the beginning, center and end when normalized `content` exceeds 300 characters. It finds nearby clause and sentence boundaries before replacing punctuation and symbols with spaces, merges overlapping samples and separates disjoint samples with newlines. The report retains the original text and symbols.

Each extension instance owns its temporary directory. Concurrent searches write separate files. `session_shutdown` removes that directory. Parsing and saving happen outside the request retry loop so local errors never repeat a paid search.
