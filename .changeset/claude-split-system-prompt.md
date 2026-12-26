---
"@claudexor/schema": minor
"@claudexor/harness-claude": minor
"@claudexor/harness-codex": patch
---

A caller of the opt-in Claude Code model source can now keep its instructions cached in two parts. The new optional `options.cacheSystemMessages` says how many of the leading system and developer messages change least. The system prompt is cut after them and each part gets a cache breakpoint of its own, so a change in the later ones, or a new history, no longer costs the earlier ones. The model reads the same text with blank lines at the cut, and a request without the option is sent as before.

Send it only if the model's `supportedOptions` lists it: that needs Claude Code 2.1.355 or later, and older engines and Codex refuse the field. Decide on it when a conversation starts: a step that adds or drops it writes the whole prompt again once. On a direct connection to Anthropic, Claude Code would mark the first part with `scope: "global"`; Claudexor turns that off for such a step with the CLI's documented `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`, so both parts are ordinary cache entries. An administrator's managed policy outranks Claudexor: where one turns this variable off, for example with `0` or an empty string, the scope comes back, so do not send the option there. This was checked with the stock CLI against a loopback provider; real cache hits and one-hour writes on a subscription have not been measured.

Beside a `CLAUDE_CODE_EXTRA_BODY` that sets `cache_control` itself, a step is now sent without the breakpoint of `cachePrefixMessages` or the cut of `cacheSystemMessages`, because the provider would refuse a fifth breakpoint; `promptCacheTtl` still applies. On Windows, native cache controls such as `DISABLE_PROMPT_CACHING` count in any spelling of their names. If Claude Code is replaced while its version is checked for a cache option, the step stops before anything is sent.

A Claude Code model operation that ends in an API error now has the outcome `unknown` when its result counts any tokens, or when Claude Code announced a compaction of its own, and nothing stronger shows that a reply began. It could be reported as `failed` with no generation started, and so retryable, after a reply that broke off while the model was thinking or after a summary request for that compaction. With a reply already seen the outcome stays `incomplete`. A content refusal is no such error: it stays `failed` and is not retried.
