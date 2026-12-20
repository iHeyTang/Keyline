import Foundation
import Security

enum InstallError: LocalizedError {
    case cancelled
    case message(String)
    case write(Int32)

    var errorDescription: String? {
        switch self {
        case .cancelled: return "安装已取消。"
        case .message(let text): return text
        case .write(ENOSPC), .write(EDQUOT): return "磁盘空间不足，请释放空间后重试。"
        case .write(EPERM), .write(EACCES), .write(EROFS): return "无法写入应用程序文件夹，请检查文件夹权限后重试。"
        case .write(let code): return "无法写入 Keyline，请检查安装目录后重试（\(code)）。"
        }
    }
}

struct BundleVerifier {
    static let identifier = "dev.keyline.launcher"
    private static let developerID = """
        anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists
        and certificate leaf[field.1.2.840.113635.100.6.1.13] exists
        """
    private let requirement: SecRequirement

    private static func requirement(_ expression: String) throws -> SecRequirement {
        var result: SecRequirement?
        guard SecRequirementCreateWithString(expression as CFString, [], &result) == errSecSuccess,
            let result
        else { throw InstallError.message("无法读取安装签名要求。") }
        return result
    }

    private static func signingInfo(_ code: SecStaticCode) -> NSDictionary? {
        var info: CFDictionary?
        guard
            SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
                == errSecSuccess
        else { return nil }
        return info as NSDictionary?
    }

    init() throws {
        var current: SecCode?
        var helper: SecStaticCode?
        let policy = try Self.requirement(Self.developerID + #" and identifier "dev.keyline.installer""#)
        guard SecCodeCopySelf([], &current) == errSecSuccess, let current,
            SecCodeCheckValidity(current, [], policy) == errSecSuccess,
            SecCodeCopyStaticCode(current, [], &helper) == errSecSuccess, let helper,
            let team = Self.signingInfo(helper)?[kSecCodeInfoTeamIdentifier] as? String,
            team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil
        else { throw InstallError.message("安装器签名无效，请重新下载官方安装包。") }
        requirement = try Self.requirement(
            """
            \(Self.developerID) and certificate leaf[subject.OU] = "\(team)"
            and identifier "\(Self.identifier)" and info[CFBundleIdentifier] = "\(Self.identifier)"
            """)
    }

    func verify(_ url: URL) throws -> Data {
        var app: SecStaticCode?
        let strict = SecCSFlags(
            rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode)
        guard SecStaticCodeCreateWithPath(url as CFURL, [], &app) == errSecSuccess, let app,
            SecStaticCodeCheckValidity(app, strict, requirement) == errSecSuccess,
            let digest = Self.signingInfo(app)?[kSecCodeInfoUnique] as? Data
        else { throw InstallError.message("Keyline 签名或开发者身份不符，已停止安装。请检查 \(url.path)。") }
        return digest
    }
}

struct InstalledApp {
    let url: URL
    let digest: Data
}

// Never follow a symlink at the installation root or over an existing app.
private struct DirectoryID: Equatable {
    let device: dev_t
    let inode: ino_t

    init?(_ url: URL) throws {
        var metadata = stat()
        guard lstat(url.path, &metadata) == 0 else {
            if errno == ENOENT { return nil }
            throw InstallError.write(errno)
        }
        guard metadata.st_mode & S_IFMT == S_IFDIR else {
            throw InstallError.message("此位置不是普通文件夹，无法安全安装。请检查 \(url.path)。")
        }
        device = metadata.st_dev
        inode = metadata.st_ino
    }
}

final class InstallTransaction {
    typealias Verify = (URL) throws -> Data
    private let verify: Verify
    private let isRunning: () -> Bool
    private let progress: (Int) -> Void
    private let setLocked: (Bool) -> Void
    private let lock = NSLock()
    private var cancelled = false
    private var committing = false
    private var lastProgress = -1

    init(
        verify: @escaping Verify, isRunning: @escaping () -> Bool,
        progress: @escaping (Int) -> Void, setLocked: @escaping (Bool) -> Void
    ) {
        self.verify = verify
        self.isRunning = isRunning
        self.progress = progress
        self.setLocked = setLocked
    }

    func cancel() {
        lock.withLock { if !committing { cancelled = true } }
    }

    private func checkpoint() throws {
        if lock.withLock({ cancelled }) { throw InstallError.cancelled }
    }

    private func requireClosed() throws {
        try checkpoint()
        if isRunning() { throw InstallError.message("Keyline 正在运行，请先退出 Keyline 再重试。") }
    }

    private func report(_ percent: Int) {
        if percent > lastProgress {
            lastProgress = percent
            progress(percent)
        }
    }

    func checkInstalled(_ app: InstalledApp) throws {
        guard try DirectoryID(app.url) != nil, try verify(app.url) == app.digest else {
            throw InstallError.message("已安装的 Keyline 已发生变化。请重新检查应用程序文件夹。")
        }
    }

    func install(
        source: URL, applications: URL, userApplications: URL,
        confirmReplace: (URL) -> Bool, confirmUserFolder: () -> Bool
    ) throws -> InstalledApp {
        try requireClosed()
        report(1)
        guard try DirectoryID(source) != nil else { throw InstallError.message("缺少 Keyline.app，请重新下载安装包。") }
        let digest = try verify(source)
        report(5)
        try checkpoint()
        do {
            return try stage(source, digest, in: applications, confirmReplace: confirmReplace)
        } catch InstallError.write(let code) where [EPERM, EACCES, EROFS].contains(code) {
            try checkpoint()
            lock.withLock { committing = false }
            setLocked(false)
            guard confirmUserFolder() else { throw InstallError.cancelled }
            lastProgress = -1
            report(5)
            try checkpoint()
            if mkdir(userApplications.path, 0o755) != 0 && errno != EEXIST { throw InstallError.write(errno) }
            return try stage(source, digest, in: userApplications, confirmReplace: confirmReplace)
        }
    }

    private func stage(
        _ source: URL, _ digest: Data, in folder: URL,
        confirmReplace: (URL) -> Bool
    ) throws -> InstalledApp {
        guard let root = try DirectoryID(folder) else { throw InstallError.message("找不到应用程序文件夹。") }
        let target = folder.appendingPathComponent("Keyline.app")
        let old = try DirectoryID(target)
        let oldDigest = try old.map { _ in try verify(target) }
        if old != nil {
            try requireClosed()
            guard confirmReplace(target) else { throw InstallError.cancelled }
        }
        try checkpoint()
        // Use a private directory on the destination volume. Nothing in Application Support is touched.
        let scratch = folder.appendingPathComponent(".Keyline-install-" + UUID().uuidString)
        guard mkdir(scratch.path, 0o700) == 0 else { throw InstallError.write(errno) }
        var cleanup = true
        defer { if cleanup { try? FileManager.default.removeItem(at: scratch) } }
        let staged = scratch.appendingPathComponent("Keyline.app")
        try copyBundle(from: source, to: staged)
        try checkpoint()
        report(93)
        guard let copied = try DirectoryID(staged), try verify(staged) == digest else {
            throw InstallError.message("安装副本与原始应用不符，请重新下载安装包。")
        }
        report(98)
        try checkpoint()
        // An app can be updated in place while a long copy is in flight.
        if let oldDigest, try verify(target) != oldDigest {
            throw InstallError.message("现有 Keyline 在安装期间发生变化，请重新确认后再安装。")
        }
        try requireClosed()
        guard try DirectoryID(folder) == root, try DirectoryID(target) == old, try DirectoryID(staged) == copied
        else {
            throw InstallError.message("安装位置已变化，已停止安装。请检查后重试。")
        }
        try lock.withLock {
            if cancelled { throw InstallError.cancelled }
            committing = true
        }
        setLocked(true)
        // The validated inode becomes the installed app in one operation. Never unlink a live target.
        let mode = old == nil ? RENAME_EXCL : RENAME_SWAP
        guard renamex_np(staged.path, target.path, UInt32(mode)) == 0 else { throw InstallError.write(errno) }
        cleanup = false
        // After a successful rename, a failed identity check must never cause a second
        // install in the personal folder or deletion of an unexpected displaced item.
        let confirmed = try? (DirectoryID(target) == copied && DirectoryID(staged) == old)
        guard confirmed == true else {
            throw InstallError.message("安装目录在替换时发生变化，已保留 \(scratch.path)，请检查后重试。")
        }
        cleanup = true
        report(100)
        return InstalledApp(url: target, digest: digest)
    }

    private var byteCount: Int64 = 0
    private var completedBytes: Int64 = 0

    private func copyBundle(from source: URL, to staged: URL) throws {
        guard
            let entries = FileManager.default.enumerator(
                at: source,
                includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]),
            let state = copyfile_state_alloc()
        else { throw InstallError.message("无法读取安装包。") }
        defer { copyfile_state_free(state) }
        byteCount = 0
        completedBytes = 0
        for case let file as URL in entries {
            try checkpoint()
            let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            if info.isRegularFile == true { byteCount += Int64(info.fileSize ?? 0) }
        }

        // copyfile preserves bundle metadata, executable modes and framework symlinks.
        let callback: copyfile_callback_t = { what, stage, state, _, _, context in
            guard let context else { return COPYFILE_QUIT }
            let job = Unmanaged<InstallTransaction>.fromOpaque(context).takeUnretainedValue()
            if stage == COPYFILE_ERR || what == COPYFILE_RECURSE_ERROR || job.lock.withLock({ job.cancelled }) {
                return COPYFILE_QUIT
            }
            if (what == COPYFILE_COPY_DATA && stage == COPYFILE_PROGRESS)
                || (what == COPYFILE_RECURSE_FILE && stage == COPYFILE_FINISH)
            {
                var bytes: off_t = 0
                if copyfile_state_get(state, UInt32(COPYFILE_STATE_COPIED), &bytes) == 0 {
                    let copied = job.completedBytes + bytes
                    if what == COPYFILE_RECURSE_FILE { job.completedBytes = copied }
                    job.report(6 + Int(min(85, 85 * copied / max(1, job.byteCount))))
                }
            }
            return COPYFILE_CONTINUE
        }
        let pointer = unsafeBitCast(callback, to: UnsafeRawPointer.self)
        let context = Unmanaged.passUnretained(self).toOpaque()
        guard copyfile_state_set(state, UInt32(COPYFILE_STATE_STATUS_CB), pointer) == 0,
            copyfile_state_set(state, UInt32(COPYFILE_STATE_STATUS_CTX), context) == 0
        else {
            throw InstallError.write(errno)
        }
        let flags = copyfile_flags_t(COPYFILE_ALL | COPYFILE_RECURSIVE | COPYFILE_NOFOLLOW | COPYFILE_EXCL)
        if copyfile(source.path, staged.path, state, flags) != 0 {
            let code = errno
            try checkpoint()
            throw InstallError.write(code)
        }
    }
}
