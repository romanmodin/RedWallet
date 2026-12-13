// Test-driver setup only. Keychain/permission resets can restart SpringBoard.
// A visible app is the readiness barrier before asking SpringBoard to change style.
export function setSimulatorAppearance(run, deviceId, appearance) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(deviceId)) throw new Error('Invalid simulator UUID');
  if (!['dark', 'light'].includes(appearance)) throw new Error('Invalid simulator appearance');
  const args = ['simctl', 'ui', deviceId, 'appearance'];
  const options = { encoding: 'utf8', timeout: 15000 };
  run('xcrun', [...args, appearance], options);
  const observed = run('xcrun', args, options).trim();
  if (observed !== appearance) throw new Error('Simulator appearance did not match: ' + observed);
  return { deviceId, requested: appearance, observed };
}

// AppleSimulatorUtils exits after stopping SpringBoard, not after its replacement
// is ready. Clear Keychain and deny notifications in ONE native invocation so a
// second reset cannot interrupt the first restart (observed in 40631701286).
export function simulatorServicePids(output) {
  if (!/^\s*PID\s+Status\s+Label\s*$/m.test(output)) throw new Error('Invalid simulator process table');
  const result = {};
  for (const line of output.split('\n')) {
    const match = /^\s*([1-9]\d*)\s+-?\d+\s+(?:UIKitApplication:)?com\.apple\.(SpringBoard|Spotlight)(?:\[[^\s]*\])?\s*$/.exec(line);
    if (!match) continue;
    const key = match[2] === 'SpringBoard' ? 'springboard' : 'spotlight';
    if (result[key] !== undefined) throw new Error('Simulator service identity is ambiguous: ' + key);
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid)) throw new Error('Invalid simulator process identity');
    result[key] = pid;
  }
  return result;
}

export async function resetArtworkSimulator(
  run,
  deviceId,
  {
    now = Date.now,
    pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
    permissions = { notifications: 'NO' },
    budgetMs = 120000,
    trace = () => {},
  } = {},
) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(deviceId)) throw new Error('Invalid simulator UUID');
  // Wallet tests retain their existing permission choices. Apply them in the
  // same reset, never through a second launch-time SpringBoard restart.
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) throw new Error('Invalid simulator permissions');
  const permissionEntries = Object.entries(permissions);
  for (const [key, value] of permissionEntries) {
    if (!['notifications', 'camera'].includes(key) || !['YES', 'NO'].includes(value)) throw new Error('Invalid simulator permissions');
  }
  const permissionArgs = permissionEntries.length
    ? ['--setPermissions', permissionEntries.map(([key, value]) => key + '=' + value).join(',')]
    : [];
  // A single deadline covers the reset and all read-only readiness probes.
  const started = now();
  const deadline = started + budgetMs;
  const observationTimeouts = [];
  let before = null;
  let lastAfter = null;
  const remaining = () => {
    const value = deadline - now();
    if (value <= 0) {
      throw new Error(
        'Simulator restart did not settle before the reset deadline: ' +
          JSON.stringify({
            deviceId,
            before,
            lastAfter,
            observationTimeouts,
            elapsedMs: now() - started,
          }),
      );
    }
    return value;
  };
  const command = async (stage, binary, args, options) => {
    const at = now();
    trace({ name: stage, status: 'started', started: at });
    try {
      const output = await run(binary, args, options);
      trace({ name: stage, status: 'passed', elapsedMs: now() - at });
      return output;
    } catch (error) {
      trace({
        name: stage,
        status: 'failed',
        elapsedMs: now() - at,
        error: error.message,
      });
      throw error;
    }
  };
  const processes = async stage =>
    simulatorServicePids(
      await command('observe-services-' + stage, 'xcrun', ['simctl', 'spawn', deviceId, 'launchctl', 'list'], {
        encoding: 'utf8',
        // A five-second simctl transport deadline repeatedly interrupted a
        // replacement-shell query in 42824559949 attempt 2. Allow one query to
        // settle, still inside the unchanged 120-second total reset budget.
        timeout: Math.min(15000, remaining()),
      }),
    );
  const observe = async stage => {
    for (;;) {
      remaining();
      try {
        const result = await processes(stage);
        trace({ name: 'simulator-services-' + stage, ...result });
        if (stage === 'after') lastAfter = result;
        remaining(); // A late subprocess result is not readiness within our deadline.
        return result;
      } catch (error) {
        // simctl's read-only transport can stall during system-shell startup.
        // A timeout supplies NO process identity. Resample only this observation,
        // within the same total budget; never retry a reset or malformed table.
        if (error?.code !== 'ETIMEDOUT') throw error;
        observationTimeouts.push({ stage, elapsedMs: now() - started });
      }
      await pause(Math.min(500, remaining()));
    }
  };
  before = await observe('before');
  if (!before.springboard) throw new Error('SpringBoard was not running before simulator reset');
  await command(
    'clear-keychain-and-set-permissions',
    'applesimutils',
    ['--byId', deviceId, '--bundle', 'com.romanmodin.redwallet', '--clearKeychain', ...permissionArgs],
    {
      encoding: 'utf8',
      timeout: Math.min(60000, remaining()),
    },
  );
  // Poll observations only: never repeat a reset or relaunch.
  for (;;) {
    const after = await observe('after');
    const replacedShell = after.springboard && after.springboard !== before.springboard;
    let uiAppearance;
    if (replacedShell && before.spotlight && !after.spotlight) {
      // Spotlight may stay stopped after the reset. Require a response from
      // the replacement simulator UI before allowing the test to launch.
      try {
        uiAppearance = (
          await command('probe-simulator-ui', 'xcrun', ['simctl', 'ui', deviceId, 'appearance'], {
            encoding: 'utf8',
            timeout: Math.min(15000, remaining()),
          })
        ).trim();
        if (!['light', 'dark'].includes(uiAppearance)) throw new Error('Unexpected simulator appearance: ' + uiAppearance);
      } catch (error) {
        if (error?.code !== 'ETIMEDOUT') throw error;
        observationTimeouts.push({ stage: 'ui-appearance', elapsedMs: now() - started });
      }
      remaining();
    }
    if (replacedShell && (!before.spotlight || (after.spotlight && after.spotlight !== before.spotlight) || uiAppearance)) {
      return {
        deviceId,
        before,
        after,
        ...(uiAppearance && { uiAppearance }),
        observationTimeouts,
        elapsedMs: now() - started,
      };
    }
    await pause(Math.min(500, remaining()));
  }
}

// Detox bounds simctl launch at 120s. Allow the app to finish its readiness
// handshake after simctl returns, within one deadline and without relaunching.
export const iosLaunchReadyTimeoutMs = 150000;

export function resetIosFixture(setup, run, deviceId, trace) {
  // Keep child commands inside the reset budget. Give the trace time to record
  // the underlying command or readiness error before the outer watchdog fires.
  return setup('reset-keychain-and-notifications', () => resetArtworkSimulator(run, deviceId, { budgetMs: 180000, trace }), 185000);
}

export async function prepareArtworkApp({ device, setup, waitForReady, run, resetRun = run, trace }) {
  await setup('terminate-before-reset', () => device.terminateApp());
  await setup('uninstall-before-reset', () => device.uninstallApp());
  await setup('install-clean-app', () => device.installApp());
  const reset = await resetIosFixture(setup, resetRun, device.id, trace);
  await setup('launch-clean-app', () => device.launchApp({ newInstance: false }), iosLaunchReadyTimeoutMs);
  await setup('initial-wallet-list', waitForReady);
  const appearance = await setup('dark-appearance', () => setSimulatorAppearance(run, device.id, 'dark'));
  await setup('wallet-list-after-appearance', waitForReady);
  return { ...appearance, reset };
}
