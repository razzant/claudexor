---
"@claudexor/delivery": patch
"@claudexor/cli": patch
---

Pin the publication scanner to Betterleaks 1.10.1 (GHSA-93cv-92xc-php5). The scanner now reads history with isolated Git configuration during `pr` delivery and CI. The pinned binaries are built with Go 1.27.4.

The six archive and binary digests are the official v1.10.1 assets (release commit `39d5bdcf`). The SBOM entries, bundled-copy provenance and the provisioned path (`<config root>/tools/betterleaks/1.10.1/<platform>/`) follow the pin; a copy prepared for 1.9.0 is no longer found, so `claudexor scanner prepare` must be run again on npm installs.

The scanner now reports an incomplete history scan through its exit code, even if it wrote a partial report. Claudexor rejects that report. Use a complete clone for PR delivery if the repository declares a partial-clone format extension or is missing objects needed for history. The scanner also refuses Git metadata beyond its copy budget (including 512 MiB total or 100,000 entries).

The scan keeps the path coverage it had with 1.9.0: its config supplies 1.9.0's default path prefilter, so the Bun lockfile exemption added in 1.10 does not apply; the rules and finding filters are the pinned 1.10.1 defaults.

The scan's own temporary folder now contains the scanner's private Git metadata so the existing cleanup covers it after a timeout. A relative `CLAUDEXOR_BETTERLEAKS_PATH` is made absolute before its digest is checked, and that absolute path is the one that runs.
