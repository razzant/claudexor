import ClaudexorKit
import SwiftUI

/// One editor for the Accounts popover and Settings. Only the saved values
/// and explicitly submitted edits feed the role picker and its writes.
struct AccountPolicySection: View {
    @Environment(AppModel.self) private var model
    let row: AccountRowModel
    let policy: AccountRowPolicy

    var body: some View {
        let key = policy.key
        let edits = model.accountPolicyEdits
        AccountPolicyEditor(
            accountName: row.displayName, policy: policy,
            role: edits.drafts[key.role]?.role ?? policy.savedRole,
            keep: edits.drafts[key.keep]?.weeklyKeepPercent ?? policy.savedKeep,
            rolePhase: edits.phase(key.role), keepPhase: edits.phase(key.keep),
            keepText: Binding(get: { edits.keepText[key] }, set: { edits.keepText[key] = $0 }),
            select: { edits.setRole($0, for: key, model: model) },
            apply: { edits.applyKeep(key, model: model) },
            retryRole: { edits.retry(key.role, model: model) },
            retryKeep: { edits.retry(key.keep, model: model) })
            .id(key)
            .disabled(model.activeSettingsSnapshot == nil)
    }
}

private struct AccountPolicyEditor: View {
    let accountName: String
    let policy: AccountRowPolicy
    let role: String
    let keep: Int
    let rolePhase: SettingsLanePhase
    let keepPhase: SettingsLanePhase
    @Binding var keepText: String?
    let select: (String) -> Void
    let apply: () -> Void
    let retryRole: () -> Void
    let retryKeep: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
            HStack(spacing: Theme.Spacing.sm) {
                Text("Selection").font(.subheadline.weight(.semibold)).fixedSize()
                Spacer(minLength: Theme.Spacing.sm)
                status(rolePhase, retry: retryRole)
            }
            if shared { Text("This account").font(.caption.weight(.medium)) }
            if policy.support.role { roleControl }
            if policy.support.weeklyKeep { keepControl }
            if policy.weekUnavailable {
                Text("Claude setup tokens do not report weekly usage. Weekly reserves require a profile login.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if shared {
                Divider()
                VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                    Text("In effect: \(AccountPolicyPresentation.summary(role: policy.role, keep: policy.keep))")
                        .font(.caption.weight(.medium))
                    Text("The strictest role among enabled accounts applies. Even disabled accounts can protect this limit.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(Theme.Spacing.sm)
        .background(Theme.surfaceBase, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control).stroke(Theme.hairline, lineWidth: 1))
    }

    private var shared: Bool { !policy.sharedNames.isEmpty }

    private var roleCaption: String {
        if shared, AccountPolicyPresentation.isStricter(policy.role, than: role) {
            return "\(AccountPolicyPresentation.roleLabel(policy.role)) applies here, set on an account sharing this limit."
        }
        return AccountPolicyPresentation.roleCaption(role)
    }

    private var roleControl: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            Picker("Selection for \(accountName)", selection: Binding(get: { role }, set: { select($0) })) {
                ForEach(AccountPolicyPresentation.roles, id: \.self) {
                    Text(AccountPolicyPresentation.roleLabel($0)).tag($0)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            Text(roleCaption).font(.caption).foregroundStyle(.secondary)
        }
    }

    private var keepControl: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            HStack(spacing: Theme.Spacing.xs) {
                Text("Weekly limit to keep").font(.caption)
                Spacer(minLength: Theme.Spacing.sm)
                TextField("", text: Binding(
                    get: { keepText ?? String(keep) },
                    // AppKit can echo the restored value after Cancel.
                    set: { keepText = $0 == String(keep) ? nil : $0 }))
                    .textFieldStyle(.roundedBorder)
                    .font(.callout)
                    .monospacedDigit()
                    .multilineTextAlignment(.trailing)
                    .frame(width: 48)
                    .onSubmit(apply)
                    .accessibilityLabel("Percent of the weekly limit to keep for \(accountName)")
                Text("%").font(.caption).foregroundStyle(.secondary)
                Stepper("Percent to keep") {
                    step(5)
                } onDecrement: {
                    step(-5)
                }
                .labelsHidden()
            }
            if let keepText {
                let valid = AccountPolicyEdits.percent(keepText) != nil
                if !valid { failure(AccountPolicyEdits.invalidKeep) }
                HStack(spacing: Theme.Spacing.sm) {
                    Text("Saved \(policy.savedKeep)% · 0 clears this reserve")
                        .font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("Cancel") { self.keepText = nil }
                    Button("Apply", action: apply).disabled(!valid)
                }
                .controlSize(.small)
            }
            status(keepPhase, retry: retryKeep)
            Text(AccountPolicyPresentation.keepCaption(policy.savedKeep, shared: shared || policy.effectiveUnknown))
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func step(_ amount: Int) {
        let current = keepText.flatMap(AccountPolicyEdits.percent) ?? keep
        let value = min(100, max(0, current + amount))
        keepText = value == keep ? nil : String(value)
    }

    @ViewBuilder private func status(_ phase: SettingsLanePhase, retry: @escaping () -> Void) -> some View {
        switch phase {
        case .clean, .editing:
            EmptyView()
        case .invalid(let message):
            failure(message)
        case .queued, .saving:
            Label("Saving…", systemImage: "arrow.triangle.2.circlepath")
                .font(.caption).foregroundStyle(.secondary)
        case .saved:
            if keepText == nil {
                Label("Saved", systemImage: "checkmark.circle.fill")
                    .font(.caption).foregroundStyle(Theme.status(.positive))
            }
        case .failed(let message):
            HStack(spacing: Theme.Spacing.xs) {
                failure(message)
                Button("Retry", action: retry).buttonStyle(.borderless).font(.caption).fixedSize()
            }
        }
    }

    private func failure(_ message: String) -> some View {
        Label(message, systemImage: "exclamationmark.triangle.fill")
            .font(.caption)
            .foregroundStyle(Theme.status(.negative))
            .fixedSize(horizontal: false, vertical: true)
            .help(message)
    }
}
