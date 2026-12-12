import Foundation

/// An API-key lane (OpenRouter, Raw API) in an explicit pool answers only with
/// a model somebody chose: this turn's pick or the one saved in Settings. A
/// per-turn pick ends with a new thread's first turn or a thread switch, so the
/// composer says where to choose one before Send. The note never picks a model,
/// keeping a paid route the user's visible decision, and never blocks: a
/// connection-level default the app cannot see still answers.
enum ComposerModelChoiceNote {
    struct Lane: Equatable {
        let family: HarnessFamily
        let chosen: String?
        let saved: String?
    }

    static func message(explicitPool: Bool, lanes: [Lane]) -> String? {
        guard explicitPool else { return nil }
        let unset = lanes.filter { lane in
            (lane.family == .openrouter || lane.family == .raw)
                && [lane.chosen, lane.saved].allSatisfy {
                    ($0 ?? "").trimmingCharacters(in: .whitespaces).isEmpty
                }
        }
        guard !unset.isEmpty else { return nil }
        let names = unset.map(\.family.label).joined(separator: ", ")
        return "Pick a model for \(names) in More options: none is chosen for this turn or saved in Settings."
    }
}
