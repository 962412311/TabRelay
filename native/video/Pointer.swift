import AppKit
import ImageIO
import ApplicationServices
import ScreenCaptureKit

// These symbols are not public SDK contracts. Resolve them at runtime.
// Without either one, refuse control rather than moving the system cursor.
private let symbols = UnsafeMutableRawPointer(bitPattern: -2)
private typealias WindowID =
  @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private typealias SetPoint = @convention(c) (CGEvent, Double, Double) -> Void
private let getID = dlsym(symbols, "_AXUIElementGetWindow").map {
  unsafeBitCast($0, to: WindowID.self)
}
private let setPoint = dlsym(symbols, "CGEventSetWindowLocation").map {
  unsafeBitCast($0, to: SetPoint.self)
}

func attribute(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success ? value : nil
}

struct Command: Decodable {
  let op: String
  let frame: UInt32
  let x, y: Double?
  let dx, dy: Int32?
  let text, key: String?
  var clip: UInt32? = nil
  var filename: String? = nil
  var limit: Int? = nil
  var byteLimit: Int { min(RelayClip.limit,max(1,limit ?? RelayClip.limit)) }
  var offset, total: Int?
  var phase: String? = nil
  var menu: UInt32? = nil
  var index: Int? = nil
}

// Transfer bounded files, raster data or text for an explicit gesture.
// No file URLs, HTML, private formats, clipboard history or general read RPC.
struct RelayClip {
  static let limit = 20 * 1024 * 1024
  static let textLimit = 1024 * 1024
  let kind: UInt8
  let bytes: Data

  static func decode(_ bytes: Data, image: Bool) -> RelayClip? {
    // TIFF from a native copy can be much larger than the normalized PNG.
    guard !bytes.isEmpty, bytes.count <= 64*1024*1024 else { return nil }
    if !image {
      guard bytes.count <= textLimit, let text = String(data: bytes, encoding: .utf8),
        !text.unicodeScalars.contains(where: {
          $0.properties.generalCategory == .control && ![9,10,13].contains($0.value)
        }) else { return nil }
      return RelayClip(kind: 2, bytes: bytes)
    }
    guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
      let format = CGImageSourceGetType(source) as String?,
      ["public.png","public.jpeg","public.tiff","org.webmproject.webp","com.compuserve.gif","public.heic"].contains(format),
      let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let w = info[kCGImagePropertyPixelWidth] as? Int, let h = info[kCGImagePropertyPixelHeight] as? Int,
      (1...8192).contains(w), (1...8192).contains(h), w*h <= 20_000_000 else { return nil }
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways:true,
      kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceThumbnailMaxPixelSize:max(w,h)]
    guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
      let png = NSBitmapImageRep(cgImage: bitmap).representation(using: .png, properties: [:]),
      png.count <= limit else { return nil }
    return RelayClip(kind: 1, bytes: png)
  }
  func write(to board: NSPasteboard) -> Bool {
    board.clearContents()
    if kind == 1 { return board.setData(bytes, forType: .png) }
    return board.setString(String(decoding: bytes, as: UTF8.self), forType: .string)
  }
  // Only a basename crosses the wire. The receiver creates a private
  // staging directory so a paste can never overwrite a project file.
  static func safeName(_ name: String) -> Bool {
    !name.isEmpty && name.utf8.count <= 255 && name != "." && name != ".." &&
      !name.contains("/") && !name.contains("\\") && !name.contains(":") &&
      !name.unicodeScalars.contains(where: {
        $0.properties.generalCategory == .control || (0x202a...0x202e).contains($0.value) ||
          (0x2066...0x2069).contains($0.value)
      })
  }
  static func placeFile(_ name: String, bytes: Data, board: NSPasteboard) -> Bool {
    guard safeName(name), bytes.count <= limit else { return false }
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent("TabRelay-"+UUID().uuidString,isDirectory:true)
    let url = dir.appendingPathComponent(name,isDirectory:false)
    do {
      try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
      do {
        try bytes.write(to:url,options:.withoutOverwriting)
        try fm.setAttributes([.posixPermissions:0o600],ofItemAtPath:url.path)
        board.clearContents()
        if board.writeObjects([url as NSURL]) { return true }
      } catch {}
      try? fm.removeItem(at:url)
      try? fm.removeItem(at:dir)
    } catch {}
    return false
  }
  // Open only an actual file URL supplied by the Mac's new pasteboard
  // item. Never resolve text as a path or fetch a remote URL.
  static func readFile(_ item: NSPasteboardItem, maxBytes: Int) -> RelayClip? {
    guard let raw = item.string(forType:.fileURL), let url = URL(string:raw),
      url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
      !url.path.utf8.contains(0), safeName(url.lastPathComponent),
      (try? url.resourceValues(forKeys:[.volumeIsLocalKey]).volumeIsLocal) == true else { return nil }
    let fd = open(url.path,O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    let file = FileHandle(fileDescriptor:fd,closeOnDealloc:true)
    defer { try? file.close() }
    var info = stat()
    guard fstat(fd,&info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0 else { return nil }
    guard info.st_size <= min(limit,maxBytes) else { return RelayClip(kind:8,bytes:Data()) }
    guard let bytes = try? file.read(upToCount:Int(info.st_size)+1) ?? Data(),
      bytes.count == info.st_size else { return nil }
    let name = Data(url.lastPathComponent.utf8)
    var packet = Data()
    packet.put(UInt32(name.count))
    packet.append(name)
    packet.append(bytes)
    return RelayClip(kind:7,bytes:packet)
  }
  static func copied(from board: NSPasteboard, since before: Int, maxBytes: Int = limit) -> RelayClip? {
    let version = board.changeCount
    guard version != before, let items = board.pasteboardItems, items.count == 1,
      let item = items.first,
      !item.types.contains(where: { ["org.nspasteboard.ConcealedType","org.nspasteboard.TransientType"].contains($0.rawValue) })
    else { return nil }
    let result: RelayClip?
    if item.types.contains(.fileURL) {
      result = readFile(item,maxBytes:maxBytes)
    } else if let data = item.data(forType: .png) ?? item.data(forType: .tiff) ?? item.data(forType: .init("public.jpeg")) {
      result = decode(data, image: true)
    } else if let text = item.string(forType: .string) {
      result = decode(Data(text.utf8), image: false)
    } else { return nil }
    guard board.changeCount == version else { return nil }
    if let result, result.kind == 1, result.bytes.count > maxBytes { return RelayClip(kind:8,bytes:Data()) }
    return result
  }
}

struct ClipUpload {
  let id: UInt32
  let total: Int
  let image: Bool
  var filename: String? = nil
  var limit: Int = RelayClip.limit
  private(set) var bytes = Data()
  private(set) var lastPart = CACurrentMediaTime()
  private(set) var count = 0
  mutating func append(_ cmd: Command) -> Bool {
    guard id != 0, cmd.clip == id, cmd.total == total, cmd.offset == bytes.count,
      cmd.key == (filename != nil ? "file" : image ? "image" : "text"),
      filename == cmd.filename, limit == cmd.byteLimit, total > 0,
      total <= (image || filename != nil ? limit : RelayClip.textLimit),
      let text = cmd.text, !text.isEmpty, text.utf8.count <= 49152,
      let part = Data(base64Encoded: text), !part.isEmpty, part.count <= total - bytes.count,
      CACurrentMediaTime()-lastPart < 30 else { return false }
    bytes.append(part)
    count += 1
    lastPart = CACurrentMediaTime()
    return true
  }
}

struct VirtualPointer {
  let pid: pid_t
  let window: CGWindowID
  let source = CGEventSource(stateID: .privateState)

  func event(
    _ kind: CGEventType, at point: CGPoint, bounds: CGRect, count: Int64 = 0,
    dx: Int32 = 0, dy: Int32 = 0
  ) throws -> CGEvent {
    guard let setPoint, let source, point.x >= 0, point.x < 1, point.y >= 0, point.y < 1 else {
      throw Failure("无法定位虚拟指针")
    }
    let local = CGPoint(x: point.x * bounds.width, y: point.y * bounds.height)
    let screen = CGPoint(x: bounds.minX + local.x, y: bounds.minY + local.y)
    let button: CGMouseButton = (kind == .rightMouseDown || kind == .rightMouseUp) ? .right : .left
    let raw =
      kind == .scrollWheel
      ? CGEvent(
        scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx,
        wheel3: 0)
      : CGEvent(
        mouseEventSource: source, mouseType: kind, mouseCursorPosition: screen, mouseButton: button)
    guard let event = raw else { throw Failure("无法创建指针事件") }
    event.location = screen
    event.flags = []
    event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
    if let number = CGEventField(rawValue: 51) {
      event.setIntegerValueField(number, value: Int64(window))
    }
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window))
    event.setIntegerValueField(
      .mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window))
    if kind != .scrollWheel { event.setIntegerValueField(.mouseEventClickState, value: count) }
    setPoint(event, local.x, local.y)
    return event
  }

  func keyPair(_ code: CGKeyCode, shift: Bool = false, command: Bool = false, text: String? = nil) throws {
    guard let source,
      let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    else { throw Failure("键盘事件不可用") }
    for event in [down, up] {
      event.flags = shift ? .maskShift : []
      if command { event.flags.insert(.maskCommand) }
      if let text {
        let units = Array(text.utf16)
        event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      }
      event.postToPid(pid)
    }
  }
}

final class Target: @unchecked Sendable {
  let app: NSRunningApplication
  let root, window: AXUIElement
  let pointer: VirtualPointer
  let size: CGSize
  static let invalid = Failure("目标已变更、最小化或被对话框阻挡，请恢复窗口后重新选择。")
  static func locate() throws -> NSRunningApplication? {
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.openai.codex")
      .filter { !$0.isTerminated }
    guard let app = apps.first else { return nil }
    guard apps.count == 1, app.bundleURL?.standardizedFileURL.path == "/Applications/ChatGPT.app",
      app.executableURL?.standardizedFileURL.path == "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"
    else { throw Failure("请仅保留一个来自「应用程序」目录的 ChatGPT.app。") }
    return app
  }
  static func bounds(_ element: AXUIElement) throws -> CGRect {
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard let p = attribute(element, "AXPosition"), let s = attribute(element, "AXSize"),
      CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID(),
      AXValueGetValue(p as! AXValue, .cgPoint, &origin),
      AXValueGetValue(s as! AXValue, .cgSize, &size),
      size.width > 1, size.height > 1
    else { throw invalid }
    return CGRect(origin: origin, size: size)
  }
  struct WindowInfo: Encodable, Equatable {
    let id: CGWindowID
    let title: String
    let width, height: Int
    let focused: Bool
    let panel: String?
    let nameField: [Double]?
    let parentWidth, parentHeight: Int?
  }
  // Only an opaque, per-attachment token goes to the browser. Its tab keeps
  // the parent's identity, including when the sheet matches the parent size.
  @MainActor private static var panelTokens: [CGWindowID: String] = [:]
  private struct Panel {
    let picker: AXUIElement
    let host: AXUIElement
    let id: CGWindowID
    let field: AXUIElement?

    // Geometry only. The web client may summon its keyboard for a tap in
    // this field, without receiving any paths or the field's native value.
    func fieldRect(in box: CGRect) -> [Double]? {
      guard let field, let rect = try? Target.bounds(field), box.contains(rect) else { return nil }
      return [(rect.minX-box.minX)/box.width, (rect.minY-box.minY)/box.height,
        rect.width/box.width, rect.height/box.height]
    }
  }
  private let panel: Panel?
  private var service: NSRunningApplication?
  private var panelPointer: VirtualPointer?
  private var lastTap: (CGPoint, CFTimeInterval)?
  var captureID: CGWindowID { panel?.id ?? pointer.window }

  private static func number(_ node: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    return getID?(node, &id) == .success && id != 0 ? id : nil
  }

  // AXSheets is frequently empty for Electron. The host sheet appears
  // directly under its owning window, never as a new top-level tab.
  private static func sheets(_ w: AXUIElement) -> [AXUIElement] {
    var result = attribute(w, "AXSheets") as? [AXUIElement] ?? []
    for node in attribute(w, "AXChildren") as? [AXUIElement] ?? [] {
      if attribute(node, "AXRole") as? String == "AXSheet",
        !result.contains(where: { CFEqual($0, node) }) { result.append(node) }
    }
    return result
  }

  private static func openPanel(_ w: AXUIElement, pid: pid_t) -> Panel? {
    let list = sheets(w)
    var owner: pid_t = 0
    guard list.count == 1, let host = list.first,
      attribute(host, "AXRole") as? String == "AXSheet",
      attribute(host, "AXIdentifier") as? String == "open-panel",
      let parent = attribute(host, "AXParent"), CFEqual(parent, w),
      AXUIElementGetPid(host, &owner) == .success, owner == pid,
      let id = number(host), id != number(w) else { return nil }
    // New Folder is a second host sheet next to the open panel's content.
    // While a new AX tree is being built, keep the parent identity stable.
    let nested = sheets(host)
    if nested.count == 1, let child = nested.first,
      let parent = attribute(child, "AXParent"), CFEqual(parent, host),
      AXUIElementGetPid(child, &owner) == .success, owner == pid,
      let childID = number(child), childID != id, childID != number(w),
      let field = folderField(child) {
      return Panel(picker: host, host: child, id: childID, field: field)
    }
    return Panel(picker: host, host: host, id: id, field: nil)
  }

  // Match the native naming form by controls, independent of locale.
  // A permission prompt, password field or generic alert cannot be edited.
  private static func folderField(_ sheet: AXUIElement) -> AXUIElement? {
    guard attribute(sheet, "AXRole") as? String == "AXSheet",
      let children = attribute(sheet, "AXChildren") as? [AXUIElement], (5...6).contains(children.count),
      let create = attribute(sheet, "AXDefaultButton"), let cancel = attribute(sheet, "AXCancelButton"),
      !CFEqual(create, cancel) else { return nil }
    let roles = children.map { attribute($0, "AXRole") as? String }
    // The inline validation message adds one line for duplicate names.
    guard roles.filter({$0 == "AXStaticText"}).count == children.count - 3,
      let index = roles.firstIndex(of: "AXTextField"),
      children.contains(where: { CFEqual($0, create) && attribute($0, "AXRole") as? String == "AXButton" }),
      children.contains(where: { CFEqual($0, cancel) && attribute($0, "AXRole") as? String == "AXButton" })
    else { return nil }
    let field = children[index]
    guard attribute(field, "AXSubrole") as? String != "AXSecureTextField",
      attribute(field, "AXProtectedContent") as? Bool != true,
      attribute(field, "AXEnabled") as? Bool == true,
      let parent = attribute(field, "AXParent"), CFEqual(parent, sheet)
    else { return nil }
    return field
  }

  private static let panelService = "com.apple.appkit.xpc.openAndSavePanelService"
  private static func contentID(_ picker: AXUIElement) -> CGWindowID? {
    let parts = (attribute(picker, "AXChildren") as? [AXUIElement] ?? []).filter {
      attribute($0, "AXRole") as? String == "AXSplitGroup"
    }
    guard parts.count == 1 else { return nil }
    return number(parts[0])
  }

  // AppKit exposes two trees. Match the service's focused dialog to the
  // Codex sheet via the open-panel ID, parent and shared text field.
  private static func serviceDialog(_ pid: pid_t, for panel: Panel) -> CGWindowID? {
    guard let pickerID = contentID(panel.picker),
      let focused = attribute(AXUIElementCreateApplication(pid), "AXFocusedWindow"),
      CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
    let dialog = focused as! AXUIElement
    guard let id = number(dialog) else { return nil }
    if let field = panel.field {
      guard attribute(dialog, "AXRole") as? String == "AXSheet",
        let parent = attribute(dialog, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID(),
        number(parent as! AXUIElement) == pickerID,
        attribute(parent as! AXUIElement, "AXIdentifier") as? String == "OpenPanel",
        let children = attribute(dialog, "AXChildren") as? [AXUIElement],
        children.contains(where: { CFEqual($0, field) })
      else { return nil }
    } else if id != pickerID || attribute(dialog, "AXIdentifier") as? String != "OpenPanel" {
      return nil
    }
    return id
  }

  func bindPanel(in content: SCShareableContent) throws {
    guard let panel else { return }
    guard let id = Self.contentID(panel.picker), id != panel.id,
      let remote = content.windows.first(where: { $0.windowID == id }),
      remote.windowLayer == 0, remote.frame.size == (try Self.bounds(panel.picker)).size,
      let owner = remote.owningApplication, owner.bundleIdentifier == Self.panelService,
      let service = NSRunningApplication(processIdentifier: owner.processID),
      service.bundleIdentifier == Self.panelService,
      service.bundleURL?.path.hasPrefix("/System/Library/") == true
    else { throw Self.invalid }
    var target = id
    if panel.field != nil {
      guard let child = Self.serviceDialog(owner.processID, for: panel), child != id,
        content.windows.contains(where: { $0.windowID == child && $0.windowLayer == 0 &&
          $0.owningApplication?.processID == owner.processID && $0.frame.size == size })
      else { throw Self.invalid }
      target = child
    }
    self.service = service
    panelPointer = VirtualPointer(pid: owner.processID, window: target)
  }
  private static func application(_ pid: pid_t) throws -> (NSRunningApplication, AXUIElement) {
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
      throw Failure("请在系统设置 → 隐私与安全 → 无障碍中允许 TabRelay，然后重新启动应用。")
    }
    guard getID != nil, setPoint != nil else { throw Failure("此 macOS 缺少窗口定向事件支持") }
    guard let app = try locate(), app.processIdentifier == pid else { throw invalid }
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.35)
    return (app, root)
  }
  private static func windows(_ root: AXUIElement) throws -> [AXUIElement] {
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess(),
      let state = CGSessionCopyCurrentDictionary() as? [String: Any],
      state["kCGSSessionOnConsoleKey"] as? Bool == true,
      state["CGSSessionScreenIsLocked"] as? Bool != true,
      let windows = attribute(root, "AXWindows") as? [AXUIElement]
    else { throw invalid }
    return windows
  }
  private static func eligibleID(_ w: AXUIElement, allowSheets: Bool = false) -> CGWindowID? {
    var id: CGWindowID = 0
    guard attribute(w, "AXSubrole") as? String == "AXStandardWindow",
      attribute(w, "AXMinimized") as? Bool == false,
      attribute(w, "AXModal") as? Bool != true,
      allowSheets || sheets(w).isEmpty,
      getID?(w, &id) == .success, id > 0 else { return nil }
    return id
  }
  // Electron may defer exposing web areas until accessibility is enabled.
  private static func enableWebAreas(_ root: AXUIElement) {
    for name in ["AXManualAccessibility", "AXEnhancedUserInterface"] {
      _ = AXUIElementSetAttributeValue(root, name as CFString, kCFBooleanTrue)
    }
  }
  static func prepareTitles(_ pid: pid_t) throws {
    let (_, root) = try application(pid)
    _ = try windows(root)
    enableWebAreas(root)
  }
  // Electron names the macOS window "ChatGPT" while its top-level web area
  // carries the current conversation title. Stop at that document boundary.
  private static func sessionTitle(_ window: AXUIElement) -> String {
    var level = [window]
    var remaining = 40
    for _ in 0..<12 {
      var next: [AXUIElement] = []
      for node in level {
        remaining -= 1
        guard remaining >= 0 else { return "" }
        let role = attribute(node, "AXRole") as? String
        if role == "AXWebArea" {
          guard let owner = attribute(node, "AXWindow"), CFEqual(owner, window) else { continue }
          return attribute(node, "AXTitle") as? String ?? ""
        }
        if role == "AXWindow" || role == "AXGroup" || role == "AXScrollArea" || role == "AXSplitGroup" {
          let children = attribute(node, "AXChildren") as? [AXUIElement] ?? []
          next.append(contentsOf: children.prefix(max(0,remaining - next.count)))
        }
      }
      if next.isEmpty { break }
      level = next
    }
    return ""
  }
  static func label(session: String, fallback: String) -> String {
    for raw in [session, fallback] {
      let text = raw.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
      if !text.isEmpty && !["chatgpt", "codex"].contains(text.lowercased()) {
        return String(text.unicodeScalars.prefix(120))
      }
    }
    return ""
  }
  @MainActor static func catalog(_ pid: pid_t, titles: Bool = false) throws -> [WindowInfo] {
    let (_, root) = try application(pid)
    let focused = attribute(root, "AXFocusedWindow")
    var live: [CGWindowID: String] = [:]
    let result = try windows(root).compactMap { w -> WindowInfo? in
      guard let id = eligibleID(w, allowSheets: true) else { return nil }
      let panel = openPanel(w, pid: pid)
      guard panel != nil || sheets(w).isEmpty,
        let box = try? bounds(panel?.host ?? w) else { return nil }
      // A viewer may join after the sheet appeared. Supply its owning
      // window's logical size without capturing the window behind it.
      let parent = panel == nil ? nil : try? bounds(w)
      if let panel { live[panel.id] = panelTokens[panel.id] ?? UUID().uuidString.lowercased() }
      let title = titles ? label(session: sessionTitle(w), fallback: attribute(w, "AXTitle") as? String ?? "") : ""
      return WindowInfo(id: id, title: title, width: Int(box.width), height: Int(box.height),
        focused: focused.map { CFEqual($0, panel?.host ?? w) } ?? false,
        panel: panel.flatMap { live[$0.id] }, nameField: panel?.fieldRect(in: box),
        parentWidth: parent.map { Int($0.width) }, parentHeight: parent.map { Int($0.height) })
    }
    panelTokens = live
    return result.sorted { $0.id < $1.id }
  }
  // Never send a global close shortcut. The named window must still belong
  // to this process and show the same conversation as the confirmation.
  static func closeButton(_ pid: pid_t, id: CGWindowID, title: String) throws -> AXUIElement {
    let (app, root) = try application(pid)
    guard let w = try windows(root).first(where: { eligibleID($0) == id }),
      let raw = attribute(w, "AXCloseButton"), CFGetTypeID(raw) == AXUIElementGetTypeID()
    else { throw invalid }
    let button = raw as! AXUIElement
    var owner: pid_t = 0
    guard AXUIElementGetPid(button, &owner) == .success, owner == pid,
      attribute(button, "AXSubrole") as? String == "AXCloseButton",
      attribute(button, "AXEnabled") as? Bool == true,
      let window = attribute(button, "AXWindow"), CFEqual(window, w),
      label(session: sessionTitle(w), fallback: attribute(w, "AXTitle") as? String ?? "") == title,
      eligibleID(w) == id, !app.isTerminated else { throw invalid }
    return button
  }
  // This is the only remote menu-bar action. No browser-supplied title,
  // accelerator, path, URL or process is ever used to find or invoke it.
  static func newWindow(_ pid: pid_t) throws -> Set<CGWindowID> {
    let (app, root) = try application(pid)
    let existing = try windows(root)
    var ids = Set<CGWindowID>()
    for w in existing {
      var id: CGWindowID = 0
      guard getID?(w, &id) == .success, id != 0,
        attribute(w, "AXModal") as? Bool != true,
        sheets(w).isEmpty else { throw invalid }
      ids.insert(id)
    }
    guard let bar = attribute(root, "AXMenuBar"),
      CFGetTypeID(bar) == AXUIElementGetTypeID(),
      let menus = attribute(bar as! AXUIElement, "AXChildren") as? [AXUIElement]
    else { throw invalid }
    let fileNames = ["File", "文件", "檔案", "ファイル"]
    let titles = ["New Window", "新建窗口", "新視窗", "新增視窗", "新しいウィンドウ"]
    for menu in menus where fileNames.contains(attribute(menu, "AXTitle") as? String ?? "") {
      guard let sub = (attribute(menu, "AXChildren") as? [AXUIElement])?.first,
        let items = attribute(sub, "AXChildren") as? [AXUIElement] else { continue }
      let matches = items.filter { titles.contains(attribute($0, "AXTitle") as? String ?? "") }
      var owner: pid_t = 0
      guard matches.count == 1, let item = matches.first,
        AXUIElementGetPid(item, &owner) == .success, owner == pid, !app.isTerminated,
        attribute(item, "AXRole") as? String == "AXMenuItem",
        attribute(item, "AXEnabled") as? Bool == true else { throw invalid }
      _ = app.activate(options: [])
      guard AXUIElementPerformAction(item, "AXPress" as CFString) == .success else { throw invalid }
      return ids
    }
    throw Failure("应用没有可用的「文件 → 新建窗口」菜单。")
  }
  init(pid: pid_t, expected: CGWindowID) throws {
    (app, root) = try Self.application(pid)
    guard let w = try Self.windows(root).first(where: { candidate in
      var number: CGWindowID = 0
      return getID?(candidate, &number) == .success && number == expected
    }), Self.eligibleID(w, allowSheets: true) == expected
    else { throw Self.invalid }
    window = w
    panel = Self.openPanel(w, pid: pid)
    pointer = VirtualPointer(pid: pid, window: expected)
    size = try Self.bounds(panel?.host ?? w).size
    _ = try validate()
  }
  func validate() throws -> CGRect {
    guard !app.isTerminated, try Self.windows(root).contains(where: { CFEqual($0, window) }),
      Self.eligibleID(window, allowSheets: panel != nil) == pointer.window
    else { throw Self.invalid }
    if let panel {
      guard let current = Self.openPanel(window, pid: pointer.pid),
        current.id == panel.id, CFEqual(current.host, panel.host),
        CFEqual(current.picker, panel.picker) else { throw Self.invalid }
      if let remote = panelPointer {
        guard service?.isTerminated == false else { throw Self.invalid }
        if let field = panel.field {
          guard let live = current.field, CFEqual(live, field),
            Self.serviceDialog(remote.pid, for: current) == remote.window else { throw Self.invalid }
        } else if Self.contentID(panel.picker) != remote.window { throw Self.invalid }
      }
    }
    let bounds = try Self.bounds(panel?.host ?? window)
    // A validation line resizes this same sheet while typing. Its host,
    // service and editable field are still verified above on every command.
    guard bounds.size == size || panel?.field != nil else { throw Failure("窗口大小已变化，需要重新采集。") }
    return bounds
  }
  // Target.handle and all access to the clicked editor run on the input queue.
  // Chromium can expose AXFocused on a background editor while returning no
  // application-wide AXFocusedUIElement at all.
  private var clickedEditor: AXUIElement?
  private var selecting: (last: CGPoint, bounds: CGRect, updated: CFTimeInterval)?
  private var historyEditor: AXUIElement?
  private var history = EditHistory()
  // A Chromium paragraph break can appear in AXValue before it counts
  // towards AXSelectedTextRange. Only translate the exact observed state.
  private var lineCaret: (value: String, observed: NSRange, logical: NSRange)?
  private static let noFocus = Failure("请在视频中点击文本框后再输入。")
  private func element(_ ref: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = attribute(ref, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
      return nil
    }
    return (value as! AXUIElement)
  }
  private func editable(_ ref: AXUIElement) -> Bool {
    guard let role = attribute(ref, "AXRole") as? String,
      ["AXTextArea", "AXTextField"].contains(role),
      let owner = element(ref, "AXWindow"), CFEqual(owner, window),
      attribute(ref, "AXSubrole") as? String != "AXSecureTextField",
      attribute(ref, "AXProtectedContent") as? Bool != true,
      attribute(ref, "AXEnabled") as? Bool != false
    else { return false }
    return true
  }
  private func editor(at point: CGPoint) -> AXUIElement? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit) == .success
    else { return nil }
    // The same point can hit a web text leaf, its container, or the editor.
    for _ in 0..<10 {
      guard let ref = hit, !CFEqual(ref, window) else { break }
      if editable(ref), let bounds = try? Self.bounds(ref), bounds.contains(point) { return ref }
      hit = element(ref, "AXParent")
    }
    return nil
  }
  private func isFrontWindow() -> Bool {
    guard attribute(root, "AXFrontmost") as? Bool == true,
      let focused = element(root, "AXFocusedWindow")
    else { return false }
    return CFEqual(focused, panel?.host ?? window)
  }
  private func prepareClick(_ original: CGRect) throws {
    guard !isFrontWindow() else { return }
    // Explicit clicks and native panel input may request activation. AXFrontmost can report
    // success without activating the Chromium window on macOS 27.
    // Activate the selected sibling, even if another Codex window is already key.
    _ = AXUIElementPerformAction(window, "AXRaise" as CFString)
    _ = AXUIElementSetAttributeValue(window, "AXMain" as CFString, kCFBooleanTrue)
    guard isFrontWindow() || app.activate(options: []) else { throw Failure("系统未允许切换到 Codex。") }
    for _ in 0..<24 {
      if isFrontWindow() {
        // Allow the web view to process its focus event before a clipboard
        // button is pressed. A concurrent switch cancels this click.
        Thread.sleep(forTimeInterval: 0.018)
        guard try validate() == original, isFrontWindow() else { throw Self.invalid }
        return
      }
      Thread.sleep(forTimeInterval: 0.01)
    }
    throw Failure("Codex 未获得前台焦点，本次未点击。")
  }
  // Text selection is not a general remote mouse-down primitive. Accept
  // starts only on an editor or ordinary text, never links or tool buttons.
  private func selectable(at p: CGPoint) -> Bool {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(p.x), Float(p.y), &hit) == .success,
      let hit, let owner = element(hit, "AXWindow"), CFEqual(owner, window)
    else { return false }
    var node = hit
    let text = attribute(hit, "AXRole") as? String == "AXStaticText"
    for _ in 0..<32 {
      guard let role = attribute(node,"AXRole") as? String else { return false }
      if role == "AXTextArea" || role == "AXTextField" { return editable(node) }
      if role == "AXWebArea" { return text }
      if ["AXLink","AXButton","AXMenuItem","AXImage","AXCheckBox","AXSlider","AXWindow",
          "AXToolbar","AXTabGroup","AXRadioButton","AXPopUpButton"].contains(role) { return false }
      if role == "AXGroup", let bounds = try? Self.bounds(node), bounds.height < size.height * 0.85 {
        var actions: CFArray?
        AXUIElementCopyActionNames(node,&actions)
        if (actions as? [String])?.contains("AXPress") == true { return false }
      }
      guard let parent = element(node,"AXParent") else { return false }
      node = parent
    }
    return false
  }
  func releaseSelection(ifIdle: Bool = false) {
    guard let state = selecting,
      !ifIdle || CACurrentMediaTime() - state.updated > 3 else { return }
    selecting = nil
    try? pointer.event(.leftMouseUp, at: state.last, bounds: state.bounds, count: 1)
      .postToPid(pointer.pid)
  }
  private func selectText(_ phase: String?, at point: CGPoint, in rect: CGRect) throws {
    switch phase {
    case "start":
      releaseSelection()
      let local = CGPoint(x: rect.minX + point.x * rect.width, y: rect.minY + point.y * rect.height)
      try prepareClick(rect)
      guard selectable(at: local), isFrontWindow() else { return }
      clickedEditor = editor(at: local)
      let down = try pointer.event(.leftMouseDown, at: point, bounds: rect, count: 1)
      try pointer.event(.mouseMoved, at: point, bounds: rect).postToPid(pointer.pid)
      selecting = (point, rect, CACurrentMediaTime())
      down.postToPid(pointer.pid)
    case "extend","end":
      guard let state = selecting else { return }
      guard state.bounds == rect, isFrontWindow() else { releaseSelection(); return }
      if point != state.last {
        try pointer.event(.leftMouseDragged, at: point, bounds: rect, count: 1).postToPid(pointer.pid)
      }
      selecting = (point,rect,CACurrentMediaTime())
      if phase == "end" { releaseSelection() }
    default: throw Failure("无效的选区操作")
    }
  }
  // Chromium can initially expose only a window-sized scroll area. Enabling
  // accessibility is asynchronous, including when the AX call times out.
  private var lastAXRequest = -Double.infinity
  func prepareAccessibility() {
    guard CACurrentMediaTime() - lastAXRequest > 3 else { return }
    lastAXRequest = CACurrentMediaTime()
    Self.enableWebAreas(root)
  }
  private var pendingClick: (point: CGPoint, time: Double)?
  private func rememberClick(at point: CGPoint, before: AXUIElement?) {
    clickedEditor = nil
    pendingClick = nil
    if before == nil, element(root, "AXFocusedUIElement") == nil { prepareAccessibility() }
    // Allow the real click to place its caret first. Never replay the click.
    Thread.sleep(forTimeInterval: 0.018)
    guard let current = editor(at: point) else {
      pendingClick = (point, CACurrentMediaTime())
      return
    }
    if let before, !CFEqual(current, before) { return }
    if isFrontWindow(), attribute(current, "AXFocused") as? Bool != true {
      _ = AXUIElementSetAttributeValue(current, "AXFocused" as CFString, kCFBooleanTrue)
    }
    clickedEditor = current
  }
  private func focusedEditor() throws -> AXUIElement {
    for attempt in 0..<(pendingClick == nil ? 5 : 40) {
      if let active = element(root, "AXFocusedWindow"), !CFEqual(active, window) {
        throw Self.noFocus
      }
      if let current = element(root, "AXFocusedUIElement"), editable(current),
        attribute(current, "AXFocused") as? Bool == true
      {
        if let previous = clickedEditor, !CFEqual(previous, current), editable(previous) {
          throw Self.noFocus
        }
        pendingClick = nil
        return current
      }
      if let clickedEditor, editable(clickedEditor),
        attribute(clickedEditor, "AXFocused") as? Bool == true
      {
        return clickedEditor
      }
      if let pending = pendingClick {
        if CACurrentMediaTime() - pending.time > 3 { pendingClick = nil; break }
        if attempt == 0 { prepareAccessibility() }
        if let resolved = editor(at: pending.point), attribute(resolved, "AXFocused") as? Bool == true {
          pendingClick = nil
          clickedEditor = resolved
          return resolved
        }
      }
      Thread.sleep(forTimeInterval: 0.012)
    }
    throw Self.noFocus
  }
  // Keyboard events are delivered by PID. With siblings, a missing key window
  // cannot prove which editor would receive the event.
  private func sendKey(_ code: CGKeyCode, in editor: AXUIElement, shift: Bool = false,
    command: Bool = false, text: String? = nil) throws {
    _ = try validate()
    guard try CFEqual(focusedEditor(), editor) else { throw Self.noFocus }
    if let focused = element(root, "AXFocusedWindow") {
      guard CFEqual(focused, window) else { throw Self.noFocus }
    } else if try Self.windows(root).count != 1 { throw Self.noFocus }
    try pointer.keyPair(code, shift: shift, command: command, text: text)
  }
  private func selection(_ editor: AXUIElement) -> NSRange? {
    var r = CFRange()
    guard let raw = attribute(editor, "AXSelectedTextRange"),
      CFGetTypeID(raw) == AXValueGetTypeID(),
      AXValueGetValue(raw as! AXValue, .cfRange, &r), r.location >= 0, r.length >= 0
    else { return nil }
    return NSRange(location: r.location, length: r.length)
  }
  private func setSelection(_ range: NSRange, in editor: AXUIElement) throws {
    var value = CFRange(location: range.location, length: range.length)
    guard let ax = AXValueCreate(.cfRange, &value),
      AXUIElementSetAttributeValue(editor, "AXSelectedTextRange" as CFString, ax) == .success
    else { throw Failure("无法设置光标位置，请重新点击输入位置。") }
    for _ in 0..<12 {
      if selection(editor) == range { return }
      Thread.sleep(forTimeInterval: 0.006)
    }
    throw Failure("未确认光标位置，请重新点击输入位置。")
  }
  // A background Chromium view can return success for AXSelectedText and
  // ignore the edit, and drop process-directed Unicode keys. In this case
  // edit only a verified, plain text value and restore the UTF-16 selection.
  private func edit(_ editor: AXUIElement, text: String?, key: String?) throws {
    guard let raw = attribute(editor, "AXValue") as? String, raw.utf16.count <= 128000,
      !raw.contains("\u{fffc}"), let observed = selection(editor)
    else { throw Self.noFocus }
    if historyEditor.map({ !CFEqual($0,editor) }) ?? true {
      historyEditor = editor
      history = EditHistory()
      lineCaret = nil
    }
    var selected = observed
    if let lineCaret, lineCaret.value == raw, lineCaret.observed == observed {
      selected = lineCaret.logical
    }
    let current = raw == "\n" && selected == NSRange(location:0,length:0) ? "" : raw
    var next = history
    let change: TextEdit?
    if key == "Undo" || key == "Redo" {
      change = next.replay(current, redo: key == "Redo")
      if change == nil { history = next; return }
    } else {
      change = try TextEdit.make(raw: raw, selected: selected, text: text, key: key)
      if let change, let value = change.value, value != current {
        guard value.utf16.count <= 128000 else { throw Self.noFocus }
        next.record(before: TextEdit(value: current, range: selected), after: change)
      }
    }
    guard let change else { return }
    guard try CFEqual(focusedEditor(), editor), attribute(editor, "AXValue") as? String == raw,
      selection(editor) == observed
    else { throw Failure("内容或选区已变化，未写入。") }
    lineCaret = nil
    if let value = change.value {
      // AXValue strips a single trailing line break. The application's
      // own Shift+Return still works in the background and keeps it intact.
      let appendBreak = value == current + "\n"
        && selected == NSRange(location:current.utf16.count,length:0)
        && change.range == NSRange(location:value.utf16.count,length:0)
      let nativeBreak = key == "ShiftEnter" || appendBreak
      let restoreBreak = !nativeBreak && value.hasSuffix("\n") && !value.hasSuffix("\n\n")
      if !nativeBreak {
        let body = restoreBreak ? String(value.dropLast()) : value
        guard AXUIElementSetAttributeValue(editor, "AXValue" as CFString, body as CFString) == .success
        else { throw Failure("输入框拒绝编辑。") }
        try waitForValue(body, in: editor)
        if restoreBreak {
          try setSelection(NSRange(location:body.utf16.count,length:0), in:editor)
        }
      }
      if nativeBreak || restoreBreak {
        guard try CFEqual(focusedEditor(), editor) else { throw Self.noFocus }
        try sendKey(36, in: editor, shift:true)
        try waitForValue(value, in:editor)
        if nativeBreak || change.range == NSRange(location:value.utf16.count,length:0) {
          guard let actual = selection(editor), actual.length == 0 else { throw Self.noFocus }
          lineCaret = (value, actual, change.range)
          history = next
          return
        }
      }
    }
    guard editable(editor), attribute(editor, "AXFocused") as? Bool == true else {
      throw Self.noFocus
    }
    try setSelection(change.range, in: editor)
    history = next
  }
  private func waitForValue(_ value:String, in editor:AXUIElement) throws {
    for _ in 0..<20 {
      let updated = attribute(editor,"AXValue") as? String
      if updated == value || (value.isEmpty && updated == "\n") { return }
      Thread.sleep(forTimeInterval:0.006)
    }
    throw Failure("未确认编辑结果，请查看原窗口。")
  }
  // Native NSMenus live in a separate window. Mirror only a new, local
  // menu of the bound process, never arbitrary windows or AX commands.
  private struct MenuRow: Codable {
    let title: String
    let enabled: Bool
    let checked: Bool
  }
  private struct MenuNotice: Encodable {
    let menu: UInt32
    let x, y: Double
    let items: [MenuRow]
  }
  private struct TrackedMenu {
    let id: UInt32
    let windowID: CGWindowID
    let menu: AXUIElement
    let items: [AXUIElement]
    let rows: [MenuRow]
    let opened: CFTimeInterval
  }
  private var activeMenu: TrackedMenu?
  var hasMenu: Bool { activeMenu != nil }
  var onMenu: ((Data, Bool) -> Void)?
  private func publishMenu(_ id: UInt32, at p: CGPoint = .zero, rows: [MenuRow] = []) {
    if let data = try? JSONEncoder().encode(MenuNotice(menu: id, x: p.x, y: p.y, items: rows)) {
      onMenu?(data, id != 0)
    }
  }
  private func menuWindows() -> [CGWindowID: CGRect] {
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [:] }
    var found: [CGWindowID: CGRect] = [:]
    for w in windows {
      guard w["kCGWindowOwnerPID"] as? pid_t == pointer.pid,
        let level = w["kCGWindowLayer"] as? Int, level >= 100 && level <= 102,
        let id = w["kCGWindowNumber"] as? CGWindowID,
        let raw = w["kCGWindowBounds"] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: raw as CFDictionary)
      else { continue }
      found[id] = rect
    }
    return found
  }
  private func menuAt(_ position: CGPoint) -> AXUIElement? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(position.x), Float(position.y), &hit) == .success else { return nil }
    for _ in 0..<5 {
      guard let n = hit else { return nil }
      if attribute(n, "AXRole") as? String == "AXMenu" {
        var pid: pid_t = 0
        guard AXUIElementGetPid(n, &pid) == .success, pid == pointer.pid else { return nil }
        return n
      }
      hit = element(n, "AXParent")
    }
    return nil
  }
  private func menuRow(_ item: AXUIElement) -> MenuRow {
    let title = (attribute(item,"AXTitle") as? String) ?? ""
    let submenu = !(attribute(item, "AXChildren") as? [AXUIElement] ?? []).isEmpty
    let enabled = attribute(item,"AXRole") as? String == "AXMenuItem" &&
      !title.isEmpty && title.count <= 160 && !submenu && attribute(item,"AXEnabled") as? Bool == true
    return MenuRow(title: String(title.prefix(160)), enabled: enabled,
      checked: !((attribute(item,"AXMenuItemMarkChar") as? String) ?? "").isEmpty)
  }
  private func trackMenu(at point: CGPoint, location: CGPoint, previous: [CGWindowID: CGRect]) {
    guard onMenu != nil else { return }
    for _ in 0..<14 {
      Thread.sleep(forTimeInterval: 0.018)
      guard isFrontWindow() else { return }
      for (id, box) in menuWindows() where previous[id] == nil && box.insetBy(dx: -20, dy: -20).contains(location) {
        guard let menu = menuAt(CGPoint(x: box.midX, y: box.midY)),
          let actual = try? Self.bounds(menu), box.intersects(actual),
          let children = attribute(menu, "AXChildren") as? [AXUIElement],
          !children.isEmpty else { continue }
        let items = Array(children.prefix(48))
        let rows = items.map(menuRow)
        guard rows.contains(where: { !$0.title.isEmpty }) else { continue }
        let token = UInt32.random(in: 1...UInt32.max)
        activeMenu = TrackedMenu(id: token, windowID: id, menu: menu, items: items, rows: rows, opened: CACurrentMediaTime())
        publishMenu(token, at: point, rows: rows)
        return
      }
    }
  }
  func dismissMenu() {
    guard let current = activeMenu else { return }
    activeMenu = nil
    _ = AXUIElementPerformAction(current.menu, "AXCancel" as CFString)
    finishMenu(current)
  }
  private func finishMenu(_ current: TrackedMenu) {
    // AXCancel and AXPress can return while the system popup is fading.
    // Keep the capture gate closed until that exact layer disappears.
    for _ in 0..<24 {
      if menuWindows()[current.windowID] == nil { break }
      Thread.sleep(forTimeInterval: 0.016)
    }
    publishMenu(0)
  }
  func checkMenu() {
    guard let current = activeMenu else { return }
    if !isFrontWindow() || CACurrentMediaTime() - current.opened > 60 || menuWindows()[current.windowID] == nil {
      dismissMenu()
    }
  }
  var onClip: ((UInt32, UInt8, Data) -> Void)?
  private var upload: ClipUpload?
  private var pasteEditor: AXUIElement?
  private func cancelUpload() {
    upload = nil
    pasteEditor = nil
  }
  func expireUpload() {
    if let upload, CACurrentMediaTime()-upload.lastPart > 30 { cancelUpload() }
  }
  private func receivePaste(_ cmd: Command, id: UInt32) {
    var pending = false
    defer { if !pending { cancelUpload() } }
    guard panel == nil, activeMenu == nil else { onClip?(id,0,Data()); return }
    if cmd.offset == 0 {
      cancelUpload()
      guard (try? validate()) != nil, isFrontWindow(), let editor = try? focusedEditor(),
        let total = cmd.total else { onClip?(id,0,Data()); return }
      pasteEditor = editor
      guard (cmd.key == "file") == (cmd.filename != nil),
        cmd.filename.map(RelayClip.safeName) ?? true else { onClip?(id,4,Data()); return }
      guard cmd.key == "text" || total <= cmd.byteLimit else { onClip?(id,8,Data()); return }
      upload = ClipUpload(id:id,total:total,image:cmd.key=="image",filename:cmd.filename,limit:cmd.byteLimit)
    }
    guard upload?.id == id else { return }
    guard upload?.append(cmd) == true else { onClip?(id,0,Data()); return }
    guard let part = upload else { return }
    if part.bytes.count != part.total {
      pending = true
      if part.count % 4 == 0 { onClip?(id,5,Data()) }
      return
    }
    let clip = part.filename == nil ? RelayClip.decode(part.bytes,image:part.image) : nil
    guard clip != nil || part.filename != nil else { onClip?(id,4,Data()); return }
    if part.image, let clip, clip.bytes.count > part.limit { onClip?(id,8,Data()); return }
    guard let editor = pasteEditor, isFrontWindow(), (try? validate()) != nil,
      let focused = try? focusedEditor(), CFEqual(editor, focused), editable(editor)
    else { onClip?(id,0,Data()); return }
    let board = NSPasteboard.general
    if let name = part.filename {
      guard RelayClip.placeFile(name,bytes:part.bytes,board:board) else { onClip?(id,4,Data()); return }
    } else if clip?.write(to:board) != true { onClip?(id,0,Data()); return }
    let version = board.changeCount
    do {
      guard isFrontWindow(), try CFEqual(focusedEditor(),editor), try validate().size == size,
        board.changeCount == version else { throw Self.noFocus }
      history = EditHistory()
      lineCaret = nil
      try pointer.keyPair(9,command:true)
      // Give the target a turn to consume the event before the browser
      // releases this capture to a queued tab.
      Thread.sleep(forTimeInterval:0.08)
      onClip?(id,3,Data())
    } catch { onClip?(id,0,Data()) }
  }
  private func copyResult(_ id: UInt32, since before: Int, maxBytes: Int) {
    let board = NSPasteboard.general
    for _ in 0..<45 {
      guard isFrontWindow() else { break }
      if board.changeCount != before {
        guard let result = RelayClip.copied(from:board,since:before,maxBytes:maxBytes),
          isFrontWindow(), (try? validate()) != nil else { break }
        onClip?(id,result.kind,result.bytes)
        return
      }
      Thread.sleep(forTimeInterval:0.012)
    }
    onClip?(id,0,Data())
  }
  private func copyButton(at point: CGPoint) -> Bool {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit) == .success else { return false }
    for _ in 0..<5 {
      guard let item = hit, !CFEqual(item,window) else { break }
      if attribute(item,"AXRole") as? String == "AXButton" {
        guard let owner = element(item,"AXWindow"), CFEqual(owner,window) else { return false }
        return ["AXTitle","AXDescription","AXHelp"].contains { key in
          guard let label = attribute(item,key) as? String else { return false }
          return Self.copyLabel(label)
        }
      }
      hit = element(item,"AXParent")
    }
    return false
  }
  private static func copyLabel(_ title: String) -> Bool {
    ["复制","拷贝","复制图片","拷贝图像","复制图像","复制代码","复制消息","复制到剪贴板","复制文本",
      "复制文件","拷贝文件","copy file","copy","copy code","copy text","copy message","copy image","copy to clipboard"].contains(
        title.trimmingCharacters(in:.whitespacesAndNewlines).lowercased())
  }
  private func pickMenu(_ cmd: Command) {
    guard let m = activeMenu, cmd.menu == m.id, let i = cmd.index else { return }
    guard i >= 0, m.items.indices.contains(i), m.rows[i].enabled, isFrontWindow(),
      menuWindows()[m.windowID] != nil, let live = attribute(m.menu, "AXChildren") as? [AXUIElement],
      live.indices.contains(i), CFEqual(live[i], m.items[i]), menuRow(live[i]).enabled,
      (attribute(live[i], "AXTitle") as? String) == m.rows[i].title
    else { dismissMenu(); return }
    let copyID = Self.copyLabel(m.rows[i].title) ? cmd.clip : nil
    let prior = copyID.map { _ in NSPasteboard.general.changeCount }
    if AXUIElementPerformAction(live[i], "AXPress" as CFString) == .success {
      activeMenu = nil
      finishMenu(m)
      if let copyID, let prior { copyResult(copyID,since:prior,maxBytes:cmd.byteLimit) }
    } else { dismissMenu() }
  }

  private func handlePanel(_ cmd: Command, in rect: CGRect) throws {
    guard let panel, let remote = panelPointer else { throw Self.invalid }
    // AppKit can deactivate the host while dismissing the naming sheet.
    // Restore it before handling input, then recheck the exact service window.
    try prepareClick(rect)
    let typing = cmd.op == "key" || cmd.op == "text"
    guard isFrontWindow(), Self.serviceDialog(remote.pid, for: panel) == remote.window,
      try (typing || validate() == rect) else { throw Self.invalid }
    if typing {
      let field = element(root, "AXFocusedUIElement")
      if let name = panel.field {
        if cmd.op == "key", cmd.key == "Escape" || cmd.key == "Enter" {
          if cmd.key == "Enter" {
            guard let action = element(panel.host, "AXDefaultButton"),
              attribute(action, "AXEnabled") as? Bool == true else { return }
          }
          try remote.keyPair(cmd.key == "Escape" ? 53 : 36)
          return
        }
        guard let field, CFEqual(name, field), attribute(field, "AXFocused") as? Bool == true
        else { throw Self.noFocus }
        if cmd.op == "text" {
          guard let text = cmd.text, !text.isEmpty, text.utf16.count <= 1000,
            !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }),
            AXUIElementSetAttributeValue(name, "AXSelectedText" as CFString, text as CFString) == .success
          else { throw Failure("未能输入文件夹名称") }
        } else if cmd.key == "SelectAll" {
          guard let value = attribute(name, "AXValue") as? String else { throw Self.noFocus }
          try setSelection(NSRange(location: 0, length: value.utf16.count), in: name)
        } else if let key = cmd.key,
          let code: CGKeyCode = ["ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,
            "ArrowUp":126,"Backspace":51,"Delete":117][key] {
          try remote.keyPair(code)
        }
        return
      }
      let search = field.map { Self.number($0) == remote.window &&
        attribute($0, "AXSubrole") as? String == "AXSearchField" } ?? false
      if let text = cmd.text, cmd.op == "text", search,
        !text.isEmpty, text.utf16.count <= 1000,
        !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) {
        for c in text {
          guard String(c).utf16.count <= 20, isFrontWindow(), try validate() == rect else { throw Self.invalid }
          try remote.keyPair(0, text: String(c))
        }
      } else if cmd.op == "key", let key = cmd.key {
        if search && key == "SelectAll" { try remote.keyPair(0, command: true); return }
        let keys: [String: CGKeyCode] = ["ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,
          "ArrowUp":126,"Enter":36,"Escape":53]
        if let code = keys[key] { try remote.keyPair(code) }
        else if search && key == "Backspace" { try remote.keyPair(51) }
      }
      return
    }
    guard let x = cmd.x, let y = cmd.y else { return }
    let point = CGPoint(x:x, y:y)
    switch cmd.op {
    case "click":
      let now = CACurrentMediaTime()
      let local = CGPoint(x:x * rect.width, y:y * rect.height)
      let twice = lastTap.map { now - $0.1 < NSEvent.doubleClickInterval &&
        hypot($0.0.x - local.x, $0.0.y - local.y) < 4 } ?? false
      lastTap = twice ? nil : (local, now)
      let count: Int64 = twice ? 2 : 1
      let down = try remote.event(.leftMouseDown, at: point, bounds: rect, count: count)
      let up = try remote.event(.leftMouseUp, at: point, bounds: rect, count: count)
      down.postToPid(remote.pid)
      up.postToPid(remote.pid)
    case "scroll":
      guard let dx = cmd.dx, let dy = cmd.dy, (-1200...1200).contains(dx),
        (-1200...1200).contains(dy) else { throw Self.invalid }
      lastTap = nil
      try remote.event(.scrollWheel, at: point, bounds: rect, dx: dx, dy: dy).postToPid(remote.pid)
    default: break
    }
  }
  func handle(_ cmd: Command) throws {
    if cmd.op == "paste", let id = cmd.clip { receivePaste(cmd,id:id); return }
    if cmd.op != "move" { cancelUpload() }
    if cmd.op == "copy", let id = cmd.clip {
      guard panel == nil, activeMenu == nil, (try? validate()) != nil, isFrontWindow()
      else { onClip?(id,0,Data()); return }
      if let field = element(root,"AXFocusedUIElement"),
         attribute(field,"AXSubrole") as? String == "AXSecureTextField" ||
         attribute(field,"AXProtectedContent") as? Bool == true { onClip?(id,0,Data()); return }
      let prior = NSPasteboard.general.changeCount
      try pointer.keyPair(8,command:true)
      copyResult(id,since:prior,maxBytes:cmd.byteLimit)
      return
    }
    if panel != nil && !["click","scroll","key","text"].contains(cmd.op) { return }
    let rect = try validate()
    if panel != nil { try handlePanel(cmd, in: rect); return }
    if cmd.op == "menu" { pickMenu(cmd); return }
    if activeMenu != nil {
      if cmd.op == "key" && cmd.key == "Escape" { dismissMenu() }
      return
    }
    let isClick = cmd.op == "click" || cmd.op == "rightClick"
    if isClick || cmd.op == "select" { lineCaret = nil }
    if cmd.op != "select" { releaseSelection() }
    if cmd.op == "text" || cmd.op == "key" {
      let editor = try focusedEditor()
      if cmd.op == "text" {
        guard let text = cmd.text, !text.isEmpty, text.utf16.count <= 1000,
          !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
        else { throw Failure("文本无效") }
        if attribute(root, "AXFrontmost") as? Bool != true
          || element(root, "AXFocusedUIElement") == nil
        {
          try edit(editor, text: text, key: nil)
          return
        }
        history = EditHistory()
        lineCaret = nil
        var part = ""
        for c in text {
          guard c.utf16.count <= 20 else { throw Failure("字符过长") }
          if part.utf16.count + c.utf16.count > 20 {
            try sendKey(0, in: editor, text: part)
            part = ""
          }
          part.append(c)
        }
        if !part.isEmpty { try sendKey(0, in: editor, text: part) }
      } else {
        if cmd.key == "SelectAll" {
          lineCaret = nil
          guard let raw = attribute(editor, "AXValue") as? String, raw.utf16.count <= 128000 else {
            throw Self.noFocus
          }
          if raw != "\n" { try setSelection(NSRange(location: 0, length: raw.utf16.count), in: editor) }
          return
        }
        if cmd.key == "Undo" || cmd.key == "Redo" {
          if !isFrontWindow() || (history.hasEdits && historyEditor.map({CFEqual($0,editor)}) == true) {
            try edit(editor, text: nil, key: cmd.key)
          } else {
            try sendKey(6, in: editor, shift: cmd.key == "Redo", command: true)
          }
          return
        }
        let codes: [String: CGKeyCode] = [
          "Enter": 36, "Backspace": 51, "Escape": 53, "ArrowLeft": 123,
          "ArrowRight": 124, "ArrowUp": 126, "ArrowDown": 125, "Delete": 117, "ShiftEnter": 36,
        ]
        guard let key = cmd.key, let code = codes[key] else { throw Failure("不允许此按键") }
        if ["Backspace", "Delete", "ArrowLeft", "ArrowRight", "ShiftEnter"].contains(key),
          (!isFrontWindow() || element(root, "AXFocusedUIElement") == nil)
        {
          try edit(editor, text: nil, key: key)
          return
        }
        lineCaret = nil
        if ["Backspace","Delete","Enter","ShiftEnter"].contains(key) { history = EditHistory() }
        try sendKey(code, in: editor, shift: key == "ShiftEnter")
      }
      return
    }
    guard let x = cmd.x, let y = cmd.y else { throw Self.invalid }
    let point = CGPoint(x: x, y: y)
    let pid = pointer.pid
    if cmd.op == "select" {
      try selectText(cmd.phase, at: point, in: rect)
      return
    }
    if isClick { try prepareClick(rect) }
    try pointer.event(.mouseMoved, at: point, bounds: rect).postToPid(pid)
    switch cmd.op {
    case "move": break
    case "scroll":
      guard let dx = cmd.dx, let dy = cmd.dy, (-1200...1200).contains(dx),
        (-1200...1200).contains(dy)
      else { throw Self.invalid }
      try pointer.event(.scrollWheel, at: point, bounds: rect, dx: dx, dy: dy).postToPid(pid)
    case "click", "rightClick":
      pendingClick = nil
      let secondary = cmd.op == "rightClick"
      let location = CGPoint(x: rect.minX + x * rect.width, y: rect.minY + y * rect.height)
      let before = secondary ? nil : editor(at: location)
      let down = try pointer.event(secondary ? .rightMouseDown : .leftMouseDown, at: point, bounds: rect, count: 1)
      let up = try pointer.event(secondary ? .rightMouseUp : .leftMouseUp, at: point, bounds: rect, count: 1)
      guard isFrontWindow() else { throw Failure("焦点已切换，本次未点击。") }
      let previous = secondary ? menuWindows() : [:]
      let copyID = !secondary && cmd.clip != nil && copyButton(at:location) ? cmd.clip : nil
      let prior = copyID.map { _ in NSPasteboard.general.changeCount }
      down.postToPid(pid)
      up.postToPid(pid)
      if secondary { trackMenu(at: point, location: location, previous: previous) }
      // Refocusing an editor after a secondary click can dismiss its menu.
      if !secondary { rememberClick(at: location, before: before) }
      if copyID == nil, let id = cmd.clip { onClip?(id,6,Data()) }
      if let copyID, let prior { copyResult(copyID,since:prior,maxBytes:cmd.byteLimit) }
    default: throw Self.invalid
    }
  }
}

// Only background AX edits need a local history. It lives in the capture
// process, is bounded, and can never be replayed over an unrelated value.
struct EditHistory {
  private var steps: [(before: TextEdit, after: TextEdit)] = []
  private var cursor = 0
  var hasEdits: Bool { !steps.isEmpty }
  mutating func record(before: TextEdit, after: TextEdit) {
    steps.removeSubrange(cursor...)
    if steps.last?.after.value != before.value { steps.removeAll() }
    if steps.count == 32 { steps.removeFirst() }
    steps.append((before,after))
    cursor = steps.count
  }
  mutating func replay(_ current: String, redo: Bool) -> TextEdit? {
    let index = redo ? cursor : cursor - 1
    guard steps.indices.contains(index) else { return nil }
    let step = steps[index]
    guard current == (redo ? step.before.value : step.after.value) else {
      self = EditHistory()
      return nil
    }
    cursor += redo ? 1 : -1
    return redo ? step.after : step.before
  }
}

// Accessibility ranges are UTF-16. Edit by whole graphemes and refuse stale
// ranges instead of splitting a surrogate pair or replacing an unknown draft.
struct TextEdit {
  let value: String?
  let range: NSRange
  static func make(raw: String, selected: NSRange, text: String?, key: String?) throws -> TextEdit?
  {
    let current = raw == "\n" && selected == NSRange(location: 0, length: 0) ? "" : raw
    guard selected.location >= 0, selected.length >= 0, selected.location <= current.utf16.count,
      selected.length <= current.utf16.count - selected.location,
      var span = Range(selected, in: current),
      span.lowerBound.samePosition(in: current) != nil,
      span.upperBound.samePosition(in: current) != nil
    else { throw Failure("输入选区已变化。") }
    var insert = text ?? ""
    if let key {
      switch key {
      case "ShiftEnter": insert = "\n"
      case "Backspace", "Delete":
        if span.isEmpty {
          if key == "Backspace" && span.lowerBound > current.startIndex {
            span = current.index(before: span.lowerBound)..<span.upperBound
          } else if key == "Delete" && span.upperBound < current.endIndex {
            span = span.lowerBound..<current.index(after: span.upperBound)
          } else {
            return nil
          }
        }
      case "ArrowLeft", "ArrowRight":
        let left = key == "ArrowLeft"
        var index = left ? span.lowerBound : span.upperBound
        if span.isEmpty {
          if left && index > current.startIndex { index = current.index(before: index) }
          if !left && index < current.endIndex { index = current.index(after: index) }
        }
        return TextEdit(
          value: nil, range: NSRange(location: index.utf16Offset(in: current), length: 0))
      default: throw Failure("不支持此编辑操作")
      }
    }
    let location = span.lowerBound.utf16Offset(in: current) + insert.utf16.count
    return TextEdit(
      value: current.replacingCharacters(in: span, with: insert),
      range: NSRange(location: location, length: 0))
  }
}
