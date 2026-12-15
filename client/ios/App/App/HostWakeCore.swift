import Foundation

enum HostWakeError: Error, Equatable {
    case invalidHost
    case invalidUrl
    case invalidToken
    case vaultUnavailable

    var code: String {
        switch self {
        case .invalidHost: return "host_wake_invalid_host"
        case .invalidUrl: return "host_wake_invalid_url"
        case .invalidToken: return "host_wake_invalid_token"
        case .vaultUnavailable: return "host_wake_vault_unavailable"
        }
    }
}

struct HostWakeMetadata: Equatable {
    let configured: Bool
    let url: String?
    let hasToken: Bool

    var dictionary: [String: Any] {
        var result: [String: Any] = ["configured": configured, "hasToken": hasToken]
        if let url { result["url"] = url }
        return result
    }
}

enum HostWakeResult: Equatable {
    case ok(status: Int)
    case http(status: Int)
    case redirect
    case timeout
    case network
    case notConfigured
    case vaultUnavailable

    var dictionary: [String: Any] {
        switch self {
        case .ok(let status): return ["ok": true, "status": status]
        case .http(let status): return ["ok": false, "kind": "http", "status": status]
        case .redirect: return ["ok": false, "kind": "redirect"]
        case .timeout: return ["ok": false, "kind": "timeout"]
        case .network: return ["ok": false, "kind": "network"]
        case .notConfigured: return ["ok": false, "kind": "not_configured"]
        case .vaultUnavailable: return ["ok": false, "kind": "vault_unavailable"]
        }
    }
}

struct HostWakeRecord: Codable, Equatable {
    let url: String
    let token: String?
}

enum HostWakeValidation {
    static let maxUrlBytes = 2048
    static let maxTokenBytes = 2048
    static let userAgent = "TaroBird-Wake/1"

    static func hostId(_ raw: String?) throws -> String {
        guard let raw, raw.utf8.count == 68, raw.hasPrefix("hub_") else { throw HostWakeError.invalidHost }
        let hex = raw.utf8.dropFirst(4)
        let valid = hex.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        guard valid else { throw HostWakeError.invalidHost }
        return raw
    }

    private static func hasControlChars(_ value: String) -> Bool {
        for scalar in value.unicodeScalars {
            if scalar.value <= 0x1F || scalar.value == 0x7F { return true }
        }
        return false
    }

    private static func hasWhitespace(_ value: String) -> Bool {
        value.unicodeScalars.contains { $0.properties.isWhitespace }
    }

    static func url(_ raw: String?) throws -> String {
        guard let raw, !hasControlChars(raw) else { throw HostWakeError.invalidUrl }
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= maxUrlBytes,
              !hasWhitespace(trimmed),
              let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil,
              components.fragment == nil,
              let normalized = components.url?.absoluteString,
              normalized.utf8.count <= maxUrlBytes
        else { throw HostWakeError.invalidUrl }
        return normalized
    }

    static func token(_ raw: String?) throws -> String {
        guard let raw, !hasControlChars(raw) else { throw HostWakeError.invalidToken }
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        // Sent in an HTTP header: visible ASCII only, no spaces.
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= maxTokenBytes,
              trimmed.unicodeScalars.allSatisfy({ (0x21...0x7E).contains($0.value) })
        else { throw HostWakeError.invalidToken }
        return trimmed
    }
}

final class HostWakeVault {
    private let store: DeviceIdentityStore

    init(store: DeviceIdentityStore) {
        self.store = store
    }

    private static func slot(_ hostId: String) throws -> String {
        "host-wake-v1-" + (try HostWakeValidation.hostId(hostId))
    }

    func readRecord(hostId: String) throws -> HostWakeRecord? {
        let key = try Self.slot(hostId)
        let raw: String?
        do {
            raw = try store.read(key, legacy: false)
        } catch let error as DeviceIdentityError where error.code == "device_pairing_required" {
            // Sealed by an earlier installation (the Keychain outlives app deletion):
            // never revive its URL or token; drop the stale item and treat it as unset.
            try? store.remove(key, legacy: false)
            return nil
        } catch {
            throw HostWakeError.vaultUnavailable
        }
        guard let raw else { return nil }
        guard let data = raw.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(HostWakeRecord.self, from: data),
              let validUrl = try? HostWakeValidation.url(decoded.url)
        else {
            throw HostWakeError.vaultUnavailable
        }
        let validToken: String?
        if let savedToken = decoded.token {
            guard let checked = try? HostWakeValidation.token(savedToken) else {
                throw HostWakeError.vaultUnavailable
            }
            validToken = checked
        } else {
            validToken = nil
        }
        return HostWakeRecord(url: validUrl, token: validToken)
    }

    func loadMetadata(hostId: String) throws -> HostWakeMetadata {
        guard let record = try readRecord(hostId: hostId) else {
            return HostWakeMetadata(configured: false, url: nil, hasToken: false)
        }
        return HostWakeMetadata(configured: true, url: record.url, hasToken: record.token != nil)
    }

    func save(hostId: String, url rawUrl: String, token rawToken: String?, clearToken: Bool) throws -> HostWakeMetadata {
        let key = try Self.slot(hostId)
        let url = try HostWakeValidation.url(rawUrl)
        let nextToken: String?
        if clearToken {
            nextToken = nil
        } else if let rawToken {
            nextToken = try HostWakeValidation.token(rawToken)
        } else {
            nextToken = try readRecord(hostId: hostId)?.token
        }
        let record = HostWakeRecord(url: url, token: nextToken)
        guard let data = try? JSONEncoder().encode(record),
              let encoded = String(data: data, encoding: .utf8)
        else {
            throw HostWakeError.vaultUnavailable
        }
        do {
            try store.write(key, value: encoded)
        } catch {
            throw HostWakeError.vaultUnavailable
        }
        return HostWakeMetadata(configured: true, url: url, hasToken: nextToken != nil)
    }

    func clear(hostId: String) throws {
        let key = try Self.slot(hostId)
        do {
            try store.remove(key, legacy: false)
        } catch {
            throw HostWakeError.vaultUnavailable
        }
    }
}

final class HostWakeHTTPClient {
    typealias Transport = (URLRequest, @escaping (HostWakeResult) -> Void) -> Void

    private let timeoutSeconds: TimeInterval
    private let customTransport: Transport?

    init(timeoutSeconds: TimeInterval = 10, transport: Transport? = nil) {
        self.timeoutSeconds = timeoutSeconds
        self.customTransport = transport
    }

    func makeRequest(url: URL, token: String?) -> URLRequest {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeoutSeconds)
        request.httpMethod = "POST"
        request.httpBody = Data()
        request.httpShouldHandleCookies = false
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        request.setValue(HostWakeValidation.userAgent, forHTTPHeaderField: "User-Agent")
        if let token {
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        return request
    }

    func send(record: HostWakeRecord, completion: @escaping (HostWakeResult) -> Void) {
        guard let url = URL(string: record.url), url.scheme?.lowercased() == "https" else {
            completion(.network)
            return
        }
        let request = makeRequest(url: url, token: record.token)
        if let customTransport {
            customTransport(request, completion)
            return
        }
        performURLSession(request: request, completion: completion)
    }

    func performURLSession(request: URLRequest, sessionConfiguration: URLSessionConfiguration? = nil, completion: @escaping (HostWakeResult) -> Void) {
        let config = sessionConfiguration ?? Self.defaultConfiguration(timeout: timeoutSeconds)
        let delegate = HeaderOnlyNoRedirectDelegate(completion: completion)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        let task = session.dataTask(with: request)
        delegate.bind(session: session)
        task.resume()
    }

    static func defaultConfiguration(timeout: TimeInterval) -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        return config
    }

    static func classify(statusCode: Int) -> HostWakeResult {
        if (300..<400).contains(statusCode) { return .redirect }
        if (200..<300).contains(statusCode) { return .ok(status: statusCode) }
        return .http(status: statusCode)
    }
}

private final class HeaderOnlyNoRedirectDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var capturedStatus: Int?
    private var finished = false
    private var session: URLSession?
    private let completion: (HostWakeResult) -> Void

    init(completion: @escaping (HostWakeResult) -> Void) {
        self.completion = completion
    }

    func bind(session: URLSession) {
        lock.lock()
        self.session = session
        lock.unlock()
    }

    private func resolve(_ result: HostWakeResult) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        finished = true
        let activeSession = session
        session = nil
        lock.unlock()
        activeSession?.finishTasksAndInvalidate()
        completion(result)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        lock.lock()
        capturedStatus = response.statusCode
        lock.unlock()
        // Never follow redirects.
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse {
            lock.lock()
            capturedStatus = http.statusCode
            lock.unlock()
        }
        // Discard response body immediately once headers are received.
        completionHandler(.cancel)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let status = capturedStatus
        lock.unlock()
        if let status {
            resolve(HostWakeHTTPClient.classify(statusCode: status))
            return
        }
        if let http = task.response as? HTTPURLResponse {
            resolve(HostWakeHTTPClient.classify(statusCode: http.statusCode))
            return
        }
        if let urlError = error as? URLError, urlError.code == .timedOut {
            resolve(.timeout)
            return
        }
        resolve(.network)
    }
}

final class HostWakeService {
    private let vault: HostWakeVault
    private let client: HostWakeHTTPClient

    init(store: DeviceIdentityStore, client: HostWakeHTTPClient = HostWakeHTTPClient()) {
        self.vault = HostWakeVault(store: store)
        self.client = client
    }

    func load(hostId: String) throws -> HostWakeMetadata {
        try vault.loadMetadata(hostId: hostId)
    }

    func save(hostId: String, url: String, token: String?, clearToken: Bool) throws -> HostWakeMetadata {
        try vault.save(hostId: hostId, url: url, token: token, clearToken: clearToken)
    }

    func clear(hostId: String) throws {
        try vault.clear(hostId: hostId)
    }

    func wake(hostId: String, completion: @escaping (HostWakeResult) -> Void) {
        let record: HostWakeRecord?
        do {
            record = try vault.readRecord(hostId: hostId)
        } catch let error as HostWakeError where error == .vaultUnavailable {
            completion(.vaultUnavailable)
            return
        } catch {
            completion(.notConfigured)
            return
        }
        guard let record else {
            completion(.notConfigured)
            return
        }
        client.send(record: record, completion: completion)
    }
}
