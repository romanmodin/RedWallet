"""Offline schema checks only, never produce a device receipt."""
from pathlib import Path
import runpy
import unittest

module = runpy.run_path(str(Path(__file__).with_name('verify-android-offline-probe.py')))
verify = module['verify']


class ReceiptTest(unittest.TestCase):
    disabled = dict(platform='android', nativeQualification=False, protectedModeEnabled=False,
                    oneSendEnabled=False, submitted=0)
    enabled = dict(platform='android', nativeQualification=True, protectedModeEnabled=True,
                   oneSendEnabled=True, submitted=1, inputCount=2, replayCheckSkipped=False,
                   reducedBurialBlocked=True, exactBytes=True, rewardRechecked=True,
                   transientFailureRecovered=True, txid='ab' * 32)

    def test_complete_pair(self):
        verify(self.disabled, False)
        verify(self.enabled, True)

    def test_scope_confusion(self):
        for mode in (True, False):
            with self.assertRaises(ValueError):
                verify(self.disabled if mode else self.enabled, mode)

    def test_required_fields_and_types(self):
        for record, enabled in ((self.disabled, False), (self.enabled, True)):
            for field in record:
                with self.subTest(field=field, enabled=enabled):
                    dropped = record.copy()
                    del dropped[field]
                    with self.assertRaises(ValueError):
                        verify(dropped, enabled)
                    with self.assertRaises(ValueError):
                        verify(dict(record, **{field: 'wrong'}), enabled)
            with self.assertRaises(ValueError):
                verify(dict(record, submitted=enabled), enabled)

    def test_unexpected_or_duplicate_keys(self):
        with self.assertRaises(ValueError):
            module['unique']([('submitted', 0), ('submitted', 1)])
        with self.assertRaises(ValueError):
            verify(dict(self.enabled, error='failure'), True)
        with self.assertRaises(ValueError):
            verify(dict(self.disabled, txid='ab' * 32), False)

    def test_diagnostics_fail_closed_and_never_echo_foreign_values(self):
        for enabled in (True, False):
            for stage in ('capability', 'fixture', 'preparation', 'return', 'burial', 'recheck', 'storage'):
                with self.assertRaisesRegex(ValueError, 'failure at ' + stage):
                    verify({'failedStage': stage}, enabled)
            for stage in ('arbitrary details', None, ['unknown']):
                with self.assertRaisesRegex(ValueError, '^Unknown Android failure stage$'):
                    verify({'failedStage': stage}, enabled)
            with self.assertRaises(ValueError):
                verify(dict(self.enabled, failedStage='storage'), enabled)

    def test_protection_cannot_be_skipped(self):
        for field, value in self.enabled.items():
            if type(value) is bool:
                with self.assertRaises(ValueError):
                    verify(dict(self.enabled, **{field: not value}), True)
        for changed in (dict(submitted=2), dict(inputCount=1), dict(platform='ios')):
            with self.assertRaises(ValueError):
                verify(dict(self.enabled, **changed), True)


if __name__ == '__main__':
    unittest.main()
