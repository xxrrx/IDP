import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public final class ServerTest {
  private ServerTest() {}

  public static void main(String[] args) throws Exception {
    HttpServer server = Main.createServer(new InetSocketAddress("127.0.0.1", 0), "test-sha");
    server.start();
    try {
      String base = "http://127.0.0.1:" + server.getAddress().getPort();
      HttpClient client = HttpClient.newHttpClient();
      check(client, base + "/health", 200, "{\"status\":\"ok\"}");
      check(client, base + "/version", 200, "{\"version\":\"test-sha\"}");
      check(client, base + "/missing?token=never-log-this", 404, "{\"error\":\"not found\"}");
      System.out.println("Server tests passed");
    } finally {
      server.stop(0);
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
