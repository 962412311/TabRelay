import AppKit

@MainActor func cursorCSS() -> String {
  NSApplication.shared.setActivationPolicy(.prohibited)
  let cursor = NSCursor.arrow
  let image = cursor.image
  let size = image.size
  let hotspot = cursor.hotSpot
  let bits = image.representations.compactMap { $0 as? NSBitmapImageRep }
  var sources = [String]()
  for rep in bits.sorted(by: { $0.pixelsWide < $1.pixelsWide }) {
    let density = CGFloat(rep.pixelsWide) / size.width
    guard density >= 1, density <= 5,
      let png = rep.representation(using: .png, properties: [:])
    else { continue }
    sources.append("url(\"data:image/png;base64,\(png.base64EncodedString())\") \(density)x")
  }
  guard !sources.isEmpty else { return "" }
  let css = """
    #cursor {
      width: \(size.width)px;
      height: \(size.height)px;
      margin: -\(hotspot.y)px 0 0 -\(hotspot.x)px;
      background-size: 100% 100%;
      background-repeat: no-repeat;
      background-image: image-set(
        \(sources.joined(separator: ",\n    "))
      );
    }
    #stage:has(.active), #stage .active canvas, #remoteMenu, #remoteMenu * {
      cursor: \(sources[0].split(separator: " ")[0]) \(Int(hotspot.x)) \(Int(hotspot.y)), default;
      cursor: image-set(\(sources.joined(separator: ", "))) \(Int(hotspot.x)) \(Int(hotspot.y)), default;
    }

    """
  return css
}
