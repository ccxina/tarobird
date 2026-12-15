import Foundation

private final class FakeBridge {
    let name: String
    init(_ name: String) { self.name = name }
}

private struct FakeResponse: Equatable {
    let id: String
    let isPush: Bool
}

@main
enum NotificationLaunchBridgeTests {
    static func main() {
        var checks = 0
        func assertCheck(_ condition: @autoclosure () -> Bool, _ message: String) {
            precondition(condition(), message)
            checks += 1
        }

        var now: TimeInterval = 100
        let core = NotificationLaunchCore<FakeResponse>(dedupWindow: 30, maxRecentIdentifiers: 3, now: { now })

        // 1. Cold-launch captureLaunch -> flush -> duplicate didReceive is dropped.
        let bridge1 = FakeBridge("scene-1")
        let coldResp = FakeResponse(id: "push-cold-1", isPush: true)
        assertCheck(core.captureLaunch(coldResp, identifier: coldResp.id), "cold launch response buffered")
        let flushed1 = core.flush(to: bridge1)
        assertCheck(flushed1 == [coldResp], "cold launch flushes once to newly loaded bridge")
        assertCheck((core.activeBridge() as? FakeBridge) === bridge1, "flush attaches active bridge")
        if case .drop = core.receive(coldResp, identifier: coldResp.id) {
            checks += 1
        } else {
            preconditionFailure("duplicate cold-launch didReceive must be dropped")
        }

        // 2. Warm taps while bridge is active forward immediately and allow repeat identifiers.
        let warmResp = FakeResponse(id: "local-repeat", isPush: false)
        for attempt in 1...2 {
            if case .forward(let target, let received) = core.receive(warmResp, identifier: warmResp.id) {
                assertCheck((target as? FakeBridge) === bridge1 && received == warmResp, "warm tap #\(attempt) forwards to active bridge")
            } else {
                preconditionFailure("warm tap #\(attempt) should forward")
            }
        }

        // 3. Reconnecting scene: captureLaunch clears stale bridge1 and buffers for bridge2.
        let reconnectResp = FakeResponse(id: "push-reconnect-2", isPush: true)
        assertCheck(core.captureLaunch(reconnectResp, identifier: reconnectResp.id), "reconnecting scene launch response buffered")
        assertCheck(core.activeBridge() == nil, "captureLaunch clears stale bridge reference")
        let bridge2 = FakeBridge("scene-2")
        let flushed2 = core.flush(to: bridge2)
        assertCheck(flushed2 == [reconnectResp], "reconnecting scene flushes buffered response to new bridge")
        assertCheck((core.activeBridge() as? FakeBridge) === bridge2, "flush installs scene-2 bridge")
        if case .drop = core.receive(reconnectResp, identifier: reconnectResp.id) {
            checks += 1
        } else {
            preconditionFailure("duplicate didReceive after scene reconnect must be dropped")
        }

        // 4. Reverse cold-start order: didReceive arrives before captureLaunch while bridge == nil.
        let reverseNow: TimeInterval = 500
        let reverseCore = NotificationLaunchCore<FakeResponse>(dedupWindow: 30, maxRecentIdentifiers: 3, now: { reverseNow })
        let earlyResp = FakeResponse(id: "push-early", isPush: true)
        if case .buffered = reverseCore.receive(earlyResp, identifier: earlyResp.id) {
            checks += 1
        } else {
            preconditionFailure("pre-bridge didReceive must buffer")
        }
        assertCheck(!reverseCore.captureLaunch(earlyResp, identifier: earlyResp.id), "captureLaunch deduplicates against pre-bridge didReceive")
        let earlyBridge = FakeBridge("early")
        assertCheck(reverseCore.flush(to: earlyBridge) == [earlyResp], "reverse cold-start flushes exactly once")

        // 5. Time window expiry: same identifier is accepted once dedupWindow elapses.
        now += 31
        if case .forward(let target, let received) = core.receive(reconnectResp, identifier: reconnectResp.id) {
            assertCheck((target as? FakeBridge) === bridge2 && received == reconnectResp, "identifier accepted after dedup window expires")
        } else {
            preconditionFailure("identifier should forward after dedup window expires")
        }

        // 6. Bounded capacity eviction (maxRecentIdentifiers == 3).
        let capCore = NotificationLaunchCore<FakeResponse>(dedupWindow: 30, maxRecentIdentifiers: 3, now: { now })
        for idx in 1...4 {
            let r = FakeResponse(id: "cap-\(idx)", isPush: true)
            assertCheck(capCore.captureLaunch(r, identifier: r.id), "capture cap-\(idx)")
        }
        let capBridge = FakeBridge("cap")
        let capFlushed = capCore.flush(to: capBridge)
        assertCheck(capFlushed.map(\.id) == ["cap-1", "cap-2", "cap-3", "cap-4"], "all 4 distinct launch responses flushed")
        // cap-1 was evicted when cap-4 was recorded; cap-2..cap-4 remain deduplicated.
        if case .forward(let target, let received) = capCore.receive(FakeResponse(id: "cap-1", isPush: true), identifier: "cap-1") {
            assertCheck((target as? FakeBridge) === capBridge && received.id == "cap-1", "oldest entry evicted by bounded capacity")
        } else {
            preconditionFailure("evicted identifier should no longer be suppressed")
        }
        for idx in 2...4 {
            if case .drop = capCore.receive(FakeResponse(id: "cap-\(idx)", isPush: true), identifier: "cap-\(idx)") {
                checks += 1
            } else {
                preconditionFailure("recent launch identifier cap-\(idx) must still be deduplicated")
            }
        }

        // 7. Weak bridge release falls back to buffering until the next bridge flushes.
        let weakCore = NotificationLaunchCore<FakeResponse>(dedupWindow: 30, maxRecentIdentifiers: 8, now: { now })
        do {
            let temporaryBridge = FakeBridge("temp")
            _ = weakCore.flush(to: temporaryBridge)
            assertCheck(weakCore.activeBridge() != nil, "temporary bridge active inside scope")
        }
        assertCheck(weakCore.activeBridge() == nil, "deallocated bridge clears weak reference")
        let postReleaseResp = FakeResponse(id: "after-release", isPush: true)
        if case .buffered = weakCore.receive(postReleaseResp, identifier: postReleaseResp.id) {
            checks += 1
        } else {
            preconditionFailure("didReceive after bridge deallocation must buffer")
        }
        let replacementBridge = FakeBridge("replacement")
        assertCheck(weakCore.flush(to: replacementBridge) == [postReleaseResp], "buffered response flushes to replacement bridge")

        // 8. Push vs local notification classification.
        assertCheck(NotificationLaunchCore<FakeResponse>.isPushNotification(isPushTrigger: true, userInfo: [:]), "UNPushNotificationTrigger routes to push handler")
        assertCheck(NotificationLaunchCore<FakeResponse>.isPushNotification(isPushTrigger: false, userInfo: ["conversationId": "conv-1"]), "conversationId routes to push handler")
        assertCheck(NotificationLaunchCore<FakeResponse>.isPushNotification(isPushTrigger: false, userInfo: ["aps": ["alert": "hi"]]), "aps payload routes to push handler")
        assertCheck(!NotificationLaunchCore<FakeResponse>.isPushNotification(isPushTrigger: false, userInfo: ["localTag": "reminder"]), "non-push local notification routes to local handler")

        print("NotificationLaunchBridgeTests: \(checks) checks passed")
    }
}
