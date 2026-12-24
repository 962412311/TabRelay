// AppKit conversion only. No CGEvent is posted and the test window stays hidden.
import AppKit

@main struct Probe {
  static func main() throws {
    NSApplication.shared.setActivationPolicy(.accessory)
    // Multiple eligible windows can coexist. Check the same caption used by
    // the catalog and the native close confirmation before sending any input.
    precondition(Target.label(session: "  会话\n 一  ", fallback: "窗口") == "会话 一")
    precondition(Target.label(session: " CoDeX ", fallback: "测试  窗口") == "测试 窗口")
    precondition(Target.label(session: "ChatGPT", fallback: "codex") == "")
    precondition(Target.label(session: "", fallback: " \t ") == "")
    let longTitle = String(repeating: "🌿", count: 121)
    precondition(Target.label(session: longTitle, fallback: "") == String(longTitle.prefix(120)))
    let w = NSWindow(
      contentRect: .init(x: 170, y: 200, width: 600, height: 400),
      styleMask: [.borderless], backing: .buffered, defer: false)
    let screen = NSScreen.screens[0].frame
    let bounds = CGRect(x: 170, y: screen.height - 600, width: 600, height: 400)
    let mouse = VirtualPointer(pid: getpid(), window: UInt32(w.windowNumber))
    let p = CGPoint(x: 0.25, y: 0.7)
    for kind: CGEventType in [.mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .scrollWheel] {
      let ev = try mouse.event(kind, at: p, bounds: bounds, count: 1, dy: 10)
      let n = NSEvent(cgEvent: ev)!
      if kind == .rightMouseDown || kind == .rightMouseUp {
        precondition(n.type == (kind == .rightMouseDown ? .rightMouseDown : .rightMouseUp))
        precondition(n.buttonNumber == 1 && n.clickCount == 1)
      }
      precondition(n.windowNumber == w.windowNumber)
      precondition(n.locationInWindow == CGPoint(x: 150, y: 120))
      precondition(ev.location == CGPoint(x: 320, y: bounds.minY + 280))
      precondition(ev.getIntegerValueField(.eventTargetUnixProcessID) == Int64(getpid()))
    }
    let emoji = "👨‍👩‍👧‍👦"
    let start = try TextEdit.make(
      raw: "\n", selected: NSRange(location: 0, length: 0), text: "中" + emoji, key: nil)!
    precondition(start.value == "中" + emoji && start.range.location == 1 + emoji.utf16.count)
    let back = try TextEdit.make(
      raw: start.value!, selected: start.range, text: nil, key: "Backspace")
    precondition(back?.value == "中" && back?.range.location == 1)
    let replace = try TextEdit.make(
      raw: "A🟢B", selected: NSRange(location: 1, length: 2), text: "汉字", key: nil)
    precondition(replace?.value == "A汉字B" && replace?.range.location == 3)
    let line = try TextEdit.make(
      raw: "测试🌿", selected: NSRange(location:4,length:0), text:nil,key:"ShiftEnter")!
    precondition(line.value=="测试🌿\n" && line.range.location==5)
    let next = try TextEdit.make(raw:line.value!,selected:line.range,text:"第二行",key:nil)
    precondition(next?.value=="测试🌿\n第二行" && next?.range.location==8)
    let move = try TextEdit.make(
      raw: "A🟢B", selected: NSRange(location: 1, length: 0), text: nil, key: "ArrowRight")
    precondition(move?.range.location == 3 && move?.value == nil)
    let del = try TextEdit.make(
      raw: "A🟢B", selected: NSRange(location: 1, length: 0), text: nil, key: "Delete")
    precondition(del?.value == "AB" && del?.range.location == 1)
    for stale in [2, 8] {
      do {
        _ = try TextEdit.make(
          raw: "A🟢B", selected: NSRange(location: stale, length: 0), text: "x", key: nil)
        preconditionFailure("accepted invalid UTF-16 selection")
      } catch is Failure {}
    }
    var history = EditHistory()
    let first = TextEdit(value: "测试", range: NSRange(location:0, length:2))
    let second = TextEdit(value: "🌿", range: NSRange(location:2, length:0))
    history.record(before:first,after:second)
    let undo = history.replay("🌿",redo:false)
    precondition(undo?.value=="测试" && undo?.range==first.range)
    precondition(history.replay("测试",redo:true)?.value=="🌿")
    precondition(history.replay("已在 Mac 编辑",redo:false)==nil && !history.hasEdits)
    history.record(before:first,after:second)
    _ = history.replay("🌿",redo:false)
    history.record(before:first,after:start)
    precondition(history.replay(start.value!,redo:true)==nil)
    print("Session titles, AppKit window, coordinates, UTF-16 edits and background undo/redo OK")
  }
}
