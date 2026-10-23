import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public final class ServerTest {
  private ServerTest() {}

  public static void main(String[] args) throws Exception {
    Telemetry telemetry = new Telemetry("test-sha");
    HttpServer server = Main.createServer(new InetSocketAddress("127.0.0.1", 0), "test-sha", telemetry);
    HttpServer metrics = Main.createMetricsServer(new InetSocketAddress("127.0.0.1", 0), telemetry);
    server.start();
    metrics.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      HttpClient client = HttpClient.newHttpClient();
      check(client, base + "/health", 200, "{\"status\":\"ok\"}");
      check(client, base + "/version", 200, "{\"version\":\"test-sha\"}");
      check(client, base + "/missing?token=never-log-this", 404, "{\"error\":\"not found\"}");
      HttpResponse<String> metricsResponse = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + metrics.getAddress().getPort() + "/metrics")).build(),
          HttpResponse.BodyHandlers.ofString());
      String samples = metricsResponse.body();
      if (metricsResponse.statusCode() != 200 ||
          !samples.contains("service=\"app\",environment=\"development\",version=\"test-sha\",status=\"200\"} 1") ||
          !samples.contains("status=\"404\"} 1") ||
          !samples.contains("status=\"500\"} 0") ||
          !samples.contains("http_request_duration_seconds_bucket{") || samples.contains("never-log-this")) {
        throw new AssertionError("Unexpected metrics response");
      }
      System.out.println("Server tests passed");
    } finally {
      server.stop(0);
      metrics.stop(0);
    }
  }

  private static void check(HttpClient client, String url, int status, String body) throws Exception {
    HttpResponse<String> response = client.send(
        HttpRequest.newBuilder(URI.create(url)).build(), HttpResponse.BodyHandlers.ofString());
    if (response.statusCode() != status || !response.body().equals(body)) {
      throw new AssertionError("Unexpected response: " + url);
    }
  }
}
