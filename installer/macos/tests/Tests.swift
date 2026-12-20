import Foundation

private let fs = FileManager.default

private func expectFailure(
    _ run: () throws -> Void, cancelled: Bool = false,
    file: StaticString = #file, line: UInt = #line
) {
    do {
        try run()
        fatalError("Expected failure", file: file, line: line)
    } catch InstallError.cancelled {
        precondition(cancelled, "Unexpected cancellation", file: file, line: line)
    } catch {
        precondition(!cancelled, "Expected cancellation, got \(error)", file: file, line: line)
    }
}

private final class Fixture {
    let source: URL
    let shared: URL
    let personal: URL
    let target: URL
    let userFile: URL
    var prompts = [URL]()
    var accept = true
    var usePersonal = false
    var fallbackCount = 0
    var running = false
    var values = [Int]()
    var locks = [Bool]()
    var onProgress: (Int) -> Void = { _ in }
    var onLock: (Bool) -> Void = { _ in }
    var onVerify: (URL) throws -> Void = { _ in }

    init(_ path: URL) throws {
        let root = path.appendingPathComponent(UUID().uuidString)
        shared = root.appendingPathComponent("shared")
        personal = root.appendingPathComponent("personal")
        source = root.appendingPathComponent("payload/Keyline.app")
        target = shared.appendingPathComponent("Keyline.app")
        userFile = root.appendingPathComponent("personal-data")
        try fs.createDirectory(at: shared, withIntermediateDirectories: true)
        try Data([42]).write(to: userFile)
        try writeApp(source, id: 2)
    }

    func writeApp(_ app: URL, id: UInt8) throws {
        let bin = app.appendingPathComponent("Contents/MacOS")
        try fs.createDirectory(at: bin, withIntermediateDirectories: true)
        let file = bin.appendingPathComponent("keyline")
        try Data(repeating: id, count: 1_100_000).write(to: file)
        try fs.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
        try fs.createSymbolicLink(atPath: bin.appendingPathComponent("alias").path, withDestinationPath: "keyline")
    }

    func id(_ app: URL) throws -> UInt8 {
        let exe = app.appendingPathComponent("Contents/MacOS/keyline")
        let link = app.appendingPathComponent("Contents/MacOS/alias")
        let destination = try fs.destinationOfSymbolicLink(atPath: link.path)
        let data = try Data(contentsOf: exe)
        guard let id = data.first, id != 0, data.count == 1_100_000, fs.isExecutableFile(atPath: exe.path),
            destination == "keyline"
        else { throw InstallError.message("Invalid test app") }
        return id
    }

    lazy var job = InstallTransaction(
        verify: { [unowned self] url in
            try self.onVerify(url)
            return Data([try self.id(url)])
        }, isRunning: { [unowned self] in self.running },
        progress: { [unowned self] value in
            self.values.append(value)
            self.onProgress(value)
        },
        setLocked: { [unowned self] locked in
            self.locks.append(locked)
            self.onLock(locked)
        })

    @discardableResult func install() throws -> InstalledApp {
        try job.install(
            source: source, applications: shared, userApplications: personal,
            confirmReplace: {
                self.prompts.append($0)
                return self.accept
            },
            confirmUserFolder: {
                self.fallbackCount += 1
                return self.usePersonal
            })
    }

    func check(_ expected: UInt8?) throws {
        let actual = fs.fileExists(atPath: target.path) ? try id(target) : nil
        precondition(actual == expected)
        let data = try Data(contentsOf: userFile)
        precondition(data == Data([42]))
        for folder in [shared, personal] where fs.fileExists(atPath: folder.path) {
            let items = try fs.contentsOfDirectory(atPath: folder.path)
            precondition(!items.contains { $0.hasPrefix(".Keyline-install-") })
        }
    }
}

@main
enum Tests {
    static func main() throws {
        // A test runner is not a Developer ID signed Keyline installation helper.
        expectFailure { _ = try BundleVerifier() }
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        do {
            let f = try Fixture(root)
            let receipt = try f.install()
            try f.job.checkInstalled(receipt)
            try f.check(2)
            precondition(f.prompts.isEmpty && f.locks == [true])
            precondition(f.values == f.values.sorted() && f.values.last == 100 && f.values.contains(91))
            try Data([5]).write(to: f.target.appendingPathComponent("Contents/MacOS/keyline"))
            expectFailure { try f.job.checkInstalled(receipt) }
        }
        do {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.accept = false
            expectFailure({ try f.install() }, cancelled: true)
            try f.check(1)
            precondition(f.prompts.map(\.path) == [f.target.path] && f.locks.isEmpty)
        }
        do {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.onLock = { [unowned f] _ in f.job.cancel() }
            try f.install()
            try f.check(2)
            precondition(f.prompts.map(\.path) == [f.target.path] && f.locks == [true])
        }
        for cancelAt in [1, 6, 98] {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.onProgress = { [unowned f] value in if value >= cancelAt { f.job.cancel() } }
            expectFailure({ try f.install() }, cancelled: true)
            try f.check(1)
            precondition(f.locks.isEmpty)
        }
        for runningAtStart in [true, false] {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.running = runningAtStart
            f.onProgress = { [unowned f] value in if value == 98 { f.running = true } }
            expectFailure { try f.install() }
            try f.check(1)
            precondition(f.locks.isEmpty)
        }
        for invalid in ["source", "target", "staged"] {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.onVerify = { [unowned f] url in
                let role = url.path == f.source.path ? "source" : url.path == f.target.path ? "target" : "staged"
                if role == invalid { throw InstallError.message("Invalid signature") }
            }
            expectFailure { try f.install() }
            try f.check(1)
            precondition(f.locks.isEmpty)
        }
        do {
            let f = try Fixture(root)
            try fs.createSymbolicLink(at: f.target, withDestinationURL: f.source)
            expectFailure { try f.install() }
            precondition(f.prompts.isEmpty && f.locks.isEmpty)
            try f.check(2)
        }
        do {
            let f = try Fixture(root)
            f.onProgress = { [unowned f] value in if value == 98 { try! f.writeApp(f.target, id: 3) } }
            expectFailure { try f.install() }
            try f.check(3)
            precondition(f.locks.isEmpty)
        }
        do {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.onProgress = { [unowned f] value in
                if value == 98 {
                    try! Data(repeating: 3, count: 1_100_000).write(
                        to: f.target.appendingPathComponent("Contents/MacOS/keyline"))
                }
            }
            expectFailure { try f.install() }
            try f.check(3)
            precondition(f.locks.isEmpty)
        }
        if geteuid() != 0 {
            let f = try Fixture(root)
            try fs.setAttributes([.posixPermissions: 0o555], ofItemAtPath: f.shared.path)
            defer { try? fs.setAttributes([.posixPermissions: 0o755], ofItemAtPath: f.shared.path) }
            f.usePersonal = true
            let receipt = try f.install()
            try f.job.checkInstalled(receipt)
            precondition(f.fallbackCount == 1 && f.locks == [false, true])
            try f.check(nil)
        }
        for chooseHome in [true, false] {
            let f = try Fixture(root)
            try f.writeApp(f.target, id: 1)
            f.onVerify = { [unowned f] url in if url.path == f.target.path { throw InstallError.write(EACCES) } }
            f.usePersonal = chooseHome
            if chooseHome {
                let result = try f.install()
                precondition(result.url.path == f.personal.appendingPathComponent("Keyline.app").path)
                try f.job.checkInstalled(result)
            } else {
                expectFailure({ try f.install() }, cancelled: true)
                precondition(!fs.fileExists(atPath: f.personal.path))
            }
            precondition(f.fallbackCount == 1)
            try f.check(1)
        }
        print("macOS installer transaction tests passed (temporary bundles and injected signature verifier)")
    }
}
