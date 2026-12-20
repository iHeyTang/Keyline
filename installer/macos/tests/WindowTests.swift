// Exercise the generated, offline page without creating an installer or opening a visible window.
import AppKit
import WebKit

@main
final class Smoke: NSObject, NSApplicationDelegate {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = Smoke()
        app.delegate = delegate
        app.setActivationPolicy(.prohibited)
        withExtendedLifetime(delegate) { app.run() }
    }
    private let scene = InstallerWindow()
    private var history = [String]()
    func applicationDidFinishLaunching(_ notification: Notification) {
        let tmp = URL(fileURLWithPath: CommandLine.arguments[1])
        let html = try! String(contentsOf: tmp.appendingPathComponent("mac.html"), encoding: .utf8)
        scene.onAction = { action in
            self.history.append(action)
            print("event", action)
            if action == "ready" {
                Task { @MainActor in
                    do { try await self.check() } catch {
                        print(error)
                        exit(5)
                    }
                }
            }
        }
        scene.onFailure = {
            print("FAIL")
            exit(3)
        }
        scene.load(html: html, folder: tmp)
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
            print("timeout")
            exit(4)
        }
    }
    @MainActor func check() async throws {
        try await Task.sleep(nanoseconds: 300_000_000)
        let content = scene.panel.contentView!
        precondition(scene.panel.frame.size == content.bounds.size)
        precondition(scene.web.frame == content.bounds)
        precondition(scene.panel.titlebarAppearsTransparent && scene.panel.titleVisibility == .hidden)
        let bar = [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].map {
            scene.panel.standardWindowButton($0)!
        }
        let rects = bar.map { content.convert($0.bounds, from: $0) }
        precondition(bar.allSatisfy { !$0.isHidden && $0.isEnabled })
        precondition(rects.allSatisfy { $0.minY >= content.bounds.height - 44 && $0.maxX < 90 })
        let hit = content.hitTest(NSPoint(x: 260, y: content.bounds.height - 36))
        precondition(hit?.mouseDownCanMoveWindow == true && hit?.superview === content)
        print("window", scene.panel.frame.size, "lights", rects)
        func evaluate(_ js: String) async throws {
            let response = try await scene.web.evaluateJavaScript(js)
            precondition(response as? Bool == true, js)
        }
        try await evaluate(
            "document.querySelector('#source').getBoundingClientRect().top > 44 && document.querySelector('#folder img').naturalWidth===256"
        )
        try await evaluate(
            "document.querySelector('#folder').click();document.body.dataset.state==='running'")
        scene.send(["type": "progress", "value": 45])
        scene.send(["type": "locked"])
        try await evaluate(
            "document.querySelector('#percent').textContent==='45%' && document.querySelector('#cancel').hidden"
        )
        scene.send(["type": "unlocked"])
        try await evaluate(
            "document.querySelector('#cancel').click();document.querySelector('#cancel').disabled")
        scene.send(["type": "cancelled"])
        try await evaluate("document.body.dataset.state==='ready'")
        try await evaluate(
            "document.querySelector('#folder').click();document.body.dataset.state==='running'")
        scene.send(["type": "done"])
        try await evaluate(
            "document.querySelector('#open').click();document.body.dataset.state==='done'")
        scene.send(["type": "error", "message": "test", "installed": true])
        try await evaluate(
            "document.querySelector('#error').open && document.querySelector('#message').textContent==='test' && document.body.dataset.state==='done'"
        )
        precondition(history == ["ready", "install", "cancel", "install", "open"])
        try await evaluate(
            "document.querySelector('#error').close();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));true"
        )
        try await Task.sleep(nanoseconds: 100_000_000)
        precondition(history.last == "close")
        print("macOS WKWebView bridge and native window checks passed")
        exit(0)
    }
}
