package com.tarobot.client;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import okhttp3.CookieJar;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

/** Per-Host Wake-on-Send vault storage and isolated HTTPS POST sender.
 * Keeps wake URLs and optional Bearer tokens inside DeviceKeyStore and never
 * returns raw tokens to JavaScript. */
final class HostWakeStore {
    static final int MAX_URL_BYTES = 2048;
    static final int MAX_TOKEN_BYTES = 2048;
    static final String USER_AGENT = "TaroBird-Wake/1";
    private static final String SLOT_PREFIX = "host-wake-v1-";
    private static final OkHttpClient DEFAULT_HTTP = new OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .cookieJar(CookieJar.NO_COOKIES)
        .cache(null)
        .callTimeout(10, TimeUnit.SECONDS)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .build();

    static final class WakeException extends Exception {
        final String code;
        WakeException(String code) {
            super(code);
            this.code = code;
        }
    }

    static final class Metadata {
        final boolean configured;
        final String url;
        final boolean hasToken;

        Metadata(boolean configured, String url, boolean hasToken) {
            this.configured = configured;
            this.url = url;
            this.hasToken = hasToken;
        }
    }

    static final class Record {
        final String url;
        final String token;

        Record(String url, String token) {
            this.url = url;
            this.token = token;
        }
    }

    static final class WakeResult {
        final boolean ok;
        final String kind;
        final Integer status;

        private WakeResult(boolean ok, String kind, Integer status) {
            this.ok = ok;
            this.kind = kind;
            this.status = status;
        }

        static WakeResult success(int status) { return new WakeResult(true, null, status); }
        static WakeResult httpError(int status) { return new WakeResult(false, "http", status); }
        static WakeResult redirect() { return new WakeResult(false, "redirect", null); }
        static WakeResult timeout() { return new WakeResult(false, "timeout", null); }
        static WakeResult network() { return new WakeResult(false, "network", null); }
        static WakeResult notConfigured() { return new WakeResult(false, "not_configured", null); }
        static WakeResult vaultUnavailable() { return new WakeResult(false, "vault_unavailable", null); }
    }

    private final DeviceIdentity.Store vault;
    private final OkHttpClient http;

    HostWakeStore(DeviceIdentity.Store vault) {
        this(vault, DEFAULT_HTTP);
    }

    HostWakeStore(DeviceIdentity.Store vault, OkHttpClient http) {
        this.vault = vault;
        this.http = http;
    }

    static String validateHostId(String raw) throws WakeException {
        if (raw == null || !raw.matches("hub_[0-9a-f]{64}")) {
            throw new WakeException("host_wake_invalid_host");
        }
        return raw;
    }

    private static boolean hasControlChars(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c <= 0x1F || c == 0x7F) return true;
        }
        return false;
    }

    /** Tokens go into an HTTP header: visible ASCII only, no spaces. */
    private static boolean isVisibleAscii(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x21 || c > 0x7E) return false;
        }
        return true;
    }

    private static boolean hasWhitespace(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isWhitespace(value.charAt(i))) return true;
        }
        return false;
    }

    static String validateUrl(String raw) throws WakeException {
        if (raw == null || hasControlChars(raw)) throw new WakeException("host_wake_invalid_url");
        String trimmed = raw.trim();
        if (trimmed.isEmpty()
            || trimmed.getBytes(StandardCharsets.UTF_8).length > MAX_URL_BYTES
            || hasWhitespace(trimmed)) {
            throw new WakeException("host_wake_invalid_url");
        }
        HttpUrl parsed = HttpUrl.parse(trimmed);
        if (parsed == null
            || !parsed.isHttps()
            || parsed.host().isEmpty()
            || !parsed.username().isEmpty()
            || !parsed.password().isEmpty()
            || parsed.fragment() != null) {
            throw new WakeException("host_wake_invalid_url");
        }
        String normalized = parsed.toString();
        if (normalized.getBytes(StandardCharsets.UTF_8).length > MAX_URL_BYTES) {
            throw new WakeException("host_wake_invalid_url");
        }
        return normalized;
    }

    static String validateToken(String raw) throws WakeException {
        if (raw == null || hasControlChars(raw)) throw new WakeException("host_wake_invalid_token");
        String trimmed = raw.trim();
        if (trimmed.isEmpty()
            || !isVisibleAscii(trimmed)
            || trimmed.getBytes(StandardCharsets.UTF_8).length > MAX_TOKEN_BYTES) {
            throw new WakeException("host_wake_invalid_token");
        }
        return trimmed;
    }

    private static String slot(String hostId) throws WakeException {
        return SLOT_PREFIX + validateHostId(hostId);
    }

    Record readRecord(String hostId) throws WakeException {
        String key = slot(hostId);
        String raw;
        try {
            raw = vault.read(key, false);
        } catch (Exception unreadable) {
            throw new WakeException("host_wake_vault_unavailable");
        }
        if (raw == null) return null;
        try {
            JSONObject obj = new JSONObject(raw);
            String url = validateUrl(obj.optString("url", null));
            String savedToken = obj.has("token") && !obj.isNull("token") ? obj.optString("token", null) : null;
            String token = savedToken != null ? validateToken(savedToken) : null;
            return new Record(url, token);
        } catch (Exception invalid) {
            throw new WakeException("host_wake_vault_unavailable");
        }
    }

    Metadata load(String hostId) throws WakeException {
        Record saved = readRecord(hostId);
        if (saved == null) return new Metadata(false, null, false);
        return new Metadata(true, saved.url, saved.token != null);
    }

    Metadata save(String hostId, String rawUrl, String rawToken, boolean clearToken) throws WakeException {
        String key = slot(hostId);
        String url = validateUrl(rawUrl);
        String nextToken;
        if (clearToken) {
            nextToken = null;
        } else if (rawToken != null) {
            nextToken = validateToken(rawToken);
        } else {
            Record existing = readRecord(hostId);
            nextToken = existing != null ? existing.token : null;
        }
        try {
            JSONObject obj = new JSONObject().put("url", url);
            if (nextToken != null) obj.put("token", nextToken);
            vault.write(key, obj.toString());
        } catch (Exception failed) {
            throw new WakeException("host_wake_vault_unavailable");
        }
        return new Metadata(true, url, nextToken != null);
    }

    void clear(String hostId) throws WakeException {
        String key = slot(hostId);
        try {
            vault.remove(key, false);
        } catch (Exception failed) {
            throw new WakeException("host_wake_vault_unavailable");
        }
    }

    Request buildRequest(Record record) throws WakeException {
        String url = validateUrl(record.url);
        Request.Builder builder = new Request.Builder()
            .url(url)
            .header("Cache-Control", "no-store")
            .header("User-Agent", USER_AGENT)
            .post(RequestBody.create(new byte[0], null));
        if (record.token != null) {
            builder.header("Authorization", "Bearer " + validateToken(record.token));
        }
        return builder.build();
    }

    WakeResult send(Record record) {
        if (record == null) return WakeResult.notConfigured();
        Request request;
        try {
            request = buildRequest(record);
        } catch (WakeException invalid) {
            return WakeResult.network();
        }
        try (Response response = http.newCall(request).execute()) {
            int code = response.code();
            if (code >= 300 && code < 400) return WakeResult.redirect();
            if (code >= 200 && code < 300) return WakeResult.success(code);
            return WakeResult.httpError(code);
        } catch (InterruptedIOException timedOut) {
            return WakeResult.timeout();
        } catch (IOException networkError) {
            return WakeResult.network();
        }
    }

    WakeResult wake(String hostId) {
        Record record;
        try {
            record = readRecord(hostId);
        } catch (WakeException error) {
            return "host_wake_vault_unavailable".equals(error.code)
                ? WakeResult.vaultUnavailable()
                : WakeResult.notConfigured();
        }
        return send(record);
    }
}
