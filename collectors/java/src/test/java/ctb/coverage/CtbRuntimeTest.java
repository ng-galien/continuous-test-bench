package ctb.coverage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

class CtbRuntimeTest {

  private static final String VALID_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
  private static final String VALID_HEADER = "00-" + VALID_TRACE_ID + "-00f067aa0ba902b7-01";

  @BeforeEach
  void reset() {
    CtbRuntime.resetForTest();
  }

  @Test
  void parseTraceparentFastValidatesW3cSpec() {
    assertEquals(VALID_TRACE_ID, CtbRuntime.parseTraceparentFast(VALID_HEADER));
    assertEquals(
        VALID_TRACE_ID,
        CtbRuntime.parseTraceparentFast("  00-" + VALID_TRACE_ID.toUpperCase() + "-00F067AA0BA902B7-01 \t"));
    assertEquals(VALID_TRACE_ID, CtbRuntime.parseTraceparentFast("00-" + VALID_TRACE_ID + "-00f067aa0ba902b7-ff"));

    // Unsampled (LSB = 0)
    assertNull(CtbRuntime.parseTraceparentFast("00-" + VALID_TRACE_ID + "-00f067aa0ba902b7-00"));
    assertNull(CtbRuntime.parseTraceparentFast("00-" + VALID_TRACE_ID + "-00f067aa0ba902b7-02"));

    // All-zero traceId or parentId (invalid per W3C)
    assertNull(CtbRuntime.parseTraceparentFast("00-00000000000000000000000000000000-00f067aa0ba902b7-01"));
    assertNull(CtbRuntime.parseTraceparentFast("00-" + VALID_TRACE_ID + "-0000000000000000-01"));

    // Malformed
    assertNull(CtbRuntime.parseTraceparentFast(null));
    assertNull(CtbRuntime.parseTraceparentFast(""));
    assertNull(CtbRuntime.parseTraceparentFast("01-" + VALID_TRACE_ID + "-00f067aa0ba902b7-01"));
    assertNull(CtbRuntime.parseTraceparentFast("00-" + VALID_TRACE_ID + "-00f067aa0ba902bg-01"));
    assertNull(CtbRuntime.parseTraceparentFast("00-zzzz2f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"));
    assertNull(CtbRuntime.parseTraceparentFast("00-" + VALID_TRACE_ID + "-00f067aa0ba902b7-01-extra"));
  }

  @Test
  void hotPathOffTraceReturnsConstantNoopAndOnTraceIsolatesProbes() {
    int idx = CtbRuntime.registerClass(1L, "demo/Sample", 8, new byte[0]);

    // Hors trace : même tableau NOOP partagé, aucune allocation
    boolean[] noop1 = CtbRuntime.getProbes(idx);
    boolean[] noop2 = CtbRuntime.getProbes(idx);
    assertSame(noop1, noop2);
    assertEquals(CtbRuntime.MAX_FAST_PROBES, noop1.length);

    // Sous trace : tableau dédié et enregistrement dans touchedIndices
    assertTrue(CtbRuntime.shouldEnterTrace());
    CtbRuntime.TraceBuffer buf = CtbRuntime.enterTrace(VALID_HEADER);
    assertNotNull(buf);
    assertFalse(CtbRuntime.shouldEnterTrace());
    assertNull(CtbRuntime.enterTrace(VALID_HEADER)); // appel imbriqué ignoré

    boolean[] active1 = CtbRuntime.getProbes(idx);
    boolean[] active2 = CtbRuntime.getProbes(idx);
    assertSame(active1, active2);
    assertNotSame(noop1, active1);
    assertEquals(8, active1.length);
    active1[3] = true;
    assertEquals(1, buf.touchedCount);
    assertEquals(idx, buf.touchedIndices[0]);

    CtbRuntime.exitTrace(buf);
    assertTrue(CtbRuntime.shouldEnterTrace());
    assertSame(noop1, CtbRuntime.getProbes(idx));

    List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
    assertEquals(1, drained.size());
    assertEquals(VALID_TRACE_ID, drained.get(0).traceId);
    assertTrue(drained.get(0).probes[idx][3]);
  }

  @Test
  void largeProbeClassUsesGetProbesLargeSafely() {
    int largeCount = CtbRuntime.MAX_FAST_PROBES + 512;
    int idx = CtbRuntime.registerClass(99L, "demo/GiantGenerated", largeCount, new byte[0]);
    boolean[] offTrace = CtbRuntime.getProbesLarge(idx);
    assertTrue(offTrace.length >= largeCount);

    CtbRuntime.TraceBuffer buf = CtbRuntime.enterTrace(VALID_HEADER);
    assertNotNull(buf);
    boolean[] active = CtbRuntime.getProbesLarge(idx);
    assertEquals(largeCount, active.length);
    active[largeCount - 1] = true;
    CtbRuntime.exitTrace(buf);

    List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
    assertEquals(1, drained.size());
    assertTrue(drained.get(0).probes[idx][largeCount - 1]);
  }

  @Test
  void boundedQueueDropsExcessWithoutThrowing() {
    int idx = CtbRuntime.registerClass(2L, "demo/QueueTarget", 4, new byte[0]);
    int total = CtbRuntime.MAX_QUEUED_TRACES + 50;
    for (int i = 0; i < total; i++) {
      String traceId = String.format("%032x", i + 1);
      CtbRuntime.TraceBuffer buf = CtbRuntime.enterTrace("00-" + traceId + "-00f067aa0ba902b7-01");
      assertNotNull(buf);
      CtbRuntime.getProbes(idx)[0] = true;
      CtbRuntime.exitTrace(buf);
    }
    assertEquals(CtbRuntime.MAX_QUEUED_TRACES, CtbRuntime.getQueuedCount());
    List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
    assertEquals(CtbRuntime.MAX_QUEUED_TRACES, drained.size());
    assertEquals(0, CtbRuntime.getQueuedCount());
  }

  @Test
  void circuitBreakerGatePreventsTraceAllocation() {
    int idx = CtbRuntime.registerClass(3L, "demo/CircuitTarget", 4, new byte[0]);
    CtbRuntime.setAcceptingTraces(false);
    assertFalse(CtbRuntime.shouldEnterTrace());
    assertNull(CtbRuntime.enterTrace(VALID_HEADER));
    assertEquals(CtbRuntime.MAX_FAST_PROBES, CtbRuntime.getProbes(idx).length);
    assertEquals(0, CtbRuntime.getQueuedCount());
  }

  @Test
  void virtualThreadsIsolateTracesCompletely() throws Exception {
    int idx = CtbRuntime.registerClass(4L, "demo/VirtualThreadTarget", 64, new byte[0]);
    int taskCount = 128;

    try (ExecutorService exec = Executors.newVirtualThreadPerTaskExecutor()) {
      List<Callable<Void>> tasks = new ArrayList<>(taskCount);
      for (int i = 0; i < taskCount; i++) {
        final int taskId = i;
        tasks.add(() -> {
          if (taskId % 2 == 0) {
            String traceId = String.format("%032x", taskId + 100);
            CtbRuntime.TraceBuffer buf = CtbRuntime.enterTrace("00-" + traceId + "-00f067aa0ba902b7-01");
            assertNotNull(buf);
            try {
              boolean[] p = CtbRuntime.getProbes(idx);
              p[taskId % 64] = true;
              Thread.yield();
            } finally {
              CtbRuntime.exitTrace(buf);
            }
          } else {
            boolean[] noop = CtbRuntime.getProbes(idx);
            assertEquals(CtbRuntime.MAX_FAST_PROBES, noop.length);
          }
          return null;
        });
      }
      List<Future<Void>> futures = exec.invokeAll(tasks);
      for (Future<Void> f : futures) {
        f.get();
      }
    }

    List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
    assertEquals(taskCount / 2, drained.size());
    for (CtbRuntime.TraceBuffer b : drained) {
      int expectedProbe = (Integer.parseInt(b.traceId.substring(24), 16) - 100) % 64;
      int hits = 0;
      for (int p = 0; p < 64; p++) {
        if (b.probes[idx][p]) {
          assertEquals(expectedProbe, p);
          hits++;
        }
      }
      assertEquals(1, hits);
    }
  }

  @Test
  void zeroReflectionServletBytecodeInstrumentationPassesJvmVerifierAndHandlesNestingAndErrors() throws Exception {
    int probeClassIdx = CtbRuntime.registerClass(10L, "demo/SimulatedEndpoint", 4, new byte[0]);
    CtbTransformer transformer = new CtbTransformer(CtbMatcher.compile("demo.**", null));

    // Génère des stubs bytecode minimalistes pour jakarta.servlet, javax.servlet et Tomcat ApplicationFilterChain
    TestBytecodeClassLoader cl = new TestBytecodeClassLoader(getClass().getClassLoader());
    cl.define("jakarta.servlet.ServletRequest", generateInterface("jakarta/servlet/ServletRequest"));
    cl.define("jakarta.servlet.ServletResponse", generateInterface("jakarta/servlet/ServletResponse"));
    cl.define(
        "jakarta.servlet.http.HttpServletRequest",
        generateHttpReqInterface("jakarta/servlet/http/HttpServletRequest", "jakarta/servlet/ServletRequest"));
    cl.define(
        "jakarta.servlet.http.HttpServletResponse",
        generateSubInterface("jakarta/servlet/http/HttpServletResponse", "jakarta/servlet/ServletResponse"));

    cl.define("javax.servlet.http.HttpServletRequest", generateHttpReqInterface("javax/servlet/http/HttpServletRequest", null));
    cl.define("javax.servlet.http.HttpServletResponse", generateInterface("javax/servlet/http/HttpServletResponse"));

    // 1) jakarta.servlet.http.HttpServlet.service(...)
    byte[] rawJakartaServlet = generateHttpServlet(
        "jakarta/servlet/http/HttpServlet",
        "jakarta/servlet/http/HttpServletRequest",
        "jakarta/servlet/http/HttpServletResponse",
        probeClassIdx,
        false);
    byte[] transformedJakarta = transformer.transform(
        cl, "jakarta/servlet/http/HttpServlet", null, null, rawJakartaServlet);
    assertNotNull(transformedJakarta);
    Class<?> jakartaServletCls = cl.define("jakarta.servlet.http.HttpServlet", transformedJakarta);

    // 2) javax.servlet.http.HttpServlet.service(...) — vérifie que le préfixe javax/ ne bloque plus ce hook !
    byte[] rawJavaxServlet = generateHttpServlet(
        "javax/servlet/http/HttpServlet",
        "javax/servlet/http/HttpServletRequest",
        "javax/servlet/http/HttpServletResponse",
        probeClassIdx,
        false);
    byte[] transformedJavax = transformer.transform(
        cl, "javax/servlet/http/HttpServlet", null, null, rawJavaxServlet);
    assertNotNull(transformedJavax);
    Class<?> javaxServletCls = cl.define("javax.servlet.http.HttpServlet", transformedJavax);

    // 3) org.apache.catalina.core.ApplicationFilterChain.internalDoFilter(...) avec appel récursif
    byte[] rawFilterChain = generateFilterChain(
        "org/apache/catalina/core/ApplicationFilterChain",
        "jakarta/servlet/ServletRequest",
        "jakarta/servlet/ServletResponse",
        probeClassIdx);
    byte[] transformedChain = transformer.transform(
        cl, "org/apache/catalina/core/ApplicationFilterChain", null, null, rawFilterChain);
    assertNotNull(transformedChain);
    Class<?> chainCls = cl.define("org.apache.catalina.core.ApplicationFilterChain", transformedChain);

    Class<?> jakartaReqIface = cl.loadClass("jakarta.servlet.http.HttpServletRequest");
    Class<?> jakartaResIface = cl.loadClass("jakarta.servlet.http.HttpServletResponse");
    Class<?> servletReqIface = cl.loadClass("jakarta.servlet.ServletRequest");
    Class<?> servletResIface = cl.loadClass("jakarta.servlet.ServletResponse");
    Class<?> javaxReqIface = cl.loadClass("javax.servlet.http.HttpServletRequest");
    Class<?> javaxResIface = cl.loadClass("javax.servlet.http.HttpServletResponse");

    // A) Appel jakarta.servlet.http.HttpServlet.service avec traceparent valide
    AtomicInteger getHeaderCalls = new AtomicInteger();
    Object jakartaReq = proxyHeader(cl, jakartaReqIface, name -> {
      getHeaderCalls.incrementAndGet();
      return "traceparent".equals(name) ? VALID_HEADER : null;
    });
    Object jakartaRes = proxyNoop(cl, jakartaResIface);

    Object jakartaServlet = jakartaServletCls.getDeclaredConstructor().newInstance();
    Method jakartaService = jakartaServletCls.getMethod("service", jakartaReqIface, jakartaResIface);
    jakartaService.invoke(jakartaServlet, jakartaReq, jakartaRes);
    assertEquals(1, getHeaderCalls.get());
    assertTrue(CtbRuntime.shouldEnterTrace());
    List<CtbRuntime.TraceBuffer> drained = CtbRuntime.drainCompleted();
    assertEquals(1, drained.size());
    assertEquals(VALID_TRACE_ID, drained.get(0).traceId);
    assertTrue(drained.get(0).probes[probeClassIdx][0]);

    // B) Appel javax.servlet.http.HttpServlet.service
    Object javaxReq = proxyHeader(cl, javaxReqIface, name -> "traceparent".equals(name) ? VALID_HEADER : null);
    Object javaxRes = proxyNoop(cl, javaxResIface);
    Object javaxServlet = javaxServletCls.getDeclaredConstructor().newInstance();
    javaxServletCls.getMethod("service", javaxReqIface, javaxResIface).invoke(javaxServlet, javaxReq, javaxRes);
    assertEquals(1, CtbRuntime.drainCompleted().size());

    // C) ApplicationFilterChain.internalDoFilter récursif (3 niveaux) :
    // getHeader("traceparent") ne doit être appelé qu'UNE SEULE FOIS au niveau externe !
    getHeaderCalls.set(0);
    Object chain = chainCls.getDeclaredConstructor().newInstance();
    Method internalDoFilter = chainCls.getMethod("internalDoFilter", servletReqIface, servletResIface);
    internalDoFilter.invoke(chain, jakartaReq, jakartaRes);
    assertEquals(1, getHeaderCalls.get(), "Nested internalDoFilter calls must skip getHeader via shouldEnterTrace()");
    assertTrue(CtbRuntime.shouldEnterTrace());
    assertEquals(1, CtbRuntime.drainCompleted().size());

    // D) ServletRequest non-HTTP passée à ApplicationFilterChain : INSTANCEOF évite tout ClassCastException
    Object plainServletReq = proxyNoop(cl, servletReqIface);
    internalDoFilter.invoke(chain, plainServletReq, jakartaRes);
    assertTrue(CtbRuntime.shouldEnterTrace());
    assertEquals(0, CtbRuntime.drainCompleted().size());

    // E) Wrapper cassé où getHeader() lève une RuntimeException : la requête ne doit PAS planter !
    Object throwingReq = proxyHeader(cl, jakartaReqIface, name -> {
      throw new IllegalStateException("broken wrapper");
    });
    jakartaService.invoke(jakartaServlet, throwingReq, jakartaRes);
    assertTrue(CtbRuntime.shouldEnterTrace());
    assertEquals(0, CtbRuntime.drainCompleted().size());

    // F) Exception métier dans service() : exitTrace est quand même appelé dans le finally !
    byte[] throwingServletRaw = generateHttpServlet(
        "jakarta/servlet/http/HttpServlet",
        "jakarta/servlet/http/HttpServletRequest",
        "jakarta/servlet/http/HttpServletResponse",
        probeClassIdx,
        true);
    byte[] throwingServletTransformed = transformer.transform(
        cl, "jakarta/servlet/http/HttpServlet", null, null, throwingServletRaw);
    TestBytecodeClassLoader cl2 = new TestBytecodeClassLoader(cl);
    Class<?> throwingServletCls = cl2.define("jakarta.servlet.http.HttpServlet", throwingServletTransformed);
    Object throwingServlet = throwingServletCls.getDeclaredConstructor().newInstance();
    Method throwingService = throwingServletCls.getMethod("service", jakartaReqIface, jakartaResIface);
    assertThrows(Exception.class, () -> throwingService.invoke(throwingServlet, jakartaReq, jakartaRes));
    assertTrue(CtbRuntime.shouldEnterTrace(), "ThreadLocal must be cleaned even when servlet throws");
    assertEquals(1, CtbRuntime.drainCompleted().size(), "Captured probes before exception must still be exported");
  }

  private static Object proxyHeader(
      ClassLoader cl, Class<?> iface, java.util.function.Function<String, String> headerFn) {
    InvocationHandler h = (proxy, method, args) -> {
      if ("getHeader".equals(method.getName()) && args != null && args.length == 1) {
        return headerFn.apply((String) args[0]);
      }
      return null;
    };
    return Proxy.newProxyInstance(cl, new Class<?>[]{iface}, h);
  }

  private static Object proxyNoop(ClassLoader cl, Class<?> iface) {
    return Proxy.newProxyInstance(cl, new Class<?>[]{iface}, (p, m, a) -> null);
  }

  private static byte[] generateInterface(String internalName) {
    ClassWriter cw = new ClassWriter(0);
    cw.visit(Opcodes.V21, Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT | Opcodes.ACC_INTERFACE,
        internalName, null, "java/lang/Object", null);
    cw.visitEnd();
    return cw.toByteArray();
  }

  private static byte[] generateSubInterface(String internalName, String parentIface) {
    ClassWriter cw = new ClassWriter(0);
    cw.visit(Opcodes.V21, Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT | Opcodes.ACC_INTERFACE,
        internalName, null, "java/lang/Object", new String[]{parentIface});
    cw.visitEnd();
    return cw.toByteArray();
  }

  private static byte[] generateHttpReqInterface(String internalName, String parentIface) {
    ClassWriter cw = new ClassWriter(0);
    String[] ifaces = parentIface == null ? null : new String[]{parentIface};
    cw.visit(Opcodes.V21, Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT | Opcodes.ACC_INTERFACE,
        internalName, null, "java/lang/Object", ifaces);
    cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "getHeader",
        "(Ljava/lang/String;)Ljava/lang/String;", null, null).visitEnd();
    cw.visitEnd();
    return cw.toByteArray();
  }

  private static byte[] generateHttpServlet(
      String internalName, String reqInternal, String resInternal, int probeClassIdx, boolean throwAtEnd) {
    ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
    cw.visit(Opcodes.V21, Opcodes.ACC_PUBLIC, internalName, null, "java/lang/Object", null);

    MethodVisitor init = cw.visitMethod(Opcodes.ACC_PUBLIC, "<init>", "()V", null, null);
    init.visitCode();
    init.visitVarInsn(Opcodes.ALOAD, 0);
    init.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
    init.visitInsn(Opcodes.RETURN);
    init.visitMaxs(0, 0);
    init.visitEnd();

    MethodVisitor mv = cw.visitMethod(
        Opcodes.ACC_PUBLIC, "service", "(L" + reqInternal + ";L" + resInternal + ";)V", null, null);
    mv.visitCode();
    // Simule une sonde touchée dans le corps du servlet : CtbRuntime.getProbes(probeClassIdx)[0] = true;
    mv.visitLdcInsn(probeClassIdx);
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, "ctb/coverage/CtbRuntime", "getProbes", "(I)[Z", false);
    mv.visitInsn(Opcodes.ICONST_0);
    mv.visitInsn(Opcodes.ICONST_1);
    mv.visitInsn(Opcodes.BASTORE);
    if (throwAtEnd) {
      mv.visitTypeInsn(Opcodes.NEW, "java/lang/RuntimeException");
      mv.visitInsn(Opcodes.DUP);
      mv.visitLdcInsn("boom");
      mv.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/RuntimeException", "<init>", "(Ljava/lang/String;)V", false);
      mv.visitInsn(Opcodes.ATHROW);
    } else {
      mv.visitInsn(Opcodes.RETURN);
    }
    mv.visitMaxs(0, 0);
    mv.visitEnd();
    cw.visitEnd();
    return cw.toByteArray();
  }

  private static byte[] generateFilterChain(
      String internalName, String reqInternal, String resInternal, int probeClassIdx) {
    ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
    cw.visit(Opcodes.V21, Opcodes.ACC_PUBLIC, internalName, null, "java/lang/Object", null);
    cw.visitField(Opcodes.ACC_PRIVATE, "pos", "I", null, null).visitEnd();

    MethodVisitor init = cw.visitMethod(Opcodes.ACC_PUBLIC, "<init>", "()V", null, null);
    init.visitCode();
    init.visitVarInsn(Opcodes.ALOAD, 0);
    init.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
    init.visitInsn(Opcodes.RETURN);
    init.visitMaxs(0, 0);
    init.visitEnd();

    // if (this.pos < 2) { this.pos++; internalDoFilter(req, res); return; }
    // CtbRuntime.getProbes(probeClassIdx)[1] = true; this.pos = 0;
    MethodVisitor mv = cw.visitMethod(
        Opcodes.ACC_PUBLIC, "internalDoFilter", "(L" + reqInternal + ";L" + resInternal + ";)V", null, null);
    mv.visitCode();
    org.objectweb.asm.Label leaf = new org.objectweb.asm.Label();
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    mv.visitFieldInsn(Opcodes.GETFIELD, internalName, "pos", "I");
    mv.visitInsn(Opcodes.ICONST_2);
    mv.visitJumpInsn(Opcodes.IF_ICMPGE, leaf);
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    mv.visitInsn(Opcodes.DUP);
    mv.visitFieldInsn(Opcodes.GETFIELD, internalName, "pos", "I");
    mv.visitInsn(Opcodes.ICONST_1);
    mv.visitInsn(Opcodes.IADD);
    mv.visitFieldInsn(Opcodes.PUTFIELD, internalName, "pos", "I");
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    mv.visitVarInsn(Opcodes.ALOAD, 1);
    mv.visitVarInsn(Opcodes.ALOAD, 2);
    mv.visitMethodInsn(Opcodes.INVOKEVIRTUAL, internalName, "internalDoFilter",
        "(L" + reqInternal + ";L" + resInternal + ";)V", false);
    mv.visitInsn(Opcodes.RETURN);

    mv.visitLabel(leaf);
    mv.visitLdcInsn(probeClassIdx);
    mv.visitMethodInsn(Opcodes.INVOKESTATIC, "ctb/coverage/CtbRuntime", "getProbes", "(I)[Z", false);
    mv.visitInsn(Opcodes.ICONST_1);
    mv.visitInsn(Opcodes.ICONST_1);
    mv.visitInsn(Opcodes.BASTORE);
    mv.visitVarInsn(Opcodes.ALOAD, 0);
    mv.visitInsn(Opcodes.ICONST_0);
    mv.visitFieldInsn(Opcodes.PUTFIELD, internalName, "pos", "I");
    mv.visitInsn(Opcodes.RETURN);
    mv.visitMaxs(0, 0);
    mv.visitEnd();
    cw.visitEnd();
    return cw.toByteArray();
  }

  private static final class TestBytecodeClassLoader extends ClassLoader {
    TestBytecodeClassLoader(ClassLoader parent) {
      super(parent);
    }

    Class<?> define(String name, byte[] bytes) {
      return defineClass(name, bytes, 0, bytes.length);
    }
  }
}
