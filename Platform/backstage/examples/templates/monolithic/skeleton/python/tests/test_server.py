import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import urlopen

from src.server import create_handler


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


if __name__ == "__main__":
    unittest.main()
