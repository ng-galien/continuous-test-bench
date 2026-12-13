package demo.sample;

import java.util.ArrayList;
import java.util.List;
import java.util.function.IntUnaryOperator;

/**
 * Classe cible Java 21 riche en constructions de contrôle de flux pour vérifier
 * la parité exacte ligne-par-ligne entre {@code CtbClassMap} et JaCoCo {@code Analyzer}.
 */
public class Java21SampleTarget {

  public record Order(String id, int amount) {
    public Order {
      if (id == null || id.isBlank()) {
        throw new IllegalArgumentException("blank id");
      }
      if (amount < 0) {
        amount = 0;
      }
    }

    public boolean isLarge() {
      return amount >= 100;
    }
  }

  public static final class Resource implements AutoCloseable {
    private boolean closed;

    public int readValue(int seed) {
      return seed * 2 + 1;
    }

    @Override
    public void close() {
      closed = true;
    }

    public boolean isClosed() {
      return closed;
    }
  }

  public static final class Helper {
    public int combine(int a, int b) {
      if (a > b) {
        return a - b;
      }
      return a + b;
    }
  }

  private final Helper helper = new Helper();

  public String classify(Object input) {
    return switch (input) {
      case null -> "null";
      case Order o when o.isLarge() -> "large:" + o.id();
      case Order o -> "small:" + o.id();
      case Integer i when i > 0 -> "pos:" + i;
      case Integer i -> "nonpos:" + i;
      case String s when s.length() > 3 -> "long:" + s;
      case String s -> "short:" + s;
      default -> "other";
    };
  }

  public int sumPositive(List<Integer> values) {
    int total = 0;
    for (int v : values) {
      if (v <= 0) {
        continue;
      }
      total += v;
    }
    return total;
  }

  public int computeWithTryCatchFinally(int divisor, boolean useLambda) {
    int result = 0;
    try (Resource res = new Resource()) {
      int base = res.readValue(10);
      if (useLambda) {
        IntUnaryOperator op = x -> x + 5;
        base = op.applyAsInt(base);
      }
      result = base / divisor;
    } catch (ArithmeticException e) {
      result = -1;
    } finally {
      result += 1;
    }
    return result;
  }

  public int overloaded(int x) {
    return helper.combine(x, 3);
  }

  public int overloaded(int x, int y) {
    List<Integer> list = new ArrayList<>();
    for (int i = 0; i < y; i++) {
      list.add(x + i);
    }
    return sumPositive(list);
  }
}
