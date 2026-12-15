import Foundation
#if canImport(Darwin)
import Darwin
#endif

private func expect(_ condition: Bool, _ message: String) {
    if !condition {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

private final class MemoryKeyStore: DeviceIdentityStore {
    var items: [String: String] = [:]
    var failReads = false
    var failWrites = false

    func read(_ key: String, legacy: Bool) throws -> String? {
        if failReads { throw DeviceIdentityError("device_storage_unavailable") }
        return items[key]
    }
    func write(_ key: String, value: String) throws {
        if failWrites { throw DeviceIdentityError("device_storage_unavailable") }
        items[key] = value
    }
    func remove(_ key: String, legacy: Bool) throws {
        items.removeValue(forKey: key)
    }
}

private final class LoopbackHTTPServer {
    let port: UInt16
    private let listenFD: Int32
    private let queue = DispatchQueue(label: "host-wake-test-server", attributes: .concurrent)
    private let lock = NSLock()
    private var stopped = false
    var requests: [(method: String, path: String, headers: [String: String], bodyLen: Int)] = []
    var handler: ((String, String, [String: String]) -> (Int, [String: String], Data, TimeInterval))?

    init() {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        expect(fd >= 0, "socket creation failed")
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        expect(bound == 0, "bind failed")
        expect(listen(fd, 16) == 0, "listen failed")
        var assigned = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let gotName = withUnsafeMutablePointer(to: &assigned) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        expect(gotName == 0, "getsockname failed")
        self.port = UInt16(bigEndian: assigned.sin_port)
        self.listenFD = fd
        queue.async { [weak self] in self?.acceptLoop() }
    }

    private func acceptLoop() {
        while true {
            let clientFD = accept(listenFD, nil, nil)
            if clientFD < 0 {
                lock.lock(); let isStopped = stopped; lock.unlock()
                if isStopped { return }
                continue
            }
            queue.async { [weak self] in self?.handle(clientFD) }
        }
    }

    private func handle(_ fd: Int32) {
        defer { close(fd) }
        var buf = [UInt8](repeating: 0, count: 16384)
        let n = recv(fd, &buf, buf.count, 0)
        guard n > 0, let raw = String(bytes: buf[0..<n], encoding: .utf8) else { return }
        let parts = raw.components(separatedBy: "\r\n\r\n")
        let headLines = (parts.first ?? "").components(separatedBy: "\r\n")
        let reqParts = (headLines.first ?? "").split(separator: " ")
        let method = reqParts.count > 0 ? String(reqParts[0]) : ""
        let path = reqParts.count > 1 ? String(reqParts[1]) : ""
        var headers: [String: String] = [:]
        for line in headLines.dropFirst() {
            if let idx = line.firstIndex(of: ":") {
                let k = line[..<idx].trimmingCharacters(in: .whitespaces).lowercased()
                let v = line[line.index(after: idx)...].trimmingCharacters(in: .whitespaces)
                headers[k] = v
            }
        }
        let bodyLen = parts.count > 1 ? parts[1].utf8.count : 0
        lock.lock()
        requests.append((method: method, path: path, headers: headers, bodyLen: bodyLen))
        let fn = handler
        lock.unlock()
        let (status, respHeaders, body, delay) = fn?(method, path, headers) ?? (202, [:], Data(), 0)
        if delay > 0 { Thread.sleep(forTimeInterval: delay) }
        var resp = "HTTP/1.1 \(status) OK\r\nConnection: close\r\nContent-Length: \(body.count)\r\n"
        for (k, v) in respHeaders { resp += "\(k): \(v)\r\n" }
        resp += "\r\n"
        var out = Data(resp.utf8)
        out.append(body)
        _ = out.withUnsafeBytes { ptr -> Int in
            guard let base = ptr.baseAddress else { return 0 }
            return Darwin.send(fd, base, out.count, 0)
        }
    }

    func stop() {
        lock.lock(); stopped = true; lock.unlock()
        close(listenFD)
    }
}

@main
struct HostWakeChecks {
static func main() throws {
let validHostId = "hub_" + String(repeating: "a", count: 64)
let validUrl = "https://wake.example.test/v1/start?vm=dev"

// 1. Validation tests
expect((try? HostWakeValidation.hostId(validHostId)) == validHostId, "valid hostId accepted")
for badId in ["", "hub_123", "hub_" + String(repeating: "A", count: 64), "../escape"] {
    expect((try? HostWakeValidation.hostId(badId)) == nil, "invalid hostId rejected: \(badId)")
}
expect((try? HostWakeValidation.url("  \(validUrl)  ")) == validUrl, "valid https URL accepted")
for badUrl in [
    "",
    "http://wake.example.test/start",
    "http://127.0.0.1:8080/wake",
    "https://user:pass@wake.example.test/start",
    "https://wake.example.test/start#frag",
    "https://wake.example.test/has space",
    "https://wake.example.test/\r\n",
] {
    expect((try? HostWakeValidation.url(badUrl)) == nil, "invalid URL rejected: \(badUrl)")
}
expect((try? HostWakeValidation.token("  tok-123  ")) == "tok-123", "valid token accepted")
expect((try? HostWakeValidation.token("abc!~XYZ_-.=/+")) == "abc!~XYZ_-.=/+", "visible ASCII token accepted")
for badTok in ["", "   ", "bad\nline", String(repeating: "x", count: 2049), "two words", "tök", "令牌", "tok\u{00A0}en"] {
    expect((try? HostWakeValidation.token(badTok)) == nil, "invalid token rejected")
}

// 2. Vault tests (token never returned, preserved on URL-only save, cleared cleanly)
let store = MemoryKeyStore()
let vault = HostWakeVault(store: store)
expect((try? vault.loadMetadata(hostId: validHostId)) == HostWakeMetadata(configured: false, url: nil, hasToken: false), "empty metadata")
let savedMeta = try vault.save(hostId: validHostId, url: validUrl, token: "my-secret-token", clearToken: false)
expect(savedMeta == HostWakeMetadata(configured: true, url: validUrl, hasToken: true), "saved metadata")
expect(savedMeta.dictionary["token"] == nil, "metadata dictionary never contains token")

let updatedUrl = "https://wake.example.test/v2/start"
let keptTokenMeta = try vault.save(hostId: validHostId, url: updatedUrl, token: nil, clearToken: false)
expect(keptTokenMeta == HostWakeMetadata(configured: true, url: updatedUrl, hasToken: true), "token preserved on URL update")
expect((try vault.readRecord(hostId: validHostId))?.token == "my-secret-token", "saved token still in vault")

let clearedTokenMeta = try vault.save(hostId: validHostId, url: updatedUrl, token: nil, clearToken: true)
expect(clearedTokenMeta == HostWakeMetadata(configured: true, url: updatedUrl, hasToken: false), "clearToken drops token")
expect((try vault.readRecord(hostId: validHostId))?.token == nil, "vault token is nil after clearToken")

// Locked vault returns vaultUnavailable
store.failReads = true
let lockedService = HostWakeService(store: store)
let lockedSem = DispatchSemaphore(value: 0)
var lockedRes: HostWakeResult?
lockedService.wake(hostId: validHostId) { res in lockedRes = res; lockedSem.signal() }
lockedSem.wait()
expect(lockedRes == .vaultUnavailable, "locked vault produces vaultUnavailable")
store.failReads = false

try vault.clear(hostId: validHostId)
expect((try vault.loadMetadata(hostId: validHostId)).configured == false, "clear removes record")

// Reinstall: Keychain items outlive app deletion, the installation marker does not.
// A wake record sealed by an earlier installation must never revive its URL or token.
func installationKey() -> String { Data((0..<32).map { _ in UInt8.random(in: 0...255) }).base64EncodedString() }
let keychain = MemoryKeyStore()
let firstInstall = installationKey(), secondInstall = installationKey()
let wakeSlot = "host-wake-v1-" + validHostId
let firstVault = HostWakeVault(store: InstallationDeviceStore(backing: keychain, installation: { firstInstall }))
_ = try firstVault.save(hostId: validHostId, url: validUrl, token: "old-install-token", clearToken: false)
expect((try firstVault.readRecord(hostId: validHostId))?.token == "old-install-token", "same installation reads its wake record")
expect(keychain.items[wakeSlot].map { !$0.contains("old-install-token") && !$0.contains("wake.example.test") } == true, "wake record is sealed to the installation")
let reinstalled = InstallationDeviceStore(backing: keychain, installation: { secondInstall })
expect((try? HostWakeVault(store: reinstalled).loadMetadata(hostId: validHostId)) == HostWakeMetadata(configured: false, url: nil, hasToken: false), "reinstall reads a stale wake record as not configured")
expect(keychain.items[wakeSlot] == nil, "stale wake record is deleted after reinstall")
_ = try firstVault.save(hostId: validHostId, url: validUrl, token: "old-install-token", clearToken: false)
let reinstallSem = DispatchSemaphore(value: 0)
var reinstallRes: HostWakeResult?
HostWakeService(store: reinstalled).wake(hostId: validHostId) { res in reinstallRes = res; reinstallSem.signal() }
reinstallSem.wait()
expect(reinstallRes == .notConfigured, "reinstall wake is not configured, never vaultUnavailable or a send")
expect(keychain.items[wakeSlot] == nil, "stale wake record is deleted by wake after reinstall")

// 3. Real URLSession + HeaderOnlyNoRedirectDelegate tests against loopback server
let server = LoopbackHTTPServer()
defer { server.stop() }
let httpClient = HostWakeHTTPClient(timeoutSeconds: 1.0)

func runLiveRequest(path: String, token: String?) -> HostWakeResult {
    let url = URL(string: "http://127.0.0.1:\(server.port)\(path)")!
    let req = httpClient.makeRequest(url: url, token: token)
    let sem = DispatchSemaphore(value: 0)
    var got: HostWakeResult = .network
    httpClient.performURLSession(request: req) { res in
        got = res
        sem.signal()
    }
    expect(sem.wait(timeout: .now() + 5) == .success, "request timed out waiting for delegate")
    return got
}

// 202 + empty POST + Bearer token + generic UA + Set-Cookie ignored
server.handler = { _, path, _ in
    if path == "/ok" { return (202, ["Set-Cookie": "sid=leak"], Data("ignored-body".utf8), 0) }
    if path == "/redir" { return (302, ["Location": "http://127.0.0.1:\(server.port)/target"], Data(), 0) }
    if path == "/forbid" { return (403, [:], Data("denied".utf8), 0) }
    if path == "/slow" { return (200, [:], Data(), 2.0) }
    return (404, [:], Data(), 0)
}

expect(runLiveRequest(path: "/ok", token: "tok-abc") == .ok(status: 202), "202 succeeds")
expect(server.requests.count == 1, "one request recorded")
expect(server.requests[0].method == "POST", "POST method")
expect(server.requests[0].bodyLen == 0, "empty body")
expect(server.requests[0].headers["authorization"] == "Bearer tok-abc", "Bearer header set")
expect(server.requests[0].headers["user-agent"] == "TaroBird-Wake/1", "generic User-Agent")
expect(server.requests[0].headers["cache-control"] == "no-store", "no-store Cache-Control")

// Second call must NOT send cookie from previous Set-Cookie
expect(runLiveRequest(path: "/ok", token: nil) == .ok(status: 202), "second 202 succeeds")
expect(server.requests[1].headers["cookie"] == nil, "cookies never sent")
expect(server.requests[1].headers["authorization"] == nil, "no auth when token nil")

// 302 redirect must NOT be followed
let beforeRedir = server.requests.count
expect(runLiveRequest(path: "/redir", token: "tok-abc") == .redirect, "302 returns .redirect")
expect(server.requests.count == beforeRedir + 1, "redirect target was never requested")
expect(server.requests.allSatisfy { $0.path != "/target" }, "zero hits to /target")

// 403 error
expect(runLiveRequest(path: "/forbid", token: "tok-abc") == .http(status: 403), "403 returns .http(403)")

// Timeout
expect(runLiveRequest(path: "/slow", token: nil) == .timeout, "slow endpoint returns .timeout")

// Unreachable port returns .network
let deadReq = httpClient.makeRequest(url: URL(string: "http://127.0.0.1:1/dead")!, token: nil)
let deadSem = DispatchSemaphore(value: 0)
var deadRes: HostWakeResult = .ok(status: 200)
httpClient.performURLSession(request: deadReq) { res in deadRes = res; deadSem.signal() }
deadSem.wait()
expect(deadRes == .network, "unreachable port returns .network")

print("HostWakeChecks PASSED")
}
}
