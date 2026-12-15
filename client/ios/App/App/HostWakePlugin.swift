import Capacitor
import Foundation

@objc(HostWakePlugin)
public class HostWakePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HostWakePlugin"
    public let jsName = "HostWake"
    public let pluginMethods: [CAPPluginMethod] = ["capabilities", "load", "save", "clear", "wake"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private static let vaultQueue = DispatchQueue(label: "com.tarobot.host-wake")
    private let service = HostWakeService(store: DeviceKeyStore())

    private func inApp(_ call: CAPPluginCall, _ work: @escaping @MainActor () -> Void) {
        DispatchQueue.main.async {
            guard let url = self.bridge?.webView?.url,
                  url.scheme == "capacitor",
                  url.host == "localhost",
                  url.port == nil,
                  url.user == nil,
                  url.password == nil
            else {
                call.reject("host_wake_unavailable")
                return
            }
            work()
        }
    }

    @objc func capabilities(_ call: CAPPluginCall) {
        inApp(call) { call.resolve(["available": true]) }
    }

    @objc func load(_ call: CAPPluginCall) {
        inApp(call) {
            guard let hostId = call.getString("hostId") else {
                call.reject(HostWakeError.invalidHost.code)
                return
            }
            Self.vaultQueue.async {
                do {
                    let meta = try self.service.load(hostId: hostId)
                    call.resolve(meta.dictionary)
                } catch let error as HostWakeError {
                    call.reject(error.code)
                } catch {
                    call.reject("host_wake_unavailable")
                }
            }
        }
    }

    @objc func save(_ call: CAPPluginCall) {
        inApp(call) {
            guard let hostId = call.getString("hostId"), let url = call.getString("url") else {
                call.reject("host_wake_request_invalid")
                return
            }
            let token = call.getString("token")
            let clearToken = call.getBool("clearToken") ?? false
            if token != nil && clearToken {
                call.reject("host_wake_request_invalid")
                return
            }
            Self.vaultQueue.async {
                do {
                    let meta = try self.service.save(hostId: hostId, url: url, token: token, clearToken: clearToken)
                    call.resolve(meta.dictionary)
                } catch let error as HostWakeError {
                    call.reject(error.code)
                } catch {
                    call.reject("host_wake_unavailable")
                }
            }
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        inApp(call) {
            guard let hostId = call.getString("hostId") else {
                call.reject(HostWakeError.invalidHost.code)
                return
            }
            Self.vaultQueue.async {
                do {
                    try self.service.clear(hostId: hostId)
                    call.resolve()
                } catch let error as HostWakeError {
                    call.reject(error.code)
                } catch {
                    call.reject("host_wake_unavailable")
                }
            }
        }
    }

    @objc func wake(_ call: CAPPluginCall) {
        inApp(call) {
            // Only hostId is accepted; URL and token are always read from the native vault.
            guard let hostId = call.getString("hostId"),
                  (try? HostWakeValidation.hostId(hostId)) != nil,
                  call.options["url"] == nil,
                  call.options["token"] == nil
            else {
                call.reject("host_wake_request_invalid")
                return
            }
            Self.vaultQueue.async {
                self.service.wake(hostId: hostId) { result in
                    call.resolve(result.dictionary)
                }
            }
        }
    }
}
