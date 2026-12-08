# Files artifact lookup benchmark (#815)

Build the baseline and candidate in separate directories with the same Node and
pnpm versions. The baseline for the measurements below is
`ebd7b77fe14946363a13786070c5209d7274d7a5`.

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

## Measured results

macOS arm64, Node 24.22.3, 48 GiB host RAM and a 2,048 MiB old-space setting
for both builds. The observed V8 heap limit was 2,240 MiB per worker.
The first comparison ran during the initial qualification. The second ran
after the over-bound correction, with builds and test suites paused in this
workspace. Each comparison is a single pass and timings vary with host and
filesystem activity.

| Bulk projection (ms) | Initial baseline | Initial candidate | Rerun baseline | Rerun candidate |
| --- | ---: | ---: | ---: | ---: |
| Sequential, first lookup | 2,603 | 2,552 | 1,641 | 1,794 |
| Sequential, median of six following lookups | 2,324 | 144 | 1,543 | 95 |
| Mixed, first lookup of A | 2,314 | 2,635 | 1,623 | 1,795 |
| Mixed, second lookup of A | 2,269 | 181 | 1,541 | 92 |
| Mixed, B after A | 2,276 | 2,576 | 1,553 | 1,710 |
| Mixed, A after B | 2,289 | 2,517 | 1,546 | 1,729 |
| Mixed, detail of B with a saved decision | 2,248 | 2,342 | 1,552 | 1,605 |

The sequential case validated the schema seven times at baseline and once
with the index. Each warm lookup still read and hashed the entire UTF-8 manifest.
Both scenarios completed and produced equal artifact and detail output.

| Rerun memory (MiB) | Sequential baseline | Sequential candidate | Mixed baseline | Mixed candidate |
| --- | ---: | ---: | ---: | ---: |
| Child process peak RSS | 2,179.5 | 2,157.0 | 2,187.1 | 2,194.1 |
| Worker heap maximum sampled at GC | 1,382.7 | 1,362.8 | 1,384.6 | 1,423.4 |
| Worker heap after final collection | 27.1 | 127.1 | 27.2 | 125.7 |

The default fixture's 147.5 MiB of index accounting fits the 256 MiB bound.
The retained heap increase was about 100 MiB. In the mixed rerun the measured
worker sample was about 817 MiB below its reported heap limit, and process
peak RSS rose by 6.9 MiB. The initial mixed run showed a 20.5 MiB increase in
peak RSS. Longer manifests and smaller heaps can produce different results.
Alternating manifests evict each other and pay the cold index build cost.
Apply, discard and the full reader used for decision
validation still require the complete manifest.

Both scenarios also completed during initial qualification with 1,536 MiB old
space and produced identical outputs across builds. In the mixed scenario peak
process RSS was 1,869.5 MiB at baseline and 1,894.1 MiB on the candidate. The
candidate's maximum worker heap sample was 1,287.3 MiB against a reported heap
limit of 1,728 MiB.

## Over-bound manifests

Run the same command with `346322 3072 --oversize` to generate 320,544,171-byte
manifests with 279.0 MiB of index accounting. In the initial comparison, when
the candidate attempted to build an index on every request, mean projection
time over 11 artifact lookups was about 5.4 s at baseline and 7.8 s with the
candidate. The sequential repeat median was 4.8 s and 8.2 s respectively. This
single comparison does not establish how much of the difference came from
index construction.

The corrected candidate remembers the over-bound digest and skips rebuilding
that index on repeated requests. Every request still validates the entire
manifest. Two reruns completed sequentially with 3,072 MiB old space and
produced identical output across builds.

| Bulk projection (ms) | Rerun 1 baseline | Rerun 1 candidate | Rerun 2 baseline | Rerun 2 candidate |
| --- | ---: | ---: | ---: | ---: |
| Sequential, first lookup | 1,782 | 2,163 | 1,763 | 2,195 |
| Sequential, median of six following lookups | 1,706 | 1,678 | 1,720 | 1,713 |
| Mean over 11 artifact lookups across both scenarios | 1,726 | 1,841 | 1,742 | 1,873 |

The first attempt for a distinct digest can still do partial index work before
reaching the limit. The mixed sequence includes this cost again on eviction.
The benchmark uses the existing same-handle transfer, including its window for
an in-place file mutation after verification.
