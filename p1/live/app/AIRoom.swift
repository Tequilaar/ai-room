// AI Room for macOS: starts the local room service (p1/live/start.mjs) and shows it in its own window.
// Quitting the app stops the service the same way as closing its terminal window: a reply in progress is
// recorded as unresolved and never resent.
import AppKit
import WebKit

final class RoomApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
  private var window: NSWindow!
  private var web: WKWebView!
  private var service: Process?
  // The service watches this pipe: if the app goes away for any reason, the pipe closes and the service stops.
  private let lifeline = Pipe()
  private var termSource: DispatchSourceSignal?
  private var origin: URL?
  private var output = ""
  private var stopping = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    source.setEventHandler { NSApp.terminate(nil) }
    source.resume()
    termSource = source
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = self
    web.uiDelegate = self
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1320, height: 860),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "AI Room"
    window.minSize = NSSize(width: 760, height: 520)
    window.contentView = web
    window.setFrameAutosaveName("AIRoomMain")
    if window.frame.origin == .zero { window.center() }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    showMessage("正在打开房间…", detail: "")
    startService()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let service, service.isRunning, !stopping else { return .terminateNow }
    stopping = true
    service.terminate() // SIGTERM: the service closes the room before exiting.
    let deadline = Date().addingTimeInterval(5)
    while service.isRunning && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
    if service.isRunning { kill(service.processIdentifier, SIGKILL) }
    return .terminateNow
  }

  private func isRoomFolder(_ url: URL) -> Bool {
    FileManager.default.fileExists(atPath: url.appendingPathComponent("start.mjs").path) &&
      FileManager.default.fileExists(atPath: url.appendingPathComponent("room.mjs").path)
  }

  // The folder holding start.mjs: from the environment, a folder picked earlier, or the one recorded at build time.
  // If none is there any more (the project moved), ask once and remember the answer.
  private func projectFolder() -> URL? {
    let configured = Bundle.main.object(forInfoDictionaryKey: "AIRoomLiveFolder") as? String
    let remembered = UserDefaults.standard.string(forKey: "AIRoomLiveFolder")
    let candidates = [ProcessInfo.processInfo.environment["AIROOM_LIVE_FOLDER"], remembered, configured].compactMap { $0 }
    if let found = candidates.map({ URL(fileURLWithPath: $0) }).first(where: isRoomFolder) { return found }
    if ProcessInfo.processInfo.environment["AIROOM_SNAPSHOT"] != nil { return nil }
    let panel = NSOpenPanel()
    panel.message = "找不到 AI Room。请选择项目里的 p1/live 文件夹（里面有 start.mjs）。"
    panel.canChooseFiles = false
    panel.canChooseDirectories = true
    panel.allowsMultipleSelection = false
    guard panel.runModal() == .OK, let url = panel.url else { return nil }
    let folder = isRoomFolder(url) ? url : url.appendingPathComponent("p1/live")
    guard isRoomFolder(folder) else { return nil }
    UserDefaults.standard.set(folder.path, forKey: "AIRoomLiveFolder")
    return folder
  }

  private func nodeBinary() -> String? {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    var candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", home + "/.volta/bin/node"]
    if let versions = try? FileManager.default.contentsOfDirectory(atPath: home + "/.nvm/versions/node") {
      candidates += versions.sorted().reversed().map { home + "/.nvm/versions/node/" + $0 + "/bin/node" }
    }
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
  }

  private func startService() {
    guard let folder = projectFolder() else {
      return showMessage("找不到房间程序", detail: "这个应用记住的项目位置里没有 p1/live/start.mjs。项目移动过的话，请在新位置重新运行 p1/live/app/build.sh。")
    }
    guard let node = nodeBinary() else {
      return showMessage("找不到 Node.js", detail: "AI Room 需要本机已有的 Node.js（在 /opt/homebrew/bin 或 /usr/local/bin）。")
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: node)
    process.arguments = ["start.mjs", "--app"]
    process.currentDirectoryURL = folder
    var environment = ProcessInfo.processInfo.environment
    environment["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    process.environment = environment
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    process.standardInput = lifeline
    pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      if data.isEmpty { handle.readabilityHandler = nil; return } // end of output
      guard let text = String(data: data, encoding: .utf8) else { return }
      DispatchQueue.main.async { self?.consume(text) }
    }
    process.terminationHandler = { [weak self] ended in
      DispatchQueue.main.async {
        guard let self, !self.stopping else { return }
        let reason = self.output.split(separator: "\n").filter { !$0.hasPrefix("AIROOM_ENTRY") && !$0.hasPrefix("http") }.joined(separator: "\n")
        self.showMessage("房间服务已停止", detail: (reason.isEmpty ? "退出码 \(ended.terminationStatus)。" : reason) +
          "\n\n如果“AI Room.command”的终端窗口还开着，请先关掉它，再重新打开这个应用。")
      }
    }
    do { try process.run(); service = process }
    catch { showMessage("无法启动房间服务", detail: error.localizedDescription) }
  }

  private func consume(_ text: String) {
    output += text
    guard origin == nil, let line = output.split(separator: "\n").first(where: { $0.hasPrefix("AIROOM_ENTRY ") }),
          let entry = URL(string: String(line.dropFirst("AIROOM_ENTRY ".count))) else { return }
    var parts = URLComponents(url: entry, resolvingAgainstBaseURL: false)
    parts?.fragment = nil
    origin = parts?.url
    web.load(URLRequest(url: entry))
  }

  // Self-check: AIROOM_SNAPSHOT=/path.png opens the room, saves what the window shows, and quits.
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard origin != nil, let path = ProcessInfo.processInfo.environment["AIROOM_SNAPSHOT"] else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
      webView.takeSnapshot(with: nil) { image, _ in
        if let image, let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
           let png = bitmap.representation(using: .png, properties: [:]) {
          try? png.write(to: URL(fileURLWithPath: path))
        }
        NSApp.terminate(nil)
      }
    }
  }

  private func showMessage(_ title: String, detail: String) {
    let escape = { (text: String) in text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
    web.loadHTMLString("""
      <html><body style="font:15px -apple-system,'PingFang SC',sans-serif;color:#23332d;background:#f5f6f2;display:grid;place-items:center;height:100vh;margin:0">
      <div style="max-width:560px;padding:24px"><h2 style="font-weight:650">\(escape(title))</h2>
      <p style="white-space:pre-wrap;color:#4b5a51">\(escape(detail))</p></div></body></html>
      """, baseURL: nil)
  }

  // Only the room itself opens inside the window; any other link opens in the default browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    if url.scheme == "about" || (url.host == origin?.host && url.port == origin?.port && url.scheme == "http") {
      return decisionHandler(.allow)
    }
    if ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
    decisionHandler(.cancel)
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
               windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url, ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
    return nil
  }

  private func buildMenu() {
    let main = NSMenu()
    let appItem = NSMenuItem()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "关于 AI Room", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "隐藏 AI Room", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(withTitle: "退出 AI Room", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    main.addItem(appItem)
    let editItem = NSMenuItem()
    let edit = NSMenu(title: "编辑")
    edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = edit
    main.addItem(editItem)
    let viewItem = NSMenuItem()
    let view = NSMenu(title: "显示")
    view.addItem(withTitle: "重新载入页面", action: #selector(reloadPage), keyEquivalent: "r")
    viewItem.submenu = view
    main.addItem(viewItem)
    let windowItem = NSMenuItem()
    let windowMenu = NSMenu(title: "窗口")
    windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windowMenu.addItem(withTitle: "关闭", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    windowItem.submenu = windowMenu
    main.addItem(windowItem)
    NSApp.mainMenu = main
    NSApp.windowsMenu = windowMenu
  }

  @objc private func reloadPage() { if origin != nil { web.reload() } }
}

let app = NSApplication.shared
let delegate = RoomApp()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
