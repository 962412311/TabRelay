import AppKit
import ApplicationServices

final class Page: NSView {
  override var isFlipped: Bool { true }
}

@MainActor final class Launcher: NSObject, NSApplicationDelegate {
  let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 550, height: 454),
    styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
  let body = Page(frame: NSRect(x: 0, y: 0, width: 550, height: 454))
  var feedback = NSTextField(labelWithString: "")
  var relay: Process?
  var input: FileHandle?
  var errorMessage = ""
  var stopping = false
  var url = "", code = "", fingerprint = ""

  func applicationDidFinishLaunching(_ notification: Notification) {
    let menu = NSMenu()
    func add(_ title: String, _ entries: [(String, Selector, String)]) {
      let item = NSMenuItem()
      menu.addItem(item)
      let sub = NSMenu(title: title)
      for e in entries { sub.addItem(withTitle: e.0, action: e.1, keyEquivalent: e.2) }
      item.submenu = sub
    }
    add(
      "TabRelay",
      [
        ("隐藏 TabRelay", #selector(NSApplication.hide(_:)), "h"),
        ("退出 TabRelay", #selector(NSApplication.terminate(_:)), "q"),
      ])
    add(
      "编辑",
      [
        ("撤销", Selector(("undo:")), "z"), ("剪切", #selector(NSText.cut(_:)), "x"),
        ("复制", #selector(NSText.copy(_:)), "c"), ("粘贴", #selector(NSText.paste(_:)), "v"),
        ("全选", #selector(NSText.selectAll(_:)), "a"),
      ])
    add(
      "窗口",
      [
        ("最小化", #selector(NSWindow.performMiniaturize(_:)), "m"),
        ("关闭", #selector(NSWindow.performClose(_:)), "w"),
      ])
    NSApp.mainMenu = menu
    window.title = "TabRelay · Codex 网页远控"
    window.isReleasedWhenClosed = false
    window.contentView = body
    window.center()
    home()
    #if !RELAY_TEST
    if CommandLine.arguments.contains("--login") {
      let config = NSWorkspace.OpenConfiguration()
      config.activates = false
      NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: "/Applications/ChatGPT.app"), configuration: config) { _, _ in }
    }
    if AXIsProcessTrusted(), CGPreflightPostEventAccess(), CGPreflightScreenCaptureAccess() {
      start()
      if CommandLine.arguments.contains("--background") { return }
    }
    #endif
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    window.makeKeyAndOrderFront(nil)
    return true
  }
  var retry: Task<Void, Never>?
  func applicationWillTerminate(_ n: Notification) { stop() }

  @discardableResult func label(
    _ text: String, _ x: Int, _ y: Int, _ width: Int, _ height: Int = 22,
    _ size: CGFloat = 13, _ weight: NSFont.Weight = .regular, _ color: NSColor = .labelColor,
    mono: Bool = false
  ) -> NSTextField {
    let l = NSTextField(wrappingLabelWithString: text)
    l.frame = NSRect(x: x, y: y, width: width, height: height)
    l.font =
      mono
      ? .monospacedSystemFont(ofSize: size, weight: weight)
      : .systemFont(ofSize: size, weight: weight)
    l.textColor = color
    l.isSelectable = mono
    l.lineBreakMode = mono ? .byCharWrapping : .byWordWrapping
    body.addSubview(l)
    return l
  }
  @discardableResult func button(
    _ title: String, _ x: Int, _ y: Int, _ width: Int, _ action: Selector, _ primary: Bool = false
  ) -> NSButton {
    let b = NSButton(title: title, target: self, action: action)
    b.frame = NSRect(x: x - 4, y: y - 4, width: width + 8, height: 40)
    b.bezelStyle = .rounded
    b.controlSize = .large
    if primary {
      b.keyEquivalent = "\r"
      b.bezelColor = .systemIndigo
    }
    body.addSubview(b)
    return b
  }
  func header(_ title: String, _ subtitle: String) {
    window.makeFirstResponder(nil)
    body.subviews.forEach { $0.removeFromSuperview() }
    let icon = NSImageView(frame: NSRect(x: 25, y: 23, width: 65, height: 65))
    icon.image = NSApp.applicationIconImage
    icon.imageScaling = .scaleProportionallyUpOrDown
    body.addSubview(icon)
    label(title, 102, 29, 418, 32, 23, .semibold)
    label(subtitle, 103, 63, 416, 23, 13, .regular, .secondaryLabelColor)
    let line = NSBox(frame: NSRect(x: 32, y: 107, width: 486, height: 1))
    line.boxType = .separator
    body.addSubview(line)
  }
  func caption(_ title: String, _ y: Int) {
    label(title, 33, y, 480, 21, 12, .medium, .secondaryLabelColor)
  }
  func home() {
    header("共享 Codex 窗口", "多窗口切换  ·  一个浏览器  ·  局域网或 Tailscale")
    label("准备共享", 33, 133, 480, 25, 17, .semibold)
    label("在 ChatGPT.app 中登录 Codex。共享后，配对的浏览器可查看标题、切换和新建窗口，并操作当前窗口的鼠标和键盘。", 33, 171, 480, 65, 14)
    button("辅助功能设置", 33, 250, 143, #selector(accessibility))
    button("录屏设置", 190, 250, 125, #selector(recording))
    feedback = label(errorMessage, 33, 309, 484, 62, 13, .regular, .systemRed)
    label("关闭窗口后可继续在后台共享", 33, 402, 270, 22, 12, .regular, .secondaryLabelColor)
    button("开始共享", 380, 394, 137, #selector(start), true)
  }
  func copy(_ value: String) {
    guard !value.isEmpty else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(value, forType: .string)
  }
  @objc func copyURL(_ sender: NSButton) { copy(sender.toolTip ?? "") }
  @objc func copyCode() { copy(code) }
  @objc func accessibility() {
    let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    settings("Accessibility")
  }
  @objc func recording() {
    if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    settings("ScreenCapture")
  }
  func settings(_ pane: String) {
    if let url = URL(
      string: "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane)
    {
      NSWorkspace.shared.open(url)
    }
  }
  func sharing(_ record: [String: Any]) {
    guard let address = record["url"] as? String, let fp = record["fingerprint"] as? String else {
      return
    }
    let urls = record["urls"] as? [String] ?? [address]
    url = address
    fingerprint = fp
    code = record["code"] as? String ?? ""
    let busy = record["busy"] as? Bool == true
    let paired = record["paired"] as? Bool == true
    header(busy ? "浏览器已连接" : "正在共享", busy ? "可切换、新建和控制 Codex 窗口" : "使用 Chrome 或 Edge 打开下方任一可达地址。")
    caption("浏览器地址  ·  监听 0.0.0.0:8787  ·  所有 IPv4 接口", 115)
    let scroll = NSScrollView(frame: NSRect(x: 33, y: 138, width: 484, height: 68))
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = urls.count > 2
    scroll.autohidesScrollers = true
    let list = Page(frame: NSRect(x: 0, y: 0, width: 463, height: max(68, urls.count * 34)))
    for (index, value) in urls.enumerated() {
      let y = index * 34
      let item = NSTextField(labelWithString: value)
      item.frame = NSRect(x: 0, y: y + 6, width: 345, height: 22)
      item.font = .monospacedSystemFont(ofSize: 14, weight: .medium)
      item.isSelectable = true
      list.addSubview(item)
      let button = NSButton(title: "复制地址", target: self, action: #selector(copyURL(_:)))
      button.frame = NSRect(x: 349, y: y, width: 112, height: 34)
      button.bezelStyle = .rounded
      button.toolTip = value
      list.addSubview(button)
    }
    scroll.documentView = list
    body.addSubview(scroll)
    if !code.isEmpty {
      caption("一次性配对码  ·  5 分钟内有效  ·  配对后将替换原浏览器", 213)
      label(code, 33, 235, 340, 36, 23, .semibold, .systemIndigo, mono: true)
      button("复制配对码", 396, 233, 121, #selector(copyCode))
    } else {
      caption("浏览器授权", 213)
      label(paired ? "已配对，可直接重连" : "配对码已过期，请重新生成。", 33, 238, 480, 32, 16, .medium)
    }
    caption("首次连接请核对自签名证书的 SHA-256 指纹", 280)
    label(fingerprint, 33, 304, 480, 56, 12, .regular, .secondaryLabelColor, mono: true)
    button("生成配对码", 33, 394, 123, #selector(newCode)).isEnabled = !busy
    button("撤销配对", 169, 394, 108, #selector(revoke)).isEnabled = paired
    button("停止共享", 380, 394, 137, #selector(stop))
  }
  @objc func newCode() { send("pair") }
  @objc func revoke() { send("revoke") }
  func send(_ cmd: String) { try? input?.write(contentsOf: Data((cmd + "\n").utf8)) }
  @objc func stop() {
    retry?.cancel()
    guard relay != nil, !stopping else { return }
    stopping = true
    send("stop")
    try? input?.close()
    input = nil
    header("正在停止共享", "正在关闭连接和采集进程…")
  }
  @objc func start() {
    retry?.cancel()
    guard relay == nil else { return }
    func warn(_ text: String) {
      feedback.textColor = .systemRed
      feedback.stringValue = text
    }
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
      warn("请先在辅助功能设置中允许 TabRelay 控制 Codex 窗口，然后重新启动应用。")
      accessibility()
      return
    }
    guard CGPreflightScreenCaptureAccess() else {
      warn("请在录屏设置中允许 TabRelay 录制窗口，然后重新启动应用。")
      recording()
      return
    }
    let p = Process()
    let stdin = Pipe()
    let stdout = Pipe()
    guard let app = Bundle.main.executableURL else { return }
    p.executableURL = app.deletingLastPathComponent().appendingPathComponent("Relay")
    #if RELAY_TEST
    p.arguments = ["--local-only"]
    #endif
    p.standardInput = stdin
    p.standardOutput = stdout
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch {
      warn("无法启动共享组件，请重新安装 TabRelay。")
      return
    }
    errorMessage = ""
    stopping = false
    relay = p
    input = stdin.fileHandleForWriting
    header("正在准备共享", "正在核对账号，连接时自动查找 Codex 窗口…")
    button("取消", 380, 394, 137, #selector(stop))
    let output = stdout.fileHandleForReading
    Task {
      do {
        for try await line in output.bytes.lines {
          guard
            let record = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
            !stopping
          else { continue }
          if let message = record["error"] as? String {
            errorMessage = message
          } else {
            sharing(record)
          }
        }
      } catch { send("stop") }
      try? input?.close()
      input = nil
      if !stopping && errorMessage.isEmpty { errorMessage = "共享意外停止。请核对 Codex 窗口和网络后重试。" }
      self.relay = nil
      url = ""
      code = ""
      fingerprint = ""
      home()
      if !stopping {
        retry = Task {
          do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
          self.start()
        }
      }
    }
  }
}
