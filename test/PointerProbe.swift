// AppKit conversion only. No CGEvent is posted and the test window stays hidden.
import AppKit

@main struct Probe {
  static func main() throws {
    NSApplication.shared.setActivationPolicy(.accessory)
    let board = NSPasteboard.withUniqueName()
    defer { board.releaseGlobally() }
    let old = board.changeCount
    let sample = Data("复制和粘贴\t🌿\n下一行".utf8)
    precondition(RelayClip.decode(sample,image:false)!.write(to:board))
    precondition(RelayClip.copied(from:board,since:old)?.bytes == sample)
    precondition(RelayClip.copied(from:board,since:board.changeCount) == nil)
    let prev = board.changeCount
    let image = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:48,pixelsHigh:48,bitsPerSample:8,
      samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
    image.bitmapData?[0] = 255
    let png = image.representation(using:.png,properties:[:])!
    let actual = RelayClip.decode(png,image:true)!
    precondition(actual.write(to:board))
    let result = RelayClip.copied(from:board,since:prev)!
    precondition(result.kind == 1 && NSBitmapImageRep(data:result.bytes)?.pixelsWide == 48)
    precondition(RelayClip.decode(sample,image:true) == nil)
    precondition(RelayClip.decode(Data([0,0]),image:false) == nil)
    var upload = ClipUpload(id:7,total:sample.count,image:false)
    for i in sample.indices {
      let payload = Data([sample[i]]).base64EncodedString()
      let cmd = Command(op:"paste",frame:1,x:nil,y:nil,dx:nil,dy:nil,text:payload,key:"text",clip:7,offset:i,total:sample.count)
      precondition(upload.append(cmd))
      precondition(!upload.append(cmd))
    }
    precondition(upload.bytes == sample)
    print("Private pasteboard text, image, replay and stale copy checks OK")
    let filename = "测试🌿 20 MB.bin"
    let data = Data(repeating:0x4a,count:20*1024*1024)
    let prevFile = board.changeCount
    precondition(!RelayClip.placeFile("../bad",bytes:data,board:board))
    precondition(!RelayClip.placeFile("a",bytes:data+Data([1]),board:board))
    precondition(RelayClip.placeFile(filename,bytes:data,board:board))
    let url = URL(string:board.string(forType:.fileURL)!)!
    precondition(url.lastPathComponent == filename && url.deletingLastPathComponent().lastPathComponent.hasPrefix("TabRelay-"))
    defer { try? FileManager.default.removeItem(at:url); try? FileManager.default.removeItem(at:url.deletingLastPathComponent()) }
    precondition(RelayClip.copied(from:board,since:prevFile,maxBytes:1024*1024)?.kind == 8)
    let fileResult = RelayClip.copied(from:board,since:prevFile)!
    precondition(fileResult.kind == 7 && fileResult.bytes.dropFirst(4+filename.utf8.count) == data)
    var chunks = ClipUpload(id:12,total:data.count,image:false,filename:filename)
    for start in stride(from:0,to:data.count,by:36864) {
      let encoded = data[start..<min(data.count,start+36864)].base64EncodedString()
      let command = Command(op:"paste",frame:2,x:nil,y:nil,dx:nil,dy:nil,text:encoded,key:"file",
        clip:12,filename:filename,limit:20*1024*1024,offset:start,total:data.count)
      precondition(chunks.append(command))
    }
    precondition(chunks.bytes == data)
    print("Private pasteboard file round trip at 20 MiB, custom cap, traversal and overflow checks OK")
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
