package ctb.coverage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.GZIPInputStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Teste l'export JSON/gzip via {@code HttpURLConnection} ({@code java.base}),
 * la conformité du payload {@code POST /v1/coverage} et la résilience absolue
 * (coupe-circuit + backoff + reprise automatique quand CTB est 503 ou injoignable).
 */
class CtbExporterResilienceTest {

  private HttpServer server;

  @BeforeEach
  void reset() {
    CtbRuntime.resetForTest();
  }

  @AfterEach
  void stopServer() {
    if (server != null) {
      server.stop(0);
      server = null;
    }
  }

  @Test
  void exportsReadyAndCoverageJsonWithOptionalGzipAndRecoversFrom503() throws Exception {
    AtomicInteger statusCode = new AtomicInteger(200);
    record Received(String encoding, String body) {}
    List<Received> received = new CopyOnWriteArrayList<>();

    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/coverage", exchange -> {
      String enc = exchange.getRequestHeaders().getFirst("Content-Encoding");
      byte[] raw = exchange.getRequestBody().readAllBytes();
      byte[] decoded = raw;
      if (enc != null && enc.toLowerCase().contains("gzip")) {
        try (GZIPInputStream gz = new GZIPInputStream(new ByteArrayInputStream(raw))) {
          decoded = gz.readAllBytes();
        }
      }
      received.add(new Received(enc, new String(decoded, StandardCharsets.UTF_8)));
      int code = statusCode.get();
      byte[] resp = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
      exchange.sendResponseHeaders(code, resp.length);
      exchange.getResponseBody().write(resp);
      exchange.close();
    });
    server.start();

    String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/v1/coverage";

    // Instrumente une vraie classe Java 21 pour produire de vraies lignes/fonctions
    byte[] rawSample;
    try (InputStream is = getClass().getClassLoader().getResourceAsStream("demo/sample/Java21SampleTarget.class")) {
      assertNotNull(is);
      rawSample = is.readAllBytes();
    }
    CtbTransformer transformer = new CtbTransformer(CtbMatcher.compile("demo.sample.**", null));
    assertNotNull(transformer.instrumentApplicationClass("demo/sample/Java21SampleTarget", rawSample));

    try (CtbExporter exporter = new CtbExporter(url, "budget-api", 200L, true, false)) {
      // 1) Ready heartbeat (< 1 Ko -> non gzippé)
      exporter.sendReadyNow();
      assertEquals(1, received.size());
      assertEquals("{\"service\":\"budget-api\",\"ready\":true}", received.get(0).body());
      assertFalse("gzip".equalsIgnoreCase(received.get(0).encoding()));

      // 2) Petit lot de couverture (< 1 Ko -> JSON brut exact)
      CtbRuntime.TraceBuffer smallTrace = CtbRuntime.enterTrace("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-00f067aa0ba902b7-01");
      assertNotNull(smallTrace);
      boolean[] p = CtbRuntime.getProbes(0);
      p[0] = true;
      if (p.length > 1) {
        p[p.length - 1] = true;
      }
      CtbRuntime.exitTrace(smallTrace);

      exporter.flushNow();
      assertEquals(2, received.size());
      String smallJson = received.get(1).body();
      assertTrue(smallJson.contains("\"service\":\"budget-api\""));
      assertTrue(smallJson.contains("\"traceId\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\""));
      assertTrue(smallJson.contains("\"path\":\"demo/sample/Java21SampleTarget.java\""));
      assertTrue(smallJson.contains("\"side\":\"server\""));
      assertTrue(smallJson.contains("\"lines\":["));
      assertTrue(smallJson.contains("\"functions\":["));

      // 3) Gros lot (> 1 Ko -> compressé en gzip avec Content-Encoding: gzip)
      for (int i = 0; i < 20; i++) {
        String tid = String.format("%032x", i + 1000);
        CtbRuntime.TraceBuffer b = CtbRuntime.enterTrace("00-" + tid + "-00f067aa0ba902b7-01");
        assertNotNull(b);
        boolean[] probes = CtbRuntime.getProbes(0);
        for (int k = 0; k < probes.length; k++) probes[k] = true;
        CtbRuntime.exitTrace(b);
      }
      exporter.flushNow();
      assertEquals(3, received.size());
      assertEquals("gzip", received.get(2).encoding(), "Payloads >= 1KB must be gzip-compressed");
      assertTrue(received.get(2).body().contains("\"entries\":["));

      // 4) CTB renvoie 503 -> coupe-circuit OUVERT, plus aucune allocation ni file
      statusCode.set(503);
      CtbRuntime.TraceBuffer failing = CtbRuntime.enterTrace("00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-00f067aa0ba902b7-01");
      assertNotNull(failing);
      CtbRuntime.getProbes(0)[0] = true;
      CtbRuntime.exitTrace(failing);
      exporter.flushNow();

      assertTrue(exporter.isCircuitOpen(), "Circuit breaker must open on HTTP 503");
      assertFalse(CtbRuntime.isAcceptingTraces(), "Runtime must stop accepting traces while circuit is open");
      assertEquals(0, CtbRuntime.getQueuedCount());

      // 5) CTB revient en 200 -> expiration du backoff -> sonde half-open -> reprise automatique !
      statusCode.set(200);
      exporter.forceBackoffExpiredForTest();
      exporter.flushNow();

      assertFalse(exporter.isCircuitOpen(), "Circuit breaker must close after successful half-open probe");
      assertTrue(CtbRuntime.isAcceptingTraces(), "Runtime must resume accepting traces after recovery");
    }
  }

  @Test
  void unreachableEndpointOpensCircuitGracefullyWithoutThrowingOrLeaking() throws Exception {
    int closedPort;
    try (ServerSocket ss = new ServerSocket(0)) {
      closedPort = ss.getLocalPort();
    }
    String unreachableUrl = "http://127.0.0.1:" + closedPort + "/v1/coverage";

    try (CtbExporter exporter = new CtbExporter(unreachableUrl, "resilient-api", 200L, true, false)) {
      exporter.sendReadyNow();
      assertTrue(exporter.isCircuitOpen());
      assertFalse(CtbRuntime.isAcceptingTraces());
      assertEquals(0, CtbRuntime.getQueuedCount());

      // Aucune exception ni accumulation lors d'appels ultérieurs
      for (int i = 0; i < 100; i++) {
        assertEquals(null, CtbRuntime.enterTrace("00-cccccccccccccccccccccccccccccccc-00f067aa0ba902b7-01"));
      }
      exporter.flushNow();
      assertEquals(0, CtbRuntime.getQueuedCount());
    }
  }
}
