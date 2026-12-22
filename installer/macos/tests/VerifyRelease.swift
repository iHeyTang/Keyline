import Foundation
import Security

private func require(_ condition: Bool, _ detail: String) throws {
    if !condition { throw InstallError.message(detail) }
}

// The caller checked the Developer ID, team, version and notarization of the
// source app. Require a valid signature and the same CDHash at each transaction step.
private func digest(_ app: URL) throws -> Data {
    var code: SecStaticCode?
    var raw: CFDictionary?
    let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode)
    guard app.resolvingSymlinksInPath().path == app.path,
        SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code,
        SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess,
        SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &raw) == errSecSuccess,
        let info = raw as NSDictionary?,
        info[kSecCodeInfoTeamIdentifier] as? String == "HXTY9H2826",
        info[kSecCodeInfoIdentifier] as? String == BundleVerifier.identifier,
        let hash = info[kSecCodeInfoUnique] as? Data, !hash.isEmpty
    else { throw InstallError.message("Signature rejected at \(app.path)") }
    return hash
}

private enum Mode { case firstInstall, declineReplacement, confirmReplacement }

@main
private enum VerifyRelease {
    static func main() {
        do {
            try exercise()
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    static func exercise() throws {
        // No caller-supplied destination. Only install under this disposable executable's private temp root.
        let args = CommandLine.arguments
        try require(args.count == 2 && ["aarch64", "x86_64"].contains(args[1]), "Expected a Mac architecture")
        let root = URL(fileURLWithPath: args[0]).resolvingSymlinksInPath().deletingLastPathComponent()
        let temp = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
        var metadata = stat()
        try require(root.deletingLastPathComponent().path == temp.path
            && root.lastPathComponent.hasPrefix("keyline-release-check-")
            && lstat(root.path, &metadata) == 0 && metadata.st_uid == getuid() && metadata.st_mode & 0o077 == 0,
            "Expected private temporary directory")
        let source = root.appendingPathComponent(args[1] + "/Install Keyline.app/Contents/Helpers/Keyline.app")
        let original = try digest(source)
        let destination = root.appendingPathComponent("installed-" + args[1])
        guard mkdir(destination.path, 0o700) == 0 else { throw InstallError.write(errno) }
        let target = destination.appendingPathComponent("Keyline.app")
        var previous: ino_t?
        for mode in [Mode.firstInstall, .declineReplacement, .confirmReplacement] {
            var prompts = [String]()
            var progress = [Int]()
            var locks = [Bool]()
            var userFolder = false
            let transaction = InstallTransaction(verify: { app in
                let hash = try digest(app)
                try require(hash == original, "Application changed during install")
                return hash
            }, isRunning: { false }, progress: { progress.append($0) }, setLocked: { locks.append($0) })
            do {
                let receipt = try transaction.install(
                    source: source, applications: destination, userApplications: destination.appendingPathComponent("unused"),
                    confirmReplace: { url in
                        prompts.append(url.path)
                        return mode == .confirmReplacement && url.path == target.path
                    },
                    confirmUserFolder: { userFolder = true; return false })
                try require(mode != .declineReplacement && receipt.url.path == target.path && receipt.digest == original,
                            "Unexpected install receipt")
                try transaction.checkInstalled(receipt)
                try require(locks == [true] && [1, 5, 93, 98, 100].allSatisfy(progress.contains)
                    && progress.contains(where: { (6...91).contains($0) }) && progress.last == 100
                    && zip(progress, progress.dropFirst()).allSatisfy(<), "Unexpected installation progress")
            } catch InstallError.cancelled where mode == .declineReplacement {
                try require(locks.isEmpty && progress == [1, 5], "Cancellation failed")
            }
            try require(!userFolder && prompts == (mode == .firstInstall ? [] : [target.path]), "Unexpected confirmation")
            try require(lstat(target.path, &metadata) == 0 && metadata.st_mode & S_IFMT == S_IFDIR, "Missing installed app")
            if let previous {
                try require((metadata.st_ino == previous) == (mode == .declineReplacement), "Unexpected replacement")
            }
            previous = metadata.st_ino
            try require(try digest(target) == original, "Installed app changed")
            try require(try FileManager.default.contentsOfDirectory(atPath: destination.path) == ["Keyline.app"],
                        "Leftover install files")
        }
        try require(try digest(source) == original, "Source app changed")
    }
}
