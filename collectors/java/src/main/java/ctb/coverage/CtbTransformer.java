package ctb.coverage;

import java.lang.instrument.ClassFileTransformer;
import java.security.ProtectionDomain;
import org.jacoco.core.internal.data.CRC64;
import org.jacoco.core.internal.flow.ClassProbesAdapter;
import org.jacoco.core.internal.flow.ClassProbesVisitor;
import org.jacoco.core.internal.flow.MethodProbesVisitor;
import org.jacoco.core.internal.instr.ClassInstrumenter;
import org.jacoco.core.internal.instr.IProbeArrayStrategy;
import org.jacoco.core.internal.instr.InstrSupport;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.commons.AdviceAdapter;

/**
 * Transformateur Java 21 léger :
 * 1) Injecte autour de {@code HttpServlet.service} (jakarta/javax) et
 *    {@code ApplicationFilterChain.internalDoFilter} une lecture typée directe
 *    {@code INVOKEINTERFACE HttpServletRequest.getHeader("traceparent")} (zéro réflexion,
 *    zéro boxing, garde rapide {@code shouldEnterTrace} sur les filtres imbriqués).
 * 2) Injecte les sondes JaCoCo isolées par traceId via un appel compact 1 argument
 *    {@code CtbRuntime.getProbes(classIdx)} sur les classes des paquets applicatifs configurés.
 */
public final class CtbTransformer implements ClassFileTransformer {
  private static final String RUNTIME_INTERNAL = "ctb/coverage/CtbRuntime";
  private static final String JAKARTA_HTTP_SERVLET = "jakarta/servlet/http/HttpServlet";
  private static final String JAVAX_HTTP_SERVLET = "javax/servlet/http/HttpServlet";
  private static final String TOMCAT_FILTER_CHAIN = "org/apache/catalina/core/ApplicationFilterChain";
  private static final String JAKARTA_HTTP_REQ = "jakarta/servlet/http/HttpServletRequest";
  private static final String JAVAX_HTTP_REQ = "javax/servlet/http/HttpServletRequest";

  private final CtbMatcher matcher;

  public CtbTransformer(CtbMatcher matcher) {
    this.matcher = matcher;
  }

  @Override
  public byte[] transform(
      ClassLoader loader,
      String className,
      Class<?> classBeingRedefined,
      ProtectionDomain protectionDomain,
      byte[] classfileBuffer) {
    if (className == null || className.isEmpty() || classfileBuffer == null) {
      return null;
    }

    try {
      // Dispatch rapide par premier caractère :
      // vérifie les classes Servlet (y compris javax/servlet/http/HttpServlet) AVANT le rejet javax/
      char c0 = className.charAt(0);
      if (c0 == 'j') {
        if (JAKARTA_HTTP_SERVLET.equals(className) || JAVAX_HTTP_SERVLET.equals(className)) {
          return instrumentServletEntry(loader, className, classfileBuffer);
        }
        if (className.startsWith("java/") || className.startsWith("jdk/") || className.startsWith("javax/")) {
          return null;
        }
      } else if (c0 == 'o') {
        if (TOMCAT_FILTER_CHAIN.equals(className)) {
          return instrumentServletEntry(loader, className, classfileBuffer);
        }
      } else if (c0 == 'c') {
        if (className.startsWith("ctb/")) {
          return null;
        }
      } else if (c0 == 's') {
        if (className.startsWith("sun/")) {
          return null;
        }
      }

      if (!matcher.matches(className)) {
        return null;
      }
      if (isDynamicProxy(className)) {
        return null;
      }
      return instrumentApplicationClass(className, classfileBuffer);
    } catch (Throwable t) {
      System.err.println("[ctb-java-coverage] transform error for " + className + ": " + t.getClass().getSimpleName() + ": " + t.getMessage());
      return null;
    }
  }

  private static boolean isDynamicProxy(String className) {
    return className.contains("$$")
        || className.contains("$Mockito")
        || className.contains("CGLIB")
        || className.contains("$ByteBuddy$");
  }

  byte[] instrumentServletEntry(ClassLoader loader, String className, byte[] classfileBuffer) {
    try {
      ClassReader cr = new ClassReader(classfileBuffer);
      ClassWriter cw = new ClassWriter(cr, ClassWriter.COMPUTE_FRAMES) {
        @Override
        protected String getCommonSuperClass(String type1, String type2) {
          ClassLoader cl = (loader != null) ? loader : getClass().getClassLoader();
          try {
            Class<?> c1 = Class.forName(type1.replace('/', '.'), false, cl);
            Class<?> c2 = Class.forName(type2.replace('/', '.'), false, cl);
            if (c1.isAssignableFrom(c2)) return type1;
            if (c2.isAssignableFrom(c1)) return type2;
            if (c1.isInterface() || c2.isInterface()) return "java/lang/Object";
            do {
              c1 = c1.getSuperclass();
            } while (c1 != null && !c1.isAssignableFrom(c2));
            return c1 != null ? c1.getName().replace('.', '/') : "java/lang/Object";
          } catch (Throwable ignored) {
            return "java/lang/Object";
          }
        }
      };

      final boolean[] modified = {false};
      ClassVisitor cv = new ClassVisitor(Opcodes.ASM9, cw) {
        @Override
        public MethodVisitor visitMethod(
            int access, String name, String descriptor, String signature, String[] exceptions) {
          MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
          if (JAKARTA_HTTP_SERVLET.equals(className)
              && "service".equals(name)
              && "(Ljakarta/servlet/http/HttpServletRequest;Ljakarta/servlet/http/HttpServletResponse;)V"
                  .equals(descriptor)) {
            modified[0] = true;
            return new ServletTraceAdvice(mv, access, name, descriptor, JAKARTA_HTTP_REQ, false);
          }
          if (JAVAX_HTTP_SERVLET.equals(className)
              && "service".equals(name)
              && "(Ljavax/servlet/http/HttpServletRequest;Ljavax/servlet/http/HttpServletResponse;)V"
                  .equals(descriptor)) {
            modified[0] = true;
            return new ServletTraceAdvice(mv, access, name, descriptor, JAVAX_HTTP_REQ, false);
          }
          if (TOMCAT_FILTER_CHAIN.equals(className) && "internalDoFilter".equals(name)) {
            if ("(Ljakarta/servlet/ServletRequest;Ljakarta/servlet/ServletResponse;)V".equals(descriptor)) {
              modified[0] = true;
              return new ServletTraceAdvice(mv, access, name, descriptor, JAKARTA_HTTP_REQ, true);
            }
            if ("(Ljavax/servlet/ServletRequest;Ljavax/servlet/ServletResponse;)V".equals(descriptor)) {
              modified[0] = true;
              return new ServletTraceAdvice(mv, access, name, descriptor, JAVAX_HTTP_REQ, true);
            }
          }
          return mv;
        }
      };

      cr.accept(cv, ClassReader.EXPAND_FRAMES);
      return modified[0] ? cw.toByteArray() : null;
    } catch (Throwable t) {
      System.err.println("[ctb-java-coverage] servlet hook skipped for " + className + ": " + t.getMessage());
      return null;
    }
  }

  /**
   * Injecte l'équivalent exact sans réflexion ni boxing :
   * <pre>
   * CtbRuntime.TraceBuffer owned = null;
   * if (CtbRuntime.shouldEnterTrace()) {
   *   try {
   *     if (req instanceof HttpServletRequest) { // omis si déjà HttpServletRequest
   *       String tp = ((HttpServletRequest) req).getHeader("traceparent");
   *       if (tp != null) owned = CtbRuntime.enterTrace(tp);
   *     }
   *   } catch (Throwable ignored) {}
   * }
   * try {
   *   // corps original
   * } finally {
   *   if (owned != null) CtbRuntime.exitTrace(owned);
   * }
   * </pre>
   */
  private static final class ServletTraceAdvice extends AdviceAdapter {
    private static final String TRACE_BUFFER_DESC = "Lctb/coverage/CtbRuntime$TraceBuffer;";

    private final String httpRequestInternal;
    private final boolean needsInstanceof;
    private int ownedTraceLocal;
    private final Label bodyTryStart = new Label();
    private final Label bodyTryEnd = new Label();
    private final Label bodyCatch = new Label();

    ServletTraceAdvice(
        MethodVisitor mv,
        int access,
        String name,
        String descriptor,
        String httpRequestInternal,
        boolean needsInstanceof) {
      super(Opcodes.ASM9, mv, access, name, descriptor);
      this.httpRequestInternal = httpRequestInternal;
      this.needsInstanceof = needsInstanceof;
    }

    @Override
    protected void onMethodEnter() {
      ownedTraceLocal = newLocal(Type.getType(TRACE_BUFFER_DESC));
      visitInsn(ACONST_NULL);
      storeLocal(ownedTraceLocal);

      Label skipEnter = new Label();
      Label headerTryStart = new Label();
      Label headerTryEnd = new Label();
      Label headerCatch = new Label();
      Label popNullAndSkip = new Label();

      visitMethodInsn(INVOKESTATIC, RUNTIME_INTERNAL, "shouldEnterTrace", "()Z", false);
      visitJumpInsn(IFEQ, skipEnter);

      visitTryCatchBlock(headerTryStart, headerTryEnd, headerCatch, "java/lang/Throwable");
      visitLabel(headerTryStart);

      loadArg(0);
      if (needsInstanceof) {
        visitTypeInsn(INSTANCEOF, httpRequestInternal);
        visitJumpInsn(IFEQ, skipEnter);
        loadArg(0);
        visitTypeInsn(CHECKCAST, httpRequestInternal);
      } else {
        visitJumpInsn(IFNULL, skipEnter);
        loadArg(0);
      }
      visitLdcInsn("traceparent");
      visitMethodInsn(
          INVOKEINTERFACE,
          httpRequestInternal,
          "getHeader",
          "(Ljava/lang/String;)Ljava/lang/String;",
          true);
      visitInsn(DUP);
      visitJumpInsn(IFNULL, popNullAndSkip);
      visitMethodInsn(
          INVOKESTATIC,
          RUNTIME_INTERNAL,
          "enterTrace",
          "(Ljava/lang/String;)" + TRACE_BUFFER_DESC,
          false);
      storeLocal(ownedTraceLocal);
      visitJumpInsn(GOTO, skipEnter);

      visitLabel(popNullAndSkip);
      visitInsn(POP);
      visitJumpInsn(GOTO, skipEnter);

      visitLabel(headerTryEnd);
      visitLabel(headerCatch);
      visitInsn(POP);

      visitLabel(skipEnter);
      visitLabel(bodyTryStart);
    }

    @Override
    protected void onMethodExit(int opcode) {
      if (opcode != ATHROW) {
        emitExitIfOwned();
      }
    }

    @Override
    public void visitMaxs(int maxStack, int maxLocals) {
      visitLabel(bodyTryEnd);
      visitTryCatchBlock(bodyTryStart, bodyTryEnd, bodyCatch, null);
      visitLabel(bodyCatch);
      int exLocal = newLocal(Type.getType(Throwable.class));
      storeLocal(exLocal);
      emitExitIfOwned();
      loadLocal(exLocal);
      visitInsn(ATHROW);
      super.visitMaxs(maxStack, maxLocals);
    }

    private void emitExitIfOwned() {
      Label skipExit = new Label();
      loadLocal(ownedTraceLocal);
      visitJumpInsn(IFNULL, skipExit);
      loadLocal(ownedTraceLocal);
      visitMethodInsn(INVOKESTATIC, RUNTIME_INTERNAL, "exitTrace", "(" + TRACE_BUFFER_DESC + ")V", false);
      visitLabel(skipExit);
    }
  }

  byte[] instrumentApplicationClass(String className, byte[] classfileBuffer) {
    try {
      int version = InstrSupport.getMajorVersion(classfileBuffer);
      ClassReader reader = InstrSupport.classReaderFor(classfileBuffer);
      // Ne pas instrumenter les interfaces / annotations sans corps exécutable
      if ((reader.getAccess() & (Opcodes.ACC_INTERFACE | Opcodes.ACC_ANNOTATION)) != 0) {
        return null;
      }
      ProbeCounter counter = new ProbeCounter();
      reader.accept(new ClassProbesAdapter(counter, false), 0);
      int probeCount = counter.count;
      if (probeCount <= 0) {
        return null;
      }

      long classId = CRC64.classId(classfileBuffer);
      int classIdx = CtbRuntime.registerClass(classId, className, probeCount, classfileBuffer.clone());

      IProbeArrayStrategy strategy = new CtbProbeArrayStrategy(classIdx, probeCount > CtbRuntime.MAX_FAST_PROBES);
      ClassWriter writer = new ClassWriter(reader, 0) {
        @Override
        protected String getCommonSuperClass(String type1, String type2) {
          throw new IllegalStateException();
        }
      };
      ClassVisitor visitor = new ClassProbesAdapter(
          new ClassInstrumenter(strategy, writer),
          InstrSupport.needsFrames(version));
      reader.accept(visitor, ClassReader.EXPAND_FRAMES);
      return writer.toByteArray();
    } catch (Throwable t) {
      System.err.println("[ctb-java-coverage] instrumentation skipped for " + className + ": " + t.getMessage());
      return null;
    }
  }

  private static final class ProbeCounter extends ClassProbesVisitor {
    int count = 0;

    @Override
    public MethodProbesVisitor visitMethod(
        int access, String name, String desc, String signature, String[] exceptions) {
      return null;
    }

    @Override
    public void visitTotalProbeCount(int count) {
      this.count = count;
    }
  }

  /**
   * Stratégie ultra-compacte (5 à 8 octets de bytecode, maxStack +1) pour préserver l'inlining C2 :
   * {@code push classIdx; INVOKESTATIC CtbRuntime.getProbes(I)[Z; ASTORE var}.
   */
  private static final class CtbProbeArrayStrategy implements IProbeArrayStrategy {
    private final int classIdx;
    private final boolean large;

    CtbProbeArrayStrategy(int classIdx, boolean large) {
      this.classIdx = classIdx;
      this.large = large;
    }

    @Override
    public int storeInstance(MethodVisitor mv, boolean clinit, int variable) {
      InstrSupport.push(mv, classIdx);
      mv.visitMethodInsn(
          Opcodes.INVOKESTATIC,
          RUNTIME_INTERNAL,
          large ? "getProbesLarge" : "getProbes",
          "(I)[Z",
          false);
      mv.visitVarInsn(Opcodes.ASTORE, variable);
      return 1;
    }

    @Override
    public void addMembers(ClassVisitor cv, int probeCount) {
      // Aucun champ/méthode synthétique ajouté à la classe applicative
    }
  }
}
