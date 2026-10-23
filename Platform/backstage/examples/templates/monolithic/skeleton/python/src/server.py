import json
import os
import signal
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10)


def escape_label(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


class Telemetry:
    def __init__(self, version):
        self.identity = {
            "app": os.getenv("APP_NAME", "local-app"),
            "service": "app",
            "environment": os.getenv("APP_ENVIRONMENT", "development"),
            "version": version,
        }
        self.lock = threading.Lock()
        self.observations = {500: {"count": 0, "sum": 0.0, "buckets": [0] * len(BUCKETS)}}

    def observe(self, status, seconds):
        with self.lock:
            sample = self.observations.setdefault(
                status, {"count": 0, "sum": 0.0, "buckets": [0] * len(BUCKETS)}
            )
            sample["count"] += 1
            sample["sum"] += seconds
            for index, bound in enumerate(BUCKETS):
                if seconds <= bound:
                    sample["buckets"][index] += 1

    def render(self):
        labels = ",".join(f'{key}="{escape_label(value)}"' for key, value in self.identity.items())
        lines = [
            "# HELP http_requests_total Application HTTP requests excluding health probes.",
            "# TYPE http_requests_total counter",
        ]
        with self.lock:
            samples = {status: {"count": value["count"], "sum": value["sum"],
                                "buckets": value["buckets"][:]} for status, value in self.observations.items()}
        for status, value in samples.items():
            lines.append(f'http_requests_total{{{labels},status="{status}"}} {value["count"]}')
        lines += [
            "# HELP http_request_duration_seconds Application HTTP request duration.",
            "# TYPE http_request_duration_seconds histogram",
        ]
        for status, value in samples.items():
            scoped = f'{labels},status="{status}"'
            for bound, count in zip(BUCKETS, value["buckets"]):
                lines.append(f'http_request_duration_seconds_bucket{{{scoped},le="{bound}"}} {count}')
            lines.append(f'http_request_duration_seconds_bucket{{{scoped},le="+Inf"}} {value["count"]}')
            lines.append(f'http_request_duration_seconds_sum{{{scoped}}} {value["sum"]}')
            lines.append(f'http_request_duration_seconds_count{{{scoped}}} {value["count"]}')
        return ("\n".join(lines) + "\n").encode()


def create_metrics_handler(telemetry):
    class MetricsHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/metrics":
                self.send_error(404)
                return
            body = telemetry.render()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, _format, *_args):
            pass

    return MetricsHandler


def create_handler(version=None, logger=None, telemetry=None):
    version = version or os.getenv("APP_VERSION", "dev")
    telemetry = telemetry or Telemetry(version)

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
            emit("http_request", **telemetry.identity, requestId=request_id, method="GET", status=status,
                 durationMs=round((time.monotonic() - started) * 1000, 2))
            if route != "/health":
                telemetry.observe(status, time.monotonic() - started)

        def log_message(self, _format, *_args):
            # Default BaseHTTPRequestHandler logging includes the query string.
            pass

    return Handler


def main():
    port = int(os.getenv("PORT", "8080"))
    metrics_port = int(os.getenv("METRICS_PORT", "9090"))
    if not 1 <= port <= 65535:
        raise ValueError("PORT must be between 1 and 65535")
    if not 1 <= metrics_port <= 65535 or metrics_port == port:
        raise ValueError("METRICS_PORT must differ from PORT and be between 1 and 65535")
    version = os.getenv("APP_VERSION", "dev")
    telemetry = Telemetry(version)
    server = ThreadingHTTPServer(("0.0.0.0", port), create_handler(version, telemetry=telemetry))
    metrics_server = ThreadingHTTPServer(("0.0.0.0", metrics_port), create_metrics_handler(telemetry))
    metrics_thread = threading.Thread(target=metrics_server.serve_forever, daemon=True)
    metrics_thread.start()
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
        metrics_server.shutdown()
        metrics_server.server_close()
        metrics_thread.join()
        print(json.dumps({"event": "stopped"}), flush=True)


if __name__ == "__main__":
    main()
