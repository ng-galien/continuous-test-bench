package ctb.coverage;

import java.io.File;
import java.lang.instrument.Instrumentation;
import java.net.URL;
import java.util.jar.JarFile;

/**
 * Agent Java 21 minimaliste pour la couverture ligne-par-ligne CTB, corrélée au W3C traceparent.
 *
 * Activation :
 *   JAVA_TOOL_OPTIONS="-javaagent:/opt/ctb-coverage/ctb-java-coverage-agent.jar"
 *   CTB_COVERAGE_URL="http://banc-distant:4471/v1/coverage"
 *   CTB_COVERAGE_INCLUDE="demo.budget.**;!demo.budget.model.*"   (ou CTB_COVERAGE_PACKAGES, wildcards ou regex)
 *   CTB_COVERAGE_EXCLUDE="demo.budget.config.**"                 (optionnel, wildcards ou regex)
 *   CTB_COVERAGE_SERVICE="budget-api"                            (optionnel, repli sur OTEL_SERVICE_NAME)
 *   CTB_COVERAGE_FLUSH_MS="200"                                  (optionnel, minimum 50 ms)
 *   CTB_COVERAGE_GZIP="true"                                     (optionnel, défaut true au-delà de 1 Ko)
 */
public final class CtbCoverageAgent {
  private CtbCoverageAgent() {}

  public static void premain(String agentArgs, Instrumentation inst) {
    try {
      String url = envOrArg("CTB_COVERAGE_URL", agentArgs, "url");
      if (url == null || url.isBlank()) {
        return;
      }

      // Attacher le JAR au BootstrapClassLoader AVANT de charger CtbMatcher / CtbRuntime / CtbTransformer / CtbExporter
      // pour garantir un classloader unique (évite tout split AppClassLoader vs BootstrapClassLoader).
      try {
        URL location = CtbCoverageAgent.class.getProtectionDomain().getCodeSource().getLocation();
        File jarFile = new File(location.toURI());
        if (jarFile.isFile()) {
          inst.appendToBootstrapClassLoaderSearch(new JarFile(jarFile));
        }
      } catch (Throwable t) {
        System.err.println("[ctb-java-coverage] bootstrap jar attach failed: " + t.getMessage());
        return;
      }

      String rawInclude = envOrArg("CTB_COVERAGE_INCLUDE", agentArgs, "include");
      if (rawInclude == null || rawInclude.isBlank()) {
        rawInclude = envOrArg("CTB_COVERAGE_PACKAGES", agentArgs, "packages");
      }
      String rawExclude = envOrArg("CTB_COVERAGE_EXCLUDE", agentArgs, "exclude");
      CtbMatcher matcher = CtbMatcher.compile(rawInclude, rawExclude);
      if (!matcher.hasIncludes()) {
        System.err.println("[ctb-java-coverage] CTB_COVERAGE_INCLUDE (ou CTB_COVERAGE_PACKAGES) absent : agent inactif.");
        return;
      }

      String service = envOrArg("CTB_COVERAGE_SERVICE", agentArgs, "service");
      if (service == null || service.isBlank()) {
        service = System.getenv("OTEL_SERVICE_NAME");
      }
      if (service == null || service.isBlank()) {
        service = "java-service";
      }

      long flushMs = 200L;
      String rawFlush = envOrArg("CTB_COVERAGE_FLUSH_MS", agentArgs, "flushMs");
      if (rawFlush != null && !rawFlush.isBlank()) {
        try {
          flushMs = Math.max(50L, Long.parseLong(rawFlush.trim()));
        } catch (NumberFormatException ignored) {}
      }

      boolean gzipEnabled = true;
      String rawGzip = envOrArg("CTB_COVERAGE_GZIP", agentArgs, "gzip");
      if (rawGzip != null && !rawGzip.isBlank()) {
        gzipEnabled = !"false".equalsIgnoreCase(rawGzip.trim()) && !"0".equals(rawGzip.trim());
      }

      new CtbExporter(url.trim(), service.trim(), flushMs, gzipEnabled);
      inst.addTransformer(new CtbTransformer(matcher), false);
      System.out.println(
          "[ctb-java-coverage] active for service=" + service.trim() + " " + matcher.describe() + " -> " + url.trim());
    } catch (Throwable t) {
      // Protection absolue : une erreur dans l'agent ne doit jamais empêcher la JVM de démarrer
      System.err.println("[ctb-java-coverage] agent disabled after startup error: " + t.getClass().getSimpleName() + ": " + t.getMessage());
    }
  }

  private static String envOrArg(String envName, String agentArgs, String argKey) {
    if (agentArgs != null && !agentArgs.isBlank()) {
      for (String token : agentArgs.split(",")) {
        int eq = token.indexOf('=');
        if (eq > 0 && token.substring(0, eq).trim().equals(argKey)) {
          return token.substring(eq + 1).trim();
        }
      }
    }
    return System.getenv(envName);
  }
}
