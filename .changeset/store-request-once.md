---
"claudexor": patch
---

Every accepted request is now stored once. The engine used to keep a second full copy of each run's request, and another one for every message sent to a running run, inside its event stream; on a busy installation those copies took about 29 GB. After an update the daemon checks the existing copies larger than 64 KiB against the original requests in the background and removes the ones that match; smaller copies stay in the database until their runs leave. Nothing else about a run changes. In `GET /v2/global/events` and `GET /v2/projects/:id/events`, a new `command.accepted` event names its request by `paramsSha256` and `paramsBytes` instead of repeating it, and an older one may take either form: an integration that copied requests out of this stream has to keep the ones it sends. A started run still states its request in its `context/task.yaml` artifact.
