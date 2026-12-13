package ctb.coverage;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.BitSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.GZIPOutputStream;

/**
 * Résout en mémoire les sondes collectées par {@code traceId} via {@link CtbClassMap} pré-calculé
 * (zéro re-parsing bytecode par requête, libération immédiate du {@code byte[]} brut) et pousse
 * le résultat JSON (avec compression gzip optionnelle au-delà de 1 Ko) vers CTB ({@code POST /v1/coverage}).
 *
 * Strictement basé sur {@code java.base} ({@link HttpURLConnection} + {@link GZIPOutputStream}) :
 * aucun module hors {@code java.base} (compatible {@code BootstrapClassLoader} et JRE {@code jlink} minimal).
 */
public final class CtbExporter implements AutoCloseable {
  static final int GZIP_THRESHOLD_BYTES = 1024;
  private static final int MAX_REUSABLE_BUF_CHARS = 256 * 1024;
  private static final int CONNECT_TIMEOUT_MS = 1000;
  private static final int READ_TIMEOUT_MS = 1500;
  private static final long INITIAL_BACKOFF_MS = 1000L;
  private static final long MAX_BACKOFF_MS = 30_000L;

  private final URL endpointUrl;
  private final String serviceJson;
  private final byte[] readyPayload;
  private final boolean gzipEnabled;
  private final ScheduledExecutorService scheduler;
  private final AtomicBoolean flushScheduled = new AtomicBoolean(false);

  // État exclusif au thread unique d'export (réutilisation sans allocation)
  private final StringBuilder jsonBuf = new StringBuilder(4096);
  private final byte[] drainBuf = new byte[512];
  private ByteArrayOutputStream gzipBuf = new ByteArrayOutputStream(2048);

  // Coupe-circuit + backoff exponentiel monotone
  private volatile boolean circuitOpen = false;
  private volatile long backoffUntilNanos = 0L;
  private volatile long backoffDelayMs = INITIAL_BACKOFF_MS;

  public CtbExporter(String url, String serviceName, long flushMs) {
    this(url, serviceName, flushMs, true, true);
  }

  public CtbExporter(String url, String serviceName, long flushMs, boolean gzipEnabled) {
    this(url, serviceName, flushMs, gzipEnabled, true);
  }

  CtbExporter(String url, String serviceName, long flushMs, boolean gzipEnabled, boolean startScheduler) {
    try {
      this.endpointUrl = URI.create(url).toURL();
    } catch (Exception e) {
      throw new IllegalArgumentException("Invalid CTB coverage URL: " + url, e);
    }
    this.serviceJson = CtbClassMap.quoteJson(serviceName);
    this.readyPayload = ("{\"service\":" + serviceJson + ",\"ready\":true}").getBytes(StandardCharsets.UTF_8);
    this.gzipEnabled = gzipEnabled;

    if (startScheduler) {
      this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "ctb-java-coverage-exporter");
        t.setDaemon(true);
        return t;
      });
      CtbRuntime.setFlushSignal(() -> {
        if (!flushScheduled.get() && flushScheduled.compareAndSet(false, true)) {
          try {
            scheduler.schedule(this::runScheduledFlush, 20, TimeUnit.MILLISECONDS);
          } catch (Throwable ignored) {
            flushScheduled.set(false);
          }
        }
      });
      scheduler.execute(this::sendReady);
      scheduler.schedule(this::sendReady, 2, TimeUnit.SECONDS);
      scheduler.scheduleAtFixedRate(this::sendReady, 60, 60, TimeUnit.SECONDS);
      scheduler.scheduleAtFixedRate(this::flush, flushMs, flushMs, TimeUnit.MILLISECONDS);
    } else {
      this.scheduler = null;
    }
  }

  private void runScheduledFlush() {
    flushScheduled.set(false);
    flush();
  }

  private void sendReady() {
    try {
      if (circuitOpen && System.nanoTime() - backoffUntilNanos < 0L) {
        return;
      }
      postBytes(readyPayload, false);
    } catch (Throwable ignored) {
      // Ne jamais faire planter le thread d'export
    }
  }

  private void flush() {
    try {
      if (circuitOpen) {
        CtbRuntime.discardCompleted();
        if (System.nanoTime() - backoffUntilNanos >= 0L) {
          // Sonde half-open légère : rouvre la collecte dès que CTB répond
          postBytes(readyPayload, false);
        }
        return;
      }

      List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
      if (drained.isEmpty()) {
        return;
      }

      String json = buildPayloadJson(drained);
      if (json == null) {
        return;
      }
      sendJsonPayload(json);
    } catch (Throwable ignored) {
      // Ne jamais faire planter le thread d'export ni l'application
    }
  }

  /** Point d'entrée synchrone pour les tests unitaires. */
  void flushNow() {
    flush();
  }

  void sendReadyNow() {
    sendReady();
  }

  boolean isCircuitOpen() {
    return circuitOpen;
  }

  void forceBackoffExpiredForTest() {
    backoffUntilNanos = System.nanoTime() - 1L;
  }

  private static final class SourceAcc {
    final String pathJson;
    final BitSet lines;
    final List<CtbClassMap.MethodMeta> functions = new ArrayList<>(4);

    SourceAcc(String pathJson, int initialLineCap) {
      this.pathJson = pathJson;
      this.lines = new BitSet(initialLineCap);
    }
  }

  String buildPayloadJson(List<CtbRuntime.TraceBuffer> drained) {
    // Regroupe par traceId si plusieurs requêtes ont complété sous la même trace
    // Itère uniquement sur touchedIndices (O(classes touchées) au lieu de O(classes chargées))
    Map<String, Map<Integer, boolean[]>> merged = new LinkedHashMap<>();
    for (int d = 0, dn = drained.size(); d < dn; d++) {
      CtbRuntime.TraceBuffer snap = drained.get(d);
      int count = snap.touchedCount;
      if (count <= 0) {
        continue;
      }
      Map<Integer, boolean[]> target = merged.computeIfAbsent(snap.traceId, k -> new LinkedHashMap<>());
      boolean[][] table = snap.probes;
      int[] indices = snap.touchedIndices;
      for (int i = 0; i < count; i++) {
        int idx = indices[i];
        if (idx < 0 || idx >= table.length) {
          continue;
        }
        boolean[] incoming = table[idx];
        if (incoming == null) {
          continue;
        }
        boolean[] existing = target.get(idx);
        if (existing == null) {
          target.put(idx, incoming);
        } else {
          int len = Math.min(existing.length, incoming.length);
          for (int p = 0; p < len; p++) {
            existing[p] |= incoming[p];
          }
        }
      }
    }

    if (merged.isEmpty()) {
      return null;
    }

    if (jsonBuf.capacity() > MAX_REUSABLE_BUF_CHARS) {
      jsonBuf.setLength(0);
      jsonBuf.trimToSize();
      jsonBuf.ensureCapacity(4096);
    } else {
      jsonBuf.setLength(0);
    }

    jsonBuf.append("{\"service\":").append(serviceJson).append(",\"entries\":[");
    int entryCount = 0;

    for (Map.Entry<String, Map<Integer, boolean[]>> entry : merged.entrySet()) {
      Map<String, SourceAcc> filesByPath = resolveTraceFiles(entry.getValue());
      if (filesByPath == null || filesByPath.isEmpty()) {
        continue;
      }
      int startPos = jsonBuf.length();
      if (entryCount > 0) {
        jsonBuf.append(',');
      }
      jsonBuf.append("{\"service\":").append(serviceJson).append(",\"traceId\":");
      CtbClassMap.appendJsonString(jsonBuf, entry.getKey());
      jsonBuf.append(",\"files\":[");

      int fileCount = 0;
      for (SourceAcc acc : filesByPath.values()) {
        if (acc.lines.isEmpty()) {
          continue;
        }
        if (fileCount++ > 0) {
          jsonBuf.append(',');
        }
        jsonBuf.append("{\"path\":").append(acc.pathJson).append(",\"side\":\"server\",\"lines\":[");
        int li = 0;
        for (int line = acc.lines.nextSetBit(1); line >= 0; line = acc.lines.nextSetBit(line + 1)) {
          if (li++ > 0) {
            jsonBuf.append(',');
          }
          jsonBuf.append(line);
        }
        jsonBuf.append(']');

        if (!acc.functions.isEmpty()) {
          jsonBuf.append(",\"functions\":[");
          for (int i = 0, fn = acc.functions.size(); i < fn; i++) {
            if (i > 0) {
              jsonBuf.append(',');
            }
            CtbClassMap.MethodMeta m = acc.functions.get(i);
            jsonBuf.append("{\"name\":").append(m.nameJson())
                .append(",\"start\":").append(m.firstLine())
                .append(",\"end\":").append(m.lastLine()).append('}');
          }
          jsonBuf.append(']');
        }
        jsonBuf.append('}');
      }

      if (fileCount > 0) {
        jsonBuf.append("]}");
        entryCount++;
      } else {
        jsonBuf.setLength(startPos);
      }
    }

    if (entryCount == 0) {
      return null;
    }
    jsonBuf.append("]}");
    return jsonBuf.toString();
  }

  private Map<String, SourceAcc> resolveTraceFiles(Map<Integer, boolean[]> probesByIdx) {
    Map<String, SourceAcc> bySource = null;

    for (Map.Entry<Integer, boolean[]> e : probesByIdx.entrySet()) {
      CtbRuntime.ClassDef def = CtbRuntime.getClassDef(e.getKey());
      if (def == null) {
        continue;
      }
      boolean[] probes = e.getValue();
      CtbClassMap map = def.getOrBuildClassMap();
      if (map.isEmpty()) {
        continue;
      }

      int len = Math.min(probes.length, map.probeLines.length);
      long seenMethodsMask = 0L;
      BitSet seenMethodsOverflow = null;
      SourceAcc acc = null;

      for (int p = 0; p < len; p++) {
        if (!probes[p]) {
          continue;
        }
        int[] lines = map.probeLines[p];
        if (lines.length > 0) {
          if (acc == null) {
            if (bySource == null) {
              bySource = new LinkedHashMap<>();
            }
            acc = bySource.get(map.sourcePath);
            if (acc == null) {
              int cap = Math.min(Math.max(map.maxLine + 1, 64), 4096);
              acc = new SourceAcc(map.sourcePathJson, cap);
              bySource.put(map.sourcePath, acc);
            }
          }
          for (int line : lines) {
            if (line > 0) {
              acc.lines.set(line);
            }
          }
        }

        int mIdx = map.probeMethodIdx[p];
        if (mIdx >= 0 && mIdx < map.methods.length) {
          if (mIdx < 64) {
            seenMethodsMask |= (1L << mIdx);
          } else {
            if (seenMethodsOverflow == null) {
              seenMethodsOverflow = new BitSet(map.methods.length);
            }
            seenMethodsOverflow.set(mIdx);
          }
        }
      }

      if (acc != null) {
        for (long bits = seenMethodsMask; bits != 0L; bits &= (bits - 1L)) {
          acc.functions.add(map.methods[Long.numberOfTrailingZeros(bits)]);
        }
        if (seenMethodsOverflow != null) {
          for (int m = seenMethodsOverflow.nextSetBit(64); m >= 0; m = seenMethodsOverflow.nextSetBit(m + 1)) {
            acc.functions.add(map.methods[m]);
          }
        }
      }
    }
    return bySource;
  }

  private void sendJsonPayload(String json) {
    byte[] raw = json.getBytes(StandardCharsets.UTF_8);
    if (gzipEnabled && raw.length >= GZIP_THRESHOLD_BYTES) {
      byte[] compressed = tryGzip(raw);
      if (compressed != null && compressed.length < raw.length) {
        postBytes(compressed, true);
        return;
      }
    }
    postBytes(raw, false);
  }

  private byte[] tryGzip(byte[] raw) {
    try {
      gzipBuf.reset();
      try (GZIPOutputStream gz = new GZIPOutputStream(gzipBuf)) {
        gz.write(raw);
      }
      byte[] out = gzipBuf.toByteArray();
      if (gzipBuf.size() > MAX_REUSABLE_BUF_CHARS) {
        gzipBuf = new ByteArrayOutputStream(2048);
      }
      return out;
    } catch (Throwable ignored) {
      return null;
    }
  }

  private void postBytes(byte[] payload, boolean gzip) {
    HttpURLConnection conn = null;
    try {
      conn = (HttpURLConnection) endpointUrl.openConnection();
      conn.setRequestMethod("POST");
      conn.setDoOutput(true);
      conn.setUseCaches(false);
      conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
      conn.setReadTimeout(READ_TIMEOUT_MS);
      conn.setRequestProperty("Content-Type", "application/json");
      if (gzip) {
        conn.setRequestProperty("Content-Encoding", "gzip");
      }
      conn.setFixedLengthStreamingMode(payload.length);

      try (OutputStream os = conn.getOutputStream()) {
        os.write(payload);
      }

      int status = conn.getResponseCode();
      // Draine et ferme le flux de réponse pour réutiliser la connexion HTTP/1.1 Keep-Alive
      drainQuietly(status >= 400 ? conn.getErrorStream() : conn.getInputStream());

      if (status >= 200 && status < 500) {
        onSuccess();
      } else {
        onFailure();
      }
    } catch (Throwable ignored) {
      if (conn != null) {
        try {
          drainQuietly(conn.getErrorStream());
        } catch (Throwable ignore2) {}
        try {
          conn.disconnect();
        } catch (Throwable ignore2) {}
      }
      onFailure();
    }
  }

  private void drainQuietly(InputStream in) {
    if (in == null) {
      return;
    }
    try (InputStream stream = in) {
      int total = 0;
      int n;
      while (total < 4096 && (n = stream.read(drainBuf)) != -1) {
        total += n;
      }
    } catch (Throwable ignored) {
      // Ignore les erreurs de fermeture de flux
    }
  }

  private void onSuccess() {
    circuitOpen = false;
    backoffDelayMs = INITIAL_BACKOFF_MS;
    backoffUntilNanos = 0L;
    CtbRuntime.setAcceptingTraces(true);
  }

  private void onFailure() {
    long delay = backoffDelayMs;
    circuitOpen = true;
    CtbRuntime.setAcceptingTraces(false);
    CtbRuntime.discardCompleted();
    backoffUntilNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(delay);
    backoffDelayMs = Math.min(MAX_BACKOFF_MS, delay << 1);
  }

  @Override
  public void close() {
    CtbRuntime.setFlushSignal(null);
    if (scheduler != null) {
      try {
        scheduler.shutdownNow();
      } catch (Throwable ignored) {}
    }
  }
}
