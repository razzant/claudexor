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
"@claudexor/orchestrator": minor
"@claudexor/schema": minor
---

Carry native media on the selected route. Caller-owned Codex model operations preserve the order of audio, text and images in user messages and tool results. Use WAV, MP3, M4A, WebM audio or Ogg; discover inline input classes with `includeInputClasses=true` on the model sources account view. A caller can require fresh, exact-account catalog proof before generation using `inputRequirements`. The provider still decides whether it can serve the input.

Codex app-server supports native audio from 0.145.0 on models that declare it and requests original image detail from 0.155.0. With audio, Auto authentication never switches to API-key billing. Claude Code 2.1.353 and later receives PDFs inline alongside images. Antigravity print 1.6.1 and later offers verified PNG, PDF and MP4 copies through the model's file tools and reports observed reads. The official OpenAI Chat Completions endpoint takes inline WAV, MP3 and PDF separately from OpenRouter's video, audio and PDF support.

The CLI preserves the order of `--attach`, `--image` and `--attach-resource`. A single existing file takes precedence over a comma-separated list. Use `.weba` for WebM audio. The Mac app adds the official OpenAI route to the manual choices. ACP carries audio and embedded resources through daemon-owned uploads. Thread readers can request attachment labels on reopen. The CLI and Mac warn when Antigravity was offered a file without observed read output.

Clients can request aggregate limits with `X-Claudexor-Attachment-Input-Limits: 1`. The handshake advertises `X-Claudexor-Failure-Codes: 3` for native input refusals and uncertain delivery. An uncertain delivery stops automatic replay, including in Plan.
