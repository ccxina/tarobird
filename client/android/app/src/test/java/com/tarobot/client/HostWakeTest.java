package com.tarobot.client;

import static org.junit.Assert.*;

import java.io.IOException;
import java.net.SocketTimeoutException;
import java.util.HashMap;
import java.util.Map;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import org.junit.Test;

public final class HostWakeTest {
    private static final String HOST_ID = "hub_" + "a".repeat(64);
    private static final String WAKE_URL = "https://wake.example.test/v1/start?vm=dev";

    private static final class MemoryStore implements DeviceIdentity.Store {
        final Map<String, String> items = new HashMap<>();
        boolean failRead = false;
        boolean failWrite = false;

        @Override public String read(String key, boolean legacy) {
            if (failRead) throw new IllegalStateException("vault_locked");
            return items.get(key);
        }
        @Override public void write(String key, String value) {
            if (failWrite) throw new IllegalStateException("vault_locked");
            items.put(key, value);
        }
        @Override public void remove(String key, boolean legacy) {
            items.remove(key);
        }
    }

    @Test public void validatesHostIdUrlAndTokenStrictly() throws Exception {
        assertEquals(HOST_ID, HostWakeStore.validateHostId(HOST_ID));
        for (String badId : new String[] { null, "", "hub_123", "hub_" + "A".repeat(64), "../escape" }) {
            assertThrows(HostWakeStore.WakeException.class, () -> HostWakeStore.validateHostId(badId));
        }

        assertEquals(WAKE_URL, HostWakeStore.validateUrl("  " + WAKE_URL + "  "));
        for (String badUrl : new String[] {
            null, "", "http://wake.example.test/start", "http://127.0.0.1:8080/wake",
            "https://user:pass@wake.example.test/start", "https://wake.example.test/start#frag",
            "https://wake.example.test/has space", "https://wake.example.test/\r\n",
            "https://wake.example.test/" + "a".repeat(2050),
        }) {
            assertThrows(HostWakeStore.WakeException.class, () -> HostWakeStore.validateUrl(badUrl));
        }

        assertEquals("tok-123", HostWakeStore.validateToken("  tok-123  "));
        assertEquals("abc!~XYZ_-.=/+", HostWakeStore.validateToken("abc!~XYZ_-.=/+"));
        for (String badTok : new String[] { null, "", "   ", "bad\nline", "x".repeat(2049), "two words", "t\u00f6k", "\u4ee4\u724c", "tok\u00a0en" }) {
            assertThrows(HostWakeStore.WakeException.class, () -> HostWakeStore.validateToken(badTok));
        }
    }

    @Test public void vaultPreservesClearsAndHidesToken() throws Exception {
        MemoryStore vault = new MemoryStore();
        HostWakeStore store = new HostWakeStore(vault);

        HostWakeStore.Metadata empty = store.load(HOST_ID);
        assertFalse(empty.configured);
        assertNull(empty.url);
        assertFalse(empty.hasToken);

        HostWakeStore.Metadata saved = store.save(HOST_ID, WAKE_URL, "secret-token", false);
        assertTrue(saved.configured);
        assertEquals(WAKE_URL, saved.url);
        assertTrue(saved.hasToken);

        String updatedUrl = "https://wake.example.test/v2/start";
        HostWakeStore.Metadata preserved = store.save(HOST_ID, updatedUrl, null, false);
        assertEquals(updatedUrl, preserved.url);
        assertTrue(preserved.hasToken);
        assertEquals("secret-token", store.readRecord(HOST_ID).token);

        HostWakeStore.Metadata clearedToken = store.save(HOST_ID, updatedUrl, null, true);
        assertFalse(clearedToken.hasToken);
        assertNull(store.readRecord(HOST_ID).token);

        vault.failRead = true;
        HostWakeStore.WakeResult locked = store.wake(HOST_ID);
        assertFalse(locked.ok);
        assertEquals("vault_unavailable", locked.kind);
        vault.failRead = false;

        store.clear(HOST_ID);
        assertFalse(store.load(HOST_ID).configured);
    }

    @Test public void wakeSendsEmptyPostWithNoRedirectsAndClassifiesOutcomes() throws Exception {
        MemoryStore vault = new MemoryStore();
        final Request[] captured = new Request[1];
        final int[] status = new int[] { 202 };
        final IOException[] error = new IOException[1];

        OkHttpClient client = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor(chain -> {
                captured[0] = chain.request();
                if (error[0] != null) throw error[0];
                return new Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(status[0])
                    .message("Test")
                    .body(ResponseBody.create("ignored", MediaType.get("text/plain")))
                    .build();
            })
            .build();

        HostWakeStore store = new HostWakeStore(vault, client);
        assertEquals("not_configured", store.wake(HOST_ID).kind);

        store.save(HOST_ID, WAKE_URL, "tok-xyz", false);
        HostWakeStore.WakeResult ok = store.wake(HOST_ID);
        assertTrue(ok.ok);
        assertEquals(Integer.valueOf(202), ok.status);
        assertEquals("POST", captured[0].method());
        assertEquals(WAKE_URL, captured[0].url().toString());
        assertEquals("Bearer tok-xyz", captured[0].header("Authorization"));
        assertEquals(HostWakeStore.USER_AGENT, captured[0].header("User-Agent"));
        assertEquals("no-store", captured[0].header("Cache-Control"));
        Buffer buf = new Buffer();
        captured[0].body().writeTo(buf);
        assertEquals(0L, buf.size());

        status[0] = 302;
        HostWakeStore.WakeResult redir = store.wake(HOST_ID);
        assertFalse(redir.ok);
        assertEquals("redirect", redir.kind);

        status[0] = 403;
        HostWakeStore.WakeResult forbidden = store.wake(HOST_ID);
        assertFalse(forbidden.ok);
        assertEquals("http", forbidden.kind);
        assertEquals(Integer.valueOf(403), forbidden.status);

        error[0] = new SocketTimeoutException("timeout");
        HostWakeStore.WakeResult timedOut = store.wake(HOST_ID);
        assertFalse(timedOut.ok);
        assertEquals("timeout", timedOut.kind);

        error[0] = new IOException("connection refused");
        HostWakeStore.WakeResult netErr = store.wake(HOST_ID);
        assertFalse(netErr.ok);
        assertEquals("network", netErr.kind);
    }
}
