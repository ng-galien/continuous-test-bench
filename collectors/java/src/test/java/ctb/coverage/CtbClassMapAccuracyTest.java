package ctb.coverage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.InputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.util.BitSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import org.jacoco.core.analysis.Analyzer;
import org.jacoco.core.analysis.CoverageBuilder;
import org.jacoco.core.analysis.IClassCoverage;
import org.jacoco.core.analysis.ICounter;
import org.jacoco.core.analysis.IMethodCoverage;
import org.jacoco.core.analysis.ISourceFileCoverage;
import org.jacoco.core.data.ExecutionData;
import org.jacoco.core.data.ExecutionDataStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Vérifie que {@link CtbClassMap} produit un mapping 100 % identique ligne-par-ligne et
 * fonction-par-fonction par rapport à {@link Analyzer} JaCoCo sur une vraie classe Java 21
 * (records, switch pattern matching, boucles, branches, try-catch-finally, try-with-resources,
 * lambdas, surcharges, classes internes), ET que le {@code byte[]} brut est libéré dès la première résolution.
 */
class CtbClassMapAccuracyTest {

  private static final String[] SAMPLE_CLASSES = {
      "demo/sample/Java21SampleTarget",
      "demo/sample/Java21SampleTarget$Order",
      "demo/sample/Java21SampleTarget$Resource",
      "demo/sample/Java21SampleTarget$Helper"
  };

  @BeforeEach
  void reset() {
    CtbRuntime.resetForTest();
  }

  @Test
  void precomputedClassMapMatchesJacocoAnalyzerExactlyAcrossExecutionPathsAndReleasesBytecode() throws Exception {
    CtbTransformer transformer = new CtbTransformer(CtbMatcher.compile("demo.sample.**", null));
    Map<String, byte[]> rawBytecodes = new LinkedHashMap<>();
    InstrumentedClassLoader cl = new InstrumentedClassLoader(getClass().getClassLoader(), transformer, rawBytecodes);

    Class<?> targetCls = cl.loadClass("demo.sample.Java21SampleTarget");
    Class<?> orderCls = cl.loadClass("demo.sample.Java21SampleTarget$Order");
    Constructor<?> orderCtor = orderCls.getConstructor(String.class, int.class);

    Object target = targetCls.getDeclaredConstructor().newInstance();
    Method classify = targetCls.getMethod("classify", Object.class);
    Method sumPositive = targetCls.getMethod("sumPositive", List.class);
    Method computeTry = targetCls.getMethod("computeWithTryCatchFinally", int.class, boolean.class);
    Method overloaded1 = targetCls.getMethod("overloaded", int.class);
    Method overloaded2 = targetCls.getMethod("overloaded", int.class, int.class);

    // Exécute 4 chemins métier distincts sous des traceId séparés
    record Scenario(String traceId, ThrowingRunnable action) {}
    List<Scenario> scenarios = List.of(
        new Scenario("11111111111111111111111111111111", () -> {
          Object largeOrder = orderCtor.newInstance("ORD-1", 250);
          classify.invoke(target, largeOrder);
          classify.invoke(target, (Object) null);
          overloaded1.invoke(target, 10);
        }),
        new Scenario("22222222222222222222222222222222", () -> {
          Object smallOrder = orderCtor.newInstance("ORD-2", -5);
          classify.invoke(target, smallOrder);
          classify.invoke(target, "hello-world");
          computeTry.invoke(target, 3, true);
        }),
        new Scenario("33333333333333333333333333333333", () -> {
          classify.invoke(target, 42);
          classify.invoke(target, -7);
          computeTry.invoke(target, 0, false); // branche ArithmeticException
        }),
        new Scenario("44444444444444444444444444444444", () -> {
          sumPositive.invoke(target, List.of(-2, 0, 5, 8));
          overloaded2.invoke(target, 2, 4);
        })
    );

    // Avant toute résolution : le bytecode brut est présent en attente de pré-calcul paresseux
    int checkedDefs = 0;
    for (int i = 0; i < 16; i++) {
      CtbRuntime.ClassDef def = CtbRuntime.getClassDef(i);
      if (def != null) {
        assertTrue(def.hasBytecode(), "Bytecode should exist before first CtbClassMap build for " + def.className);
        checkedDefs++;
      }
    }
    assertTrue(checkedDefs >= 1);

    for (Scenario sc : scenarios) {
      CtbRuntime.TraceBuffer buf = CtbRuntime.enterTrace("00-" + sc.traceId() + "-00f067aa0ba902b7-01");
      assertNotNull(buf);
      try {
        sc.action().run();
      } finally {
        CtbRuntime.exitTrace(buf);
      }
    }

    List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
    assertEquals(scenarios.size(), drained.size());

    // Compare chaque trace contre JaCoCo Analyzer de référence sur le bytecode brut
    for (CtbRuntime.TraceBuffer snap : drained) {
      // 1) Référence directe JaCoCo Analyzer sur les bytecodes bruts
      ReferenceResult expected = analyzeWithJacocoReference(snap, rawBytecodes);

      // 2) Résolution via CtbClassMap pré-calculé (déclenche build + libération bytecode)
      ReferenceResult actual = resolveWithClassMap(snap);

      assertEquals(expected.linesByFile, actual.linesByFile,
          "Line coverage mismatch for trace " + snap.traceId);
      assertEquals(expected.functionsByFile, actual.functionsByFile,
          "Function coverage mismatch for trace " + snap.traceId);
    }

    // Après résolution : le bytecode brut de toutes les classes touchées a été libéré de la RAM !
    for (CtbRuntime.TraceBuffer snap : drained) {
      for (int i = 0; i < snap.touchedCount; i++) {
        CtbRuntime.ClassDef def = CtbRuntime.getClassDef(snap.touchedIndices[i]);
        assertNotNull(def);
        assertFalse(def.hasBytecode(), "Bytecode must be released after CtbClassMap build for " + def.className);
      }
    }
  }

  @Test
  void everySingleProbeMatchesJacocoAnalyzerIndividually() throws Exception {
    for (String internalName : SAMPLE_CLASSES) {
      byte[] raw = readClassBytes(internalName);
      CtbTransformer transformer = new CtbTransformer(CtbMatcher.compile("demo.sample.**", null));
      byte[] instrumented = transformer.instrumentApplicationClass(internalName, raw);
      assertNotNull(instrumented);

      // Récupère la dernière ClassDef enregistrée
      CtbRuntime.ClassDef def = null;
      for (int i = 0; i < 64; i++) {
        CtbRuntime.ClassDef candidate = CtbRuntime.getClassDef(i);
        if (candidate != null && internalName.equals(candidate.className)) {
          def = candidate;
        }
      }
      assertNotNull(def);
      CtbClassMap map = def.getOrBuildClassMap();
      assertFalse(def.hasBytecode());

      for (int p = 0; p < def.probeCount; p++) {
        boolean[] single = new boolean[def.probeCount];
        single[p] = true;

        ExecutionDataStore store = new ExecutionDataStore();
        store.put(new ExecutionData(def.classId, def.className, single));
        CoverageBuilder builder = new CoverageBuilder();
        new Analyzer(store, builder).analyzeClass(raw, def.className);

        Set<Integer> expectedLines = new TreeSet<>();
        for (ISourceFileCoverage sf : builder.getSourceFiles()) {
          int first = sf.getFirstLine();
          int last = sf.getLastLine();
          if (first <= 0 || last < first) continue;
          for (int line = first; line <= last; line++) {
            int status = sf.getLine(line).getStatus();
            if (status == ICounter.FULLY_COVERED || status == ICounter.PARTLY_COVERED) {
              expectedLines.add(line);
            }
          }
        }

        Set<Integer> actualLines = new TreeSet<>();
        if (!map.isEmpty()) {
          for (int line : map.probeLines[p]) {
            actualLines.add(line);
          }
        }
        assertEquals(expectedLines, actualLines,
            "Single-probe mismatch for " + internalName + " probe=" + p);
      }
    }
  }

  private record ReferenceResult(
      Map<String, Set<Integer>> linesByFile,
      Map<String, Set<String>> functionsByFile) {}

  private static ReferenceResult analyzeWithJacocoReference(
      CtbRuntime.TraceBuffer snap, Map<String, byte[]> rawBytecodes) throws Exception {
    ExecutionDataStore store = new ExecutionDataStore();
    Map<String, byte[]> touchedBytecodes = new LinkedHashMap<>();

    for (int i = 0; i < snap.touchedCount; i++) {
      int idx = snap.touchedIndices[i];
      CtbRuntime.ClassDef def = CtbRuntime.getClassDef(idx);
      boolean[] probes = snap.probes[idx];
      if (def == null || probes == null) continue;
      boolean anyHit = false;
      for (boolean b : probes) {
        if (b) {
          anyHit = true;
          break;
        }
      }
      if (!anyHit) continue;
      byte[] raw = rawBytecodes.get(def.className);
      assertNotNull(raw);
      store.put(new ExecutionData(def.classId, def.className, probes));
      touchedBytecodes.put(def.className, raw);
    }

    CoverageBuilder builder = new CoverageBuilder();
    Analyzer analyzer = new Analyzer(store, builder);
    for (Map.Entry<String, byte[]> e : touchedBytecodes.entrySet()) {
      analyzer.analyzeClass(e.getValue(), e.getKey());
    }

    Map<String, Set<Integer>> linesByFile = new LinkedHashMap<>();
    for (ISourceFileCoverage sf : builder.getSourceFiles()) {
      int first = sf.getFirstLine();
      int last = sf.getLastLine();
      if (first <= 0 || last < first) continue;
      Set<Integer> lines = new TreeSet<>();
      for (int line = first; line <= last; line++) {
        int status = sf.getLine(line).getStatus();
        if (status == ICounter.FULLY_COVERED || status == ICounter.PARTLY_COVERED) {
          lines.add(line);
        }
      }
      if (!lines.isEmpty()) {
        String pkg = sf.getPackageName();
        String path = (pkg != null && !pkg.isEmpty()) ? (pkg + "/" + sf.getName()) : sf.getName();
        linesByFile.put(path, lines);
      }
    }

    Map<String, Set<String>> functionsByFile = new LinkedHashMap<>();
    for (IClassCoverage cc : builder.getClasses()) {
      String src = cc.getSourceFileName();
      if (src == null || src.isEmpty()) continue;
      String pkg = cc.getPackageName();
      String path = (pkg != null && !pkg.isEmpty()) ? (pkg + "/" + src) : src;
      for (IMethodCoverage mc : cc.getMethods()) {
        if (mc.getLineCounter().getCoveredCount() <= 0) continue;
        int first = mc.getFirstLine();
        int last = mc.getLastLine();
        if (first <= 0 || last < first) continue;
        String name = "<init>".equals(mc.getName()) ? CtbClassMap.simpleClassName(cc.getName()) : mc.getName();
        functionsByFile.computeIfAbsent(path, k -> new TreeSet<>()).add(name + ":" + first + "-" + last);
      }
    }

    return new ReferenceResult(linesByFile, functionsByFile);
  }

  private static ReferenceResult resolveWithClassMap(CtbRuntime.TraceBuffer snap) {
    Map<String, Set<Integer>> linesByFile = new LinkedHashMap<>();
    Map<String, Set<String>> functionsByFile = new LinkedHashMap<>();

    for (int i = 0; i < snap.touchedCount; i++) {
      int idx = snap.touchedIndices[i];
      CtbRuntime.ClassDef def = CtbRuntime.getClassDef(idx);
      boolean[] probes = snap.probes[idx];
      if (def == null || probes == null) continue;
      CtbClassMap map = def.getOrBuildClassMap();
      if (map.isEmpty()) continue;

      BitSet hitLines = new BitSet();
      BitSet hitMethods = new BitSet();
      for (int p = 0, len = Math.min(probes.length, map.probeLines.length); p < len; p++) {
        if (!probes[p]) continue;
        for (int line : map.probeLines[p]) {
          hitLines.set(line);
        }
        int mIdx = map.probeMethodIdx[p];
        if (mIdx >= 0) {
          hitMethods.set(mIdx);
        }
      }
      if (!hitLines.isEmpty()) {
        Set<Integer> targetLines = linesByFile.computeIfAbsent(map.sourcePath, k -> new TreeSet<>());
        for (int l = hitLines.nextSetBit(1); l >= 0; l = hitLines.nextSetBit(l + 1)) {
          targetLines.add(l);
        }
        Set<String> targetFns = functionsByFile.computeIfAbsent(map.sourcePath, k -> new TreeSet<>());
        for (int m = hitMethods.nextSetBit(0); m >= 0; m = hitMethods.nextSetBit(m + 1)) {
          CtbClassMap.MethodMeta meta = map.methods[m];
          targetFns.add(meta.name() + ":" + meta.firstLine() + "-" + meta.lastLine());
        }
      }
    }
    return new ReferenceResult(linesByFile, functionsByFile);
  }

  private static byte[] readClassBytes(String internalName) throws Exception {
    try (InputStream is = CtbClassMapAccuracyTest.class.getClassLoader().getResourceAsStream(internalName + ".class")) {
      assertNotNull(is, "Missing class resource: " + internalName);
      return is.readAllBytes();
    }
  }

  @FunctionalInterface
  private interface ThrowingRunnable {
    void run() throws Exception;
  }

  private static final class InstrumentedClassLoader extends ClassLoader {
    private final CtbTransformer transformer;
    private final Map<String, byte[]> rawBytecodes;

    InstrumentedClassLoader(ClassLoader parent, CtbTransformer transformer, Map<String, byte[]> rawBytecodes) {
      super(parent);
      this.transformer = transformer;
      this.rawBytecodes = rawBytecodes;
    }

    @Override
    protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
      if (!name.startsWith("demo.sample.")) {
        return super.loadClass(name, resolve);
      }
      synchronized (getClassLoadingLock(name)) {
        Class<?> existing = findLoadedClass(name);
        if (existing != null) {
          return existing;
        }
        String internal = name.replace('.', '/');
        try (InputStream is = getParent().getResourceAsStream(internal + ".class")) {
          if (is == null) {
            throw new ClassNotFoundException(name);
          }
          byte[] raw = is.readAllBytes();
          rawBytecodes.put(internal, raw);
          byte[] transformed = transformer.transform(this, internal, null, null, raw);
          byte[] toDefine = (transformed != null) ? transformed : raw;
          Class<?> c = defineClass(name, toDefine, 0, toDefine.length);
          if (resolve) {
            resolveClass(c);
          }
          return c;
        } catch (Exception e) {
          throw new ClassNotFoundException(name, e);
        }
      }
    }
  }
}
