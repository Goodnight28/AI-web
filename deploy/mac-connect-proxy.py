"""Translate local HTTPS CONNECT requests to the SOCKS5 forward opened by SSH."""

import select
import socket
import struct
import sys
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


@contextmanager
def socks_connection(proxy_port, host, port):
    name = host.encode("idna")
    with socket.create_connection(("127.0.0.1", proxy_port), timeout=10) as remote:
        with remote.makefile("rb") as reply:
            remote.sendall(b"\x05\x01\x00")
            if reply.read(2) != b"\x05\x00":
                raise OSError("SOCKS5 negotiation failed")
            remote.sendall(b"\x05\x01\x00\x03" + bytes([len(name)]) + name + struct.pack("!H", port))
            result = reply.read(4)
            if len(result) != 4 or result[:3] != b"\x05\x00\x00":
                raise OSError("SOCKS5 connection failed")
            if result[3] == 3:
                length = reply.read(1)
                address_size = length[0] if length else 0
            else:
                address_size = {1: 4, 4: 16}.get(result[3], 0)
            if not address_size or len(reply.read(address_size + 2)) != address_size + 2:
                raise OSError("Incomplete SOCKS5 response")
        yield remote


class ConnectHandler(BaseHTTPRequestHandler):
    timeout = 10

    def do_CONNECT(self):
        try:
            target = urlsplit("//" + self.path)
            host, port = target.hostname, target.port
            if not host or not port or target.username or target.path or target.query or target.fragment:
                raise ValueError("Expected host:port")
        except ValueError:
            self.send_error(400, "Expected host:port")
            return

        connected = False
        try:
            with socks_connection(self.server.socks_port, host, port) as remote:
                self.send_response_only(200, "Connection Established")
                self.end_headers()
                connected = True
                self.relay(remote)
        except (OSError, ValueError):
            if not connected:
                self.send_error(502, "SSH proxy could not reach the destination")

    def relay(self, remote):
        peers = {self.connection: remote, remote: self.connection}
        while peers:
            ready, _, _ = select.select(list(peers), [], [])
            for source in ready:
                destination = peers[source]
                data = source.recv(64 * 1024)
                if data:
                    destination.sendall(data)
                else:
                    del peers[source]
                    destination.shutdown(socket.SHUT_WR)

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), ConnectHandler) as server:
        server.socks_port = int(sys.argv[1])
        print(server.server_port, flush=True)
        server.serve_forever()
