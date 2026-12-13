package ctb.coverage;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jacoco.core.analysis.Analyzer;
import org.jacoco.core.analysis.CoverageBuilder;
import org.jacoco.core.analysis.IClassCoverage;
import org.jacoco.core.analysis.ICounter;
import org.jacoco.core.analysis.IMethodCoverage;
import org.jacoco.core.data.ExecutionData;
import org.jacoco.core.data.ExecutionDataStore;
import org.jacoco.core.internal.flow.ClassProbesAdapter;
import org.jacoco.core.internal.flow.ClassProbesVisitor;
import org.jacoco.core.internal.flow.MethodProbesVisitor;
import org.jacoco.core.internal.instr.InstrSupport;
import org.objectweb.asm.ClassReader;

/**
 * Table immuable pré-calculée UNE SEULE FOIS par classe :
 * {@code probeIdx -> int[] lines} et {@code probeIdx -> MethodMeta}.
 *
 * Utilise le vrai {@link Analyzer} JaCoCo (incluant tous les filtres Java 21 : records,
 * switch expressions, try-with-resources, lambdas, synthétiques, finally) en mode
 * parallèle par méthode (une passe par offset de sonde au lieu d'une passe par sonde),
 * puis permet de libérer définitivement le {@code byte[]} bytecode de la RAM.
 */
public final class CtbClassMap {
  public record MethodMeta(String name, String nameJson, int firstLine, int lastLine) {}

  private static final int[] EMPTY_INT = new int[0];
  private static final MethodMeta[] EMPTY_METHODS = new MethodMeta[0];
  private static final char[] HEX = "0123456789abcdef".toCharArray();

  public static final CtbClassMap EMPTY =
      new CtbClassMap(null, null, new int[0][], EMPTY_INT, EMPTY_METHODS, 0);

  public final String sourcePath;
  public final String sourcePathJson;
  public final int[][] probeLines;
  public final int[] probeMethodIdx;
  public final MethodMeta[] methods;
  public final int maxLine;

  private CtbClassMap(
      String sourcePath,
      String sourcePathJson,
      int[][] probeLines,
      int[] probeMethodIdx,
      MethodMeta[] methods,
      int maxLine) {
    this.sourcePath = sourcePath;
    this.sourcePathJson = sourcePathJson;
    this.probeLines = probeLines;
    this.probeMethodIdx = probeMethodIdx;
    this.methods = methods;
    this.maxLine = maxLine;
  }

  public boolean isEmpty() {
    return sourcePath == null || probeLines.length == 0;
  }

  /**
   * Pré-calcule la table exacte {@code probeIdx -> lines / method} à partir du bytecode brut.
   * Ne lève jamais d'exception : retourne {@link #EMPTY} si la classe n'a pas de debug info
   * ou ne peut être analysée.
   */
  public static CtbClassMap build(long classId, String className, int probeCount, byte[] bytecode) {
    if (bytecode == null || probeCount <= 0) {
      return EMPTY;
    }
    try {
      MethodRangeMap rangeMap = collectMethodProbeRanges(bytecode);
      if (rangeMap.totalProbes == probeCount && !rangeMap.rangesByKey.isEmpty()) {
        return buildMethodParallel(classId, className, probeCount, bytecode, rangeMap);
      }
      return buildProbeByProbe(classId, className, probeCount, bytecode);
    } catch (Throwable ignored) {
      return EMPTY;
    }
  }

  private static final class MethodProbeRange {
    final int start;
    final int count;

    MethodProbeRange(int start, int count) {
      this.start = start;
      this.count = count;
    }
  }

  private static final class MethodRangeMap {
    final Map<String, MethodProbeRange> rangesByKey;
    final int maxMethodProbes;
    final int totalProbes;

    MethodRangeMap(Map<String, MethodProbeRange> rangesByKey, int maxMethodProbes, int totalProbes) {
      this.rangesByKey = rangesByKey;
      this.maxMethodProbes = maxMethodProbes;
      this.totalProbes = totalProbes;
    }
  }

  private static MethodRangeMap collectMethodProbeRanges(byte[] bytecode) {
    final int[] counter = {0};
    final int[] maxPerMethod = {0};
    final Map<String, MethodProbeRange> ranges = new LinkedHashMap<>();

    ClassProbesVisitor visitor = new ClassProbesVisitor() {
      @Override
      public MethodProbesVisitor visitMethod(
          int access, String name, String desc, String signature, String[] exceptions) {
        final int start = counter[0];
        final String key = name + desc;
        return new MethodProbesVisitor() {
          @Override
          public void visitEnd() {
            int end = counter[0];
            int count = end - start;
            if (count > 0) {
              ranges.put(key, new MethodProbeRange(start, count));
              if (count > maxPerMethod[0]) {
                maxPerMethod[0] = count;
              }
            }
          }
        };
      }

      @Override
      public void visitTotalProbeCount(int count) {
        // suivi via nextId()
      }
    };

    ClassReader cr = InstrSupport.classReaderFor(bytecode);
    ClassProbesAdapter adapter = new ClassProbesAdapter(visitor, false) {
      @Override
      public int nextId() {
        int id = super.nextId();
        counter[0] = id + 1;
        return id;
      }
    };
    cr.accept(adapter, 0);
    return new MethodRangeMap(ranges, maxPerMethod[0], counter[0]);
  }

  /**
   * Chaque méthode ayant une plage de sondes disjointe et un {@link IMethodCoverage} indépendant
   * dans JaCoCo, on active la {@code offset}-ième sonde de toutes les méthodes simultanément.
   * Nombre de passes {@link Analyzer} = {@code max(probes par méthode)} (souvent 3..15 au lieu de N).
   */
  private static CtbClassMap buildMethodParallel(
      long classId, String className, int probeCount, byte[] bytecode, MethodRangeMap rangeMap)
      throws Exception {
    int[][] probeLines = new int[probeCount][];
    Arrays.fill(probeLines, EMPTY_INT);
    int[] probeMethodIdx = new int[probeCount];
    Arrays.fill(probeMethodIdx, -1);

    String sourcePath = null;
    List<MethodMeta> methodsList = new ArrayList<>();
    Map<String, Integer> methodIdxByKey = new LinkedHashMap<>();
    int maxLine = 0;

    boolean[] probes = new boolean[probeCount];
    int[] lineScratch = new int[64];

    for (int offset = 0; offset < rangeMap.maxMethodProbes; offset++) {
      Arrays.fill(probes, false);
      boolean anySet = false;
      for (MethodProbeRange r : rangeMap.rangesByKey.values()) {
        if (offset < r.count) {
          probes[r.start + offset] = true;
          anySet = true;
        }
      }
      if (!anySet) {
        continue;
      }

      IClassCoverage cc = runSingleAnalysis(classId, className, probes, bytecode);
      if (cc == null) {
        return EMPTY;
      }

      if (offset == 0) {
        sourcePath = resolveSourcePath(cc);
        if (sourcePath == null) {
          return EMPTY;
        }
        String simpleName = simpleClassName(cc.getName());
        for (IMethodCoverage mc : cc.getMethods()) {
          int first = mc.getFirstLine();
          int last = mc.getLastLine();
          if (first > 0 && last >= first) {
            String key = mc.getName() + mc.getDesc();
            if (!methodIdxByKey.containsKey(key)) {
              String displayName = "<init>".equals(mc.getName()) ? simpleName : mc.getName();
              int mIdx = methodsList.size();
              methodsList.add(new MethodMeta(displayName, quoteJson(displayName), first, last));
              methodIdxByKey.put(key, mIdx);
            }
          }
        }
      }

      for (IMethodCoverage mc : cc.getMethods()) {
        String key = mc.getName() + mc.getDesc();
        MethodProbeRange r = rangeMap.rangesByKey.get(key);
        if (r == null || offset >= r.count) {
          continue;
        }
        int probeId = r.start + offset;
        int first = mc.getFirstLine();
        int last = mc.getLastLine();
        if (first <= 0 || last < first) {
          continue;
        }
        int n = 0;
        for (int line = first; line <= last; line++) {
          int status = mc.getLine(line).getStatus();
          if (status == ICounter.FULLY_COVERED || status == ICounter.PARTLY_COVERED) {
            if (n == lineScratch.length) {
              lineScratch = Arrays.copyOf(lineScratch, lineScratch.length << 1);
            }
            lineScratch[n++] = line;
            if (line > maxLine) {
              maxLine = line;
            }
          }
        }
        if (n > 0) {
          probeLines[probeId] = Arrays.copyOf(lineScratch, n);
        }
        if (mc.getLineCounter().getCoveredCount() > 0) {
          Integer mIdx = methodIdxByKey.get(key);
          if (mIdx != null) {
            probeMethodIdx[probeId] = mIdx;
          }
        }
      }
    }

    if (sourcePath == null) {
      return EMPTY;
    }
    return new CtbClassMap(
        sourcePath,
        quoteJson(sourcePath),
        probeLines,
        probeMethodIdx,
        methodsList.toArray(MethodMeta[]::new),
        maxLine);
  }

  /** Repli universel 1 sonde à la fois si une classe présente une structure de sondes atypique. */
  private static CtbClassMap buildProbeByProbe(
      long classId, String className, int probeCount, byte[] bytecode) throws Exception {
    int[][] probeLines = new int[probeCount][];
    Arrays.fill(probeLines, EMPTY_INT);
    int[] probeMethodIdx = new int[probeCount];
    Arrays.fill(probeMethodIdx, -1);

    String sourcePath = null;
    List<MethodMeta> methodsList = new ArrayList<>();
    Map<String, Integer> methodIdxByKey = new LinkedHashMap<>();
    int maxLine = 0;

    boolean[] probes = new boolean[probeCount];
    int[] lineScratch = new int[64];

    for (int p = 0; p < probeCount; p++) {
      if (p > 0) {
        probes[p - 1] = false;
      }
      probes[p] = true;

      IClassCoverage cc = runSingleAnalysis(classId, className, probes, bytecode);
      if (cc == null) {
        return EMPTY;
      }

      if (p == 0) {
        sourcePath = resolveSourcePath(cc);
        if (sourcePath == null) {
          return EMPTY;
        }
        String simpleName = simpleClassName(cc.getName());
        for (IMethodCoverage mc : cc.getMethods()) {
          int first = mc.getFirstLine();
          int last = mc.getLastLine();
          if (first > 0 && last >= first) {
            String key = mc.getName() + mc.getDesc();
            if (!methodIdxByKey.containsKey(key)) {
              String displayName = "<init>".equals(mc.getName()) ? simpleName : mc.getName();
              int mIdx = methodsList.size();
              methodsList.add(new MethodMeta(displayName, quoteJson(displayName), first, last));
              methodIdxByKey.put(key, mIdx);
            }
          }
        }
      }

      int first = cc.getFirstLine();
      int last = cc.getLastLine();
      if (first > 0 && last >= first) {
        int n = 0;
        for (int line = first; line <= last; line++) {
          int status = cc.getLine(line).getStatus();
          if (status == ICounter.FULLY_COVERED || status == ICounter.PARTLY_COVERED) {
            if (n == lineScratch.length) {
              lineScratch = Arrays.copyOf(lineScratch, lineScratch.length << 1);
            }
            lineScratch[n++] = line;
            if (line > maxLine) {
              maxLine = line;
            }
          }
        }
        if (n > 0) {
          probeLines[p] = Arrays.copyOf(lineScratch, n);
        }
      }

      for (IMethodCoverage mc : cc.getMethods()) {
        if (mc.getLineCounter().getCoveredCount() > 0) {
          Integer mIdx = methodIdxByKey.get(mc.getName() + mc.getDesc());
          if (mIdx != null) {
            probeMethodIdx[p] = mIdx;
            break;
          }
        }
      }
    }

    if (sourcePath == null) {
      return EMPTY;
    }
    return new CtbClassMap(
        sourcePath,
        quoteJson(sourcePath),
        probeLines,
        probeMethodIdx,
        methodsList.toArray(MethodMeta[]::new),
        maxLine);
  }

  private static IClassCoverage runSingleAnalysis(
      long classId, String className, boolean[] probes, byte[] bytecode) throws Exception {
    ExecutionDataStore store = new ExecutionDataStore();
    store.put(new ExecutionData(classId, className, probes));
    CoverageBuilder builder = new CoverageBuilder();
    Analyzer analyzer = new Analyzer(store, builder);
    analyzer.analyzeClass(bytecode, className);
    for (IClassCoverage cc : builder.getClasses()) {
      return cc;
    }
    return null;
  }

  private static String resolveSourcePath(IClassCoverage cc) {
    String src = cc.getSourceFileName();
    if (src == null || src.isEmpty()) {
      return null;
    }
    String pkg = cc.getPackageName();
    return (pkg != null && !pkg.isEmpty()) ? (pkg + "/" + src) : src;
  }

  static String simpleClassName(String internalName) {
    int slash = internalName.lastIndexOf('/');
    String name = slash >= 0 ? internalName.substring(slash + 1) : internalName;
    int dollar = name.indexOf('$');
    return dollar > 0 ? name.substring(0, dollar) : name;
  }

  static String quoteJson(String s) {
    StringBuilder sb = new StringBuilder(s.length() + 2);
    appendJsonString(sb, s);
    return sb.toString();
  }

  static void appendJsonString(StringBuilder sb, String s) {
    sb.append('"');
    for (int i = 0, len = s.length(); i < len; i++) {
      char c = s.charAt(i);
      if (c == '"' || c == '\\') {
        sb.append('\\').append(c);
      } else if (c >= 0x20) {
        sb.append(c);
      } else if (c == '\n') {
        sb.append("\\n");
      } else if (c == '\r') {
        sb.append("\\r");
      } else if (c == '\t') {
        sb.append("\\t");
      } else {
        sb.append("\\u00")
            .append(HEX[(c >>> 4) & 0xF])
            .append(HEX[c & 0xF]);
      }
    }
    sb.append('"');
  }
}
