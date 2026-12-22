import AppKit

@main struct WindowRelay {
  @MainActor static func main() {
    umask(0o077)
    signal(SIGPIPE, SIG_IGN)
    let app = NSApplication.shared
    let delegate = Launcher()
    app.setActivationPolicy(.regular)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}
