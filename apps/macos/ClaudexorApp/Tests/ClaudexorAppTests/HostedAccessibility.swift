import AppKit
import SwiftUI

/// Expose SwiftUI's accessibility tree in this test process's unshown windows.
@MainActor
func hostedAccessibilityText(_ root: NSView, pressing label: String? = nil) -> [String] {
    let app = NSApplication.shared
    let enhanced = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
    let prior = app.accessibilityAttributeValue(enhanced)
    app.accessibilitySetValue(true, forAttribute: enhanced)
    defer { app.accessibilitySetValue(prior ?? false, forAttribute: enhanced) }

    var pending: [Any] = [root]
    if let window = root.window { pending.append(window) }
    var seen: Set<ObjectIdentifier> = []
    var result: [String] = []
    while let next = pending.popLast() {
        guard seen.insert(ObjectIdentifier(next as AnyObject)).inserted else { continue }
        if let view = next as? NSView { pending.append(contentsOf: view.subviews) }
        let priorCount = result.count
        if let node = next as? any NSAccessibilityProtocol {
            result += [node.accessibilityLabel(), node.accessibilityTitle(), node.accessibilityValue() as? String]
                .compactMap { $0 }
            let children = node.accessibilityChildren() ?? []
            pending.append(contentsOf: children.reversed())
            pending.append(contentsOf: NSAccessibility.unignoredChildren(from: children).reversed())
        } else if let leaf = next as? NSObject {
            // SwiftUI leaves answer the public selectors without adopting the full protocol.
            for selector in [#selector(NSAccessibilityProtocol.accessibilityLabel),
                             #selector(NSAccessibilityProtocol.accessibilityValue)] where leaf.responds(to: selector) {
                if let text = leaf.perform(selector)?.takeUnretainedValue() as? String {
                    result.append(text)
                }
            }
        }
        if let label, result.dropFirst(priorCount).contains(label) {
            _ = (next as AnyObject).accessibilityPerformPress?()
        }
    }
    return result
}

@MainActor
func hostedLabels<V: View>(_ root: V, width: CGFloat = 760) async -> [String] {
    let app = NSApplication.shared
    let policy = app.activationPolicy()
    app.setActivationPolicy(.prohibited)
    defer { app.setActivationPolicy(policy) }
    let host = NSHostingView(rootView: root)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 640),
                          styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    defer { window.close() }
    host.frame = window.frame
    host.layoutSubtreeIfNeeded()
    await Task.yield()
    host.layoutSubtreeIfNeeded()
    return hostedAccessibilityText(host)
}
