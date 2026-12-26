---
"@claudexor/schema": minor
"@claudexor/daemon": minor
"@claudexor/orchestrator": minor
"@claudexor/control-api": minor
"@claudexor/cli": minor
---

Let Claude Code, Codex and Antigravity use the account whose weekly quota resets soonest first.

By default Claudexor picks the account with the most quota left, so quota that is about to renew can go unused unless you disable the other accounts by hand. Turn on the new order for one harness (`claude`, `codex` or `agy`) with `claudexor settings set harness.<id>.profile_order weekly_reset_first`, or with **Account order** in that harness's row in the macOS app's Settings. Automatic choices, and the switch to another account at a limit, then prefer the account whose current seven-day window resets soonest. Accounts whose week has not started or has no known reset follow in the usual order.

A pinned account stays pinned, and a thread keeps its account while that account is ready. A spent account, a refused login, a saved reserve, credits and budgets work as before. An account that recently refused the model waits behind the others, also when a run moves on at a limit. Without the setting accounts are chosen as before.

`claudexor accounts`, `claudexor profiles` and the app's next-up row name this order beside the account it picked. In the `--json` output of these commands and in the MCP `claudexor_accounts` result every `accountPools` entry now has an `order`. API clients get it only if they send `X-Claudexor-Account-Order: 1`; without the header the entries stay as they were. Under this order the `route.account.pool_selected` event of an ordinary pick also carries `weekly_resets_at`.

`GET` and `POST /v2/settings` now answer with `profileOrders` and a `profileOrder` for each harness, even when no order is set. The Zod DTOs of 6.11 and earlier drop these fields, but the JSON Schemas of those releases refuse them. If you validate the answers with these JSON Schemas, update them together with the engine.

An older engine refuses a config with this setting. Set the order back to `default`, which removes it, before you install one.
