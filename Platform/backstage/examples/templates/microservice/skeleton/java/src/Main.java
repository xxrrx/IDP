import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.TreeMap;

public final class Main {
  private static final double[] BUCKETS = {0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10};
  private static final Map<Integer, Sample> SAMPLES = new TreeMap<>();

  static {
    SAMPLES.put(500, new Sample());
  }

  private static final class Sample {
    int count;
    double sum;
    final int[] buckets = new int[BUCKETS.length];
  }

  public static void main(String[] args) throws IOException {
    HttpServer server = createServer(new InetSocketAddress("0.0.0.0", 8080));
    HttpServer metrics = createMetricsServer(new InetSocketAddress("0.0.0.0", 9090));
    server.start();
    metrics.start();
    System.out.println("Listening on 0.0.0.0:8080 and metrics on :9090");
  }

  public static HttpServer createServer(InetSocketAddress address) throws IOException {
    HttpServer server = HttpServer.create(address, 0);
    server.createContext("/", Main::handle);
    return server;
  }

  public static HttpServer createMetricsServer(InetSocketAddress address) throws IOException {
    HttpServer server = HttpServer.create(address, 0);
    server.createContext("/", Main::handleMetrics);
    return server;
  }

  private static String label(String value) {
    return value.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n");
  }

  private static synchronized void observe(int status, double seconds) {
    Sample sample = SAMPLES.computeIfAbsent(status, ignored -> new Sample());
    sample.count++;
    sample.sum += seconds;
    for (int index = 0; index < BUCKETS.length; index++) {
      if (seconds <= BUCKETS[index]) sample.buckets[index]++;
    }
  }

  private static synchronized String metricsText() {
    String labels = "app=\"" + label(System.getenv().getOrDefault("APP_NAME", "${{ values.appName }}"))
        + "\",service=\"" + label(System.getenv().getOrDefault("SERVICE_NAME", "${{ values.serviceName }}"))
        + "\",environment=\"" + label(System.getenv().getOrDefault("APP_ENVIRONMENT", "${{ values.environment }}"))
        + "\",version=\"" + label(System.getenv().getOrDefault("APP_VERSION", "unknown")) + "\"";
    StringBuilder text = new StringBuilder();
    text.append("# HELP http_requests_total Application HTTP requests excluding health probes.\n")
        .append("# TYPE http_requests_total counter\n");
    for (var entry : SAMPLES.entrySet()) {
      text.append("http_requests_total{").append(labels).append(",status=\"")
          .append(entry.getKey()).append("\"} ").append(entry.getValue().count).append('\n');
    }
    text.append("# HELP http_request_duration_seconds Application HTTP request duration.\n")
        .append("# TYPE http_request_duration_seconds histogram\n");
    for (var entry : SAMPLES.entrySet()) {
      String scoped = labels + ",status=\"" + entry.getKey() + "\"";
      Sample sample = entry.getValue();
      for (int index = 0; index < BUCKETS.length; index++) {
        text.append("http_request_duration_seconds_bucket{").append(scoped).append(",le=\"")
            .append(BUCKETS[index]).append("\"} ").append(sample.buckets[index]).append('\n');
      }
      text.append("http_request_duration_seconds_bucket{").append(scoped)
          .append(",le=\"+Inf\"} ").append(sample.count).append('\n');
      text.append("http_request_duration_seconds_sum{").append(scoped)
          .append("} ").append(sample.sum).append('\n');
      text.append("http_request_duration_seconds_count{").append(scoped)
          .append("} ").append(sample.count).append('\n');
    }
    return text.toString();
  }

  private static void handleMetrics(HttpExchange exchange) throws IOException {
    if (!"GET".equals(exchange.getRequestMethod())
        || !"/metrics".equals(exchange.getRequestURI().getPath())) {
      exchange.sendResponseHeaders(404, -1);
      exchange.close();
      return;
    }
    byte[] body = metricsText().getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    exchange.sendResponseHeaders(200, body.length);
    try (var output = exchange.getResponseBody()) {
      output.write(body);
    }
  }

  private static void handle(HttpExchange exchange) throws IOException {
    long started = System.nanoTime();
    if ("GET".equals(exchange.getRequestMethod())
        && "/".equals(exchange.getRequestURI().getPath())) {
      byte[] body = "Đang chạy runtime Java".getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
      exchange.sendResponseHeaders(200, body.length);
      try (var output = exchange.getResponseBody()) {
        output.write(body);
      }
      observe(200, (System.nanoTime() - started) / 1_000_000_000.0);
      return;
    }
    boolean healthy = "GET".equals(exchange.getRequestMethod())
        && "/health".equals(exchange.getRequestURI().getPath());
    int status = healthy ? 200 : 404;
    byte[] body = (healthy ? "{\"status\":\"ok\"}" : "{\"error\":\"not found\"}")
        .getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", "application/json");
    exchange.sendResponseHeaders(status, body.length);
    try (var output = exchange.getResponseBody()) {
      output.write(body);
    }
    if (!healthy) observe(status, (System.nanoTime() - started) / 1_000_000_000.0);
  }
}
