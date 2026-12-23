---
"@claudexor/cli": patch
"@claudexor/control-api": patch
"@claudexor/daemon": patch
"@claudexor/util": patch
---

A delayed event-loop window now names its own three longest labeled sections and the time of its largest classes of work. The lifetime list of the 32 longest sections had stopped taking one-second sections after the first bad hour, so most long holds were logged without a cause. The sweeps of a retention pass that had no label are now counted as `retention.inventory`.
