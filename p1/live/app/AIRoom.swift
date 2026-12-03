// AI Room for macOS: starts the local room service (p1/live/start.mjs) and shows it in its own window.
// Quitting the app stops the service the same way as closing its terminal window: a reply in progress is
// recorded as unresolved and never resent.
import AppKit
import AVFoundation
import Speech
import WebKit

final class RoomApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  private var window: NSWindow!
  private var web: WKWebView!
  private var service: Process?
  // The service watches this pipe: if the app goes away for any reason, the pipe closes and the service stops.
  private let lifeline = Pipe()
  private var termSource: DispatchSourceSignal?
  private var origin: URL?
  private var output = ""
  private var stopping = false
  // A link another app asked to open (airoom://room/<id>?show=waiting|board), kept until the page has taken it.
  private var pendingLink: [String: String]?
  // Voice input: macOS's own recognizer, on this Mac only (never sent to a server).
  private var recognizer: SFSpeechRecognizer?
  private var recognition: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?
  private let audio = AVAudioEngine()

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    source.setEventHandler { NSApp.terminate(nil) }
    source.resume()
    termSource = source
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    // The page asks the app for what a browser cannot do: pick folders, and listen for voice input.
    config.userContentController.add(self, name: "airoom")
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

  // Links from other apps on this Mac (Pacer Plus's notifications): go to a room, and to what waits there.
  // Only the room's id and one of two fixed words are taken from the link; it cannot send or approve anything.
  func application(_ application: NSApplication, open urls: [URL]) {
    for url in urls {
      guard url.scheme == "airoom", url.host == "room" else { continue }
      let id = url.pathComponents.dropFirst().first ?? ""
      guard id.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil else { continue }
      var link = ["room": id]
      if let show = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "show" })?.value,
         ["waiting", "board"].contains(show) { link["show"] = show }
      pendingLink = link
      NSApp.activate(ignoringOtherApps: true)
      window?.makeKeyAndOrderFront(nil)
      send("onOpenLink", link)
    }
  }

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

  // The folder holding start.mjs: from the environment (for trying out code in the project), otherwise the copy
  // inside this app (made by build.sh), and only for an older build without one, a folder picked earlier or the
  // project recorded at build time. If none is there any more (the project moved), ask once and remember it.
  private func projectFolder() -> URL? {
    if let own = Bundle.main.resourceURL?.appendingPathComponent("live"), isRoomFolder(own),
       ProcessInfo.processInfo.environment["AIROOM_LIVE_FOLDER"] == nil { return own }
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
        // The service says what went wrong (which process holds the ledger, for one); the log keeps the rest.
        self.showMessage("房间服务已停止", detail: (reason.isEmpty ? "退出码 \(ended.terminationStatus)。" : reason) +
          "\n\n详细记录在 ~/Library/Application Support/AI Room/logs/service.log。")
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

  // Only the room itself opens inside the window; any other link opens in the default browser. The preview
  // panel's frame may show a development server on this Mac.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    if url.scheme == "about" || url.scheme == "blob" || (url.host == origin?.host && url.port == origin?.port && url.scheme == "http") {
      return decisionHandler(.allow)
    }
    if action.targetFrame?.isMainFrame == false, ["http", "https"].contains(url.scheme ?? ""), ["localhost", "127.0.0.1"].contains(url.host ?? "") {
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

  // <input type=file>: the page's attach button and seat pictures.
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.beginSheetModal(for: window) { response in completionHandler(response == .OK ? panel.urls : nil) }
  }
  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "继续")
    alert.addButton(withTitle: "取消")
    alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
  }
  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping () -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.beginSheetModal(for: window) { _ in completionHandler() }
  }

  // Messages from the page. Only the room's own page (same origin) is listened to.
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let origin, message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.host == origin.host,
          message.frameInfo.securityOrigin.port == origin.port ?? 0,
          let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
    switch type {
    case "pickFolders": pickFolders()
    // The page is up: hand over a link that arrived before it was. The page says when it has followed one.
    case "ready": if let link = pendingLink { send("onOpenLink", link) }
    case "linkOpened": pendingLink = nil
    case "dictation":
      if (body["action"] as? String) == "start" { startDictation(locale: body["locale"] as? String ?? "zh-CN") } else { stopDictation(final: true) }
    default: break
    }
  }

  private func send(_ function: String, _ value: Any) {
    guard let data = try? JSONSerialization.data(withJSONObject: value), let json = String(data: data, encoding: .utf8) else { return }
    web?.evaluateJavaScript("window.airoomNative && window.airoomNative.\(function) && window.airoomNative.\(function)(\(json))")
  }

  private func pickFolders() {
    let panel = NSOpenPanel()
    panel.message = "选择要附到这个房间的文件夹（可多选）"
    panel.prompt = "附上"
    panel.canChooseFiles = false
    panel.canChooseDirectories = true
    panel.canCreateDirectories = true
    panel.allowsMultipleSelection = true
    panel.beginSheetModal(for: window) { [weak self] response in
      guard response == .OK else { return }
      self?.send("onFolders", panel.urls.map { $0.path })
    }
  }

  private func startDictation(locale: String) {
    stopDictation(final: false)
    SFSpeechRecognizer.requestAuthorization { [weak self] status in
      DispatchQueue.main.async {
        guard let self else { return }
        guard status == .authorized else {
          return self.send("onDictation", ["error": "没有语音识别权限。请在“系统设置 › 隐私与安全性 › 语音识别”里允许 AI Room。"])
        }
        AVCaptureDevice.requestAccess(for: .audio) { granted in
          DispatchQueue.main.async {
            guard granted else { return self.send("onDictation", ["error": "没有麦克风权限。请在“系统设置 › 隐私与安全性 › 麦克风”里允许 AI Room。"]) }
            self.beginListening(locale: locale)
          }
        }
      }
    }
  }

  private func beginListening(locale: String) {
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: locale)), recognizer.isAvailable else {
      return send("onDictation", ["error": "这台 Mac 上没有可用的 \(locale) 语音识别。"])
    }
    // Only on-device recognition: if this Mac cannot recognize the language locally, nothing is sent anywhere.
    guard recognizer.supportsOnDeviceRecognition else {
      return send("onDictation", ["error": "这台 Mac 不支持在本机识别 \(locale)，为了不把声音传到服务器，语音输入没有开启。"])
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    let input = audio.inputNode
    let format = input.outputFormat(forBus: 0)
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
    audio.prepare()
    do { try audio.start() } catch {
      input.removeTap(onBus: 0)
      return send("onDictation", ["error": "麦克风没有启动：\(error.localizedDescription)"])
    }
    self.recognizer = recognizer
    recognition = request
    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self else { return }
        if let result {
          self.send("onDictation", ["text": result.bestTranscription.formattedString, "final": result.isFinal])
          if result.isFinal { self.stopDictation(final: false); self.send("onDictation", ["state": "stopped"]) }
        } else if error != nil {
          self.stopDictation(final: false)
          self.send("onDictation", ["state": "stopped"])
        }
      }
    }
  }

  private func stopDictation(final: Bool) {
    if audio.isRunning { audio.stop() }
    audio.inputNode.removeTap(onBus: 0)
    if final { recognition?.endAudio() } else { recognitionTask?.cancel() }
    if !final { recognitionTask = nil; recognition = nil }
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
