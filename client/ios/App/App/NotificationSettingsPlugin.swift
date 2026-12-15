import Capacitor
import UIKit
import UserNotifications

/// Opens only Apple's fixed Settings destinations; no caller-supplied URL.
/// Also clears delivered notifications directly via UNUserNotificationCenter so
/// cleanup never fails before the first APNs registration in the current launch.
@objc(NotificationSettingsPlugin)
public final class NotificationSettingsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NotificationSettingsPlugin"
    public let jsName = "TaroBotNotificationSettings"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearDelivered", returnType: CAPPluginReturnPromise),
    ]

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            // iOS 16 links straight to TaroBot's notification page; iOS 15
            // falls back to TaroBot's own page in Settings.
            let destination: String
            if #available(iOS 16.0, *) { destination = UIApplication.openNotificationSettingsURLString }
            else { destination = UIApplication.openSettingsURLString }
            guard let url = URL(string: destination) else { call.reject("notification_settings_unavailable"); return }
            UIApplication.shared.open(url) { opened in
                if opened { call.resolve() } else { call.reject("notification_settings_unavailable") }
            }
        }
    }

    @objc func clearDelivered(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        if let rawHostId = call.options["hostId"], !(rawHostId is NSNull) {
            guard let hostId = rawHostId as? String, Self.isValidHostId(hostId) else {
                call.reject("notification_host_invalid")
                return
            }
            center.getDeliveredNotifications { notifications in
                let identifiers = notifications.compactMap { notification -> String? in
                    let userInfo = notification.request.content.userInfo
                    guard userInfo["hostId"] as? String == hostId else { return nil }
                    return notification.request.identifier
                }
                if !identifiers.isEmpty {
                    center.removeDeliveredNotifications(withIdentifiers: identifiers)
                }
                call.resolve()
            }
            return
        }
        center.removeAllDeliveredNotifications()
        if #available(iOS 16.0, *) {
            center.setBadgeCount(0) { _ in
                call.resolve()
            }
        } else {
            DispatchQueue.main.async {
                UIApplication.shared.applicationIconBadgeNumber = 0
                call.resolve()
            }
        }
    }

    private static func isValidHostId(_ value: String) -> Bool {
        guard value.hasPrefix("hub_"), value.utf8.count == 68 else { return false }
        return value.utf8.dropFirst(4).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
}
