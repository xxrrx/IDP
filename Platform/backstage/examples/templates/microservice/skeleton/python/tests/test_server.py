import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import urlopen

from src.server import Handler


class HealthTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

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


if __name__ == "__main__":
    unittest.main()
