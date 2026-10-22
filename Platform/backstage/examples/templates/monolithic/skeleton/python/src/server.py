import json
import os
import signal
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def create_handler(version=None, logger=None):
    version = version or os.getenv("APP_VERSION", "dev")

    def log(event, **fields):
        print(json.dumps({"timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                          "severity": "info", "event": event, **fields}), flush=True)

    emit = logger or log

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            started = time.monotonic()
            request_id = str(uuid.uuid4())
            route = self.path.split("?", 1)[0]
            if route == "/":
                status, body, content_type = 200, "Đang chạy ứng dụng Monolithic".encode(), "text/plain; charset=utf-8"
            elif route == "/health":
                status, body, content_type = 200, b'{"status":"ok"}', "application/json"
            elif route == "/version":
                status, body, content_type = 200, json.dumps({"version": version}, separators=(",", ":")).encode(), "application/json"
            else:
                status, body, content_type = 404, b'{"error":"not found"}', "application/json"
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Request-Id", request_id)
            self.end_headers()
            self.wfile.write(body)
            emit("http_request", requestId=request_id, method="GET", status=status,
                 durationMs=round((time.monotonic() - started) * 1000, 2))

        def log_message(self, _format, *_args):
            # Default BaseHTTPRequestHandler logging includes the query string.
            pass

    return Handler


def main():
    port = int(os.getenv("PORT", "8080"))
    if not 1 <= port <= 65535:
        raise ValueError("PORT must be between 1 and 65535")
    server = ThreadingHTTPServer(("0.0.0.0", port), create_handler())
    stopping = threading.Event()

    def stop(_signal, _frame):
        if not stopping.is_set():
            stopping.set()
            threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(json.dumps({"event": "started", "port": port, "version": os.getenv("APP_VERSION", "dev")}), flush=True)
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        server.server_close()
        print(json.dumps({"event": "stopped"}), flush=True)


if __name__ == "__main__":
    main()
