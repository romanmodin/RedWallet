"""Exercise the optional independent reference using synthetic RPC responses."""
import http.client
import importlib.util
import json
from pathlib import Path
import threading
import unittest
from unittest.mock import patch

script = Path(__file__).resolve().parents[2] / 'scripts' / 'knots-chain-reference.py'
spec = importlib.util.spec_from_file_location('chain_reference', script)
reference = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reference)


class ExactTipTests(unittest.TestCase):
    def setUp(self):
        self.now = 1800000000
        self.snapshot = dict(chain='main', blocks=980000, headers=980000,
                             bestblockhash='a' * 64, initialblockdownload=False, time=self.now)
        self.checkpoint = reference.FORK_HASH
        self.network = dict(networkactive=True, connections=2)
        self.calls = []
        for mocked in [patch.object(reference.time, 'time', return_value=self.now),
                       patch.object(reference, 'rpc', side_effect=self.read)]:
            mocked.start()
            self.addCleanup(mocked.stop)

    def read(self, method, *args):
        self.calls.append((method, args))
        if method == 'getblockhash' and args == (reference.FORK,):
            return self.checkpoint
        if method == 'getblockchaininfo' and not args:
            return json.dumps(self.snapshot)
        if method == 'getnetworkinfo' and not args:
            return json.dumps(self.network)
        if method == 'getbestblockhash' and not args:
            return self.snapshot['bestblockhash']
        self.fail(f'Unexpected RPC: {method}')

    def test_tip_http_reads_fresh_snapshot_and_binds_each_challenge(self):
        # Exercise the real handler on loopback with every node read replaced.
        with reference.ThreadingHTTPServer(('127.0.0.1', 0), reference.Handler) as server:
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01})
            thread.start()
            try:
                def get(query):
                    client = http.client.HTTPConnection(*server.server_address, timeout=2)
                    try:
                        client.request('GET', '/chain-reference?' + query)
                        response = client.getresponse()
                        return response.status, response.getheader('Cache-Control'), response.read()
                    finally:
                        client.close()

                for digit in ['1', '2']:
                    self.snapshot['bestblockhash'] = digit * 64
                    status, cache, body = get('tip=1&challenge=' + digit * 32)
                    self.assertEqual((status, cache), (200, 'no-store'))
                    self.assertEqual(json.loads(body), dict(height=980000, hash=digit * 64, challenge=digit * 32))
                self.assertEqual(json.loads(get('tip=1')[2]), dict(height=980000, hash='2' * 64))
                calls = len(self.calls)
                for query in ['tip=1&challenge=', 'tip=1&challenge=z', 'tip=1&challenge=' + 'a' * 33,
                              'tip=1&challenge=' + 'a' * 32 + '&challenge=' + 'b' * 32,
                              'height=980000&challenge=' + 'a' * 32]:
                    self.assertEqual(get(query)[0], 400)
                self.assertEqual(len(self.calls), calls)
                with patch.dict(self.network, connections=0):
                    status, _, body = get('tip=1&challenge=' + '3' * 32)
                    self.assertEqual(status, 503)
                    self.assertNotIn(b'bestblockhash', body)
                    self.assertNotIn(self.snapshot['bestblockhash'].encode(), body)
            finally:
                server.shutdown()
                thread.join()

    def test_same_height_replacement_is_visible_on_next_read(self):
        for block_hash in ['a' * 64, 'b' * 64]:
            self.snapshot['bestblockhash'] = block_hash
            self.assertEqual(reference.current_tip(), {'height': 980000, 'hash': block_hash})
        self.assertEqual(self.calls, [('getblockhash', (reference.FORK,)), ('getblockchaininfo', ()), ('getnetworkinfo', ()),
                                      ('getbestblockhash', ())] * 2)

    def test_tip_replaced_during_peer_check_is_withheld(self):
        def replace_tip(method, *args):
            if method == 'getnetworkinfo':
                self.snapshot['bestblockhash'] = 'b' * 64
            return self.read(method, *args)

        with patch.object(reference, 'rpc', side_effect=replace_tip):
            with self.assertRaises(ConnectionError):
                reference.current_tip()
        self.assertEqual(reference.current_tip(), {'height': 980000, 'hash': 'b' * 64})

    def test_height_lookup_tracks_replacement_and_refuses_mid_read_reorg(self):
        height = 980000
        hashes = iter(['a', 'a', 'b', 'b', 'b', 'c'])

        def read(method, *args):
            if method == 'getblockcount':
                return str(height)
            if method == 'getblockhash' and args == (height,):
                return next(hashes) * 64
            if method == 'getblockheader':
                return args[0][0] * 328
            self.fail(f'Unexpected RPC: {method}')

        with patch.object(reference, 'rpc', side_effect=read):
            for expected in ['a', 'b']:
                self.assertEqual(reference.reference(height)['header'], expected * 328)
            with self.assertRaises(ConnectionError):
                reference.reference(height)

    def test_recent_tip_is_unavailable_after_reference_loses_its_peers(self):
        self.assertEqual(reference.current_tip()['height'], self.snapshot['blocks'])
        for network in ({'networkactive': False, 'connections': 1},
                        {'networkactive': True, 'connections': 0},
                        {'networkactive': True, 'connections': True},
                        {'networkactive': 1, 'connections': 1},
                        {'networkactive': True}, {}):
            with self.subTest(network=network), patch.object(self, 'network', network):
                with self.assertRaises(ConnectionError):
                    reference.current_tip()

    def test_wrong_fork_is_rejected_before_tip_read(self):
        self.checkpoint = 'f' * 64
        with self.assertRaises(ValueError):
            reference.current_tip()
        self.assertEqual(len(self.calls), 1)

    def test_unsynced_wrong_network_stale_and_malformed_snapshots_are_rejected(self):
        for key, value in [('blocks', 1), ('headers', 980001), ('headers', 980000.0),
                           ('initialblockdownload', True), ('chain', 'regtest'),
                           ('time', self.now - 10801), ('time', self.now + 7201),
                           ('bestblockhash', 'zz'), ('bestblockhash', None)]:
            with self.subTest(key=key, value=value), patch.dict(self.snapshot, {key: value}):
                with self.assertRaises(ValueError):
                    reference.current_tip()


if __name__ == '__main__':
    unittest.main()
