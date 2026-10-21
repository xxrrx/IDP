import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10)
_lock = threading.Lock()
# A zero 5xx series makes "no errors" distinguishable from no scrape.
_observations = {500: {"count": 0, "sum": 0.0, "buckets": [0] * len(BUCKETS)}}


def _label(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def _observe(status, seconds):
    with _lock:
        sample = _observations.setdefault(status, {"count": 0, "sum": 0.0, "buckets": [0] * len(BUCKETS)})
        sample["count"] += 1
        sample["sum"] += seconds
        for index, bound in enumerate(BUCKETS):
            if seconds <= bound:
                sample["buckets"][index] += 1


def _metrics():
    identity = {
        "app": os.getenv("APP_NAME", "${{ values.appName }}"),
        "service": os.getenv("SERVICE_NAME", "${{ values.serviceName }}"),
        "environment": os.getenv("APP_ENVIRONMENT", "${{ values.environment }}"),
        "version": os.getenv("APP_VERSION", "unknown"),
    }
    labels = ",".join(f'{key}="{_label(value)}"' for key, value in identity.items())
    lines = [
        "# HELP http_requests_total Application HTTP requests excluding health probes.",
        "# TYPE http_requests_total counter",
    ]
    with _lock:
        observations = {status: {"count": sample["count"], "sum": sample["sum"], "buckets": sample["buckets"][:]} for status, sample in _observations.items()}
    for status, sample in observations.items():
        lines.append(f'http_requests_total{{{labels},status="{status}"}} {sample["count"]}')
    lines.extend([
        "# HELP http_request_duration_seconds Application HTTP request duration.",
        "# TYPE http_request_duration_seconds histogram",
    ])
    for status, sample in observations.items():
        scoped = f'{labels},status="{status}"'
        for bound, count in zip(BUCKETS, sample["buckets"]):
            lines.append(f'http_request_duration_seconds_bucket{{{scoped},le="{bound}"}} {count}')
        lines.append(f'http_request_duration_seconds_bucket{{{scoped},le="+Inf"}} {sample["count"]}')
        lines.append(f'http_request_duration_seconds_sum{{{scoped}}} {sample["sum"]}')
        lines.append(f'http_request_duration_seconds_count{{{scoped}}} {sample["count"]}')
    return ("\n".join(lines) + "\n").encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        started = time.monotonic()
        if self.path == "/":
            status, body, content_type = 200, "Đang chạy runtime Python".encode("utf-8"), "text/plain; charset=utf-8"
        elif self.path == "/health":
            status, body, content_type = 200, b'{"status":"ok"}', "application/json"
        else:
            status, body, content_type = 404, b'{"error":"not found"}', "application/json"
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        if self.path != "/health":
            _observe(status, time.monotonic() - started)


class MetricsHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/metrics":
            self.send_error(404)
            return
        body = _metrics()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    metrics_server = ThreadingHTTPServer(("0.0.0.0", 9090), MetricsHandler)
    threading.Thread(target=metrics_server.serve_forever, daemon=True).start()
    print("Listening on 0.0.0.0:8080 and metrics on :9090", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
