import AppKit
import WebKit

private final class DragArea: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
    override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
}

final class InstallerWindow: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    var onAction: ((String) -> Void)?
    var onFailure: (() -> Void)?
    private var ready = false
    let panel = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 528, height: 340),
        styleMask: [.titled, .fullSizeContentView, .closable, .miniaturizable, .resizable],
        backing: .buffered, defer: false)
    lazy var web: WKWebView = {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(self, name: "keyline")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.allowsLinkPreview = false
        return view
    }()

    private func png(_ image: NSImage) -> Data? {
        guard
            let bitmap = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: 256, pixelsHigh: 256,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                isPlanar: false, colorSpaceName: .deviceRGB,
                bytesPerRow: 0, bitsPerPixel: 0),
            let context = NSGraphicsContext(bitmapImageRep: bitmap)
        else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.imageInterpolation = .high
        image.draw(in: NSRect(x: 0, y: 0, width: 256, height: 256))
        NSGraphicsContext.restoreGraphicsState()
        return bitmap.representation(using: .png, properties: [:])
    }

    func load(html: String, folder: URL) {
        panel.title = "安装 Keyline"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.titlebarSeparatorStyle = .none
        panel.collectionBehavior = [.fullScreenNone]
        panel.contentMinSize = NSSize(width: 380, height: 320)
        panel.contentMaxSize = NSSize(width: 780, height: 520)
        panel.isReleasedWhenClosed = false
        panel.center()
        guard let content = panel.contentView,
            let icon = png(NSWorkspace.shared.icon(forFile: folder.path))
                ?? NSImage(named: NSImage.folderName).flatMap(png)
        else {
            onFailure?()
            return
        }
        web.frame = content.bounds
        web.autoresizingMask = [.width, .height]
        content.addSubview(web)
        let drag = DragArea(
            frame: NSRect(x: 0, y: content.bounds.height - 44, width: content.bounds.width, height: 44))
        drag.autoresizingMask = [.width, .minYMargin]
        content.addSubview(drag)

        let page = html.replacingOccurrences(
            of: "KEYLINE_APPLICATIONS_ICON",
            with: "data:image/png;base64," + icon.base64EncodedString())
        web.loadHTMLString(page, baseURL: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { if !self.ready { self.onFailure?() } }
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let initialPage =
            !ready && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
        decisionHandler(initialPage ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { onFailure?() }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === web, message.frameInfo.isMainFrame,
            let action = (message.body as? [String: Any])?["action"] as? String
        else { return }
        if action == "ready" { ready = true }
        if ready { onAction?(action) }
    }

    func send(_ payload: [String: Any]) {
        web.callAsyncJavaScript(
            "window.keylineEvent(payload)", arguments: ["payload": payload],
            in: nil, in: .page, completionHandler: nil)
    }
}

#if !INSTALLER_WINDOW_TEST
    @main
#endif
final class Installer: NSObject, NSApplicationDelegate, NSWindowDelegate {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = Installer()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    private let scene = InstallerWindow()
    private var panel: NSWindow { scene.panel }
    private let applications = URL(fileURLWithPath: "/Applications", isDirectory: true)
    private let personal = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
    private let worker = DispatchQueue(label: "dev.keyline.installer.copy", qos: .userInitiated)
    private var ready = false
    private var failed = false
    private var job: InstallTransaction?
    private var installed: InstalledApp?
    private var closeAfterWork = false
    private var quitPending = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        appMenu.addItem(withTitle: "退出安装器", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let item = NSMenuItem()
        item.submenu = appMenu
        menu.addItem(item)
        NSApp.mainMenu = menu
        panel.delegate = self
        guard let resources = Bundle.main.resourceURL,
            let html = try? String(contentsOf: resources.appendingPathComponent("installer.html"), encoding: .utf8)
        else { return failPage() }
        scene.onFailure = { [weak self] in self?.failPage() }
        scene.onAction = { [weak self] action in self?.handle(action) }
        scene.load(html: html, folder: applications)
    }

    private func failPage() {
        guard !failed else { return }
        failed = true
        job?.cancel()
        let alert = NSAlert()
        alert.messageText = "安装界面加载失败"
        alert.informativeText = "请关闭安装器并重新打开。若仍无法加载，请重新下载 Keyline。"
        alert.runModal()
        NSApp.terminate(nil)
    }

    private func handle(_ action: String) {
        guard !failed else { return }
        switch action {
        case "ready" where !ready:
            ready = true
            panel.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        case "install" where ready && job == nil && installed == nil: install()
        case "cancel" where installed == nil: job?.cancel()
        case "open" where job == nil:
            if let installed { open(installed) }
        case "close": panel.performClose(nil)
        default: break
        }
    }

    private func confirm(_ title: String, detail: String, accept: String) -> Bool {
        guard !closeAfterWork, !quitPending, !failed else { return false }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: accept)
        return alert.runModal() == .alertSecondButtonReturn
    }

    private func newJob() -> InstallTransaction {
        // Initialize the policy once on the serial worker, never on the UI thread.
        var policy: BundleVerifier?
        let task = InstallTransaction(
            verify: { url in
                let verifier = try policy ?? BundleVerifier()
                policy = verifier
                return try verifier.verify(url)
            },
            isRunning: {
                DispatchQueue.main.sync {
                    NSRunningApplication.runningApplications(withBundleIdentifier: BundleVerifier.identifier)
                        .contains { !$0.isTerminated }
                }
            },
            progress: { percent in
                DispatchQueue.main.async { self.scene.send(["type": "progress", "value": percent]) }
            },
            setLocked: { locked in
                DispatchQueue.main.async { self.scene.send(["type": locked ? "locked" : "unlocked"]) }
            })
        job = task
        return task
    }

    private func install() {
        let source = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/Keyline.app")
        let task = newJob()
        worker.async { [applications, personal] in
            let result = Result {
                try task.install(
                    source: source, applications: applications, userApplications: personal,
                    confirmReplace: { target in
                        DispatchQueue.main.sync {
                            self.confirm(
                                "要替换现有的 Keyline 吗？", detail: "将替换 \(target.path) 中的应用。你的设置和工作数据将保留。", accept: "替换")
                        }
                    },
                    confirmUserFolder: {
                        DispatchQueue.main.sync {
                            self.confirm(
                                "改为仅为当前用户安装？", detail: "没有权限写入公共应用程序文件夹。可以安装到 \(personal.path)，供当前账户使用。",
                                accept: "为我安装")
                        }
                    })
            }
            DispatchQueue.main.async {
                guard self.finishWork() else { return }
                switch result {
                case .success(let app):
                    self.installed = app
                    self.scene.send(["type": "done"])
                case .failure(InstallError.cancelled): self.scene.send(["type": "cancelled"])
                case .failure(let error): self.scene.send(["type": "error", "message": error.localizedDescription])
                }
            }
        }
    }

    private func open(_ app: InstalledApp) {
        let task = newJob()
        worker.async {
            do {
                try task.checkInstalled(app)
                DispatchQueue.main.async {
                    if self.closeAfterWork || self.quitPending {
                        _ = self.finishWork()
                        return
                    }
                    NSWorkspace.shared.openApplication(at: app.url, configuration: .init()) { launched, error in
                        DispatchQueue.main.async {
                            guard self.finishWork() else { return }
                            if launched != nil && error == nil {
                                self.panel.close()
                            } else {
                                self.openError(error?.localizedDescription ?? "请从应用程序文件夹打开 Keyline。")
                            }
                        }
                    }
                }
            } catch {
                DispatchQueue.main.async { if self.finishWork() { self.openError(error.localizedDescription) } }
            }
        }
    }

    private func openError(_ detail: String) {
        scene.send(["type": "error", "installed": true, "message": "无法打开 Keyline。\(detail)"])
    }

    private func finishWork() -> Bool {
        job = nil
        if quitPending {
            NSApp.reply(toApplicationShouldTerminate: true)
            return false
        }
        if closeAfterWork {
            panel.close()
            return false
        }
        return !failed
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard let job else { return true }
        closeAfterWork = true
        job.cancel()
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let job else { return .terminateNow }
        quitPending = true
        job.cancel()
        return .terminateLater
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
