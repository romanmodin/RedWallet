import { execFile } from 'child_process';

// Keep the Detox event loop, fixture servers and setup timers responsive while
// simulator utilities run. Await child exit before returning, including timeout.
export function runNativeCommand(command, args, options) {
  if (!Number.isFinite(options?.timeout) || options.timeout <= 0) {
    return Promise.reject(new Error('Native command requires a positive timeout'));
  }
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(command, args, { ...options, timeout: 0 }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(Object.assign(new Error('Native command timed out: ' + command), { code: 'ETIMEDOUT', stdout, stderr }));
      } else if (error) {
        reject(Object.assign(error, { stdout, stderr }));
      } else {
        resolve(stdout);
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeout);
  });
}
