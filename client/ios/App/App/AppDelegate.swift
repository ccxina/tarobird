import Foundation

/// Pure state machine for NotificationLaunchBridge so cold-launch capture,
/// bounded/time-windowed deduplication, stale-bridge clearing, and push/local
/// classification can be verified directly on macOS without UIKit.
final class NotificationLaunchCore<Response> {
    enum Action {
        case drop
        case buffered
        case forward(AnyObject, Response)
    }

    static var defaultDedupWindow: TimeInterval { 30 }
    static var defaultMaxRecentIdentifiers: Int { 64 }

    private let lock = NSLock()
    private let dedupWindow: TimeInterval
    private let maxRecentIdentifiers: Int
    private let now: () -> TimeInterval
    private var pending: [Response] = []
    private var recentLaunchIdentifiers: [(identifier: String, capturedAt: TimeInterval)] = []
    private weak var bridge: AnyObject?

    init(dedupWindow: TimeInterval = NotificationLaunchCore.defaultDedupWindow,
         maxRecentIdentifiers: Int = NotificationLaunchCore.defaultMaxRecentIdentifiers,
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.dedupWindow = dedupWindow
        self.maxRecentIdentifiers = max(1, maxRecentIdentifiers)
        self.now = now
    }

    static func isPushNotification(isPushTrigger: Bool, userInfo: [AnyHashable: Any]) -> Bool {
        if isPushTrigger {
            return true
        }
        return userInfo["conversationId"] is String || userInfo["aps"] != nil
    }

    /// Captures a scene-launch notification response before the newly created
    /// bridge finishes loading. Clears any stale bridge reference from a
    /// previous scene so the response always flushes into the incoming bridge.
    @discardableResult
    func captureLaunch(_ response: Response, identifier: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        self.bridge = nil
        let timestamp = now()
        pruneLocked(now: timestamp)
        guard !containsLocked(identifier) else {
            return false
        }
        recordLocked(identifier, at: timestamp)
        pending.append(response)
        return true
    }

    /// Processes a UNUserNotificationCenterDelegate didReceive callback.
    /// Deduplicates against recently captured launch identifiers; otherwise
    /// forwards to the active bridge or buffers until flush(to:) runs.
    func receive(_ response: Response, identifier: String) -> Action {
        lock.lock()
        defer { lock.unlock() }
        let timestamp = now()
        pruneLocked(now: timestamp)
        if containsLocked(identifier) {
            return .drop
        }
        if let currentBridge = self.bridge {
            return .forward(currentBridge, response)
        }
        recordLocked(identifier, at: timestamp)
        pending.append(response)
        return .buffered
    }

    /// Attaches the newly loaded bridge and drains any buffered responses.
    func flush(to bridge: AnyObject) -> [Response] {
        lock.lock()
        defer { lock.unlock() }
        self.bridge = bridge
        let responses = pending
        pending.removeAll()
        return responses
    }

    func activeBridge() -> AnyObject? {
        lock.lock()
        defer { lock.unlock() }
        return bridge
    }

    private func pruneLocked(now timestamp: TimeInterval) {
        recentLaunchIdentifiers.removeAll { entry in
            timestamp < entry.capturedAt || timestamp - entry.capturedAt > dedupWindow
        }
    }

    private func containsLocked(_ identifier: String) -> Bool {
        recentLaunchIdentifiers.contains { $0.identifier == identifier }
    }

    private func recordLocked(_ identifier: String, at timestamp: TimeInterval) {
        if recentLaunchIdentifiers.count >= maxRecentIdentifiers {
            recentLaunchIdentifiers.removeFirst(recentLaunchIdentifiers.count - maxRecentIdentifiers + 1)
        }
        recentLaunchIdentifiers.append((identifier: identifier, capturedAt: timestamp))
    }
}

#if canImport(UIKit)
import UIKit
import Capacitor
import UserNotifications

/// Captures cold-launch notification responses before Capacitor installs its
/// NotificationRouter during SceneDelegate.willConnectTo, keeps itself
/// installed as UNUserNotificationCenter.delegate after CapacitorBridge.init(),
/// deduplicates cold-start didReceive callbacks, and forwards runtime events
/// to Capacitor's NotificationRouter.
final class NotificationLaunchBridge: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationLaunchBridge()

    private let core = NotificationLaunchCore<UNNotificationResponse>()

    func installEarlyDelegate() {
        let center = UNUserNotificationCenter.current()
        if center.delegate == nil {
            center.delegate = self
        }
    }

    func captureLaunch(_ response: UNNotificationResponse) {
        core.captureLaunch(response, identifier: response.notification.request.identifier)
    }

    func flush(to bridge: CAPBridgeProtocol?) {
        guard let bridge = bridge else { return }
        let responses = core.flush(to: bridge)
        // CapacitorBridge.init() sets UNUserNotificationCenter.current().delegate
        // to its NotificationRouter when handleApplicationNotifications is true.
        // Re-install ourselves so every subsequent didReceive and willPresent
        // passes through deduplication and delegates cleanly to Capacitor.
        UNUserNotificationCenter.current().delegate = self
        for response in responses {
            Self.dispatch(response, to: bridge)
        }
    }

    private static func shouldForwardToPushHandler(_ response: UNNotificationResponse) -> Bool {
        let request = response.notification.request
        return NotificationLaunchCore<UNNotificationResponse>.isPushNotification(
            isPushTrigger: request.trigger?.isKind(of: UNPushNotificationTrigger.self) == true,
            userInfo: request.content.userInfo
        )
    }

    private static func dispatch(_ response: UNNotificationResponse,
                                 to bridge: CAPBridgeProtocol,
                                 completion: (() -> Void)? = nil) {
        let forward = {
            if shouldForwardToPushHandler(response) {
                bridge.notificationRouter.pushNotificationHandler?.didReceive(response: response)
            } else {
                bridge.notificationRouter.localNotificationHandler?.didReceive(response: response)
            }
            completion?()
        }
        if Thread.isMainThread {
            forward()
        } else {
            DispatchQueue.main.async(execute: forward)
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        if let bridge = core.activeBridge() as? CAPBridgeProtocol {
            bridge.notificationRouter.userNotificationCenter(center,
                                                             willPresent: notification,
                                                             withCompletionHandler: completionHandler)
            return
        }
        completionHandler([.banner, .list, .sound, .badge])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        switch core.receive(response, identifier: response.notification.request.identifier) {
        case .drop, .buffered:
            completionHandler()
        case .forward(let rawBridge, let received):
            if let bridge = rawBridge as? CAPBridgeProtocol {
                Self.dispatch(received, to: bridge, completion: completionHandler)
            } else {
                completionHandler()
            }
        }
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    // Main-thread, in-memory state; never persisted or logged.
    static var pushRevision = 0
    static var pushToken: String?
    static var pushFailed = false

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        NotificationLaunchBridge.shared.installEarlyDelegate()
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Self.pushRevision += 1
        Self.pushToken = deviceToken.map { String(format: "%02x", $0) }.joined()
        Self.pushFailed = false
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Self.pushRevision += 1
        Self.pushToken = nil
        Self.pushFailed = true
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

}
#endif
