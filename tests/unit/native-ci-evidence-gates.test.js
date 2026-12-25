import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import vm from 'vm';

const root = path.resolve(__dirname, '../..');
let temp;
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'redwallet-android-diagnostics-'));
  fs.mkdirSync(path.join(temp, 'bin'));
  fs.writeFileSync(
    path.join(temp, 'bin/adb'),
    '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CALLS"\nprintf "synthetic diagnostic\\n"\nexit "$ADB_RESULT"\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(temp, 'bin/timeout'),
    '#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nif [[ "$SIMULATE_TIMEOUT" == 1 ]]; then exit 124; fi\nexec "$@"\n',
    { mode: 0o755 },
  );
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));
const environment = () => ({
  ...process.env,
  PATH: path.join(temp, 'bin') + ':' + process.env.PATH,
  CALLS: path.join(temp, 'calls.log'),
  ANDROID_SERIAL: 'emulator-5554',
});

test.each([0, 1])('diagnostics retain full logs and ANR evidence when adb exits %i', status => {
  const artifacts = path.join(temp, 'artifacts');
  const result = spawnSync('bash', ['.github/scripts/collect-android-diagnostics.sh', artifacts], {
    cwd: root,
    env: { ...environment(), ADB_RESULT: String(status) },
  });
  expect(result.status).toBe(0);
  const calls = fs.readFileSync(path.join(temp, 'calls.log'), 'utf8');
  expect(calls).toContain('logcat -b all -d');
  expect(calls).not.toContain('-t 500');
  expect(calls).toContain('shell dumpsys activity lastanr');
  expect(calls).toContain('shell dumpsys window');
  expect(calls).toContain('shell dumpsys dropbox --print system_app_anr');
  expect(calls).toContain('shell dumpsys dropbox --print data_app_anr');
  const statuses = fs.readFileSync(path.join(artifacts, 'diagnostic-status.log'), 'utf8');
  expect(statuses.trim().split('\n')).toHaveLength(8);
  expect(statuses).toContain('exit=' + status);
});

test('diagnostic timeouts are recorded and do not hang collection', () => {
  const artifacts = path.join(temp, 'artifacts');
  const result = spawnSync('bash', ['.github/scripts/collect-android-diagnostics.sh', artifacts], {
    cwd: root,
    env: { ...environment(), SIMULATE_TIMEOUT: '1' },
    timeout: 5000,
  });
  expect(result.status).toBe(0);
  expect(fs.readFileSync(path.join(artifacts, 'diagnostic-status.log'), 'utf8').match(/exit=124/g)).toHaveLength(8);
});

test.each([1, 124])('test failure %i survives failed diagnostics without starting Detox', status => {
  fs.mkdirSync(path.join(temp, '.github/scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, '.github/scripts/run-android-e2e.sh'), path.join(temp, '.github/scripts/run-android-e2e.sh'));
  fs.writeFileSync(path.join(temp, '.github/scripts/wait-for-android-ui.sh'), 'exit ' + status + '\n');
  fs.writeFileSync(path.join(temp, '.github/scripts/collect-android-diagnostics.sh'), 'exit 27\n');
  fs.writeFileSync(path.join(temp, 'bin/npx'), '#!/bin/bash\ntouch "$CALLS"\n', { mode: 0o755 });
  const result = spawnSync('bash', ['.github/scripts/run-android-e2e.sh', path.join(temp, 'artifacts')], {
    cwd: temp,
    env: environment(),
  });
  expect(result.status).toBe(status);
  expect(fs.existsSync(path.join(temp, 'calls.log'))).toBe(false);
});

const workflow = fs.readFileSync(path.join(root, '.github/workflows/e2e-ios.yml'), 'utf8');
const conditionFor = name => {
  const text = workflow.split('- name: ' + name + '\n')[1].split('\n')[0];
  return text.slice(text.indexOf('${{') + 3, text.lastIndexOf('}}')).trim();
};
test.each([
  [367, 'fix/keystone-exclusive-internal', '367/merge', false, 'success', true],
  [368, 'unrelated', '368/merge', false, 'success', false],
  [368, 'release/ios-combined-lightning-sha256-test', '368/merge', false, 'success', true],
  [undefined, '', 'release/ios-combined-lightning-sha256-test', false, 'success', true],
  [367, 'fix/keystone-exclusive-internal', '367/merge', true, 'success', false],
  [367, 'fix/keystone-exclusive-internal', '367/merge', false, 'failure', false],
])('native gate selection: %j %s %s %s %s', (number, headRef, refName, cancelled, outcome, expected) => {
  for (const name of ['Verify native SHA-256 reconnect and broadcast outcome', 'Verify automatic NonKYC pricing on iPhone']) {
    const actual = vm.runInNewContext(conditionFor(name), {
      github: {
        event: { pull_request: { number } },
        head_ref: headRef,
        ref_name: refName,
      },
      steps: { pristine_simulator: { outcome } },
      cancelled: () => cancelled,
      startsWith: (value, prefix) => value.startsWith(prefix),
    });
    expect(actual).toBe(expected);
  }
});

test('the protected mixed-input probe and required receipt run for recognized protected qualification branches', () => {
  const hardware = fs.readFileSync(path.join(root, '.github/workflows/standard-hardware-ios.yml'), 'utf8');
  for (const step of ['Verify protected mixed-input Send on an offline iPhone', 'Upload protected mixed-input receipt']) {
    const line = hardware.split('- name: ' + step + '\n')[1].split('\n')[0];
    const condition = line.slice(line.indexOf('${{') + 3, line.lastIndexOf('}}')).trim();
    for (const [scope, capability, head, expected] of [
      ['internal-testing', 'disabled', 'release/ios-combined-lightning-exclusive-recheck', true],
      ['internal-testing', 'disabled', 'fix/keystone-exclusive-internal', true],
      ['standard', 'disabled', 'release/ios-combined-lightning-exclusive-recheck', false],
      ['internal-testing', 'disabled', 'unrelated', false],
      ['standard', 'enabled', 'release/ios-combined-lightning-public-protected-recheck', true],
      ['standard', 'disabled', 'release/ios-combined-lightning-public-protected-recheck', false],
      ['standard', 'enabled', 'release/ios-combined-lightning-keystone-once-recheck', false],
      ['unknown', 'enabled', 'release/ios-combined-lightning-public-protected-recheck', false],
    ]) {
      expect(
        vm.runInNewContext(condition, {
          env: { REDWALLET_SIGNING_SCOPE: scope, REDWALLET_PUBLIC_PROTECTED_HARDWARE: capability },
          github: { head_ref: head, ref_name: head },
          startsWith: (value, prefix) => value.startsWith(prefix),
          always: () => true,
        }),
      ).toBe(expected);
    }
  }
  expect(hardware).toContain('test -s ios-exclusive-send.json');
  expect(hardware.split('- name: Upload protected mixed-input receipt')[1]).toContain('if-no-files-found: error');
});
