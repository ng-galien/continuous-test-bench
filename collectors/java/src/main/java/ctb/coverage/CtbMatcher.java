package ctb.coverage;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Filtre commun d'inclusion / exclusion pour l'agent Java CTB.
 *
 * Optimisé pour le classloading (10 000+ classes Spring Boot) :
 * - fast-path sans regex ni allocation {@code Matcher} pour les préfixes simples, {@code **},
 *   {@code *} mono-segment et préfixes littéraux de globs complexes ;
 * - repli regex uniquement quand le préfixe littéral correspond (ou pour une règle {@code /regex/}).
 *
 * Syntaxe des règles (séparées par {@code ,} ou {@code ;}) :
 * - préfixe {@code !} : règle d'exclusion ;
 * - {@code /regex/} : expression régulière Java appliquée au nom interne ({@code demo/budget/service/BudgetService}) ;
 * - wildcards {@code *} (segment sans {@code /}), {@code **} (tout sous-paquet), {@code ?} (un caractère hors {@code /}),
 *   points {@code .} normalisés en {@code /} ;
 * - préfixe simple (ex: {@code demo.budget} ou {@code demo/budget}) : correspond au paquet et à tous ses sous-paquets.
 */
public final class CtbMatcher {
  private sealed interface Rule
      permits AlwaysTrueRule, PackagePrefixRule, StartsWithRule, SingleLevelRule, PrefixedRegexRule, RegexRule {
    boolean matches(String internalClassName);

    String label();
  }

  private static final class AlwaysTrueRule implements Rule {
    static final AlwaysTrueRule INSTANCE = new AlwaysTrueRule();

    @Override
    public boolean matches(String internalClassName) {
      return true;
    }

    @Override
    public String label() {
      return "**";
    }
  }

  /** Correspond à {@code ^prefix(?:$|/)} sans regex ni allocation. */
  private static final class PackagePrefixRule implements Rule {
    private final String prefix;
    private final String prefixSlash;

    PackagePrefixRule(String prefix) {
      this.prefix = prefix;
      this.prefixSlash = prefix + "/";
    }

    @Override
    public boolean matches(String internalClassName) {
      return internalClassName.startsWith(prefixSlash) || internalClassName.equals(prefix);
    }

    @Override
    public String label() {
      return prefix;
    }
  }

  /** Correspond à {@code ^prefix.*$} (ex: {@code demo.budget.**} -> {@code demo/budget/}). */
  private static final class StartsWithRule implements Rule {
    private final String prefix;
    private final String display;

    StartsWithRule(String prefix, String display) {
      this.prefix = prefix;
      this.display = display;
    }

    @Override
    public boolean matches(String internalClassName) {
      return internalClassName.startsWith(prefix);
    }

    @Override
    public String label() {
      return display;
    }
  }

  /** Correspond à {@code ^prefix[^/]*$} (ex: {@code demo.budget.*} -> {@code demo/budget/}, aucun {@code /} après). */
  private static final class SingleLevelRule implements Rule {
    private final String prefix;
    private final String display;

    SingleLevelRule(String prefix, String display) {
      this.prefix = prefix;
      this.display = display;
    }

    @Override
    public boolean matches(String internalClassName) {
      return internalClassName.startsWith(prefix) && internalClassName.indexOf('/', prefix.length()) < 0;
    }

    @Override
    public String label() {
      return display;
    }
  }

  /** Glob complexe avec rejet instantané par préfixe littéral avant évaluation regex. */
  private static final class PrefixedRegexRule implements Rule {
    private final String literalPrefix;
    private final Pattern pattern;

    PrefixedRegexRule(String literalPrefix, Pattern pattern) {
      this.literalPrefix = literalPrefix;
      this.pattern = pattern;
    }

    @Override
    public boolean matches(String internalClassName) {
      return internalClassName.startsWith(literalPrefix) && pattern.matcher(internalClassName).find();
    }

    @Override
    public String label() {
      return pattern.pattern();
    }
  }

  private static final class RegexRule implements Rule {
    private final Pattern pattern;

    RegexRule(Pattern pattern) {
      this.pattern = pattern;
    }

    @Override
    public boolean matches(String internalClassName) {
      return pattern.matcher(internalClassName).find();
    }

    @Override
    public String label() {
      return "/" + pattern.pattern() + "/";
    }
  }

  private final Rule[] includes;
  private final Rule[] excludes;

  private CtbMatcher(Rule[] includes, Rule[] excludes) {
    this.includes = includes;
    this.excludes = excludes;
  }

  public static CtbMatcher compile(String includeRaw, String excludeRaw) {
    List<Rule> includes = new ArrayList<>();
    List<Rule> excludes = new ArrayList<>();

    if (includeRaw != null) {
      for (String part : includeRaw.split("[,;]")) {
        String trimmed = part.trim();
        if (trimmed.isEmpty()) continue;
        if (trimmed.startsWith("!")) {
          Rule r = compileRule(trimmed.substring(1));
          if (r != null) excludes.add(r);
        } else {
          Rule r = compileRule(trimmed);
          if (r != null) includes.add(r);
        }
      }
    }

    if (excludeRaw != null) {
      for (String part : excludeRaw.split("[,;]")) {
        String trimmed = part.trim();
        if (trimmed.isEmpty()) continue;
        if (trimmed.startsWith("!")) trimmed = trimmed.substring(1);
        Rule r = compileRule(trimmed);
        if (r != null) excludes.add(r);
      }
    }

    return new CtbMatcher(includes.toArray(Rule[]::new), excludes.toArray(Rule[]::new));
  }

  public boolean hasIncludes() {
    return includes.length > 0;
  }

  public boolean matches(String internalClassName) {
    if (internalClassName == null || internalClassName.isEmpty() || includes.length == 0) {
      return false;
    }
    boolean ok = false;
    for (Rule r : includes) {
      if (r.matches(internalClassName)) {
        ok = true;
        break;
      }
    }
    if (!ok) return false;
    for (Rule r : excludes) {
      if (r.matches(internalClassName)) return false;
    }
    return true;
  }

  public String describe() {
    String inc = Arrays.stream(includes).map(Rule::label).toList().toString();
    if (excludes.length == 0) {
      return "includes=" + inc;
    }
    String exc = Arrays.stream(excludes).map(Rule::label).toList().toString();
    return "includes=" + inc + " excludes=" + exc;
  }

  private static Rule compileRule(String raw) {
    String pattern = raw.trim();
    if (pattern.isEmpty()) return null;
    if (pattern.length() >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
      try {
        return new RegexRule(Pattern.compile(pattern.substring(1, pattern.length() - 1)));
      } catch (Exception e) {
        System.err.println("[ctb-java-coverage] invalid regex ignored: " + pattern + " (" + e.getMessage() + ")");
        return null;
      }
    }

    pattern = pattern.replace('\\', '/').replace('.', '/');
    while (pattern.startsWith("/")) pattern = pattern.substring(1);
    if (pattern.isEmpty()) return null;

    int firstStar = pattern.indexOf('*');
    int firstQ = pattern.indexOf('?');
    if (firstStar < 0 && firstQ < 0) {
      while (pattern.endsWith("/")) pattern = pattern.substring(0, pattern.length() - 1);
      if (pattern.isEmpty()) return null;
      return new PackagePrefixRule(pattern);
    }

    int firstWild = (firstStar < 0) ? firstQ : (firstQ < 0 ? firstStar : Math.min(firstStar, firstQ));
    String literalPrefix = pattern.substring(0, firstWild);

    // Fast-path : `**` seul ou `<prefix>**` (sans autre wildcard)
    if (firstQ < 0 && firstStar == pattern.length() - 2 && pattern.charAt(pattern.length() - 1) == '*') {
      if (literalPrefix.isEmpty()) {
        return AlwaysTrueRule.INSTANCE;
      }
      return new StartsWithRule(literalPrefix, pattern);
    }

    // Fast-path : `<prefix>*` mono-segment (sans autre wildcard)
    if (firstQ < 0 && firstStar == pattern.length() - 1) {
      return new SingleLevelRule(literalPrefix, pattern);
    }

    // Glob complexe : compile en regex et conserve le préfixe littéral pour rejet instantané
    StringBuilder re = new StringBuilder(pattern.length() + 16);
    re.append('^');
    for (int i = 0; i < pattern.length(); i++) {
      char ch = pattern.charAt(i);
      if (ch == '*' && i + 1 < pattern.length() && pattern.charAt(i + 1) == '*') {
        if (i + 2 < pattern.length() && pattern.charAt(i + 2) == '/') {
          re.append("(?:.*/)?");
          i += 2;
        } else {
          re.append(".*");
          i += 1;
        }
      } else if (ch == '*') {
        re.append("[^/]*");
      } else if (ch == '?') {
        re.append("[^/]");
      } else if ("\\.^$|()[]{}+".indexOf(ch) >= 0) {
        re.append('\\').append(ch);
      } else {
        re.append(ch);
      }
    }
    re.append('$');
    Pattern compiled = Pattern.compile(re.toString());
    return literalPrefix.isEmpty() ? new RegexRule(compiled) : new PrefixedRegexRule(literalPrefix, compiled);
  }
}
