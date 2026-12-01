import json, re, secrets, ssl, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

directory = Path(sys.argv[1])
class Reference(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        nonce = query.get('challenge', [''])[0]
        if url.path != '/chain-reference' or query != {'tip': ['1'], 'challenge': [nonce]} or not re.fullmatch('[0-9a-f]{32}', nonce):
            self.send_error(400)
            return
        if (directory / 'disconnect-reference').exists():
            self.send_error(503)
            (directory / "disconnected-response-served").touch()
            return
        tip = json.loads((directory / 'reference-fixture.json').read_text())
        body = json.dumps(dict(**tip, challenge=nonce)).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
with HTTPServer(('127.0.0.1', 0), Reference) as server:
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(sys.argv[2], sys.argv[3])
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    Path(sys.argv[4]).write_text(str(server.server_port))
    server.serve_forever()
