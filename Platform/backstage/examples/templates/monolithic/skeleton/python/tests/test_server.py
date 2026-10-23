import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import urlopen

from src.server import Telemetry, create_handler, create_metrics_handler


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.logs = []
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), create_handler(
            "test-sha", lambda event, **fields: cls.logs.append({"event": event, **fields})
        ))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def test_health_and_version(self):
        with urlopen(self.base + "/health") as response:
            self.assertEqual(json.load(response), {"status": "ok"})
        with urlopen(self.base + "/version") as response:
            self.assertEqual(json.load(response), {"version": "test-sha"})

    def test_unknown_route_does_not_log_query(self):
        with self.assertRaises(HTTPError) as result:
            urlopen(self.base + "/missing?token=never-log-this")
        self.assertEqual(result.exception.code, 404)
        self.assertNotIn("never-log-this", json.dumps(self.logs))

    def test_metrics_count_requests_but_not_health_probes(self):
        telemetry = Telemetry("test-sha")
        app = ThreadingHTTPServer(("127.0.0.1", 0), create_handler("test-sha", lambda *_args, **_fields: None, telemetry))
        metrics = ThreadingHTTPServer(("127.0.0.1", 0), create_metrics_handler(telemetry))
        threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in (app, metrics)]
        for thread in threads:
            thread.start()
        try:
            base = f"http://127.0.0.1:{app.server_port}"
            urlopen(base + "/health").close()
            urlopen(base + "/").close()
            with self.assertRaises(HTTPError):
                urlopen(base + "/missing?token=never-log-this")
            with urlopen(f"http://127.0.0.1:{metrics.server_port}/metrics") as response:
                body = response.read().decode()
            self.assertIn('service="app",environment="development",version="test-sha",status="200"} 1', body)
            self.assertIn('status="404"} 1', body)
            self.assertIn('status="500"} 0', body)
            self.assertIn("http_request_duration_seconds_bucket{", body)
            self.assertNotIn("never-log-this", body)
        finally:
            for server in (app, metrics):
                server.shutdown()
                server.server_close()
            for thread in threads:
                thread.join()


if __name__ == "__main__":
    unittest.main()
