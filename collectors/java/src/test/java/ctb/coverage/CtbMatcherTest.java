package ctb.coverage;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class CtbMatcherTest {

  @Test
  void simplePackagePrefixMatchesPackageAndSubpackagesOnly() {
    CtbMatcher m = CtbMatcher.compile("demo.budget", null);
    assertTrue(m.hasIncludes());
    assertTrue(m.matches("demo/budget"));
    assertTrue(m.matches("demo/budget/BudgetService"));
    assertTrue(m.matches("demo/budget/sub/DeepService"));
    assertFalse(m.matches("demo/budget2/OtherService"));
    assertFalse(m.matches("org/springframework/web/DispatcherServlet"));
  }

  @Test
  void doubleStarSubtreeMatchesNestedClasses() {
    CtbMatcher m = CtbMatcher.compile("demo.budget.**", null);
    assertTrue(m.matches("demo/budget/BudgetService"));
    assertTrue(m.matches("demo/budget/a/b/c/Service"));
    assertFalse(m.matches("demo/budget"));
    assertFalse(m.matches("demo/budget2/Service"));
  }

  @Test
  void singleStarMatchesSingleSegmentOnly() {
    CtbMatcher m = CtbMatcher.compile("demo.budget.*", null);
    assertTrue(m.matches("demo/budget/BudgetService"));
    assertFalse(m.matches("demo/budget/sub/BudgetService"));
    assertFalse(m.matches("demo/budget"));
  }

  @Test
  void excludesViaBangAndExcludeParam() {
    CtbMatcher m = CtbMatcher.compile("demo.budget.**;!demo.budget.model.*", "demo.budget.config.**; !demo.budget.generated");
    assertTrue(m.matches("demo/budget/service/BudgetService"));
    assertTrue(m.matches("demo/budget/model/sub/AllowedNested"));
    assertFalse(m.matches("demo/budget/model/BudgetDto"));
    assertFalse(m.matches("demo/budget/config/SecurityConfig"));
    assertFalse(m.matches("demo/budget/config/nested/DbConfig"));
    assertFalse(m.matches("demo/budget/generated/GenClass"));
  }

  @Test
  void complexGlobsWithDoubleStarSlashAndQuestionMark() {
    CtbMatcher m = CtbMatcher.compile("demo.budget.**.Budget?Service,demo/payments/*/Handler*", null);
    assertTrue(m.matches("demo/budget/Budget1Service"));
    assertTrue(m.matches("demo/budget/a/b/BudgetXService"));
    assertFalse(m.matches("demo/budget/Budget12Service"));
    assertTrue(m.matches("demo/payments/v1/HandlerCard"));
    assertFalse(m.matches("demo/payments/v1/sub/HandlerCard"));
    assertFalse(m.matches("org/apache/catalina/core/ApplicationFilterChain"));
  }

  @Test
  void regexRulesAndInvalidRegexAreHandledCleanly() {
    CtbMatcher m = CtbMatcher.compile("/^demo/budget/.*Service$/,/[unclosed/", "/Internal$/");
    assertTrue(m.hasIncludes());
    assertTrue(m.matches("demo/budget/OrderService"));
    assertTrue(m.matches("demo/budget/sub/PaymentService"));
    assertFalse(m.matches("demo/budget/OrderController"));
    assertFalse(m.matches("demo/budget/OrderServiceInternal"));
  }

  @Test
  void emptyAndNullInputsAreSafe() {
    CtbMatcher empty = CtbMatcher.compile(" , ; ", null);
    assertFalse(empty.hasIncludes());
    assertFalse(empty.matches("demo/budget/Foo"));

    CtbMatcher m = CtbMatcher.compile("demo.budget.**", null);
    assertFalse(m.matches(null));
    assertFalse(m.matches(""));
    assertTrue(m.describe().contains("includes="));
  }
}
