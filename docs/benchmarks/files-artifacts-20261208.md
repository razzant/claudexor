# Files artifact lookup comparison, 2026-12-08 (#815)

Measurements from kazzand's PR #816. On its large synthetic directory result,
the median of six warm lookups went from 1,543 to 95 ms. The first lookup went
from 1,641 to 1,794 ms. Each lookup still reads and hashes the whole UTF-8
manifest. These are bulk projection timings, not end-to-end download times.

Base: `ebd7b77fe14946363a13786070c5209d7274d7a5`. The final candidate measured
below is `26c4ab7edbd4c8ec13270061bfc29caf65fa92da`. The later change to keep the
computed digest as the index key was not benchmarked separately. See the
[directory execution contract](../ARCHITECTURE.md#directory-execution).

## Reproduction

Build the base and candidate in separate directories with the same Node and
pnpm versions:

```sh
pnpm install --frozen-lockfile
pnpm build
```

From the candidate, pass the roots of both builds to the benchmark. Use a new
directory for optional raw GC logs.

```sh
mkdir -p "${TMPDIR:-/tmp}/files-artifact-gc"
MANIFEST_BENCH_GC_LOG_DIR="${TMPDIR:-/tmp}/files-artifact-gc" \
  node scripts/benchmark-files-artifacts.mjs "$BASE_BUILD" "$PWD" 346322 2048
```

The script generates two deterministic manifests in a temporary directory.
Each has 346,322 entries, 380,955 unique artifact references and 195,175,607
bytes with the default settings. It materializes the sampled preimage and
output files, including binary bytes. The other references provide realistic
manifest validation and indexing work. Runs share the same generated files.
Cold refers to the index state at the first request.

Each variant and scenario runs in a new Node process with the same old-space
setting and a dedicated worker isolate. Timings cover the built
`projectBulkJob` call, excluding worker startup, transport, and the subsequent
file stream. The script also calls the built streamer, checks bytes and ETag
for each preimage and output, then compares those results across builds.
The mixed sequence warms A, downloads from B, downloads from A again, then
reads B's run detail with a matching saved operator decision. The script
checks that the detail invokes the full manifest reader, presents the bound
decision and is byte-identical across builds.

The child reports process high-water RSS, which includes both isolates.
The worker samples its own heap at job and schema boundaries and reports its
heap after two explicit collections. V8 GC events provide additional heap
samples from within the parse. The sampled maxima are lower bounds on the
instantaneous heap peak. Explicit collection occurs outside measured jobs.
The HTTP and real bulk worker transport regressions live in
`packages/control-api/src/files-artifact-index.test.ts`.

## In-bound manifests

macOS arm64, Node 24.22.3, 48 GiB host RAM and a 2,048 MiB old-space setting
for both builds. The observed V8 heap limit was 2,240 MiB per worker. Each
comparison was a single pass. The initial comparison predates the over-bound
handling described below. The final comparison ran with builds and test suites
in this workspace paused. Timings vary with host and filesystem activity.

| Bulk projection (ms) | Initial base | Initial candidate | Final base | Final candidate |
| --- | ---: | ---: | ---: | ---: |
| Sequential, first lookup | 2,603 | 2,552 | 1,641 | 1,794 |
| Sequential, median of six following lookups | 2,324 | 144 | 1,543 | 95 |
| Mixed, first lookup of A | 2,314 | 2,635 | 1,623 | 1,795 |
| Mixed, second lookup of A | 2,269 | 181 | 1,541 | 92 |
| Mixed, B after A | 2,276 | 2,576 | 1,553 | 1,710 |
| Mixed, A after B | 2,289 | 2,517 | 1,546 | 1,729 |
| Mixed, detail of B with a saved decision | 2,248 | 2,342 | 1,552 | 1,605 |

The sequential case validated the schema seven times at base and once with the
index. Each warm lookup still read and hashed the entire UTF-8 manifest. Both
scenarios completed and produced equal artifact and detail output.

| Final memory (MiB) | Sequential base | Sequential candidate | Mixed base | Mixed candidate |
| --- | ---: | ---: | ---: | ---: |
| Child process peak RSS | 2,179.5 | 2,157.0 | 2,187.1 | 2,194.1 |
| Worker heap maximum sampled at GC | 1,382.7 | 1,362.8 | 1,384.6 | 1,423.4 |
| Worker heap after final collection | 27.1 | 127.1 | 27.2 | 125.7 |

The default fixture's 147.5 MiB of index accounting fits the 256 MiB bound.
The retained heap increase was about 100 MiB. In the final mixed comparison the
measured worker sample was about 817 MiB below its reported heap limit, and
process peak RSS rose by 6.9 MiB. The initial mixed comparison showed a 20.5 MiB
increase in peak RSS. Longer manifests and smaller heaps can produce different
results. Alternating manifests evict each other and pay the cold index build
cost. Apply, discard and the full reader used for decision validation still
require the complete manifest.

In the initial qualification both scenarios also completed with 1,536 MiB old
space and produced identical outputs across builds. In the mixed scenario peak
process RSS was 1,869.5 MiB at base and 1,894.1 MiB on the candidate. The
candidate's maximum worker heap sample was 1,287.3 MiB against a reported heap
limit of 1,728 MiB.

## Over-bound manifests

Run the same command with `346322 3072 --oversize` to generate 320,544,171-byte
manifests with 279.0 MiB of index accounting.

A candidate variant that tried to build an index on every request took a mean
of about 7.8 s per projection over 11 artifact lookups against 5.4 s at base.
The sequential repeat medians were 8.2 s for that variant and 4.8 s at base.
This single comparison does not isolate the cost of index construction.

The final candidate remembers the over-bound digest and skips rebuilding the
index on repeated requests. Every request still validates the entire manifest.
Two comparisons ran sequentially with 3,072 MiB old space and produced
identical output across builds.

| Bulk projection (ms) | Run 1 base | Run 1 candidate | Run 2 base | Run 2 candidate |
| --- | ---: | ---: | ---: | ---: |
| Sequential, first lookup | 1,782 | 2,163 | 1,763 | 2,195 |
| Sequential, median of six following lookups | 1,706 | 1,678 | 1,720 | 1,713 |
| Mean over 11 artifact lookups across both scenarios | 1,726 | 1,841 | 1,742 | 1,873 |

The first attempt for a distinct digest can still do partial index work before
reaching the limit. The mixed sequence includes this cost again on eviction.
The benchmark uses the existing same-handle transfer and does not test
concurrent mutation during streaming.
