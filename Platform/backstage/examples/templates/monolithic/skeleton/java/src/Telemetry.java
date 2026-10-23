import java.util.Map;
import java.util.TreeMap;

final class Telemetry {
  private static final double[] BUCKETS = {0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10};

  private static final class Sample {
    long count;
    double sum;
    final long[] buckets = new long[BUCKETS.length];
  }

  final String app = System.getenv().getOrDefault("APP_NAME", "local-app");
  final String service = "app";
  final String environment = System.getenv().getOrDefault("APP_ENVIRONMENT", "development");
  final String version;
  private final Map<Integer, Sample> observations = new TreeMap<>();

  Telemetry(String version) {
    this.version = version;
    observations.put(500, new Sample());
  }

  synchronized void observe(int status, double seconds) {
    Sample sample = observations.computeIfAbsent(status, ignored -> new Sample());
    sample.count++;
    sample.sum += seconds;
    for (int index = 0; index < BUCKETS.length; index++) {
      if (seconds <= BUCKETS[index]) sample.buckets[index]++;
    }
  }

  static String escape(String value) {
    return value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n");
  }

  synchronized String render() {
    String labels = "app=\"" + escape(app) + "\",service=\"" + escape(service)
        + "\",environment=\"" + escape(environment) + "\",version=\"" + escape(version) + "\"";
    StringBuilder result = new StringBuilder();
    result.append("# HELP http_requests_total Application HTTP requests excluding health probes.\n")
        .append("# TYPE http_requests_total counter\n");
    for (var entry : observations.entrySet()) {
      result.append("http_requests_total{").append(labels).append(",status=\"")
          .append(entry.getKey()).append("\"} ").append(entry.getValue().count).append('\n');
    }
    result.append("# HELP http_request_duration_seconds Application HTTP request duration.\n")
        .append("# TYPE http_request_duration_seconds histogram\n");
    for (var entry : observations.entrySet()) {
      Sample sample = entry.getValue();
      String scoped = labels + ",status=\"" + entry.getKey() + "\"";
      for (int index = 0; index < BUCKETS.length; index++) {
        result.append("http_request_duration_seconds_bucket{").append(scoped)
            .append(",le=\"").append(BUCKETS[index]).append("\"} ")
            .append(sample.buckets[index]).append('\n');
      }
      result.append("http_request_duration_seconds_bucket{").append(scoped)
          .append(",le=\"+Inf\"} ").append(sample.count).append('\n');
      result.append("http_request_duration_seconds_sum{").append(scoped)
          .append("} ").append(sample.sum).append('\n');
      result.append("http_request_duration_seconds_count{").append(scoped)
          .append("} ").append(sample.count).append('\n');
    }
    return result.toString();
  }
}
