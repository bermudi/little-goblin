#!/usr/bin/env python3
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

LOGIN_PAGE = (
    "<!doctype html><title>fixture login</title>"
    '<form method="post" action="/auth">'
    '<input name="user" type="text">'
    '<input name="password" type="password">'
    '<button type="submit">Sign in</button>'
    "</form>"
)
SIGNED_IN_PAGE = (
    "<!doctype html><title>fixture home</title>"
    "<h1>signed in</h1><p>fixture home</p>"
)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass

    def do_GET(self) -> None:
        if urlparse(self.path).path == "/login":
            self._send(LOGIN_PAGE)
        else:
            self._send("not found", 404)

    def do_POST(self) -> None:
        if urlparse(self.path).path != "/auth":
            self._send("not found", 404)
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length > 0:
            self.rfile.read(length)
        self._send(SIGNED_IN_PAGE)

    def _send(self, body: str, status: int = 200) -> None:
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8123
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
