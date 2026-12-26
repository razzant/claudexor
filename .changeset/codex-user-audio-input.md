---
"@claudexor/acp-server": minor
"@claudexor/cli": minor
"@claudexor/control-api": minor
"@claudexor/core": minor
"@claudexor/daemon": minor
"@claudexor/harness-agy": minor
"@claudexor/harness-claude": minor
"@claudexor/harness-codex": minor
"@claudexor/harness-raw-api": minor
"@claudexor/mcp-server": minor
"@claudexor/orchestrator": minor
"@claudexor/schema": minor
---

Carry native media on the selected route. Caller-owned Codex model operations preserve the order of audio, text and images in user messages and tool results. Use WAV, MP3, M4A, WebM audio or Ogg. A recording or image the Codex source cannot take, such as a 24-bit WAV, is refused before anything is sent as `unsupported_input`; its context names the message and part, a `reason` and `modelInput`, so a caller can ask again without it. The opt-in Claude Code model source carries inline PDFs on CLI 2.1.353 and later, and refuses a PDF or image it cannot take in the same form; a damaged image or one in a message role that takes none was `invalid_request` before. Discover inline input classes with `includeInputClasses=true` on the model sources account view. A caller can require fresh catalog proof before generation using `inputRequirements`; the Claude picker cannot supply it. The provider still decides whether it can serve the input.

Codex app-server supports native audio from 0.145.0 on models that declare it and requests original image detail from 0.155.0. With audio, Auto authentication never switches the run's own sends to API-key billing, including its long-thread summary and Deep Scan synthesis; built-in review is a separate request without the recording and follows `paid_fallback` and the paid budget. A run on the ready ChatGPT login is admitted at a $0 paid budget whatever paid for the previous one. Claude Code 2.1.353 and later receives PDFs inline alongside images. Antigravity print 1.6.1 and later offers verified PNG, PDF and MP4 copies through the model's file tools and reports observed reads. The official OpenAI Chat Completions endpoint takes inline WAV, MP3 and PDF separately from OpenRouter's video, audio and PDF support.

The CLI preserves the order of `--attach`, `--image` and `--attach-resource`. A single existing file takes precedence over a comma-separated list. Use `.weba` for WebM audio. The Mac app adds the official OpenAI route to the manual choices. ACP carries audio and embedded resources through daemon-owned uploads. Thread readers can request attachment labels on reopen. The CLI, the Mac app, ACP editors (live and when a session is reopened) and MCP run results warn when Antigravity was offered a file without observed read output; `--json` and run detail carry the count as `agyUnconfirmedAttachmentReadCount`. A live ACP turn shows that warning once, also when its event stream breaks or ends late. A prompt that points a program to the thread's earlier turns says that their files are not attached again.

Clients can request aggregate limits with `X-Claudexor-Attachment-Input-Limits: 1`. The handshake advertises `X-Claudexor-Failure-Codes: 3` for native input refusals and uncertain delivery. An uncertain delivery stops automatic replay, including a Plan's next harness, and keeps the vendor's own not-retryable refusal beside it. A Claude PDF turn refused before any model output, for example on a spent usage limit, still moves to the next account. It stays when the model had begun, by thinking alone too, when the CLI had begun to compact the conversation, when input tokens were counted beside the refusal, or when the CLI's output was cut short or partly unreadable. A PDF turn that finished without final text counts as delivered. The system prompt of the opt-in Claude model source stays the same when PDFs come and go.
