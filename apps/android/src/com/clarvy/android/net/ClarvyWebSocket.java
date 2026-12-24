package com.clarvy.android.net;

import android.util.Base64;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.Charset;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SNIServerName;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public final class ClarvyWebSocket {

    public interface Listener {
        void onOpen();
        void onTextMessage(String text);
        void onClosing(int code, String reason);
        void onClosed(int code, String reason);
        void onFailure(Throwable error, int httpStatus, String detail);
    }

    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int MAX_FRAME_BYTES = 16 * 1024 * 1024;
    private static final int MAX_HTTP_LINE_BYTES = 8192;
    private static final int MAX_HTTP_HEADER_BYTES = 65536;
    private static final int MAX_HTTP_HEADER_LINES = 128;

    private static final Object PONG_POOL_LOCK = new Object();
    private static volatile ExecutorService pongExecutor;

    private static ExecutorService getPongExecutor() {
        ExecutorService exec = pongExecutor;
        if (exec != null && !exec.isShutdown()) {
            return exec;
        }
        synchronized (PONG_POOL_LOCK) {
            exec = pongExecutor;
            if (exec == null || exec.isShutdown()) {
                exec = new ThreadPoolExecutor(
                        0,
                        4,
                        30L,
                        TimeUnit.SECONDS,
                        new LinkedBlockingQueue<Runnable>(32),
                        new ThreadFactory() {
                            @Override
                            public Thread newThread(Runnable r) {
                                Thread t = new Thread(r, "clarvy-ws-pong");
                                t.setDaemon(true);
                                return t;
                            }
                        },
                        new ThreadPoolExecutor.DiscardOldestPolicy()
                );
                pongExecutor = exec;
            }
            return exec;
        }
    }

    public static void shutdownSharedPool() {
        ExecutorService exec;
        synchronized (PONG_POOL_LOCK) {
            exec = pongExecutor;
            pongExecutor = null;
        }
        if (exec != null) {
            exec.shutdownNow();
        }
    }

    private static final int OPCODE_CONTINUATION = 0x0;
    private static final int OPCODE_TEXT = 0x1;
    private static final int OPCODE_BINARY = 0x2;
    private static final int OPCODE_CLOSE = 0x8;
    private static final int OPCODE_PING = 0x9;
    private static final int OPCODE_PONG = 0xA;

    private final String url;
    private final Map<String, String> headers;
    private final Listener listener;
    private final SecureRandom random = new SecureRandom();
    private final byte[] maskPool = new byte[256];
    private int maskPoolPos = 256;
    private final Object writeLock = new Object();
    private final AtomicBoolean terminalNotified = new AtomicBoolean(false);

    private volatile Socket socket;
    private volatile OutputStream out;
    private volatile boolean closed = false;
    private volatile boolean closeFrameSent = false;
    private volatile boolean opened = false;
    private Thread readerThread;

    public ClarvyWebSocket(String url, Map<String, String> headers, Listener listener) {
        this.url = url;
        this.headers = headers != null ? new HashMap<String, String>(headers) : new HashMap<String, String>();
        this.listener = listener;
    }

    public void connectAsync() {
        readerThread = new Thread(new Runnable() {
            @Override
            public void run() {
                runConnectionLoop();
            }
        }, "clarvy-ws-reader");
        readerThread.setDaemon(true);
        readerThread.start();
    }

    public boolean isOpen() {
        return opened && !closed;
    }

    public boolean sendText(String text) {
        if (text == null || closed || !opened) {
            return false;
        }
        byte[] payload = text.getBytes(UTF8);
        return writeFrame(OPCODE_TEXT, payload, 0, payload.length);
    }

    public boolean sendPing(byte[] payload) {
        if (closed || !opened) {
            return false;
        }
        byte[] data = payload != null ? payload : new byte[0];
        return writeFrame(OPCODE_PING, data, 0, data.length);
    }

    public void close(int code, String reason) {
        if (closed) {
            return;
        }
        sendCloseFrame(code, reason);
        closed = true;
        closeSocketQuietly();
    }

    public void cancel() {
        closed = true;
        closeSocketQuietly();
    }

    private void runConnectionLoop() {
        try {
            URI uri = URI.create(url);
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "wss";
            boolean secure = "wss".equals(scheme) || "https".equals(scheme);
            String host = uri.getHost();
            if (host == null || host.length() == 0) {
                notifyFailure(new IOException("Invalid WebSocket host: " + url), 0, "Invalid host");
                return;
            }
            int port = uri.getPort();
            if (port <= 0) {
                port = secure ? 443 : 80;
            }
            String path = uri.getRawPath();
            if (path == null || path.length() == 0) {
                path = "/";
            }
            if (uri.getRawQuery() != null && uri.getRawQuery().length() > 0) {
                path = path + "?" + uri.getRawQuery();
            }

            Socket rawSocket = new Socket();
            rawSocket.connect(new InetSocketAddress(host, port), CONNECT_TIMEOUT_MS);
            rawSocket.setTcpNoDelay(true);
            rawSocket.setSoTimeout(CONNECT_TIMEOUT_MS);
            this.socket = rawSocket;

            Socket activeSocket;
            if (secure) {
                SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
                SSLSocket sslSocket = (SSLSocket) factory.createSocket(rawSocket, host, port, true);
                this.socket = sslSocket;
                sslSocket.setSoTimeout(CONNECT_TIMEOUT_MS);
                SSLParameters sslParams = sslSocket.getSSLParameters();
                sslParams.setEndpointIdentificationAlgorithm("HTTPS");
                if (isDomainName(host)) {
                    try {
                        sslParams.setServerNames(Collections.<SNIServerName>singletonList(new SNIHostName(host)));
                    } catch (Exception ignored) {
                    }
                }
                sslSocket.setSSLParameters(sslParams);
                sslSocket.startHandshake();
                if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, sslSocket.getSession())) {
                    throw new SSLPeerUnverifiedException("TLS hostname verification failed for " + host);
                }
                activeSocket = sslSocket;
            } else {
                activeSocket = rawSocket;
            }

            this.socket = activeSocket;
            this.out = activeSocket.getOutputStream();
            BufferedInputStream in = new BufferedInputStream(activeSocket.getInputStream(), 16384);

            // Perform RFC 6455 HTTP Upgrade handshake
            byte[] nonce = new byte[16];
            random.nextBytes(nonce);
            String secKey = Base64.encodeToString(nonce, Base64.NO_WRAP);

            String hostHeader = host;
            if ((secure && port != 443) || (!secure && port != 80)) {
                hostHeader = host + ":" + port;
            }

            StringBuilder req = new StringBuilder();
            req.append("GET ").append(path).append(" HTTP/1.1\r\n");
            req.append("Host: ").append(hostHeader).append("\r\n");
            req.append("Upgrade: websocket\r\n");
            req.append("Connection: Upgrade\r\n");
            req.append("Sec-WebSocket-Key: ").append(secKey).append("\r\n");
            req.append("Sec-WebSocket-Version: 13\r\n");
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                if (entry.getKey() != null && entry.getValue() != null) {
                    req.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
                }
            }
            req.append("\r\n");

            synchronized (writeLock) {
                out.write(req.toString().getBytes(UTF8));
                out.flush();
            }

            // Read HTTP Upgrade response headers (bounded & protected by CONNECT_TIMEOUT_MS)
            String statusLine = readHttpLine(in, MAX_HTTP_LINE_BYTES);
            if (statusLine == null || statusLine.length() == 0) {
                failHandshake(new EOFException("Empty HTTP Upgrade response"), 0, "Empty response");
                return;
            }
            int httpStatus = parseHttpStatusCode(statusLine);
            Map<String, String> respHeaders = new HashMap<String, String>();
            int totalHeaderBytes = statusLine.length();
            int headerLineCount = 0;
            while (true) {
                String hLine = readHttpLine(in, MAX_HTTP_LINE_BYTES);
                if (hLine == null) {
                    failHandshake(new EOFException("Truncated HTTP Upgrade headers"), httpStatus, "Truncated headers");
                    return;
                }
                if (hLine.length() == 0) {
                    break;
                }
                headerLineCount++;
                totalHeaderBytes += hLine.length();
                if (headerLineCount > MAX_HTTP_HEADER_LINES || totalHeaderBytes > MAX_HTTP_HEADER_BYTES) {
                    failHandshake(new IOException("HTTP Upgrade headers too large"), httpStatus, "Headers too large");
                    return;
                }
                int colon = hLine.indexOf(':');
                if (colon > 0) {
                    String k = hLine.substring(0, colon).trim().toLowerCase(Locale.US);
                    String v = hLine.substring(colon + 1).trim();
                    String existing = respHeaders.get(k);
                    if (existing != null && existing.length() > 0) {
                        respHeaders.put(k, existing + ", " + v);
                    } else {
                        respHeaders.put(k, v);
                    }
                }
            }

            if (httpStatus != 101) {
                failHandshake(new IOException("HTTP Upgrade failed: " + statusLine), httpStatus, statusLine);
                return;
            }

            if (!headerContainsToken(respHeaders.get("upgrade"), "websocket")) {
                failHandshake(new IOException("Missing or invalid Upgrade header"), httpStatus, "Invalid Upgrade header");
                return;
            }

            if (!headerContainsToken(respHeaders.get("connection"), "upgrade")) {
                failHandshake(new IOException("Missing or invalid Connection header"), httpStatus, "Invalid Connection header");
                return;
            }

            String accept = respHeaders.get("sec-websocket-accept");
            String expectedAccept = computeAcceptKey(secKey);
            if (accept == null || !expectedAccept.equals(accept.trim())) {
                failHandshake(new IOException("Invalid Sec-WebSocket-Accept header"), httpStatus, "Handshake verification failed");
                return;
            }

            // Handshake complete: remove read timeout for long-lived frame reading loop
            activeSocket.setSoTimeout(0);

            opened = true;
            if (listener != null) {
                listener.onOpen();
            }

            // Frame reading loop
            ByteArrayOutputStream fragmentBuffer = new ByteArrayOutputStream();
            int fragmentOpcode = -1;

            while (!closed) {
                int b0 = in.read();
                if (b0 < 0) {
                    break;
                }
                int b1 = in.read();
                if (b1 < 0) {
                    break;
                }

                boolean fin = (b0 & 0x80) != 0;
                int rsv = b0 & 0x70;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long payloadLen = b1 & 0x7F;

                if (rsv != 0) {
                    closeWithErrorFrame(1002, "Unsupported RSV bits");
                    return;
                }

                boolean isControl = (opcode & 0x8) != 0;
                if (isControl) {
                    if (!fin || payloadLen > 125) {
                        closeWithErrorFrame(1002, "Invalid control frame");
                        return;
                    }
                }

                if (opcode != OPCODE_CONTINUATION
                        && opcode != OPCODE_TEXT
                        && opcode != OPCODE_BINARY
                        && opcode != OPCODE_CLOSE
                        && opcode != OPCODE_PING
                        && opcode != OPCODE_PONG) {
                    closeWithErrorFrame(1002, "Unsupported opcode");
                    return;
                }

                if (payloadLen == 126) {
                    int hi = readByteOrThrow(in);
                    int lo = readByteOrThrow(in);
                    payloadLen = ((hi & 0xFF) << 8) | (lo & 0xFF);
                } else if (payloadLen == 127) {
                    long len64 = 0L;
                    for (int i = 0; i < 8; i++) {
                        len64 = (len64 << 8) | (readByteOrThrow(in) & 0xFFL);
                    }
                    if (len64 < 0L || len64 > MAX_FRAME_BYTES) {
                        closeWithErrorFrame(1009, "Frame too large");
                        return;
                    }
                    payloadLen = len64;
                }

                if (payloadLen > MAX_FRAME_BYTES) {
                    closeWithErrorFrame(1009, "Frame too large");
                    return;
                }

                byte[] maskKey = null;
                if (masked) {
                    maskKey = new byte[4];
                    readFully(in, maskKey, 0, 4);
                }

                byte[] payload = new byte[(int) payloadLen];
                if (payloadLen > 0) {
                    readFully(in, payload, 0, (int) payloadLen);
                    if (masked && maskKey != null) {
                        for (int i = 0; i < payload.length; i++) {
                            payload[i] = (byte) (payload[i] ^ maskKey[i & 3]);
                        }
                    }
                }

                if (opcode == OPCODE_CLOSE) {
                    int closeCode = 1005;
                    String closeReason = "";
                    if (payload.length >= 2) {
                        closeCode = ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF);
                        if (payload.length > 2) {
                            closeReason = new String(payload, 2, payload.length - 2, UTF8);
                        }
                    }
                    if (listener != null) {
                        listener.onClosing(closeCode, closeReason);
                    }
                    if (!closeFrameSent) {
                        sendCloseFrame(closeCode == 1005 ? 1000 : closeCode, "");
                    }
                    closed = true;
                    closeSocketQuietly();
                    notifyClosed(closeCode, closeReason);
                    return;
                } else if (opcode == OPCODE_PING) {
                    final byte[] pongPayload = payload;
                    getPongExecutor().execute(new Runnable() {
                        @Override
                        public void run() {
                            if (!closed && opened) {
                                writeFrame(OPCODE_PONG, pongPayload, 0, pongPayload.length);
                            }
                        }
                    });
                } else if (opcode == OPCODE_PONG) {
                    // Control pong received; nothing further needed
                } else if (opcode == OPCODE_TEXT || opcode == OPCODE_BINARY) {
                    if (fin) {
                        if (opcode == OPCODE_TEXT && listener != null) {
                            listener.onTextMessage(new String(payload, UTF8));
                        }
                    } else {
                        fragmentBuffer.reset();
                        fragmentBuffer.write(payload);
                        fragmentOpcode = opcode;
                    }
                } else if (opcode == OPCODE_CONTINUATION) {
                    if (fragmentOpcode != -1) {
                        if (fragmentBuffer.size() + payload.length > MAX_FRAME_BYTES) {
                            closeWithErrorFrame(1009, "Message too large");
                            return;
                        }
                        fragmentBuffer.write(payload);
                        if (fin) {
                            byte[] full = fragmentBuffer.toByteArray();
                            int op = fragmentOpcode;
                            fragmentBuffer.reset();
                            fragmentOpcode = -1;
                            if (op == OPCODE_TEXT && listener != null) {
                                listener.onTextMessage(new String(full, UTF8));
                            }
                        }
                    }
                }
            }

            if (!closed) {
                closed = true;
                closeSocketQuietly();
                notifyClosed(1006, "Connection closed unexpectedly");
            }
        } catch (Throwable t) {
            boolean wasClosed = closed;
            closed = true;
            closeSocketQuietly();
            if (!wasClosed) {
                notifyFailure(t, 0, t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName());
            }
        }
    }

    private void sendCloseFrame(int code, String reason) {
        if (closeFrameSent) {
            return;
        }
        closeFrameSent = true;
        try {
            byte[] reasonBytes = (reason != null && reason.length() > 0) ? reason.getBytes(UTF8) : new byte[0];
            if (reasonBytes.length > 123) {
                int limit = 123;
                while (limit > 0 && (reasonBytes[limit] & 0xC0) == 0x80) {
                    limit--;
                }
                byte[] truncated = new byte[limit];
                if (limit > 0) {
                    System.arraycopy(reasonBytes, 0, truncated, 0, limit);
                }
                reasonBytes = truncated;
            }
            byte[] payload = new byte[2 + reasonBytes.length];
            payload[0] = (byte) ((code >> 8) & 0xFF);
            payload[1] = (byte) (code & 0xFF);
            if (reasonBytes.length > 0) {
                System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.length);
            }
            writeFrame(OPCODE_CLOSE, payload, 0, payload.length);
        } catch (Exception ignored) {
        }
    }

    private void failHandshake(Throwable error, int httpStatus, String detail) {
        closed = true;
        closeSocketQuietly();
        notifyFailure(error, httpStatus, detail);
    }

    private void closeWithErrorFrame(int code, String reason) {
        sendCloseFrame(code, reason);
        closed = true;
        closeSocketQuietly();
        notifyClosed(code, reason);
    }

    private boolean writeFrame(int opcode, byte[] payload, int offset, int length) {
        OutputStream os = this.out;
        if (os == null) {
            return false;
        }
        IOException writeError = null;
        boolean wasClosedBeforeError = false;
        synchronized (writeLock) {
            OutputStream currentOut = this.out;
            if (currentOut == null) {
                return false;
            }
            try {
                int headerLen;
                if (length < 126) {
                    headerLen = 6;
                } else if (length <= 65535) {
                    headerLen = 8;
                } else {
                    headerLen = 14;
                }
                byte[] frame = new byte[headerLen + length];
                int p = 0;
                frame[p++] = (byte) (0x80 | (opcode & 0x0F)); // FIN=1

                if (length < 126) {
                    frame[p++] = (byte) (0x80 | length);
                } else if (length <= 65535) {
                    frame[p++] = (byte) (0x80 | 126);
                    frame[p++] = (byte) ((length >> 8) & 0xFF);
                    frame[p++] = (byte) (length & 0xFF);
                } else {
                    frame[p++] = (byte) (0x80 | 127);
                    long len64 = length & 0xFFFFFFFFL;
                    for (int shift = 56; shift >= 0; shift -= 8) {
                        frame[p++] = (byte) ((len64 >> shift) & 0xFF);
                    }
                }

                if (maskPoolPos + 4 > maskPool.length) {
                    random.nextBytes(maskPool);
                    maskPoolPos = 0;
                }
                byte m0 = maskPool[maskPoolPos++];
                byte m1 = maskPool[maskPoolPos++];
                byte m2 = maskPool[maskPoolPos++];
                byte m3 = maskPool[maskPoolPos++];
                frame[p++] = m0;
                frame[p++] = m1;
                frame[p++] = m2;
                frame[p++] = m3;

                int i = 0;
                int limit4 = length & ~3;
                while (i < limit4) {
                    frame[p + i] = (byte) (payload[offset + i] ^ m0);
                    frame[p + i + 1] = (byte) (payload[offset + i + 1] ^ m1);
                    frame[p + i + 2] = (byte) (payload[offset + i + 2] ^ m2);
                    frame[p + i + 3] = (byte) (payload[offset + i + 3] ^ m3);
                    i += 4;
                }
                while (i < length) {
                    byte mk = (i & 3) == 0 ? m0 : ((i & 3) == 1 ? m1 : ((i & 3) == 2 ? m2 : m3));
                    frame[p + i] = (byte) (payload[offset + i] ^ mk);
                    i++;
                }

                currentOut.write(frame);
                currentOut.flush();
                return true;
            } catch (IOException e) {
                writeError = e;
                wasClosedBeforeError = closed;
                closed = true;
                closeSocketQuietly();
            }
        }
        if (writeError != null && !wasClosedBeforeError && opcode != OPCODE_CLOSE) {
            notifyFailure(writeError, 0, writeError.getMessage() != null ? writeError.getMessage() : "Write failed");
        }
        return false;
    }

    private void closeSocketQuietly() {
        Socket s = this.socket;
        this.socket = null;
        this.out = null;
        if (s != null) {
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
    }

    private void notifyClosed(int code, String reason) {
        if (listener != null && terminalNotified.compareAndSet(false, true)) {
            listener.onClosed(code, reason != null ? reason : "");
        }
    }

    private void notifyFailure(Throwable error, int httpStatus, String detail) {
        if (listener != null && terminalNotified.compareAndSet(false, true)) {
            listener.onFailure(error, httpStatus, detail != null ? detail : "");
        }
    }

    private static String readHttpLine(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
        int prev = -1;
        int totalRead = 0;
        while (true) {
            int b = in.read();
            if (b < 0) {
                if (totalRead == 0) {
                    return null;
                }
                throw new EOFException("Unexpected EOF in HTTP Upgrade header");
            }
            totalRead++;
            if (b == '\n') {
                break;
            }
            if (buf.size() >= maxBytes) {
                throw new IOException("HTTP Upgrade header line exceeds limit");
            }
            if (prev == '\r') {
                buf.write('\r');
            }
            if (b != '\r') {
                buf.write(b);
            }
            prev = b;
        }
        return new String(buf.toByteArray(), UTF8);
    }

    private static int parseHttpStatusCode(String statusLine) {
        if (statusLine == null) {
            return 0;
        }
        String trimmed = statusLine.trim();
        int n = trimmed.length();
        int sp1 = 0;
        while (sp1 < n && trimmed.charAt(sp1) > ' ') {
            sp1++;
        }
        if (sp1 < 5 || !trimmed.regionMatches(true, 0, "HTTP/", 0, 5)) {
            return 0;
        }
        int p = sp1;
        while (p < n && trimmed.charAt(p) <= ' ') {
            p++;
        }
        int start = p;
        while (p < n && trimmed.charAt(p) > ' ') {
            p++;
        }
        if (p <= start) {
            return 0;
        }
        try {
            return Integer.parseInt(trimmed.substring(start, p));
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private static boolean headerContainsToken(String headerVal, String expectedTokenLower) {
        if (headerVal == null || headerVal.length() == 0) {
            return false;
        }
        int n = headerVal.length();
        int start = 0;
        while (start <= n) {
            int comma = headerVal.indexOf(',', start);
            int end = comma >= 0 ? comma : n;
            String tok = headerVal.substring(start, end).trim();
            if (expectedTokenLower.equalsIgnoreCase(tok)) {
                return true;
            }
            if (comma < 0) {
                break;
            }
            start = comma + 1;
        }
        return false;
    }

    private static String computeAcceptKey(String secKey) throws Exception {
        MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
        byte[] digest = sha1.digest((secKey + WS_GUID).getBytes(UTF8));
        return Base64.encodeToString(digest, Base64.NO_WRAP);
    }

    private static int readByteOrThrow(InputStream in) throws IOException {
        int b = in.read();
        if (b < 0) {
            throw new EOFException("Unexpected EOF in WebSocket frame");
        }
        return b;
    }

    private static void readFully(InputStream in, byte[] dst, int offset, int length) throws IOException {
        int total = 0;
        while (total < length) {
            int r = in.read(dst, offset + total, length - total);
            if (r < 0) {
                throw new EOFException("Unexpected EOF reading WebSocket payload");
            }
            total += r;
        }
    }

    private static boolean isDomainName(String host) {
        if (host == null || host.length() == 0) {
            return false;
        }
        // IPv6 literal
        if (host.indexOf(':') >= 0) {
            return false;
        }
        // IPv4 literal check
        boolean onlyDigitsAndDots = true;
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            if ((c < '0' || c > '9') && c != '.') {
                onlyDigitsAndDots = false;
                break;
            }
        }
        return !onlyDigitsAndDots;
    }
}
