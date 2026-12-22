import AppKit

// Draw the same brackets and center dot used by the browser icon.
let directory = URL(fileURLWithPath: CommandLine.arguments[1])
for base in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let size = base * scale
    let image = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
      samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    let graphics = NSGraphicsContext(bitmapImageRep: image)!
    NSGraphicsContext.current = graphics
    let context = graphics.cgContext
    let ratio = CGFloat(size) / 50
    context.scaleBy(x: ratio, y: ratio)
    let bg = NSBezierPath(
      roundedRect: CGRect(x: 4.5, y: 4.5, width: 41, height: 41), xRadius: 9.4, yRadius: 9.4)
    NSGraphicsContext.saveGraphicsState()
    context.setShadow(
      offset: CGSize(width: 0, height: -ratio * 0.65), blur: ratio,
      color: NSColor.black.withAlphaComponent(0.3).cgColor)
    NSColor.systemIndigo.setFill()
    bg.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(
      starting: NSColor(srgbRed: 0.45, green: 0.42, blue: 1, alpha: 1),
      ending: NSColor(srgbRed: 0.26, green: 0.23, blue: 0.77, alpha: 1))!.draw(in: bg, angle: -90)
    NSColor.white.setStroke()
    for side: CGFloat in [-1, 1] {
      let line = NSBezierPath()
      line.move(to: CGPoint(x: 25 + side * 4, y: 35))
      line.line(to: CGPoint(x: 25 + side * 12.5, y: 25))
      line.line(to: CGPoint(x: 25 + side * 4, y: 15))
      line.lineWidth = 3.6
      line.lineCapStyle = .round
      line.lineJoinStyle = .round
      line.stroke()
    }
    NSColor(srgbRed: 0.69, green: 1, blue: 0.85, alpha: 1).setFill()
    NSBezierPath(ovalIn: CGRect(x: 21, y: 21, width: 8, height: 8)).fill()
    NSGraphicsContext.restoreGraphicsState()
    let name = "icon_\(base)x\(base)" + (scale == 2 ? "@2x" : "") + ".png"
    try image.representation(using: .png, properties: [:])!.write(
      to: directory.appendingPathComponent(name))
  }
}
