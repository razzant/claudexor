import AppKit
import Testing

/// Rasterize the already laid-out host at Retina density even on a 1x runner.
/// The point viewport, contents and window visibility stay unchanged.
@MainActor
enum RenderQABitmap {
    private static let scale: CGFloat = 2

    static func capture(_ view: NSView) throws -> NSBitmapImageRep {
        let bounds = view.bounds
        // Preserve AppKit's capture format, but choose the output pixel grid
        // before drawing instead of enlarging an already rasterized image.
        let sample = try #require(view.bitmapImageRepForCachingDisplay(
            in: NSRect(origin: bounds.origin, size: NSSize(width: 1, height: 1))))
        let bitmap = try #require(NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int((bounds.width * scale).rounded(.up)),
            pixelsHigh: Int((bounds.height * scale).rounded(.up)),
            bitsPerSample: sample.bitsPerSample, samplesPerPixel: sample.samplesPerPixel,
            hasAlpha: sample.hasAlpha, isPlanar: sample.isPlanar,
            colorSpaceName: sample.colorSpaceName, bitmapFormat: sample.bitmapFormat,
            bytesPerRow: 0, bitsPerPixel: sample.bitsPerPixel))
        bitmap.size = bounds.size
        prepareLayers(view.layer)
        view.displayIfNeeded()
        view.cacheDisplay(in: bounds, to: bitmap)
        return bitmap
    }

    private static func prepareLayers(_ layer: CALayer?) {
        guard let layer else { return }
        layer.contentsScale = scale
        layer.setNeedsDisplay()
        layer.displayIfNeeded()
        layer.sublayers?.forEach { prepareLayers($0) }
    }
}
