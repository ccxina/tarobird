package com.tarobot.client;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "HostWake")
public final class HostWakePlugin extends Plugin {
    private static final ExecutorService VAULT = Executors.newSingleThreadExecutor();
    private static final ExecutorService NETWORK = Executors.newCachedThreadPool();

    private HostWakeStore store() {
        return new HostWakeStore(new DeviceKeyStore(getContext()));
    }

    private static JSObject toJson(HostWakeStore.Metadata meta) {
        JSObject out = new JSObject()
            .put("configured", meta.configured)
            .put("hasToken", meta.hasToken);
        if (meta.url != null) out.put("url", meta.url);
        return out;
    }

    private static JSObject toJson(HostWakeStore.WakeResult result) {
        JSObject out = new JSObject().put("ok", result.ok);
        if (result.kind != null) out.put("kind", result.kind);
        if (result.status != null) out.put("status", result.status.intValue());
        return out;
    }

    @PluginMethod public void capabilities(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> call.resolve(new JSObject().put("available", true)));
    }

    @PluginMethod public void load(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String hostId = call.getString("hostId");
            if (hostId == null) { call.reject("host_wake_invalid_host"); return; }
            VAULT.execute(() -> {
                try { call.resolve(toJson(store().load(hostId))); }
                catch (HostWakeStore.WakeException error) { call.reject(error.code); }
                catch (Exception failed) { call.reject("host_wake_unavailable"); }
            });
        });
    }

    @PluginMethod public void save(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String hostId = call.getString("hostId");
            String url = call.getString("url");
            if (hostId == null || url == null) { call.reject("host_wake_request_invalid"); return; }
            String token = call.getString("token");
            boolean clearToken = Boolean.TRUE.equals(call.getBoolean("clearToken", false));
            if (token != null && clearToken) { call.reject("host_wake_request_invalid"); return; }
            VAULT.execute(() -> {
                try { call.resolve(toJson(store().save(hostId, url, token, clearToken))); }
                catch (HostWakeStore.WakeException error) { call.reject(error.code); }
                catch (Exception failed) { call.reject("host_wake_unavailable"); }
            });
        });
    }

    @PluginMethod public void clear(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String hostId = call.getString("hostId");
            if (hostId == null) { call.reject("host_wake_invalid_host"); return; }
            VAULT.execute(() -> {
                try { store().clear(hostId); call.resolve(); }
                catch (HostWakeStore.WakeException error) { call.reject(error.code); }
                catch (Exception failed) { call.reject("host_wake_unavailable"); }
            });
        });
    }

    @PluginMethod public void wake(PluginCall call) {
        CloudPlatform.inApp(this, call, () -> {
            String hostId = call.getString("hostId");
            JSObject data = call.getData();
            if (hostId == null || (data != null && (data.has("url") || data.has("token")))) {
                call.reject("host_wake_request_invalid");
                return;
            }
            try { HostWakeStore.validateHostId(hostId); }
            catch (HostWakeStore.WakeException invalid) { call.reject("host_wake_request_invalid"); return; }
            VAULT.execute(() -> {
                HostWakeStore wakeStore = store();
                HostWakeStore.Record record;
                try {
                    record = wakeStore.readRecord(hostId);
                } catch (HostWakeStore.WakeException error) {
                    HostWakeStore.WakeResult res = "host_wake_vault_unavailable".equals(error.code)
                        ? HostWakeStore.WakeResult.vaultUnavailable()
                        : HostWakeStore.WakeResult.notConfigured();
                    call.resolve(toJson(res));
                    return;
                } catch (Exception failed) {
                    call.resolve(toJson(HostWakeStore.WakeResult.vaultUnavailable()));
                    return;
                }
                if (record == null) {
                    call.resolve(toJson(HostWakeStore.WakeResult.notConfigured()));
                    return;
                }
                NETWORK.execute(() -> {
                    try { call.resolve(toJson(wakeStore.send(record))); }
                    catch (Exception failed) { call.resolve(toJson(HostWakeStore.WakeResult.network())); }
                });
            });
        });
    }
}
