import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import urlopen

from src.server import Handler, MetricsHandler


class HealthTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.metrics = ThreadingHTTPServer(("127.0.0.1", 0), MetricsHandler)
        cls.metrics_thread = threading.Thread(target=cls.metrics.serve_forever, daemon=True)
        cls.metrics_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        cls.metrics.shutdown()
        cls.metrics.server_close()
        cls.metrics_thread.join()

    def test_health(self):
        with urlopen(f"http://127.0.0.1:{self.server.server_port}/health") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(json.load(response), {"status": "ok"})

    def test_root_shows_runtime(self):
        with urlopen(f"http://127.0.0.1:{self.server.server_port}/") as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get_content_type(), "text/plain")
            self.assertEqual(response.read().decode("utf-8"), "Đang chạy runtime Python")

    def test_unknown_route(self):
        with self.assertRaises(HTTPError) as result:
            urlopen(f"http://127.0.0.1:{self.server.server_port}/missing")
        self.assertEqual(result.exception.code, 404)

    def test_private_metrics(self):
        with urlopen(f"http://127.0.0.1:{self.server.server_port}/") as response:
            self.assertEqual(response.status, 200)
        with urlopen(f"http://127.0.0.1:{self.metrics.server_port}/metrics") as response:
            body = response.read().decode("utf-8")
        self.assertIn('http_requests_total{app="', body)
        self.assertIn('status="200"}', body)
        self.assertIn('status="500"} 0', body)
        self.assertIn('le="+Inf"}', body)


if __name__ == "__main__":
    unittest.main()
