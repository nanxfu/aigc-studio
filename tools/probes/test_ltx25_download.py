"""Exercise actual byte-range assembly and restart against a local HTTP server."""
import ast
from concurrent.futures import ThreadPoolExecutor
import http.server
import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.request


class RangeDownloadTest(unittest.TestCase):
    def test_out_of_order_ranges_resume_and_exact_bytes(self):
        # Import only the pure range function: importing the executable worker
        # would start its HTTP server and cloud environment preparation.
        source = Path(__file__).with_name('ltx25_cloud_worker.py').read_text()
        tree = ast.parse(source)
        function = next(x for x in tree.body if isinstance(x, ast.FunctionDef) and x.name == 'download_ranges')
        import concurrent.futures
        import os
        import time
        namespace = {'concurrent': concurrent, 'os': os, 'json': json,
                     'threading': threading, 'time': time,
                     'urllib': __import__('urllib'), 'STATE': {}}
        __import__('urllib.request')
        exec(compile(ast.Module(body=[function], type_ignores=[]), '<range-function>', 'exec'), namespace)
        payload = bytes(range(256)) * (1024 * 600)
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                header = self.headers['Range']
                start, end = map(int, header.removeprefix('bytes=').split('-'))
                received.append((start, end))
                self.send_response(206)
                self.send_header('Content-Range', f'bytes {start}-{end}/{len(payload)}')
                self.send_header('Content-Length', str(end - start + 1))
                self.end_headers()
                self.wfile.write(payload[start:end + 1])

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as temp:
                part = Path(temp) / 'weights.part'
                first_block = 64 * 1024 * 1024
                part.write_bytes(payload[:first_block])
                url = f'http://127.0.0.1:{server.server_port}/model'
                part.with_suffix('.part.json').write_text(json.dumps({'url': url, 'size': len(payload), 'done': [0]}))
                namespace['download_ranges'](url, part, len(payload), 'fixture', 3)
                self.assertEqual(part.read_bytes(), payload)
                self.assertEqual(len(received), 2)
                self.assertTrue(all(start >= first_block for start, _ in received))
                self.assertFalse(part.with_suffix('.part.json').exists())
                self.assertEqual(namespace['STATE']['download_progress']['received'], len(payload))
        finally:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    unittest.main()
