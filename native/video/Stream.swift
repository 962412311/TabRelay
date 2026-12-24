import AppKit
import os
private let health = Logger(subsystem: "io.windowrelay.mac", category: "capture")
import Foundation
import ScreenCaptureKit
import VideoToolbox

func fail(_ error: Error) -> Never {
  FileHandle.standardError.write(Data("实时窗口已停止 · \(error)\n".utf8))
  exit(1)
}

// One serial producer, one outstanding encode. Keep only the newest raw
// image when the viewer is slow. Never drop a reference frame after encoding.
final class Stream: NSObject, SCStreamDelegate, SCStreamOutput, @unchecked Sendable {
  let queue = DispatchQueue(label: "TabRelay.capture", qos: .userInteractive)
  let encoder: Encoder
  var latest, previous: CVPixelBuffer?
  var budget: VideoBudget
  var busy = false
  var paused = false
  // AppKit may briefly expand a window's capture bounds to fit a popup.
  // Gate raw samples before posting the secondary click, not encoded frames.
  private var hidingPopup = false
  private var resumeAfter: UInt64 = 0
  func beginPopup() {
    hidingPopup = true
    latest = nil
  }
  func endPopup() {
    hidingPopup = false
    resumeAfter = mach_absolute_time()
  }
  var sent: UInt32 = 0, seen: UInt32 = 0
  var outstanding: [UInt32: (time: CFTimeInterval, bytes: Int)] = [:]
  init(_ encoder: Encoder) {
    self.encoder = encoder
    budget = VideoBudget(maximum: encoder.maximumBitrate)
  }
  func stream(_ stream: SCStream, didStopWithError error: Error) { fail(error) }
  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    guard !paused, !hidingPopup, type == .screen, sample.isValid,
      let info =
        (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]])?.first,
      let status = info[.status] as? Int, let kind = SCFrameStatus(rawValue: status)
    else { return }
    if let timestamp = info[.displayTime] as? UInt64, timestamp < resumeAfter { return }
    if kind == .idle || kind == .started { return }
    guard kind == .complete else {
      if kind == .stopped { fail(Target.invalid) }
      return
    }
    guard let image = sample.imageBuffer else { return }
    latest = image
    pump()
  }
  func pump() {
    guard !busy, sent - seen < 3, budget.canSubmit, let image = latest else { return }
    latest = nil
    if let previous, identicalPixels(image, previous) { return }
    previous = image
    encoder.adjustBitrate(budget.bitrate)
    busy = true
    sent += 1
    do {
      try encoder.submit(image, number: sent, time: CMClockGetTime(CMClockGetHostTimeClock())) {
        data in
        self.queue.async {
          guard !data.isEmpty else { fail(Failure("硬件编码器未输出有效帧")) }
          self.outstanding[self.sent] = (CACurrentMediaTime(), data.count)
          self.budget.sent(bytes: data.count)
          FileHandle.standardOutput.write(data)
          self.busy = false
          self.pump()
        }
      }
    } catch { fail(error) }
  }
  func consume(_ command: Command) -> Bool {
    if command.op == "ack" {
      guard command.frame == seen + 1, command.frame <= sent else { fail(Target.invalid) }
      seen = command.frame
      guard let ack = outstanding.removeValue(forKey: seen) else { fail(Target.invalid) }
      budget.acknowledge(bytes: ack.bytes, sent: ack.time, now: CACurrentMediaTime())
      pump()
      return false
    }
    guard !paused, command.frame > 0 && command.frame == seen,
      outstanding[seen + 1].map({ CACurrentMediaTime() - $0.time < 0.7 }) ?? true
    else {
      return false
    }
    return true
  }
}

// Keep discovery and menu invocation on one actor. A successful AXPress alone
// does not identify the new window. Wait for a stable, newly focused target.
@MainActor final class WindowObserver {
  struct Update: Encodable {
    let windows: [Target.WindowInfo]
    let created: CGWindowID?
  }
  let pid: pid_t
  private var last: [Target.WindowInfo]?
  init(_ pid: pid_t) { self.pid = pid }

  func publish(_ list: [Target.WindowInfo], created: CGWindowID? = nil) throws {
    guard list != last || created != nil else { return }
    var data = try JSONEncoder().encode(Update(windows: list, created: created))
    data.append(10)
    FileHandle.standardOutput.write(data)
    last = list
  }
  func create() async {
    do {
      let before = try Target.newWindow(pid)
      var candidate: CGWindowID?
      for _ in 0..<40 {
        try await Task.sleep(nanoseconds: 125_000_000)
        let list = try Target.catalog(pid, titles: true)
        let fresh = list.filter { !before.contains($0.id) }
        if fresh.count > 1 { break }
        if let w = fresh.first, w.focused {
          if candidate == w.id {
            try publish(list, created: w.id)
            return
          }
          candidate = w.id
        } else { candidate = nil }
      }
    } catch {
      FileHandle.standardError.write(Data("无法新建窗口 · \(error)\n".utf8))
    }
    try? publish(last ?? [], created: 0)
  }
  struct Close: Decodable {
    let close: CGWindowID
    let title: String
  }
  func close(_ command: Close) {
    guard last?.contains(where: { $0.id == command.close && $0.title == command.title }) == true,
      let button = try? Target.closeButton(pid, id: command.close, title: command.title) else { return }
    // The next catalogue confirms disappearance. Never retry or answer a sheet.
    _ = AXUIElementPerformAction(button, "AXPress" as CFString)
  }
  func run() async throws {
    try Target.prepareTitles(pid)
    Task.detached {
      while let line = readLine() {
        if line == "create" {
          await self.create()
        } else if let request = try? JSONDecoder().decode(Close.self, from: Data(line.utf8)) {
          await self.close(request)
        } else { exit(2) }
      }
      exit(0)
    }
    while true {
      try publish(Target.catalog(pid, titles: true))
      try await Task.sleep(nanoseconds: 400_000_000)
    }
  }
}

@main struct VideoMain {
  @MainActor
  static func main() async {
    do {
      let args = CommandLine.arguments
      if args.count == 2, args[1] == "--cursor" { print(cursorCSS()); return }
      if args.count == 2, args[1] == "--locate" {
        print(try Target.locate()?.processIdentifier ?? 0)
        return
      }
      guard args.count == 3 || args.count == 5, let pid = pid_t(args[2]), pid > 1 else {
        throw Target.invalid
      }
      if ["--check", "--check-windows"].contains(args[1]), args.count == 3 {
        let list = try Target.catalog(pid)
        let selected = list.first(where: { $0.focused }) ?? list.first
        if selected == nil && args[1] == "--check" { throw Target.invalid }
        if !CGPreflightScreenCaptureAccess() && !CGRequestScreenCaptureAccess() {
          throw Failure("请在系统设置 → 隐私与安全 → 录屏与系统录音中允许 TabRelay 录屏，重新启动应用后再试。")
        }
        print(selected?.id ?? 0)
        return
      }
      if args[1] == "--watch", args.count == 3 {
        try await WindowObserver(pid).run()
        return
      }
      guard args.count == 5, args[1] == "--stream", let id = CGWindowID(args[3]),
        ["h264", "h265"].contains(args[4]), CGPreflightScreenCaptureAccess()
      else { throw Target.invalid }
      // Each stream is a fresh CLI process. On macOS 27 the single-window
      // SCContentFilter queries SkyLight before it initializes WindowServer.
      // Establish the AppKit connection on the main thread without activating.
      NSApplication.shared.setActivationPolicy(.prohibited)
      guard !NSScreen.screens.isEmpty else {
        throw Failure("无法连接 Mac 显示会话，请检查登录和显示器状态。")
      }
      let target = try Target(pid: pid, expected: id)
      target.prepareAccessibility()
      let content = try await SCShareableContent.excludingDesktopWindows(
        true, onScreenWindowsOnly: false)
      guard
        let window = content.windows.first(where: {
          $0.windowID == target.captureID && $0.owningApplication?.processID == pid
        }),
        window.windowLayer == 0, window.frame.size == target.size
      else { throw Target.invalid }
      try target.bindPanel(in: content)
      let filter = SCContentFilter(desktopIndependentWindow: window)
      let config = SCStreamConfiguration()
      let size = target.size
      // AX uses logical points. Keep the full backing pixels of a HiDPI
      // window, including tall, half-screen windows on a 4K display.
      let scale = min(
        CGFloat(filter.pointPixelScale), 3840 / max(size.width, size.height),
        sqrt(8_294_400 / (size.width * size.height)))
      config.captureResolution = .best
      config.width = max(2, Int(size.width * scale / 2) * 2)
      config.height = max(2, Int(size.height * scale / 2) * 2)
      config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
      config.queueDepth = 5
      config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      config.showsCursor = false
      config.capturesAudio = false
      config.ignoreShadowsSingleWindow = true
      if #available(macOS 14.2, *) { config.includeChildWindows = false }
      config.scalesToFit = true
      config.preservesAspectRatio = false
      let output = Stream(
        try Encoder(width: config.width, height: config.height, hevc: args[4] == "h265"))
      // Use the same serial output queue as video; auxiliary packets have no frame number.
      target.onClip = { id, kind, bytes in
        output.queue.async {
          var packet = Data()
          packet.put(UInt32(bytes.count+6))
          packet.append(5)
          packet.put(id)
          packet.append(kind)
          packet.append(bytes)
          FileHandle.standardOutput.write(packet)
        }
      }
      target.onMenu = { data, visible in
        output.queue.async {
          if !visible { output.endPopup() }
          guard data.count < 65536 else { return }
          var packet = Data()
          packet.put(UInt32(data.count + 1))
          packet.append(3)
          packet.append(data)
          FileHandle.standardOutput.write(packet)
        }
      }
      let capture = SCStream(filter: filter, configuration: config, delegate: output)
      try capture.addStreamOutput(output, type: .screen, sampleHandlerQueue: output.queue)
      _ = try target.validate()
      try await capture.startCapture()
      let input = DispatchQueue(label: "TabRelay.commands", qos: .userInteractive)
      let timer = DispatchSource.makeTimerSource(queue: input)
      timer.schedule(deadline: .now(), repeating: .milliseconds(500))
      var misses = 0
      timer.setEventHandler {
        target.releaseSelection(ifIdle: true)
        target.expireUpload()
        target.checkMenu()
        do {
          _ = try target.validate()
          if misses > 0 {
            health.notice("Window validation recovered")
            misses = 0
            output.queue.sync { output.paused = false }
          }
        } catch {
          if misses == 0 {
            output.queue.sync { output.paused = true; output.latest = nil }
            target.releaseSelection()
            target.dismissMenu()
            health.error("Window validation paused: \(String(describing: error), privacy: .public)")
          }
          misses += 1
          if misses >= 4 { fail(error) }
        }
      }
      timer.resume()
      DispatchQueue.global(qos: .userInteractive).async {
        let decoder = JSONDecoder()
        while let line = readLine() {
          guard line.utf8.count <= 52*1024,
            let cmd = try? decoder.decode(Command.self, from: Data(line.utf8)),
            cmd.op == "paste" || line.utf8.count <= 8192
          else { exit(2) }
          if output.queue.sync(execute: { output.consume(cmd) }) {
            input.sync {
              guard !output.queue.sync(execute: { output.paused }) else { return }
              let opening = cmd.op == "rightClick"
              if opening { output.queue.sync { output.beginPopup() } }
              defer {
                if opening && !target.hasMenu { output.queue.sync { output.endPopup() } }
              }
              do { try target.handle(cmd) } catch {
                target.releaseSelection()
                // Reject a single input without terminating video. The
                // independent watchdog still enforces the window binding.
                if cmd.op != "move" {
                  FileHandle.standardError.write(Data("输入暂停 · \(error)\n".utf8))
                }
              }
            }
          }
        }
        input.sync { target.releaseSelection(); target.dismissMenu() }
        exit(0)
      }
      // Retain capture and watchdog until stdin closes or the parent stops us.
      while true {
        try await Task.sleep(nanoseconds: 1_000_000_000)
        withExtendedLifetime((timer, capture)) {}
      }
    } catch { fail(error) }
  }
}
