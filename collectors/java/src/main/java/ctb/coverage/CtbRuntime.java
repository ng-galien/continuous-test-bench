package ctb.coverage;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Runtime chargé sur le BootstrapClassLoader (strictement {@code java.base}, zéro réflexion).
 *
 * Chemin chaud sans verrou, sans boxing, sans table de hachage :
 * - Hors trace active : 1 lecture {@link ThreadLocal} -> constante {@code static final NOOP_PROBES}
 *   (zéro allocation, zéro barrière mémoire {@code LDAR} sur ARM64).
 * - Sous trace active : 1 lecture {@link ThreadLocal} + 1 indexation tableau plat {@code boolean[classIdx][probeIdx]}
 *   avec chemin froid d'allocation déporté dans {@link #initProbes} pour l'inlining C2.
 * - Compatible Virtual Threads Java 21 (aucun {@code InheritableThreadLocal}, nettoyage garanti en {@code finally}
 *   via {@code set(null)} sans churn de {@code ThreadLocalMap.Entry}).
 */
public final class CtbRuntime {
  /** Taille du tableau NOOP constant (C2 l'inline en pointeur immédiat, sans lecture volatile). */
  public static final int MAX_FAST_PROBES = 16_384;

  public static final class ClassDef {
    public final int classIdx;
    public final long classId;
    public final String className;
    public final int probeCount;
    private volatile byte[] bytecode;
    private volatile CtbClassMap classMap;

    public ClassDef(int classIdx, long classId, String className, int probeCount, byte[] bytecode) {
      this.classIdx = classIdx;
      this.classId = classId;
      this.className = className;
      this.probeCount = probeCount;
      this.bytecode = bytecode;
    }

    public CtbClassMap getOrBuildClassMap() {
      CtbClassMap existing = classMap;
      if (existing != null) {
        return existing;
      }
      synchronized (this) {
        existing = classMap;
        if (existing != null) {
          return existing;
        }
        byte[] raw = bytecode;
        CtbClassMap built = CtbClassMap.build(classId, className, probeCount, raw);
        classMap = built;
        // Libère immédiatement le bytecode brut de la RAM
        bytecode = null;
        return built;
      }
    }

    public boolean hasBytecode() {
      return bytecode != null;
    }
  }

  public static final class TraceBuffer {
    public final String traceId;
    public boolean[][] probes;
    public int[] touchedIndices;
    public int touchedCount;

    TraceBuffer(String traceId, int capacity) {
      this.traceId = traceId;
      this.probes = new boolean[capacity][];
      this.touchedIndices = new int[16];
    }

    boolean[][] grow(int neededIdx) {
      int next = Math.max(probes.length << 1, neededIdx + 16);
      boolean[][] grown = Arrays.copyOf(probes, next);
      probes = grown;
      return grown;
    }

    void recordTouched(int classIdx) {
      int count = touchedCount;
      if (count >= touchedIndices.length) {
        touchedIndices = Arrays.copyOf(touchedIndices, touchedIndices.length << 1);
      }
      touchedIndices[count] = classIdx;
      touchedCount = count + 1;
    }
  }

  private static final byte[] HEX_TABLE = new byte[128];

  static {
    Arrays.fill(HEX_TABLE, (byte) -1);
    for (int i = '0'; i <= '9'; i++) HEX_TABLE[i] = (byte) (i - '0');
    for (int i = 'a'; i <= 'f'; i++) HEX_TABLE[i] = (byte) (i - 'a' + 10);
    for (int i = 'A'; i <= 'F'; i++) HEX_TABLE[i] = (byte) (i - 'A' + 10);
  }

  private static volatile ClassDef[] CLASSES = new ClassDef[256];
  private static volatile int[] PROBE_COUNTS = new int[256];
  private static volatile int CLASS_COUNT = 0;
  private static final Object REGISTER_LOCK = new Object();

  /** Constante finale pour le cas courant (<= 16 384 sondes) : C2 élimine même la lecture mémoire. */
  private static final boolean[] NOOP_PROBES = new boolean[MAX_FAST_PROBES];

  /** Repli exceptionnel pour une classe générée dépassant 16 384 sondes. */
  private static volatile boolean[] LARGE_NOOP_PROBES = NOOP_PROBES;

  /**
   * Un seul ThreadLocal non héritable (jamais InheritableThreadLocal).
   * Remis à {@code null} via {@code set(null)} en sortie pour éviter le churn d'allocations
   * {@code ThreadLocalMap.Entry} sur les pools de threads tout en ne retenant aucune référence.
   */
  private static final ThreadLocal<TraceBuffer> CURRENT_BUFFER = new ThreadLocal<>();

  /** Porte rapide du coupe-circuit : quand CTB est injoignable, zéro allocation ni collecte. */
  private static volatile boolean acceptingTraces = true;

  static final int MAX_QUEUED_TRACES = 256;
  private static final ConcurrentLinkedQueue<TraceBuffer> COMPLETED = new ConcurrentLinkedQueue<>();
  private static final AtomicInteger QUEUED_COUNT = new AtomicInteger(0);

  private static volatile Runnable flushSignal;

  private CtbRuntime() {}

  public static void setFlushSignal(Runnable signal) {
    flushSignal = signal;
  }

  public static void setAcceptingTraces(boolean accepting) {
    acceptingTraces = accepting;
  }

  public static boolean isAcceptingTraces() {
    return acceptingTraces;
  }

  public static int getQueuedCount() {
    return QUEUED_COUNT.get();
  }

  public static int registerClass(long classId, String className, int probeCount, byte[] bytecode) {
    synchronized (REGISTER_LOCK) {
      int idx = CLASS_COUNT;
      if (idx >= CLASSES.length) {
        int nextLen = CLASSES.length << 1;
        CLASSES = Arrays.copyOf(CLASSES, nextLen);
        PROBE_COUNTS = Arrays.copyOf(PROBE_COUNTS, nextLen);
      }
      if (probeCount > LARGE_NOOP_PROBES.length) {
        LARGE_NOOP_PROBES = new boolean[Math.max(probeCount, LARGE_NOOP_PROBES.length << 1)];
      }
      PROBE_COUNTS[idx] = probeCount;
      CLASSES[idx] = new ClassDef(idx, classId, className, probeCount, bytecode);
      CLASS_COUNT = idx + 1;
      return idx;
    }
  }

  public static ClassDef getClassDef(int classIdx) {
    ClassDef[] snapshot = CLASSES;
    return (classIdx >= 0 && classIdx < snapshot.length) ? snapshot[classIdx] : null;
  }

  /**
   * Chemin chaud appelé au début de chaque méthode instrumentée (1 seul argument {@code classIdx}) :
   * - hors trace : 1 {@code ThreadLocal.get()} -> constante {@code NOOP_PROBES} (0 alloc, 0 lock, 0 barrière).
   * - sous trace : 1 {@code ThreadLocal.get()} + 1 indexation tableau plat (0 CHM, 0 boxing, 0 lock).
   */
  public static boolean[] getProbes(int classIdx) {
    TraceBuffer buf = CURRENT_BUFFER.get();
    if (buf == null) {
      return NOOP_PROBES;
    }
    boolean[][] table = buf.probes;
    if (classIdx < table.length) {
      boolean[] p = table[classIdx];
      if (p != null) {
        return p;
      }
    }
    return initProbes(buf, classIdx, NOOP_PROBES);
  }

  /** Variante de repli uniquement pour les classes exceptionnelles ayant plus de {@link #MAX_FAST_PROBES} sondes. */
  public static boolean[] getProbesLarge(int classIdx) {
    TraceBuffer buf = CURRENT_BUFFER.get();
    if (buf == null) {
      return LARGE_NOOP_PROBES;
    }
    boolean[][] table = buf.probes;
    if (classIdx < table.length) {
      boolean[] p = table[classIdx];
      if (p != null) {
        return p;
      }
    }
    return initProbes(buf, classIdx, LARGE_NOOP_PROBES);
  }

  private static boolean[] initProbes(TraceBuffer buf, int classIdx, boolean[] fallback) {
    if (classIdx < 0) {
      return fallback;
    }
    boolean[][] table = buf.probes;
    if (classIdx >= table.length) {
      table = buf.grow(classIdx);
    }
    boolean[] p = table[classIdx];
    if (p == null) {
      int[] counts = PROBE_COUNTS;
      int count = (classIdx < counts.length) ? counts[classIdx] : 0;
      if (count <= 0) {
        return fallback;
      }
      p = new boolean[count];
      table[classIdx] = p;
      buf.recordTouched(classIdx);
    }
    return p;
  }

  /**
   * Garde rapide appelée par le bytecode injecté dans {@code HttpServlet.service} /
   * {@code ApplicationFilterChain.internalDoFilter} avant même de lire l'en-tête HTTP :
   * évite d'appeler {@code getHeader("traceparent")} sur les 15-25 appels imbriqués de la chaîne
   * de filtres Servlet quand une trace est déjà active, ou quand le coupe-circuit est ouvert.
   */
  public static boolean shouldEnterTrace() {
    return acceptingTraces && CURRENT_BUFFER.get() == null;
  }

  /** Démarre une trace à partir de la valeur brute de l'en-tête {@code traceparent} (zéro réflexion). */
  public static TraceBuffer enterTrace(String traceparent) {
    try {
      if (!acceptingTraces || traceparent == null || CURRENT_BUFFER.get() != null) {
        return null;
      }
      String traceId = parseTraceparentFast(traceparent);
      if (traceId == null) {
        return null;
      }
      int cap = Math.max(32, CLASS_COUNT + 8);
      TraceBuffer buf = new TraceBuffer(traceId, cap);
      CURRENT_BUFFER.set(buf);
      return buf;
    } catch (Throwable ignored) {
      return null;
    }
  }

  /** Clôture la trace possédée par le cadre courant et l'enfile de façon bornée et sans verrou. */
  public static void exitTrace(TraceBuffer owned) {
    try {
      if (owned == null) {
        return;
      }
      CURRENT_BUFFER.set(null);
      if (owned.touchedCount > 0 && acceptingTraces) {
        if (QUEUED_COUNT.incrementAndGet() <= MAX_QUEUED_TRACES) {
          COMPLETED.offer(owned);
          Runnable sig = flushSignal;
          if (sig != null) {
            sig.run();
          }
        } else {
          QUEUED_COUNT.decrementAndGet();
        }
      }
    } catch (Throwable ignored) {
      // Ne jamais propager d'erreur vers l'application
    }
  }

  public static List<TraceBuffer> drainCompleted() {
    List<TraceBuffer> out = new ArrayList<>();
    TraceBuffer item;
    while ((item = COMPLETED.poll()) != null) {
      QUEUED_COUNT.decrementAndGet();
      out.add(item);
    }
    return out;
  }

  public static void discardCompleted() {
    while (COMPLETED.poll() != null) {
      QUEUED_COUNT.decrementAndGet();
    }
  }

  /**
   * Parseur W3C {@code traceparent} sans regex ({@code 00-<32hex>-<16hex>-<2hex>}).
   * Ignore les traces non échantillonnées ({@code (flags & 1) == 0}) et rejette
   * les {@code trace-id} ou {@code parent-id} entièrement nuls selon la spécification W3C.
   */
  public static String parseTraceparentFast(String header) {
    if (header == null) {
      return null;
    }
    int start = 0;
    int end = header.length();
    while (start < end && header.charAt(start) <= ' ') start++;
    while (end > start && header.charAt(end - 1) <= ' ') end--;
    if (end - start != 55) {
      return null;
    }
    if (header.charAt(start) != '0'
        || header.charAt(start + 1) != '0'
        || header.charAt(start + 2) != '-'
        || header.charAt(start + 35) != '-'
        || header.charAt(start + 52) != '-') {
      return null;
    }
    int flagHi = hexVal(header.charAt(start + 53));
    int flagLo = hexVal(header.charAt(start + 54));
    if (flagHi < 0 || flagLo < 0 || (flagLo & 1) == 0) {
      return null;
    }

    boolean hasUpper = false;
    int traceNonZero = 0;
    for (int i = 3; i < 35; i++) {
      char c = header.charAt(start + i);
      int v = hexVal(c);
      if (v < 0) {
        return null;
      }
      traceNonZero |= v;
      if (c >= 'A' && c <= 'F') {
        hasUpper = true;
      }
    }
    if (traceNonZero == 0) {
      return null;
    }

    int parentNonZero = 0;
    for (int i = 36; i < 52; i++) {
      int v = hexVal(header.charAt(start + i));
      if (v < 0) {
        return null;
      }
      parentNonZero |= v;
    }
    if (parentNonZero == 0) {
      return null;
    }

    String raw = header.substring(start + 3, start + 35);
    return hasUpper ? raw.toLowerCase(Locale.ROOT) : raw;
  }

  private static int hexVal(char c) {
    return c < 128 ? HEX_TABLE[c] : -1;
  }

  /** Réservé aux tests unitaires pour isoler l'état global entre scénarios. */
  static void resetForTest() {
    synchronized (REGISTER_LOCK) {
      CLASSES = new ClassDef[256];
      PROBE_COUNTS = new int[256];
      CLASS_COUNT = 0;
      LARGE_NOOP_PROBES = NOOP_PROBES;
    }
    CURRENT_BUFFER.remove();
    acceptingTraces = true;
    flushSignal = null;
    discardCompleted();
    QUEUED_COUNT.set(0);
  }
}
