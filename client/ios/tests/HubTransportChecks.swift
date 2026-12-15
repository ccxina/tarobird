import Foundation
import Security
import CryptoKit

private final class EventLog: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [[String: Any]] = []
    func add(_ value: [String: Any]) { lock.lock(); defer { lock.unlock() }; events.append(value) }
    func get(_ id: String, kind: String) -> [[String: Any]] {
        lock.lock(); defer { lock.unlock() }; return events.filter { $0["id"] as? String == id && $0["kind"] as? String == kind }
    }
    func wait(_ id: String, kind: String, count: Int = 1) async throws -> [[String: Any]] {
        let until = ProcessInfo.processInfo.systemUptime + 8
        while ProcessInfo.processInfo.systemUptime < until {
            let found = get(id, kind: kind); if found.count >= count { return found }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        throw HubNetworkError("event_timeout_\(kind)_\(count)")
    }
}

extension HubTLSChecks {
    static func call(_ manager: HubTransport, _ method: String, _ args: [String: Any] = [:]) async throws -> [String: Any] {
        try await withCheckedThrowingContinuation { continuation in manager.invoke(method, args) { continuation.resume(with: $0) } }
    }
    static func allocate(_ manager: HubTransport, _ document: String, _ kind: String = "http") async throws -> String {
        try await call(manager, "allocate", ["kind": kind, "document": document])["value"] as! String
    }
    static func outcome(_ work: () async throws -> Void) async -> String {
        do { try await work(); return "ok" } catch { return (error as? HubNetworkError)?.code ?? String(describing: error) }
    }
    /// Stops this whole process, including its dispatch timers, with SIGSTOP and
    /// resumes it with SIGCONT from an external shell; the Hub fixture keeps
    /// running. This models App suspension on a Mac, not iOS process policy.
    static func suspendProcess(_ seconds: Int) throws -> [String: Double] {
        let began = Date(), uptime = DispatchTime.now().uptimeNanoseconds, pid = getpid()
        let shell = Process(); shell.executableURL = URL(fileURLWithPath: "/bin/sh")
        shell.arguments = ["-c", "kill -STOP \(pid); sleep \(seconds); kill -CONT \(pid)"]
        try shell.run(); shell.waitUntilExit()
        guard shell.terminationStatus == 0 else { throw HubNetworkError("process_suspension_failed") }
        return ["wallSeconds": Date().timeIntervalSince(began), "dispatchSeconds": Double(DispatchTime.now().uptimeNanoseconds - uptime) / 1e9]
    }
    static func managerChecks(_ peer: Fixture, _ ca: SecCertificate, token: String) async throws {
        let events = EventLog(), manager = HubTransport(anchors: [ca], events: { events.add($0) })
        defer { manager.reset(destroy: true); manager.queue.sync {} }
        let origin = peer.peers["rotating"]!, key = peer.peers["key"]!
        var document = try await call(manager, "document")["value"] as! String
        func input(_ path: String, _ body: String? = nil, base: String? = nil, headers: [[String]] = []) -> [String: Any] {
            ["origin": base ?? origin, "hubKey": key, "path": path, "method": body == nil ? "GET" : "POST", "body": body as Any? ?? NSNull(), "headers": headers]
        }
        func open(_ path: String, _ body: String? = nil, base: String? = nil, headers: [[String]] = []) async throws -> String {
            let id = try await allocate(manager, document)
            _ = try await call(manager, "httpOpen", ["id": id, "input": input(path, body, base: base, headers: headers)]); return id
        }
        func read(_ id: String) async throws -> Data {
            try HubTLS.decode(await call(manager, "httpRead", ["id": id])["data"] as! String)
        }
        func socket() async throws -> String {
            let id = try await allocate(manager, document, "socket")
            _ = try await call(manager, "socketOpen", ["id": id, "origin": origin, "hubKey": key])
            _ = try await events.wait(id, kind: "open"); return id
        }
        let authenticated = try await open("/api/conversations", base: peer.peers["hub"]!, headers: [["Authorization", "Bearer " + token]])
        try check(try await read(authenticated) == Data("[]".utf8), "managerAuthenticatedHttp")
        try check(try await read(authenticated).isEmpty, "managerEofReleasesSlot")
        try await rejects("managerOldHttpIdRejected") { _ = try await read(authenticated) }

        let file = try await open("/api/large")
        try await Task.sleep(nanoseconds: 500_000_000)
        let unreadBytes = manager.auditState().first?["received"] as? Int64 ?? -1
        results["unreadFoundationReceivedBytes"] = unreadBytes
        try check(unreadBytes >= 0 && unreadBytes < 16 * 1024 * 1024, "nativeUnreadResponseBackpressure")
        var digest = SHA256(), bytes = 0, reads = 0, largest = 0
        let began = ProcessInfo.processInfo.systemUptime
        while true {
            let chunk: Data
            do { chunk = try await read(file) }
            catch {
                results["managerTransferFailure"] = ["bytes": bytes, "reads": reads, "maximumNativeBuffer": manager.queue.sync { manager.maximumBufferedBytes }]
                throw error
            }
            if chunk.isEmpty { break }
            digest.update(data: chunk); bytes += chunk.count; reads += 1; largest = max(largest, chunk.count)
        }
        var expected = SHA256(); let piece = Data(repeating: 0x61, count: HubTLS.readBytes)
        for _ in 0..<2048 { expected.update(data: piece) }
        try check(bytes == 512 * 1024 * 1024 && digest.finalize() == expected.finalize(), "manager512MiBHash")
        try check(largest <= HubTLS.readBytes && reads == 2048, "managerBoundedIpcChunks")
        let buffered = manager.queue.sync { manager.maximumBufferedBytes }
        try check(buffered <= HubTLS.readBytes, "managerBoundedNativeBuffer")
        results["managerTransfer"] = ["bytes": bytes, "reads": reads, "maximumChunk": largest, "maximumNativeBuffer": buffered, "seconds": ProcessInfo.processInfo.systemUptime - began]

        let upload = Data(repeating: 0x61, count: HubTLS.bodyLimit), echo = try await open("/api/echo", upload.base64EncodedString())
        var echoed = SHA256(), echoedBytes = 0
        while true { let chunk = try await read(echo); if chunk.isEmpty { break }; echoed.update(data: chunk); echoedBytes += chunk.count }
        try check(echoedBytes == upload.count && echoed.finalize() == SHA256.hash(data: upload), "manager8MiBUpload")
        try await rejects("managerRedirectRejected") { _ = try await open("/api/redirect") }
        for path in ["/api/instance", "/api/INSTANCE/test", "/api/%69nstance", "/api//instance", "/api/instance;x", "/api/%2569nstance", "/api/instance%2fx", "//other/api/x"] {
            try await rejects("pathRejected:\(path)") { _ = try await open(path) }
        }
        try await rejects("managerHeaderInjectionRejected") { _ = try await open("/health", headers: [["Authorization", "x\r\nOther: bad"]]) }
        try await rejects("managerForeignHeaderRejected") { _ = try await open("/health", headers: [["Host", "other"]]) }

        let hang = try await open("/api/hang-prefix")
        let waiting = Task { try await read(hang) }
        try await Task.sleep(nanoseconds: 100_000_000)
        let cancelledAt = ProcessInfo.processInfo.systemUptime
        _ = try await call(manager, "cancel", ["id": hang])
        try await rejects("managerCancelBlockedRead") { _ = try await waiting.value }
        try check(ProcessInfo.processInfo.systemUptime - cancelledAt < 1, "managerControlNotBlockedByRead")

        let stalled = try await allocate(manager, document)
        let pending = Task { try await call(manager, "httpOpen", ["id": stalled, "input": input("/api/stalled-upload", upload.base64EncodedString())]) }
        try await Task.sleep(nanoseconds: 200_000_000)
        _ = try await call(manager, "cancel", ["id": stalled])
        try await rejects("managerCancelBlockedUpload") { _ = try await pending.value }
        try await rejects("managerDroppedPostReportsFailure") { _ = try await open("/api/drop-after-upload", Data("once".utf8).base64EncodedString()) }
        let dropped = try JSONSerialization.jsonObject(with: Data(peer.command("stats").utf8)) as! [String: Any]
        try check(dropped["acceptedDroppedUploads"] as? Int == 1, "managerNoObservedPostReplay")
        let payload = upload.base64EncodedString()
        var admitted: [(String, Task<[String: Any], Error>)] = []
        for _ in 0..<4 {
            let id = try await allocate(manager, document)
            admitted.append((id, Task { try await call(manager, "httpOpen", ["id": id, "input": input("/api/stalled-upload", payload)]) }))
        }
        try await Task.sleep(nanoseconds: 200_000_000)
        var budgetCode = ""
        do { _ = try await open("/api/stalled-upload", payload) } catch { budgetCode = (error as? HubNetworkError)?.code ?? "unknown" }
        try check(budgetCode == "native_upload_backpressure", "managerAggregateUploadBudget")
        for (id, pending) in admitted {
            _ = try await call(manager, "cancel", ["id": id]); _ = await pending.result
        }
        let afterBudget = try await open("/api/echo", Data("released".utf8).base64EncodedString())
        try check(try await read(afterBudget) == Data("released".utf8), "managerCancellationReturnsUploadBudget")
        _ = try await read(afterBudget)

        let ws = try await socket()
        _ = try await call(manager, "socketSend", ["id": ws, "text": "$audit:burst"])
        let eight = try await events.wait(ws, kind: "message", count: 8)
        try await Task.sleep(nanoseconds: 150_000_000)
        try check(events.get(ws, kind: "message").count == 8 && eight.last?["sequence"] as? Int == 8, "managerEightMessageCredits")
        _ = try await call(manager, "socketAck", ["id": ws, "sequence": 8])
        let nine = try await events.wait(ws, kind: "message", count: 9)
        try check(nine.last?["sequence"] as? Int == 9, "managerAcknowledgmentResumesStream")
        try await rejects("managerInvalidReceiptRejected") { _ = try await call(manager, "socketAck", ["id": ws, "sequence": 10]) }
        _ = try await call(manager, "socketClose", ["id": ws, "code": 1000, "reason": "done"])
        let close = try await events.wait(ws, kind: "close")
        try check(close.count == 1 && close[0]["code"] as? Int == 1000 && close[0]["clean"] as? Bool == false, "managerLocalCloseNotClaimedPeerConfirmed")
        let peerClosed = try await socket()
        _ = try await call(manager, "socketSend", ["id": peerClosed, "text": "$audit:peer-close"])
        let peerReceipt = try await events.wait(peerClosed, kind: "close")
        try check(peerReceipt[0]["code"] as? Int == 3333 && peerReceipt[0]["clean"] as? Bool == true, "managerPeerInitiatedCloseConfirmed")

        let abrupt = try await socket()
        _ = try await call(manager, "socketSend", ["id": abrupt, "text": "$audit:terminate"])
        let ended = try await events.wait(abrupt, kind: "close")
        try check(ended[0]["clean"] as? Bool == false && ended[0]["code"] as? Int == 1006, "managerAbruptCloseNotClean")
        let big = try await socket()
        _ = try await call(manager, "socketSend", ["id": big, "text": "$audit:oversize"])
        _ = try await events.wait(big, kind: "close")
        try check(events.get(big, kind: "message").isEmpty, "managerOversizeNeverBridged")

        let full = try await socket()
        _ = try await call(manager, "socketSend", ["id": full, "text": "$audit:burst-close"])
        _ = try await events.wait(full, kind: "message", count: 8)
        _ = try await call(manager, "socketClose", ["id": full, "code": 1000, "reason": "done"])
        let backlogClosed = try await events.wait(full, kind: "close")
        results["backlogCloseReceipt"] = backlogClosed[0].filter { $0.key != "id" && $0.key != "document" }
        try check(backlogClosed.count == 1 && backlogClosed[0]["clean"] as? Bool == false, "managerCloseDuringUnacknowledgedBacklog")

        let ignored = try await socket()
        _ = try await call(manager, "socketSend", ["id": ignored, "text": "$audit:ignore-close"])
        _ = try await events.wait(ignored, kind: "message")
        _ = try await call(manager, "socketClose", ["id": ignored, "code": 1000, "reason": "test peer silence"])
        let missing = try await events.wait(ignored, kind: "close")
        results["missingPeerCloseReceipt"] = missing[0].filter { $0.key != "id" && $0.key != "document" }
        try check(missing[0]["clean"] as? Bool == false, "managerMissingPeerCloseNeverClean")

        let byteLimited = try await socket()
        _ = try await call(manager, "socketSend", ["id": byteLimited, "text": "$audit:byte-burst"])
        _ = try await events.wait(byteLimited, kind: "message")
        try await Task.sleep(nanoseconds: 100_000_000)
        try check(events.get(byteLimited, kind: "message").count == 1, "managerUnacknowledgedByteBudget")
        _ = try await call(manager, "socketAck", ["id": byteLimited, "sequence": 1])
        _ = try await events.wait(byteLimited, kind: "message", count: 2)
        try await Task.sleep(nanoseconds: 100_000_000)
        try check(events.get(byteLimited, kind: "message").count == 2, "managerByteAcknowledgmentResumesOneMessage")
        _ = try await call(manager, "cancel", ["id": byteLimited])

        // Native background presence flush must notify Hubs for foreground
        // sockets only, stay silent on non-foreground / unauthenticated sockets,
        // remain idempotent on repeat calls, and re-arm after returning foreground.
        let fgSocket = try await socket(), bgSocket = try await socket(), unauthSocket = try await socket()
        let fgFrame = "{\"v\":1,\"type\":\"presence\",\"foreground\":true}"
        let bgFrame = "{\"v\":1,\"type\":\"presence\",\"foreground\":false}"
        _ = try await call(manager, "socketSend", ["id": fgSocket, "text": fgFrame])
        _ = try await events.wait(fgSocket, kind: "message", count: 1)
        _ = try await call(manager, "socketSend", ["id": bgSocket, "text": fgFrame])
        _ = try await call(manager, "socketSend", ["id": bgSocket, "text": bgFrame])
        _ = try await events.wait(bgSocket, kind: "message", count: 2)
        _ = try await call(manager, "socketSend", ["id": unauthSocket, "text": "{\"v\":1,\"type\":\"hello\",\"deviceId\":\"unauth\"}"])
        _ = try await events.wait(unauthSocket, kind: "message", count: 1)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            manager.flushBackgroundPresence { continuation.resume() }
        }
        let flushed = try await events.wait(fgSocket, kind: "message", count: 2)
        try check(flushed[1]["data"] as? String == bgFrame, "managerFlushBackgroundPresenceSendsOnForegroundSocket")
        try await Task.sleep(nanoseconds: 150_000_000)
        try check(events.get(bgSocket, kind: "message").count == 2, "managerFlushBackgroundPresenceSkipsBackgroundSocket")
        try check(events.get(unauthSocket, kind: "message").count == 1, "managerFlushBackgroundPresenceSkipsUnauthenticatedSocket")
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            manager.flushBackgroundPresence { continuation.resume() }
        }
        try await Task.sleep(nanoseconds: 150_000_000)
        try check(events.get(fgSocket, kind: "message").count == 2, "managerFlushBackgroundPresenceIdempotent")
        _ = try await call(manager, "socketSend", ["id": fgSocket, "text": fgFrame])
        _ = try await events.wait(fgSocket, kind: "message", count: 3)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            manager.flushBackgroundPresence { continuation.resume() }
        }
        let flushedAgain = try await events.wait(fgSocket, kind: "message", count: 4)
        try check(flushedAgain[3]["data"] as? String == bgFrame, "managerFlushBackgroundPresenceRearmsOnForeground")
        _ = try await call(manager, "cancel", ["id": fgSocket])
        _ = try await call(manager, "cancel", ["id": bgSocket])
        _ = try await call(manager, "cancel", ["id": unauthSocket])

        // Suspended WebKit JavaScript cannot acknowledge, and iOS then suspends
        // the App process with its dispatch timers. After foreground, the first
        // acknowledgement must resume the healthy socket rather than meet an
        // overdue native cancellation. Credit and byte bounds stay unchanged.
        func creditBlocked(foreground: Bool = false) async throws -> String {
            let id = try await socket()
            var base = 0
            if foreground {
                _ = try await call(manager, "socketSend", ["id": id, "text": fgFrame])
                _ = try await events.wait(id, kind: "message", count: 1)
                _ = try await call(manager, "socketAck", ["id": id, "sequence": 1])
                base = 1
            }
            _ = try await call(manager, "socketSend", ["id": id, "text": "$audit:burst"])
            _ = try await events.wait(id, kind: "message", count: base + 8)
            try await Task.sleep(nanoseconds: 150_000_000)
            guard events.get(id, kind: "message").count == base + 8 else { throw HubNetworkError("managerCreditBlockNotReached") }
            return id
        }
        // Background presence flush must still deliver on credit-paused (.suspended)
        // foreground sockets without breaking the 8-message / 1 MiB credit bound
        // or subsequent socketAck resume.
        let blockedFg = try await creditBlocked(foreground: true)
        let pausedBeforeFlush = manager.auditState().first { $0["kind"] as? String == "socket" }?["state"] as? Int
        try check(pausedBeforeFlush == URLSessionTask.State.suspended.rawValue, "managerCreditBlockedForegroundSocketSuspended")
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            manager.flushBackgroundPresence { continuation.resume() }
        }
        try await Task.sleep(nanoseconds: 150_000_000)
        try check(events.get(blockedFg, kind: "message").count == 9, "managerFlushBackgroundPresencePreservesCreditBound")
        let pausedAfterFlush = manager.auditState().first { $0["kind"] as? String == "socket" }?["state"] as? Int
        try check(pausedAfterFlush == URLSessionTask.State.suspended.rawValue, "managerFlushBackgroundPresenceRestoresSuspendedState")
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            manager.flushBackgroundPresence { continuation.resume() }
        }
        _ = try await call(manager, "socketAck", ["id": blockedFg, "sequence": 9])
        let blockedFgResumed = try await events.wait(blockedFg, kind: "message", count: 11)
        try await Task.sleep(nanoseconds: 150_000_000)
        let blockedFgMessages = events.get(blockedFg, kind: "message")
        try check(blockedFgMessages.count == 11
                  && blockedFgResumed[9]["sequence"] as? Int == 10
                  && blockedFgResumed[9]["data"] as? String == "receipt-8"
                  && blockedFgResumed[10]["sequence"] as? Int == 11
                  && blockedFgResumed[10]["data"] as? String == bgFrame
                  && events.get(blockedFg, kind: "close").isEmpty, "managerFlushBackgroundPresenceDeliversOnCreditPausedSocket")
        _ = try await call(manager, "cancel", ["id": blockedFg])

        // Byte-credit-paused foreground sockets (holding pendingText) must also
        // flush background presence, re-pause while unacknowledged, and resume cleanly.
        let blockedByteFg = try await socket()
        _ = try await call(manager, "socketSend", ["id": blockedByteFg, "text": fgFrame])
        _ = try await events.wait(blockedByteFg, kind: "message", count: 1)
        _ = try await call(manager, "socketAck", ["id": blockedByteFg, "sequence": 1])
        _ = try await call(manager, "socketSend", ["id": blockedByteFg, "text": "$audit:byte-burst"])
        _ = try await events.wait(blockedByteFg, kind: "message", count: 2)
        try await Task.sleep(nanoseconds: 150_000_000)
        try check(events.get(blockedByteFg, kind: "message").count == 2, "managerByteCreditBlockedForegroundReached")
        let bytePausedBefore = manager.auditState().first { $0["kind"] as? String == "socket" }?["state"] as? Int
        try check(bytePausedBefore == URLSessionTask.State.suspended.rawValue, "managerByteCreditBlockedForegroundSuspended")
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            manager.flushBackgroundPresence { continuation.resume() }
        }
        try await Task.sleep(nanoseconds: 150_000_000)
        try check(events.get(blockedByteFg, kind: "message").count == 2, "managerFlushBackgroundPresencePreservesByteCreditBound")
        let bytePausedAfter = manager.auditState().first { $0["kind"] as? String == "socket" }?["state"] as? Int
        try check(bytePausedAfter == URLSessionTask.State.suspended.rawValue, "managerFlushBackgroundPresenceRestoresBytePausedState")
        _ = try await call(manager, "socketAck", ["id": blockedByteFg, "sequence": 2])
        _ = try await events.wait(blockedByteFg, kind: "message", count: 3)
        _ = try await call(manager, "socketAck", ["id": blockedByteFg, "sequence": 3])
        _ = try await events.wait(blockedByteFg, kind: "message", count: 4)
        _ = try await call(manager, "socketAck", ["id": blockedByteFg, "sequence": 4])
        let byteFgResumed = try await events.wait(blockedByteFg, kind: "message", count: 5)
        try check(byteFgResumed[4]["data"] as? String == bgFrame
                  && events.get(blockedByteFg, kind: "close").isEmpty, "managerFlushBackgroundPresenceDeliversOnBytePausedSocket")
        _ = try await call(manager, "cancel", ["id": blockedByteFg])
        let suspended = try await creditBlocked()
        results["creditProcessSuspension"] = try suspendProcess(11)
        let resumedAck = await outcome { _ = try await call(manager, "socketAck", ["id": suspended, "sequence": 8]) }
        results["creditAckAfterProcessSuspension"] = resumedAck
        try check(resumedAck == "ok", "managerCreditAckAfterProcessSuspension")
        let resumed = try await events.wait(suspended, kind: "message", count: 9)
        try check(resumed.last?["sequence"] as? Int == 9 && events.get(suspended, kind: "close").isEmpty, "managerCreditSurvivesProcessSuspension")
        _ = try await call(manager, "socketAck", ["id": suspended, "sequence": 9])
        _ = try await call(manager, "socketSend", ["id": suspended, "text": "after-resume"])
        let roundTrip = try await events.wait(suspended, kind: "message", count: 10)
        try await Task.sleep(nanoseconds: 100_000_000)
        let delivered = events.get(suspended, kind: "message")
        try check(roundTrip.last?["data"] as? String == "after-resume" && delivered.count == 10
                  && delivered.map { $0["sequence"] as? Int } == (1...10).map { $0 }
                  && delivered.prefix(9).map { $0["data"] as? String } == (0..<9).map { "receipt-\($0)" }, "managerResumedSocketRoundTripInOrderWithoutDuplicates")
        _ = try await call(manager, "cancel", ["id": suspended])

        // Without process suspension, slow JavaScript alone must not cancel the
        // slot either; 31 s also crosses the session's 30 s request timeout.
        let slow = try await creditBlocked()
        try await Task.sleep(nanoseconds: 31_000_000_000)
        try check(events.get(slow, kind: "close").isEmpty, "managerSlowAcknowledgmentKeepsSocket")
        _ = try await call(manager, "socketAck", ["id": slow, "sequence": 8])
        let slowResumed = try await events.wait(slow, kind: "message", count: 9)
        try check(slowResumed.last?["sequence"] as? Int == 9, "managerSlowAcknowledgmentResumesStream")
        let slowCancelledAt = ProcessInfo.processInfo.systemUptime
        _ = try await call(manager, "cancel", ["id": slow])
        _ = try await events.wait(slow, kind: "close")
        try check(ProcessInfo.processInfo.systemUptime - slowCancelledAt < 1, "managerCancelEndsCreditWait")
        let blockedClose = try await creditBlocked()
        _ = try await call(manager, "socketClose", ["id": blockedClose, "code": 1000, "reason": "done"])
        let blockedClosed = try await events.wait(blockedClose, kind: "close")
        try check(blockedClosed.count == 1 && blockedClosed[0]["clean"] as? Bool == false, "managerLocalCloseEndsCreditWait")
        let blockedPeer = try await creditBlocked()
        try check(try peer.command("ws-close-all") == "ok", "managerPeerClosedWhileCreditBlocked")
        _ = try await call(manager, "socketAck", ["id": blockedPeer, "sequence": 8])
        let peerAfterCredit = try await events.wait(blockedPeer, kind: "close")
        try check(peerAfterCredit.count == 1 && events.get(blockedPeer, kind: "message").count == 9, "managerPeerCloseAfterCreditKeepsOrder")

        try await rejects("managerProxyCannotReceiveCredentials") {
            _ = try await open("/api/stolen", base: peer.peers["proxy"]!, headers: [["Authorization", "Bearer isolated-audit"]])
        }
        // The async HTTP iterator must enforce the same native pin as the
        // delegate HTTP and WS paths, even though it owns different callbacks.
        try check(try peer.command("rotate-back") == "ok", "managerCertificateRotated")
        var trustCode = ""
        do { _ = try await open("/health") } catch { trustCode = (error as? HubNetworkError)?.code ?? "unknown" }
        try check(trustCode == "tls_identity_mismatch", "managerAsyncHttpStalePinRejectedWithIdentityCode")
        let recovered = try await open("/health")
        _ = try await read(recovered); _ = try await read(recovered)
        try check(true, "managerAsyncHttpFreshProofRecovers")

        let blockedRetired = try await creditBlocked()
        let old = document, stale = try await allocate(manager, document), staleSocket = try await socket()
        document = try await call(manager, "document")["value"] as! String
        let retiredClose = try await events.wait(blockedRetired, kind: "close")
        try check(retiredClose.count == 1 && retiredClose[0]["code"] as? Int == 1006, "managerDocumentRetirementEndsCreditWait")
        try await rejects("managerRetiredCreditCannotAcknowledge") { _ = try await call(manager, "socketAck", ["id": blockedRetired, "sequence": 8]) }
        try await rejects("managerStaleDocumentRejected") { _ = try await allocate(manager, old) }
        try await rejects("managerLateOpenRejected") { _ = try await call(manager, "httpOpen", ["id": stale, "input": input("/health")]) }
        try await rejects("managerOldSocketCannotSend") { _ = try await call(manager, "socketSend", ["id": staleSocket, "text": "late"]) }
        let before = try JSONSerialization.jsonObject(with: Data(peer.command("stats").utf8)) as! [String: Any]
        results["managerFixtureStats"] = before
        for _ in 0..<32 { _ = try await allocate(manager, document) }
        try await rejects("managerHttpQuota") { _ = try await allocate(manager, document) }
        for _ in 0..<8 { _ = try await allocate(manager, document, "socket") }
        try await rejects("managerSocketQuota") { _ = try await allocate(manager, document, "socket") }
        document = try await call(manager, "document")["value"] as! String
        _ = try await allocate(manager, document)
        try check(true, "managerResetReleasesQuotas")
    }

    /// Exercises real desktopTls ECDSA P-256 certificates and production-mode
    /// HubTransport(anchors: nil) per-route CA scoping across Flow A (direct
    /// Tailscale pairing + IPv4/IPv6 reconnect) and Flow B (LAN-first -> manual
    /// Tailscale rejection -> QR repair recovery). Runs on macOS Foundation/Security.
    static func desktopTlsTailscaleChecks(repo: String, scratch: String) async throws {
        let tsScratch = scratch + "/desktop-tls-ts"
        try FileManager.default.createDirectory(atPath: tsScratch, withIntermediateDirectories: true)
        let peer = try Fixture(repo: repo, scratch: tsScratch, script: "tests/helpers/ios-tailscale-tls-fixture.ts")
        defer { peer.stop() }

        func loadCert(_ name: String) throws -> SecCertificate {
            let data = try Data(contentsOf: URL(fileURLWithPath: tsScratch + "/" + name))
            guard let cert = SecCertificateCreateWithData(nil, data as CFData) else { throw HubNetworkError("cert_decode_failed_" + name) }
            return cert
        }
        func evaluateSecTrust(leaf: SecCertificate, ca: SecCertificate?, host: String) -> (Bool, String) {
            let policy = SecPolicyCreateSSL(true, host as CFString)
            var trust: SecTrust?
            let certs: [SecCertificate] = ca.map { [leaf, $0] } ?? [leaf]
            guard SecTrustCreateWithCertificates(certs as CFArray, policy, &trust) == errSecSuccess, let evaluated = trust else {
                return (false, "native_tls_untrusted")
            }
            if let ca = ca {
                SecTrustSetAnchorCertificates(evaluated, [ca] as CFArray)
                SecTrustSetAnchorCertificatesOnly(evaluated, true)
                SecTrustSetNetworkFetchAllowed(evaluated, false)
            }
            var error: CFError?
            let trusted = SecTrustEvaluateWithError(evaluated, &error)
            let code = error.map { HubNetworkError.classify($0, fallback: "native_tls_untrusted") } ?? "ok"
            return (trusted, code)
        }

        let tsLeaf = try loadCert("ts_leaf.der"), tsCa = try loadCert("ts_ca.der")
        let otherCa = try loadCert("other_ca.der")
        let lanOnlyLeaf = try loadCert("lan_only_leaf.der"), lanOnlyCa = try loadCert("lan_only_ca.der")
        let tsIpv4 = peer.peers["tsIpv4"]!, tsIpv6 = peer.peers["tsIpv6"]!, tsDns = peer.peers["tsDns"]!

        try check(evaluateSecTrust(leaf: tsLeaf, ca: tsCa, host: tsIpv4).0, "desktopTlsSecTrustTailscaleIpv4")
        try check(evaluateSecTrust(leaf: tsLeaf, ca: tsCa, host: tsIpv6).0, "desktopTlsSecTrustTailscaleIpv6")
        try check(evaluateSecTrust(leaf: tsLeaf, ca: tsCa, host: tsDns).0, "desktopTlsSecTrustTailscaleDns")
        let noCaEval = evaluateSecTrust(leaf: tsLeaf, ca: nil, host: tsIpv4)
        try check(!noCaEval.0 && noCaEval.1 == "native_tls_untrusted", "desktopTlsSecTrustMissingCaUntrusted")
        let wrongCaEval = evaluateSecTrust(leaf: tsLeaf, ca: otherCa, host: tsIpv4)
        try check(!wrongCaEval.0 && wrongCaEval.1 == "native_tls_untrusted", "desktopTlsSecTrustWrongCaUntrusted")
        let sanEval = evaluateSecTrust(leaf: lanOnlyLeaf, ca: lanOnlyCa, host: tsIpv4)
        try check(!sanEval.0 && sanEval.1 == "native_tls_hostname_mismatch", "desktopTlsSecTrustSanMismatch")

        // Production-mode HubTransport with anchors: nil (only per-route certificateAuthority).
        let events = EventLog(), manager = HubTransport(anchors: nil, events: { events.add($0) })
        defer { manager.reset(destroy: true); manager.queue.sync {} }
        var document = try await call(manager, "document")["value"] as! String

        let lanUrl = peer.peers["lanUrl"]!, tsV4Url = peer.peers["tsV4Url"]!, tsV6Url = peer.peers["tsV6Url"]!
        let sanMismatchUrl = peer.peers["sanMismatchUrl"]!, wrongKeyUrl = peer.peers["wrongKeyUrl"]!
        let hubKey = peer.peers["hubKey"]!, sanMismatchKey = peer.peers["sanMismatchKey"]!
        let caB64 = peer.peers["caB64"]!, otherCaB64 = peer.peers["otherCaB64"]!, lanOnlyCaB64 = peer.peers["lanOnlyCaB64"]!

        func openHttp(_ origin: String, path: String, key: String, authority: String?, body: Data? = nil) async throws -> Data {
            let id = try await allocate(manager, document)
            var input: [String: Any] = [
                "origin": origin, "hubKey": key, "path": path,
                "method": body == nil ? "GET" : "POST",
                "body": body?.base64EncodedString() ?? NSNull(),
                "headers": body == nil ? [[String]]() : [["Content-Type", "application/json"]],
            ]
            if let authority = authority { input["certificateAuthority"] = authority }
            _ = try await call(manager, "httpOpen", ["id": id, "input": input])
            var collected = Data()
            while true {
                let chunk = try HubTLS.decode(await call(manager, "httpRead", ["id": id])["data"] as! String)
                if chunk.isEmpty { break }
                collected.append(chunk)
            }
            return collected
        }
        func openAndAuthSocket(_ origin: String, key: String, authority: String?, deviceId: String, privateKey: Curve25519.Signing.PrivateKey) async throws {
            let id = try await allocate(manager, document, "socket")
            var args: [String: Any] = ["id": id, "origin": origin, "hubKey": key]
            if let authority = authority { args["certificateAuthority"] = authority }
            _ = try await call(manager, "socketOpen", args)
            _ = try await events.wait(id, kind: "open")
            let nonce = String(repeating: "t", count: 43)
            let hello = String(data: try JSONSerialization.data(withJSONObject: ["v": 1, "type": "hello", "deviceId": deviceId, "nonce": nonce, "protocolVersions": [1], "capabilities": [], "cursors": [:]]), encoding: .utf8)!
            _ = try await call(manager, "socketSend", ["id": id, "text": hello])
            let challengeMsg = try await events.wait(id, kind: "message", count: 1)
            let challenge = try JSONSerialization.jsonObject(with: Data((challengeMsg[0]["data"] as! String).utf8)) as! [String: Any]
            let signed = Data("tarocub/device/v1\0\(deviceId)\0\(challenge["nonce"] as! String)\0\(nonce)".utf8)
            let auth = String(data: try JSONSerialization.data(withJSONObject: ["v": 1, "type": "auth", "signature": privateKey.signature(for: signed).base64EncodedString()]), encoding: .utf8)!
            _ = try await call(manager, "socketSend", ["id": id, "text": auth])
            let readyMsg = try await events.wait(id, kind: "message", count: 2)
            let ready = try JSONSerialization.jsonObject(with: Data((readyMsg[1]["data"] as! String).utf8)) as! [String: Any]
            guard ready["type"] as? String == "ready" else { throw HubNetworkError("tailscale_socket_not_ready") }
            _ = try await call(manager, "socketClose", ["id": id, "code": 1000, "reason": "done"])
            _ = try await events.wait(id, kind: "close")
        }

        // Flow A: direct Tailscale first-time pairing (no LAN route configured), IPv4 + IPv6 + reopen reconnect.
        let tsHealth = try JSONSerialization.jsonObject(with: await openHttp(tsV4Url, path: "/health", key: hubKey, authority: caB64)) as! [String: Any]
        try check(tsHealth["publicKey"] as? String == hubKey, "desktopTlsDirectTailscaleV4Health")
        let tsV6Health = try JSONSerialization.jsonObject(with: await openHttp(tsV6Url, path: "/health", key: hubKey, authority: caB64)) as! [String: Any]
        try check(tsV6Health["publicKey"] as? String == hubKey, "desktopTlsDirectTailscaleV6Health")
        let deviceKeyObj = Curve25519.Signing.PrivateKey()
        let deviceKey = (HubTLS.spkiPrefix + deviceKeyObj.publicKey.rawRepresentation).base64EncodedString()
        let reqId = Data(SHA256.hash(data: HubTLS.spkiPrefix + deviceKeyObj.publicKey.rawRepresentation)).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let pairPayload = try JSONSerialization.data(withJSONObject: ["deviceId": "ios-ts-direct", "name": "iOS TS Direct", "platform": "ios", "publicKey": deviceKey, "invite": peer.peers["invite"]!, "requestId": reqId])
        let paired = try JSONSerialization.jsonObject(with: await openHttp(tsV4Url, path: "/api/pair", key: hubKey, authority: caB64, body: pairPayload)) as! [String: Any]
        try check(try peer.command("approve:" + (paired["code"] as! String)) == "ok", "desktopTlsDirectTailscalePairApprove")
        try await openAndAuthSocket(tsV4Url, key: hubKey, authority: caB64, deviceId: "ios-ts-direct", privateKey: deviceKeyObj)
        try check(true, "desktopTlsDirectTailscaleV4SocketAuth")
        try await openAndAuthSocket(tsV6Url, key: hubKey, authority: caB64, deviceId: "ios-ts-direct", privateKey: deviceKeyObj)
        try check(true, "desktopTlsDirectTailscaleV6SocketAuth")
        // Simulate App close/reopen via document rotation; reconnect with same per-route CA must succeed.
        document = try await call(manager, "document")["value"] as! String
        try await openAndAuthSocket(tsV4Url, key: hubKey, authority: caB64, deviceId: "ios-ts-direct", privateKey: deviceKeyObj)
        try check(true, "desktopTlsDirectTailscaleReconnectAfterReopen")

        // Flow A/B negative controls: wrong CA, wrong Hub key, SAN mismatch all fail with exact codes.
        let wrongCaCode = await outcome { _ = try await openHttp(tsV4Url, path: "/health", key: hubKey, authority: otherCaB64) }
        try check(wrongCaCode == "native_tls_untrusted", "desktopTlsWrongCaRejectedUntrusted")
        let wrongKeyCode = await outcome { _ = try await openHttp(wrongKeyUrl, path: "/health", key: hubKey, authority: caB64) }
        try check(wrongKeyCode == "tls_identity_mismatch", "desktopTlsWrongHubIdentityRejected")
        let sanMismatchCode = await outcome { _ = try await openHttp(sanMismatchUrl, path: "/health", key: sanMismatchKey, authority: lanOnlyCaB64) }
        try check(sanMismatchCode == "native_tls_hostname_mismatch", "desktopTlsSanMismatchRejected")

        // Flow B: LAN-first with per-route CA -> manually added Tailscale without CA rejected -> QR repair with CA recovers immediately.
        let lanHealth = try JSONSerialization.jsonObject(with: await openHttp(lanUrl, path: "/health", key: hubKey, authority: caB64)) as! [String: Any]
        try check(lanHealth["publicKey"] as? String == hubKey, "desktopTlsLanControlWithPerRouteCa")
        let manualTsCode = await outcome { _ = try await openHttp(tsV4Url, path: "/health", key: hubKey, authority: nil) }
        try check(manualTsCode == "native_tls_untrusted", "desktopTlsManualTailscaleNoCaRejectedUntrusted")
        // LAN control stays unaffected after failed manual Tailscale attempt.
        let lanStillWorks = try JSONSerialization.jsonObject(with: await openHttp(lanUrl, path: "/health", key: hubKey, authority: caB64)) as! [String: Any]
        try check(lanStillWorks["publicKey"] as? String == hubKey, "desktopTlsLanUnaffectedByManualTailscaleFailure")
        // Supplying Tailscale QR per-route CA immediately succeeds without stale cache poisoning.
        let repairedHealth = try JSONSerialization.jsonObject(with: await openHttp(tsV4Url, path: "/health", key: hubKey, authority: caB64)) as! [String: Any]
        try check(repairedHealth["publicKey"] as? String == hubKey, "desktopTlsTailscaleRecoversAfterQrRepair")
        try await openAndAuthSocket(tsV4Url, key: hubKey, authority: caB64, deviceId: "ios-ts-direct", privateKey: deviceKeyObj)
        try check(true, "desktopTlsTailscaleSocketRecoversAfterQrRepair")
    }
}
