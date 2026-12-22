import AppKit

@main struct BridgeProbe {
  @MainActor static func main() async throws {
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    signal(SIGPIPE, SIG_IGN)
    guard AXIsProcessTrusted(), CGPreflightPostEventAccess(),
      CGPreflightScreenCaptureAccess()
    else { exit(4) }
    let launcher = Launcher()
    launcher.home()
    launcher.start()
    for _ in 0..<300 {
      if !launcher.url.isEmpty || launcher.relay == nil { break }
      try await Task.sleep(for: .milliseconds(75))
    }
    guard launcher.url.hasPrefix("https://127.0.0.1:"), launcher.code.count == 12,
      launcher.fingerprint.count == 64
    else {
      print(launcher.errorMessage)
      launcher.stop()
      exit(5)
    }
    let initial = launcher.code
    launcher.newCode()
    for _ in 0..<50 {
      if initial != launcher.code { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    guard launcher.code.count == 12, initial != launcher.code else {
      launcher.stop()
      exit(6)
    }
    launcher.stop()
    for _ in 0..<100 {
      if launcher.relay == nil { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    guard launcher.relay == nil, launcher.input == nil, launcher.url.isEmpty else { exit(7) }
    print("AppKit pipe, status display, code rotation and shutdown OK")
  }
}
