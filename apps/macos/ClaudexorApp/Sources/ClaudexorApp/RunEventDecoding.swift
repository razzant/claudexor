/**
 * Pure decoders from canonical run-event payloads (JSONValue) into UI domain
 * values: pending interactions, pipeline phases, activity titles, findings.
 * Extracted from AppModel.swift (INV-124 ratchet) — no state, no side effects.
 */
import Foundation
import ClaudexorKit

extension AppModel {
    /// Decode the canonical terminal `facts` carried by run.* events. The
    /// detail snapshot remains authoritative, but this receipt prevents a
    /// delayed/failed follow-up GET from flattening a known deadline into a
    /// generic cancellation on the live card.
    static func terminalOutcomeFacts(
        from payload: JSONValue,
        expectedLifecycle: String?
    ) -> RunOutcomeFacts? {
        // The one wire decoder: a frame carries every axis a detail read does
        // (review_requested, work_state), and repeating it cannot rewrite them.
        guard let raw = payload["facts"],
              let data = try? JSONEncoder().encode(raw),
              let facts = try? JSONDecoder().decode(RunOutcomeFacts.self, from: data),
              RunPhase(api: facts.lifecycle).isTerminal,
              expectedLifecycle == nil || expectedLifecycle == facts.lifecycle
        else { return nil }
        return facts
    }

    /// The server persisted a refusal on a recorded turn when the HTTP error
    /// body names its `turnId` (thread-turn create/replay paths attach it).
    /// A refused turn may support manual replay after repair even when the HTTP
    /// request cannot be retried unchanged. Older responses use the HTTP flag.
    static func refusedTurn(from error: Error) -> (turnId: String, turnRetryable: Bool)? {
        guard case GatewayError.http(_, let body) = error,
              let data = body.data(using: .utf8),
              let obj = try? JSONDecoder().decode([String: JSONValue].self, from: data)
        else { return nil }
        let context = obj["context"]
        // Current ControlProblem shape owns recovery identifiers in context;
        // keep the historical top-level field as a compatibility fallback.
        guard let turnId = context?["turnId"]?.stringValue ?? obj["turnId"]?.stringValue,
              !turnId.isEmpty
        else { return nil }
        let turnRetryable = context?["turnRetryable"]?.boolValue ?? obj["retryable"]?.boolValue ?? true
        return (turnId, turnRetryable)
    }

    /// Decode a pending interaction from the interaction.requested event payload.
    static func pendingInteraction(from payload: JSONValue, runId: String) -> PendingInteraction? {
        guard let interactionId = payload["interaction_id"]?.stringValue else { return nil }
        var questions: [InteractionQuestion] = []
        if case .array(let raw)? = payload["questions"] {
            for q in raw {
                guard let text = q["question"]?.stringValue, !text.isEmpty else { continue }
                var options: [InteractionOption] = []
                if case .array(let rawOptions)? = q["options"] {
                    for o in rawOptions {
                        guard let label = o["label"]?.stringValue, !label.isEmpty else { continue }
                        options.append(InteractionOption(label: label, description: o["description"]?.stringValue))
                    }
                }
                questions.append(InteractionQuestion(
                    id: q["id"]?.stringValue ?? "q\(questions.count + 1)",
                    question: text,
                    header: q["header"]?.stringValue,
                    options: options,
                    multiSelect: q["multi_select"]?.boolValue ?? false
                ))
            }
        }
        guard !questions.isEmpty else { return nil }
        return PendingInteraction(
            interactionId: interactionId,
            runId: runId,
            attemptId: payload["attempt_id"]?.stringValue,
            harnessId: payload["harness_id"]?.stringValue,
            sourceTool: payload["source_tool"]?.stringValue,
            questions: questions,
            requestedAt: payload["requested_at"]?.stringValue ?? "",
            timeoutAt: payload["timeout_at"]?.stringValue,
            delivery: interactionDelivery(from: payload)
        )
    }

    /// The `delivery` an interaction.* event payload carries. Absent (older
    /// engines) keeps the historical meaning, blocking; like the engine, only an
    /// explicit `async` reads as the agent working on, so no question is softened.
    static func interactionDelivery(from payload: JSONValue) -> InteractionDelivery {
        payload["delivery"]?.stringValue == InteractionDelivery.async.rawValue ? .async : .blocking
    }

    static func planItems(from payload: JSONValue) -> [PlanItem]? {
        guard case .array(let items) = payload["items"] else { return nil }
        return items.compactMap { item in
            guard let id = item["id"]?.stringValue,
                  let title = item["title"]?.stringValue,
                  let status = item["status"]?.stringValue else { return nil }
            let state: PlanItemState = status == "completed" ? .done
                : status == "in_progress" ? .active
                : status == "blocked" ? .blocked : .pending
            return PlanItem(id: id, title, state)
        }
    }

    static func title(_ payload: JSONValue?) -> String? {
        payload?["title"]?.stringValue ?? payload?["message"]?.stringValue ?? payload?["summary"]?.stringValue
    }

    /// The receipt disclosure line for a `route.primary.diverged` event: the
    /// pinned primary harness never ran and the run routed elsewhere. Built from
    /// typed event facts only — "requested claude → ran on codex (quota
    /// exhausted)". Pure so it is unit-tested directly against the event payload.
    ///
    /// `readiness_preferred` (#133): the primary was only a preference inside an
    /// Auto pool and the doctor reports it degraded, so Auto ran a ready harness.
    /// Said as a preference, never as a strict choice that was overridden; the
    /// engine's `detail` carries the doctor's reason verbatim.
    static func primaryDivergedNote(
        requested: String, effective: String?, reason: String?, detail: String? = nil
    ) -> String {
        let ran = (effective?.isEmpty == false) ? "ran on \(effective!)" : "no harness could run"
        if reason == "readiness_preferred" {
            let doctor = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return "preferred \(requested) → \(ran). Auto runs only ready harnesses; "
                + (doctor.isEmpty ? "\(requested) is not ready" : doctor)
        }
        let why: String
        switch reason {
        case "quota_exhausted", "subscription_exhausted": why = "\(requested) quota exhausted"
        case "money_exhausted": why = "\(requested) budget exhausted"
        case "rate_limited": why = "\(requested) rate-limited"
        case "auth_unavailable": why = "\(requested) unavailable"
        case .some(let r) where !r.isEmpty: why = "\(requested) \(r.replacingOccurrences(of: "_", with: " "))"
        default: why = "\(requested) unavailable"
        }
        return "requested \(requested) → \(ran) (\(why))"
    }

    /// "review.finding.proposed" -> "Review · finding proposed"
    static func pretty(_ type: String) -> String {
        let parts = type.split(separator: ".")
        guard let head = parts.first else { return type }
        let rest = parts.dropFirst().joined(separator: " ")
        return rest.isEmpty ? head.capitalized : "\(head.capitalized) · \(rest)"
    }

    static func finding(from payload: JSONValue?, taskTitle: String) -> Finding? {
        guard let payload else { return nil }
        let sevRaw = (payload["severity"]?.stringValue ?? "minor").lowercased()
        // NEEDS_HUMAN is the review-queue gate: it must read as blocking, never
        // collapse into a low-priority tint.
        let severity: Severity = sevRaw.contains("block") || sevRaw.contains("needs_human") ? .blocker
            : sevRaw.contains("fix_first") || sevRaw.contains("major") || sevRaw.contains("high") ? .major
            : sevRaw.contains("nit") || sevRaw.contains("low") || sevRaw.contains("out_of_scope") || sevRaw.contains("insufficient_evidence") ? .nit : .minor
        let evidenceFile = payload["file"]?.stringValue ?? payload["path"]?.stringValue ?? Self.firstEvidenceFile(payload)?.path
        let evidenceLine = payload["line"]?.doubleValue.map(Int.init) ?? Self.firstEvidenceFile(payload)?.line
        let reviewerRaw = payload["reviewer"]?.stringValue
            ?? payload["reviewer"]?["harness_id"]?.stringValue
            ?? payload["harness"]?.stringValue
        let routeProofRaw = payload["reviewer"]?["route_proof_status"]?.stringValue
        let title = payload["title"]?.stringValue ?? payload["summary"]?.stringValue ?? payload["claim"]?.stringValue ?? "Finding"
        let detail = payload["detail"]?.stringValue ?? payload["body"]?.stringValue ?? payload["claim"]?.stringValue ?? ""
        return Finding(
            id: payload["id"]?.stringValue ?? UUID().uuidString,
            severity: severity,
            category: payload["category"]?.stringValue ?? "Review",
            title: title,
            detail: detail,
            reviewer: reviewerRaw.flatMap { HarnessFamily(rawValue: $0) } ?? .raw,
            routeProof: Self.routeProof(from: routeProofRaw, routeVerified: payload["route_verified"]?.boolValue ?? false),
            evidenceFile: evidenceFile,
            evidenceLine: evidenceLine,
            status: FindingStatus(api: payload["status"]?.stringValue),
            taskTitle: taskTitle
        )
    }

    private static func firstEvidenceFile(_ payload: JSONValue) -> (path: String?, line: Int?)? {
        guard case .array(let files) = payload["evidence"]?["files"], let first = files.first else { return nil }
        let lines = first["lines"]?.stringValue
        let line = lines.flatMap { raw in raw.split(separator: "-").first.map(String.init).flatMap(Int.init) }
        return (first["path"]?.stringValue, line)
    }

    private static func routeProof(from raw: String?, routeVerified: Bool) -> RouteProof {
        if routeVerified { return .verified }
        switch raw {
        case "verified": return .verified
        case "accepted_model_arg": return .acceptedModelArg
        case "same_model_fallback": return .sameModelFallback
        default: return .unverified
        }
    }

    /// Quote-aware unified-diff parser for the Changes surfaces (paths, +/-
    /// counts, hunks). ONE grammar, mirrored from `packages/core/src/diff.ts`
    /// (the engine's header parser):
    /// git C-quoted headers (octal utf8 + single-char escapes), unquoted paths
    /// that contain spaces (the ` b/` boundary), header-position metadata only
    /// (content `---`/`+++` lines stay content), and plain GNU `diff -ruN`
    /// documents opened on the full `--- `/`+++ `/`@@` triple. The full renderer
    /// and the bounded quick look share this single read; the preview projection
    /// alone decides what is drawn.
    nonisolated static func parseUnifiedDiff(_ patch: String) -> [DiffFile] {
        var files: [DiffFile] = []
        var oldPath: String?
        var newPath: String?
        var hunks: [DiffHunk] = []
        var lines: [DiffLine] = []
        var header: String?
        var added = 0
        var removed = 0
        var inHunk = false
        var hasCurrent = false
        /// Document mode decided by the FIRST structural anchor: nil undecided,
        /// false git-anchored, true plain GNU. Never mixed per document.
        var plainDoc: Bool?

        func closeHunk() {
            if let header { hunks.append(DiffHunk(header: header, lines: lines)) }
            header = nil
            lines = []
        }
        func flush() {
            guard hasCurrent else { return }
            closeHunk()
            files.append(DiffFile(path: newPath ?? oldPath ?? "", added: added, removed: removed, hunks: hunks))
            hasCurrent = false
            oldPath = nil
            newPath = nil
            hunks = []
            added = 0
            removed = 0
            inHunk = false
        }
        func openFile(old: String?, new: String?) {
            flush()
            hasCurrent = true
            oldPath = old
            newPath = new
            inHunk = false
        }
        func headerWitness(_ line: String?) -> Bool {
            guard let line else { return false }
            return line.contains("\t") || tail(line, 4).trimmingCharacters(in: .whitespaces) == "/dev/null"
        }

        let all = patch.components(separatedBy: "\n")
        func plainTriple(at i: Int, midHunk: Bool) -> Bool {
            guard i + 2 < all.count, hasBytes(all[i], "--- "), hasBytes(all[i + 1], "+++ "), all[i + 2].hasPrefix("@@") else { return false }
            return midHunk ? (headerWitness(all[i]) && headerWitness(all[i + 1])) : true
        }

        var idx = 0
        while idx < all.count {
            let line = all[idx]
            if line.hasPrefix("diff --git ") {
                if plainDoc == nil { plainDoc = false }
                let paths = splitGitHeaderPaths(String(line.dropFirst("diff --git ".count)))
                openFile(old: paths.map { stripDiffPrefix($0.0, "a/") },
                         new: paths.map { stripDiffPrefix($0.1, "b/") })
                idx += 1
                continue
            }
            if plainDoc == nil && !hasCurrent
                && (line.hasPrefix("diff ") || (line.hasPrefix("Binary files ") && line.hasSuffix(" differ"))) {
                plainDoc = true
            }
            if plainDoc != false && (!hasCurrent || (plainDoc == true && inHunk))
                && plainTriple(at: idx, midHunk: plainDoc == true && inHunk) {
                plainDoc = true
                let oldRaw = plainHeaderPath(tail(all[idx], 4))
                let newRaw = plainHeaderPath(tail(all[idx + 1], 4))
                openFile(old: oldRaw == "/dev/null" ? nil : stripDiffPrefix(oldRaw, "a/"),
                         new: newRaw == "/dev/null" ? nil : stripDiffPrefix(newRaw, "b/"))
                idx += 2 // consume --- and +++; the @@ line is handled next pass
                continue
            }
            if plainDoc == true && line.hasPrefix("Binary files ") && line.hasSuffix(" differ") {
                let body = String(line.dropFirst("Binary files ".count).dropLast(" differ".count))
                if let sep = body.range(of: " and ") {
                    openFile(old: stripDiffPrefix(String(body[..<sep.lowerBound]), "a/"),
                             new: stripDiffPrefix(String(body[sep.upperBound...]), "b/"))
                    flush() // a bare binary stub carries no hunks
                }
                idx += 1
                continue
            }
            if plainDoc == true && line.hasPrefix("diff ") {
                flush() // GNU `diff -ruN old new` command echo between files
                idx += 1
                continue
            }
            if line.hasPrefix("@@") {
                closeHunk()
                header = line
                inHunk = true
                idx += 1
                continue
            }
            if hasCurrent && !inHunk {
                // HEADER position only: hunk content can never reach these.
                // Byte prefixes: a name may start with a combining scalar that
                // would otherwise cluster with the ASCII delimiter before it.
                if hasBytes(line, "--- ") {
                    let raw = plainHeaderPath(tail(line, 4))
                    oldPath = raw == "/dev/null" ? nil : stripDiffPrefix(raw, "a/")
                } else if hasBytes(line, "+++ ") {
                    let raw = plainHeaderPath(tail(line, 4))
                    newPath = raw == "/dev/null" ? nil : stripDiffPrefix(raw, "b/")
                } else if hasBytes(line, "rename from ") {
                    oldPath = cUnquoteGitPath(tail(line, "rename from ".utf8.count))
                } else if hasBytes(line, "rename to ") {
                    newPath = cUnquoteGitPath(tail(line, "rename to ".utf8.count))
                } else if hasBytes(line, "copy from ") {
                    oldPath = cUnquoteGitPath(tail(line, "copy from ".utf8.count))
                } else if hasBytes(line, "copy to ") {
                    newPath = cUnquoteGitPath(tail(line, "copy to ".utf8.count))
                }
                idx += 1
                continue
            }
            if inHunk {
                // A combining scalar can join the ASCII marker in one Character.
                let bytes = line.utf8
                let marker = bytes.first
                if marker == UInt8(ascii: "+") {
                    added += 1
                    lines.append(DiffLine(kind: .add, text: String(decoding: bytes.dropFirst(), as: UTF8.self)))
                } else if marker == UInt8(ascii: "-") {
                    removed += 1
                    lines.append(DiffLine(kind: .remove, text: String(decoding: bytes.dropFirst(), as: UTF8.self)))
                } else if marker == UInt8(ascii: " ") {
                    lines.append(DiffLine(kind: .context, text: String(decoding: bytes.dropFirst(), as: UTF8.self)))
                } else if marker == UInt8(ascii: "\\"), !lines.isEmpty {
                    // `\ No newline at end of file` annotates the line just
                    // above it (a context line: both sides); it is not a row.
                    lines[lines.count - 1].noNewlineAtEnd = true
                }
            }
            idx += 1
        }
        flush()
        return files
    }

    /// Strip a leading `a/`/`b/` prefix only when present (plain GNU paths are
    /// absolute and keep their bytes). Exactly the prefix's ASCII bytes go: a
    /// name starting with a combining scalar clusters with the `/` into one
    /// Character, which a Character-level prefix test would miss.
    private nonisolated static func stripDiffPrefix(_ value: String, _ prefix: String) -> String {
        hasBytes(value, prefix) ? tail(value, prefix.utf8.count) : value
    }

    private nonisolated static func hasBytes(_ value: String, _ prefix: String) -> Bool {
        value.utf8.starts(with: prefix.utf8)
    }

    private nonisolated static func tail(_ value: String, _ bytes: Int) -> String {
        String(decoding: value.utf8.dropFirst(bytes), as: UTF8.self)
    }

    /// Remove line-ending bytes, not a filename's significant trailing spaces.
    private nonisolated static func stripLineEnds(_ value: String) -> String {
        var bytes = value.utf8[...]
        while bytes.last == 0x0D || bytes.last == 0x0A { bytes = bytes.dropLast() }
        return bytes.endIndex == value.utf8.endIndex ? value : String(decoding: bytes, as: UTF8.self)
    }

    /// Decode one git C-quoted path token (octal byte escapes + the standard
    /// single-char escapes) to the real UTF-8 path. The token is parsed as
    /// UTF-8 BYTES and never as Characters: with `core.quotePath=false` Git
    /// leaves non-ASCII bytes raw inside the quotes, so the `\t` of a name that
    /// holds TAB + U+0301 sits in ONE Character with the combining scalar and a
    /// Character walk drops both the backslash and the TAB. Escaped tabs
    /// (`"a/\t\314\201"`) and raw ones decode to the same bytes. Unlike core's
    /// summary the app keeps spaces for display; callers split off header tabs
    /// first.
    private nonisolated static func cUnquoteGitPath(_ raw: String) -> String {
        let bytes = Array(stripLineEnds(raw).utf8)
        let quote = UInt8(ascii: "\"")
        guard bytes.count >= 2, bytes.first == quote, bytes.last == quote else {
            return String(decoding: bytes, as: UTF8.self)
        }
        let inner = bytes[1..<(bytes.count - 1)]
        var out: [UInt8] = []
        out.reserveCapacity(inner.count)
        var i = inner.startIndex
        while i < inner.endIndex {
            let byte = inner[i]
            i += 1
            guard byte == UInt8(ascii: "\\") else { out.append(byte); continue }
            // A lone trailing backslash is not an escape: keep it as bytes.
            guard i < inner.endIndex else { out.append(byte); break }
            let next = inner[i]
            if next >= UInt8(ascii: "0"), next <= UInt8(ascii: "7") {
                var value = 0
                var digits = 0
                while i < inner.endIndex, digits < 3,
                      inner[i] >= UInt8(ascii: "0"), inner[i] <= UInt8(ascii: "7") {
                    value = value * 8 + Int(inner[i] - UInt8(ascii: "0"))
                    i += 1
                    digits += 1
                }
                out.append(UInt8(truncatingIfNeeded: value))
                continue
            }
            if let escaped = simpleEscapeByte(next) {
                out.append(escaped)
                i += 1
                continue
            }
            // Git emits no other escape; an unknown one keeps its byte instead
            // of swallowing the character after the backslash.
            out.append(next)
            i += 1
        }
        return String(decoding: out, as: UTF8.self)
    }

    /// The standard single-character escapes Git prints inside a C-quoted
    /// token, as the byte each one stands for.
    private nonisolated static func simpleEscapeByte(_ byte: UInt8) -> UInt8? {
        switch byte {
        case UInt8(ascii: "n"): return 0x0A
        case UInt8(ascii: "t"): return 0x09
        case UInt8(ascii: "r"): return 0x0D
        case UInt8(ascii: "\""): return 0x22
        case UInt8(ascii: "\\"): return 0x5C
        case UInt8(ascii: "a"): return 0x07
        case UInt8(ascii: "b"): return 0x08
        case UInt8(ascii: "f"): return 0x0C
        case UInt8(ascii: "v"): return 0x0B
        default: return nil
        }
    }

    /// Split a `diff --git a/x b/x` remainder into its two quote-aware path
    /// tokens, on UTF-8 bytes so a combining scalar after the `/` cannot hide the
    /// ` b/` boundary. A header that names ONE path (mode change, binary, empty
    /// file) repeats it byte for byte, so that equal split is preferred; a
    /// rename/copy header is never distinguished here and is overridden by its
    /// `rename`/`copy` lines. Otherwise an unquoted a-path may contain spaces and
    /// the boundary is the first ` b/`. Mirrors core `splitHeaderPaths`.
    private nonisolated static func splitGitHeaderPaths(_ rest: String) -> (String, String)? {
        let c = Array(stripLineEnds(rest).utf8)
        let sp = UInt8(ascii: " "), quote = UInt8(ascii: "\""), slash = UInt8(ascii: "/")
        func text(_ s: ArraySlice<UInt8>) -> String { String(decoding: s, as: UTF8.self) }
        // `a/X b/X`: 2 + n + 3 + n bytes, the second half equal to the first.
        if c.count >= 7, c[0] == UInt8(ascii: "a"), c[1] == slash, (c.count - 5) % 2 == 0 {
            let n = (c.count - 5) / 2
            if c[(2 + n)..<(5 + n)].elementsEqual([sp, UInt8(ascii: "b"), slash]), c[2..<(2 + n)].elementsEqual(c[(5 + n)...]) {
                return (text(c[..<(2 + n)]), text(c[(3 + n)...]))
            }
        }
        var tokens: [String] = []
        var i = 0
        func findBSplitter(_ from: Int) -> Int? {
            var k = from
            while k + 2 < c.count {
                if c[k] == sp && c[k + 1] == UInt8(ascii: "b") && c[k + 2] == slash { return k }
                k += 1
            }
            return nil
        }
        while i < c.count && tokens.count < 2 {
            while i < c.count && c[i] == sp { i += 1 }
            if i >= c.count { break }
            if c[i] == quote {
                var j = i + 1
                while j < c.count {
                    if c[j] == UInt8(ascii: "\\") { j += 2; continue }
                    if c[j] == quote { break }
                    j += 1
                }
                let end = min(j + 1, c.count)
                tokens.append(cUnquoteGitPath(text(c[i..<end])))
                i = end
            } else if tokens.isEmpty {
                if let b = findBSplitter(i) {
                    tokens.append(text(c[i..<b]))
                    i = b + 1
                } else {
                    let start = i
                    while i < c.count && c[i] != sp { i += 1 }
                    tokens.append(text(c[start..<i]))
                }
            } else {
                tokens.append(text(c[i...]))
                i = c.count
            }
        }
        guard tokens.count == 2, !tokens[0].isEmpty, !tokens[1].isEmpty else { return nil }
        return (tokens[0], tokens[1])
    }

    /// Cut the tab delimiter (and any timestamp) in a `---`/`+++` header, then
    /// unquote the path without trimming spaces. The separator is a raw TAB
    /// BYTE: an escaped tab inside a C-quoted name is not a delimiter, and a
    /// raw one clusters with a following combining scalar in String terms, so
    /// a `firstIndex(of: "\t")` search would miss it.
    private nonisolated static func plainHeaderPath(_ raw: String) -> String {
        let bytes = raw.utf8
        if let tab = bytes.firstIndex(of: 0x09) {
            return cUnquoteGitPath(String(decoding: bytes[..<tab], as: UTF8.self))
        }
        return cUnquoteGitPath(raw)
    }
}
