import AppKit

@main struct LauncherProbe {
  @MainActor static func main() throws {
    umask(0o077)
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    let app = Launcher()
    func has(_ name: String) -> Bool {
      app.body.subviews.compactMap { $0 as? NSButton }.contains { $0.title == name && $0.isEnabled }
    }
    func checkLayout() {
      for view in app.body.subviews {
        precondition(app.body.bounds.contains(view.frame))
        if let label = view as? NSTextField, !label.isEditable, let cell = label.cell {
          let min = cell.cellSize(
            forBounds: NSRect(x: 0, y: 0, width: view.bounds.width, height: 1000))
          if min.height > view.bounds.height + 1 {
            print("overflow", view.frame, min)
            exit(3)
          }
        }
      }
    }
    app.home()
    precondition(has("开始共享") && has("辅助功能设置") && has("录屏设置"))
    precondition(!app.body.subviews.contains { ($0 as? NSTextField)?.isEditable == true })
    checkLayout()
    for connected in [false, true] {
      app.sharing([
        "url": "https://192.168.123.123:8787",
        "urls": ["https://192.168.123.123:8787", "https://100.92.33.44:8787"],
        "code": connected ? "" : "112233445566",
        "fingerprint": String(repeating: "A", count: 64), "paired": connected, "busy": connected,
      ])
      let scroll = app.body.subviews.compactMap { $0 as? NSScrollView }.first!
      let list = scroll.documentView!
      let buttons = list.subviews.compactMap { $0 as? NSButton }
      precondition(buttons.compactMap { $0.toolTip } == ["https://192.168.123.123:8787", "https://100.92.33.44:8787"])
      precondition(app.body.subviews.allSatisfy { !($0 is NSPopUpButton) })
      precondition(list.subviews.allSatisfy { list.bounds.contains($0.frame) })
      precondition(has("停止共享") && has("撤销配对") == connected && has("生成配对码") != connected)
      checkLayout()
    }
    precondition(!app.window.isVisible)
    print("First run, permissions page, idle and connected layout OK")
  }
}
