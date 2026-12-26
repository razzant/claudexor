---
"@claudexor/schema": patch
"@claudexor/orchestrator": patch
"@claudexor/control-api": patch
"@claudexor/cli": patch
---

Stop showing a subscription run's list price as money spent when the run is interrupted before its first settlement.

Such a run has only the amounts its harness reported, and all of them were added up as spend. Each amount is now read as what it was reported to be, or by the login its attempt declared at its start: an API key's amount is paid, and a subscription login's is of unknown meaning unless its origin is stated. If every amount is a paid charge, their sum is shown as estimated spend. If any amount is a list-price valuation or of unknown meaning, the run's spend, controllable spend and remaining budget are unknown instead of a number. Valuations are shown only as valuation, and their total is unknown too when an amount beside them has no known meaning. An amount written to the log just before the interruption now counts too, and none counts twice.

Thread history reads only the end of a long event log. When that end holds no settlement and no decision record states the run's total, known or unknown, its spend is now unknown and its `evidence` is `incomplete`, instead of the sum of whatever amounts the end happened to contain.

Run details now list what each attempt of such a run reported, in the existing `attemptExecution`: paid cash, list-price valuation and amounts of unknown meaning, side by side. An attempt that reported nothing has no amounts instead of a zero. Until now this list came only from the telemetry file. It is now built from the run's events when that file does not exist, as after an interruption before it was written.

A decision record that states an unknown total now gives `cashKnowledge: "unknown"`, with the decision as its source, even when the events do not, or carry an older exact figure.

Live progress in the CLI calls an amount `spend` only when it is a paid charge. A list-price valuation, an amount of unknown meaning and the parts of a review panel's total are each named, and a row from an older engine is a `reported cost`.

API clients get `cashKnowledge` as `estimated` or `unknown` for a run that has not settled anything, live or interrupted, once an amount states its meaning. A Delegate parent keeps the full amount reserved only for a child whose spend and controllable spend are both unknown. Once anything has settled, a run keeps reading its last settlement as before, so work cut after that settlement is still not in its figures. Settled runs and decisions with a known total are read as before. So are complete older logs that recorded neither the origin of an amount nor its login; one that recorded a subscription login without an origin now reads as unknown.
