---
"claudexor": patch
---

Every accepted request is now stored once. The engine used to keep a second full copy of each run's request, and another one for every message sent to a running run, inside its event stream; on a busy installation those copies took about 29 GB. After an update the daemon checks the existing copies against the original requests in the background and removes the ones that match; nothing else about a run changes. In `GET /v2/global/events` and `GET /v2/projects/:id/events`, a `command.accepted` event now names its request by `paramsSha256` and `paramsBytes` instead of repeating it; a started run states the request in its `context/task.yaml` artifact.
