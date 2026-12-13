package ctb.coverage;

import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.InputStream;
import java.util.List;
import org.jacoco.core.analysis.Analyzer;
import org.jacoco.core.analysis.CoverageBuilder;
import org.jacoco.core.data.ExecutionData;
import org.jacoco.core.data.ExecutionDataStore;
import org.junit.jupiter.api.Test;

/**
 * Micro-benchmark Java 21 mesurant les coûts réels (ns/op) sur :
 * 1) {@code CtbRuntime.getProbes(classIdx)} hors trace ;
 * 2) {@code CtbRuntime.getProbes(classIdx)} sous trace active ;
 * 3) {@code CtbRuntime.parseTraceparentFast} ;
 * 4) {@code CtbMatcher.matches} (rejet classe Spring vs inclusion applicative) ;
 * 5) Résolution d'une trace via {@link CtbClassMap} pré-calculé vs {@link Analyzer} JaCoCo à chaque requête.
 */
public class CtbMicroBenchmarkTest {

  private static final String HEADER = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  private static volatile long blackhole;

  public static void main(String[] args) throws Exception {
    new CtbMicroBenchmarkTest().runJava21MicroBenchmarks();
  }

  @Test
  void runJava21MicroBenchmarks() throws Exception {
    CtbRuntime.resetForTest();
    byte[] rawSample;
    try (InputStream is = getClass().getClassLoader().getResourceAsStream("demo/sample/Java21SampleTarget.class")) {
      rawSample = is.readAllBytes();
    }
    CtbTransformer transformer = new CtbTransformer(CtbMatcher.compile("demo.sample.**", null));
    transformer.instrumentApplicationClass("demo/sample/Java21SampleTarget", rawSample);
    CtbRuntime.ClassDef def = CtbRuntime.getClassDef(0);

    final int hotIters = 2_000_000;
    final int warmupIters = 500_000;

    // 1) getProbes hors trace
    long sum = 0;
    for (int i = 0; i < warmupIters; i++) {
      sum += CtbRuntime.getProbes(0).length;
    }
    long t0 = System.nanoTime();
    for (int i = 0; i < hotIters; i++) {
      sum += CtbRuntime.getProbes(0).length;
    }
    double offTraceNs = (double) (System.nanoTime() - t0) / hotIters;

    // 2) getProbes sous trace active (tableau déjà initialisé)
    CtbRuntime.TraceBuffer activeBuf = CtbRuntime.enterTrace(HEADER);
    CtbRuntime.getProbes(0)[0] = true;
    for (int i = 0; i < warmupIters; i++) {
      sum += CtbRuntime.getProbes(0).length;
    }
    t0 = System.nanoTime();
    for (int i = 0; i < hotIters; i++) {
      sum += CtbRuntime.getProbes(0).length;
    }
    double onTraceNs = (double) (System.nanoTime() - t0) / hotIters;
    CtbRuntime.exitTrace(activeBuf);
    List<CtbRuntime.TraceBuffer> sampleBatch = CtbRuntime.drainCompleted();

    // 3) parseTraceparentFast
    final int parseIters = 500_000;
    for (int i = 0; i < 100_000; i++) {
      sum += CtbRuntime.parseTraceparentFast(HEADER).length();
    }
    t0 = System.nanoTime();
    for (int i = 0; i < parseIters; i++) {
      sum += CtbRuntime.parseTraceparentFast(HEADER).length();
    }
    double parseNs = (double) (System.nanoTime() - t0) / parseIters;

    // 4) CtbMatcher miss (Spring) vs hit (app)
    CtbMatcher matcher = CtbMatcher.compile("demo.budget.**;!demo.budget.model.*", "demo.budget.config.**");
    for (int i = 0; i < 200_000; i++) {
      if (matcher.matches("org/springframework/web/servlet/DispatcherServlet")) sum++;
      if (matcher.matches("demo/budget/service/BudgetService")) sum++;
    }
    t0 = System.nanoTime();
    for (int i = 0; i < parseIters; i++) {
      if (matcher.matches("org/springframework/web/servlet/DispatcherServlet")) sum++;
    }
    double matcherMissNs = (double) (System.nanoTime() - t0) / parseIters;

    t0 = System.nanoTime();
    for (int i = 0; i < parseIters; i++) {
      if (matcher.matches("demo/budget/service/BudgetService")) sum++;
    }
    double matcherHitNs = (double) (System.nanoTime() - t0) / parseIters;

    // 5) Résolution trace : CtbClassMap pré-calculé vs JaCoCo Analyzer brut à chaque requête
    CtbExporter exporter = new CtbExporter("http://127.0.0.1:1/v1/coverage", "bench-svc", 200L, true, false);
    // Warmup (déclenche aussi le pré-calcul unique de CtbClassMap)
    for (int i = 0; i < 2_000; i++) {
      sum += exporter.buildPayloadJson(sampleBatch).length();
    }
    final int resolveIters = 20_000;
    t0 = System.nanoTime();
    for (int i = 0; i < resolveIters; i++) {
      sum += exporter.buildPayloadJson(sampleBatch).length();
    }
    double precomputedUs = (double) (System.nanoTime() - t0) / resolveIters / 1_000.0;

    boolean[] probes = sampleBatch.get(0).probes[0];
    for (int i = 0; i < 200; i++) {
      ExecutionDataStore store = new ExecutionDataStore();
      store.put(new ExecutionData(def.classId, def.className, probes));
      CoverageBuilder cb = new CoverageBuilder();
      new Analyzer(store, cb).analyzeClass(rawSample, def.className);
      sum += cb.getSourceFiles().size();
    }
    final int rawIters = 1_000;
    t0 = System.nanoTime();
    for (int i = 0; i < rawIters; i++) {
      ExecutionDataStore store = new ExecutionDataStore();
      store.put(new ExecutionData(def.classId, def.className, probes));
      CoverageBuilder cb = new CoverageBuilder();
      new Analyzer(store, cb).analyzeClass(rawSample, def.className);
      sum += cb.getSourceFiles().size();
    }
    double rawJacocoUs = (double) (System.nanoTime() - t0) / rawIters / 1_000.0;
    blackhole = sum;

    System.out.printf(
        """
        === CTB Java 21 Coverage Agent Micro-Benchmark ===
          getProbes(classIdx) off-trace : %6.2f ns/op
          getProbes(classIdx) on-trace  : %6.2f ns/op
          parseTraceparentFast          : %6.2f ns/op
          CtbMatcher.matches (miss)     : %6.2f ns/op
          CtbMatcher.matches (hit)      : %6.2f ns/op
          Trace resolve (CtbClassMap)   : %6.2f us/trace
          Trace resolve (raw Analyzer)  : %6.2f us/trace  (speedup: %.1fx)
        """,
        offTraceNs, onTraceNs, parseNs, matcherMissNs, matcherHitNs,
        precomputedUs, rawJacocoUs, rawJacocoUs / Math.max(0.01, precomputedUs));

    assertTrue(offTraceNs < 200.0, "Off-trace getProbes unexpectedly slow: " + offTraceNs + " ns/op");
    assertTrue(onTraceNs < 200.0, "On-trace getProbes unexpectedly slow: " + onTraceNs + " ns/op");
    assertTrue(rawJacocoUs > precomputedUs, "Precomputed CtbClassMap must outperform raw JaCoCo Analyzer");
  }
}
