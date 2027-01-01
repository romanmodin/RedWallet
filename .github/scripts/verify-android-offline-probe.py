"""Validate the two Hermes receipts from a disposable Android emulator."""
import json
import re
import sys
from pathlib import Path


def verify(receipt, enabled):
    if type(receipt) is dict and set(receipt) == {'failedStage'}:
        stage = receipt['failedStage']
        if stage in ('capability', 'fixture', 'preparation', 'return', 'burial', 'recheck', 'storage'):
            raise ValueError('Offline Android failure at ' + stage)
        raise ValueError('Unknown Android failure stage')
    expected = {
        'platform': 'android',
        'nativeQualification': enabled,
        'protectedModeEnabled': enabled,
        'oneSendEnabled': enabled,
        'submitted': int(enabled),
    }
    if enabled:
        expected.update(inputCount=2, replayCheckSkipped=False, reducedBurialBlocked=True,
                        exactBytes=True, rewardRechecked=True, transientFailureRecovered=True)
    if type(receipt) is not dict or set(receipt) != set(expected) | ({'txid'} if enabled else set()):
        raise ValueError('Unexpected Android probe receipt fields')
    for key, value in expected.items():
        if type(receipt[key]) is not type(value) or receipt[key] != value:
            raise ValueError('Invalid Android probe field ' + key)
    if enabled and not re.fullmatch('[0-9a-f]{64}', receipt['txid']):
        raise ValueError('Invalid synthetic result ID')


def unique(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError('Duplicate receipt fields')
    return value


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('false', 'true'):
        raise SystemExit('Expected mode and Android receipt file')
    data = Path(sys.argv[2]).read_bytes()
    if not 0 < len(data) <= 4096:
        raise ValueError('Invalid Android receipt size')
    verify(json.loads(data, object_pairs_hook=unique), sys.argv[1] == 'true')
