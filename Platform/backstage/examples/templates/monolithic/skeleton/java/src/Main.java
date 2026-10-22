import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.Executors;

public final class Main {
  private Main() {}

  static HttpServer createServer(InetSocketAddress address, String version) throws IOException {
    HttpServer server = HttpServer.create(address, 0);
    server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
    server.createContext("/", exchange -> handle(exchange, version));
    return server;
  }

  private static void handle(HttpExchange exchange, String version) throws IOException {
    long started = System.nanoTime();
    String requestId = UUID.randomUUID().toString();
    String route = exchange.getRequestURI().getPath();
    int status;
    String body;
    String contentType;
    if (exchange.getRequestMethod().equals("GET") && route.equals("/")) {
      status = 200;
      body = "Đang chạy ứng dụng Monolithic";
      contentType = "text/plain; charset=utf-8";
    } else if (exchange.getRequestMethod().equals("GET") && route.equals("/health")) {
      status = 200;
      body = "{\"status\":\"ok\"}";
      contentType = "application/json";
    } else if (exchange.getRequestMethod().equals("GET") && route.equals("/version")) {
      status = 200;
      body = "{\"version\":\"" + version + "\"}";
      contentType = "application/json";
    } else {
      status = 404;
      body = "{\"error\":\"not found\"}";
      contentType = "application/json";
    }
    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", contentType);
    exchange.getResponseHeaders().set("X-Request-Id", requestId);
    exchange.sendResponseHeaders(status, bytes.length);
    try (var output = exchange.getResponseBody()) {
      output.write(bytes);
    }
    long durationMs = (System.nanoTime() - started) / 1_000_000;
    // Query strings and headers are deliberately excluded from logs.
    System.out.printf("{\"timestamp\":\"%s\",\"severity\":\"info\",\"event\":\"http_request\",\"requestId\":\"%s\",\"status\":%d,\"durationMs\":%d}%n",
        Instant.now(), requestId, status, durationMs);
  }

  public static void main(String[] args) throws Exception {
    int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
    if (port < 1 || port > 65535) throw new IllegalArgumentException("PORT must be between 1 and 65535");
    String version = System.getenv().getOrDefault("APP_VERSION", "dev");
    HttpServer server = createServer(new InetSocketAddress("0.0.0.0", port), version);
    Runtime.getRuntime().addShutdownHook(new Thread(() -> {
      server.stop(3);
      System.out.println("{\"event\":\"stopped\"}");
    }));
    server.start();
    System.out.printf("{\"event\":\"started\",\"port\":%d,\"version\":\"%s\"}%n", port, version);
  }
}
