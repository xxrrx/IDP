import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class Main {
  public static void main(String[] args) throws IOException {
    HttpServer server = createServer(new InetSocketAddress("0.0.0.0", 8080));
    server.start();
    System.out.println("Listening on 0.0.0.0:8080");
  }

  public static HttpServer createServer(InetSocketAddress address) throws IOException {
    HttpServer server = HttpServer.create(address, 0);
    server.createContext("/", Main::handle);
    return server;
  }

  private static void handle(HttpExchange exchange) throws IOException {
    if ("GET".equals(exchange.getRequestMethod())
        && "/".equals(exchange.getRequestURI().getPath())) {
      byte[] body = "Đang chạy runtime Java".getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
      exchange.sendResponseHeaders(200, body.length);
      try (var output = exchange.getResponseBody()) {
        output.write(body);
      }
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
  }
}
