import ClaudexorKit

/// A single observed warning, not a count across attempts or proof of ingestion.
enum AttachmentReadWarning {
    static func count(in event: BusEnvelope) -> Int? {
        guard (event.event["type"]?.stringValue ?? event.kind) == "harness.event",
              let frame = event.event["payload"],
              frame["harness_id"]?.stringValue == HarnessFamily.agy.rawValue,
              frame["type"]?.stringValue == "status",
              let detail = frame["payload"],
              detail["code"]?.stringValue == "agy_attachment_read_observation",
              let value = detail["unconfirmed_read_count"]?.doubleValue,
              let count = Int(exactly: value), count > 0 else { return nil }
        return count
    }

    /// One bounded, replay-safe value for the card: the largest single warning.
    static func merge(_ first: Int?, _ second: Int?) -> Int? {
        let count = max(first ?? 0, second ?? 0)
        return count > 0 ? count : nil
    }

    static func message(count: Int?) -> String? {
        guard let count, count > 0 else { return nil }
        return count == 1
            ? "No read output was observed for one file offered to Antigravity in an attempt. Its answer may omit that file."
            : "No read output was observed for \(count) files offered to Antigravity in an attempt. Its answer may omit those files."
    }
}
