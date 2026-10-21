import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public final class HealthTest {
  public static void main(String[] args) throws Exception {
    HttpServer server = Main.createServer(new InetSocketAddress("127.0.0.1", 0));
    HttpServer metrics = Main.createMetricsServer(new InetSocketAddress("127.0.0.1", 0));
    server.start();
    metrics.start();
    try {
      int port = server.getAddress().getPort();
      HttpClient client = HttpClient.newHttpClient();
      HttpResponse<String> root = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/")).build(),
          HttpResponse.BodyHandlers.ofString());
      if (root.statusCode() != 200 || !"Đang chạy runtime Java".equals(root.body())) {
        throw new AssertionError("root did not show the runtime");
      }
      HttpResponse<String> health = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/health")).build(),
          HttpResponse.BodyHandlers.ofString());
      if (health.statusCode() != 200 || !health.body().contains("\"ok\"")) {
        throw new AssertionError("health endpoint failed");
      }
      HttpResponse<String> missing = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/missing")).build(),
          HttpResponse.BodyHandlers.ofString());
      if (missing.statusCode() != 404) {
        throw new AssertionError("unknown route did not return 404");
      }
      HttpResponse<String> telemetry = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + metrics.getAddress().getPort() + "/metrics")).build(),
          HttpResponse.BodyHandlers.ofString());
      if (telemetry.statusCode() != 200
          || !telemetry.body().contains("http_requests_total{app=\"")
          || !telemetry.body().contains("status=\"500\"} 0")
          || !telemetry.body().contains("le=\"+Inf\"}")) {
        throw new AssertionError("private metrics are missing");
      }
      System.out.println("Health endpoint tests passed");
    } finally {
      server.stop(0);
      metrics.stop(0);
    }
  }
}
