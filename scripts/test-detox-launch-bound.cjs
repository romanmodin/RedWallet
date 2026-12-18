const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const original = path.dirname(require.resolve("detox/package.json"));
const stage = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "detox-launch-"),
);
const apple = "src/devices/common/drivers/ios/tools/AppleSimUtils.js";
const exec = "src/utils/childProcess/exec.js";
function load(rel, overrides = {}) {
  const filename = path.join(original, rel),
    req = createRequire(filename),
    module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(stage, "node_modules/detox", rel), "utf8"),
    {
      module,
      exports: module.exports,
      require: (name) => overrides[name] || req(name),
      process,
      console,
      Buffer,
    },
    { filename },
  );
  return module.exports;
}
(async () => {
  for (const rel of [apple, exec]) {
    const dest = path.join(stage, "node_modules/detox", rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(original, rel), dest);
  }
  // Recreate pristine inputs when postinstall has already applied this patch.
  if (fs.readFileSync(path.join(stage, "node_modules/detox", apple), "utf8").includes("exec /usr/bin/xcrun simctl launch")) {
    execFileSync("patch", ["--batch", "-R", "-p1", "-i", path.join(root, "patches/detox+20.51.4.patch")], { cwd: stage });
  }
  execFileSync(
    "patch",
    ["--batch", "-p1", "-i", path.join(root, "patches/detox+20.51.4.patch")],
    { cwd: stage },
  );
  const calls = [],
    failure = new Error("launch failed");
  let reject = false;
  const Apple = load(apple, {
    "../../../../../utils/childProcess": {
      execWithRetriesAndLogs: async (...args) => {
        calls.push(args);
        if (reject) throw failure;
        return { stdout: "app: 123" };
      },
    },
  });
  const utils = new Apple();
  assert.equal(
    (
      await utils._launchMagically(
        "/framework",
        "simulator",
        "app",
        { fixture: "value with spaces" },
        {},
        undefined,
      )
    ).stdout,
    "app: 123",
  );
  assert.match(calls[0][0], / exec \/usr\/bin\/xcrun simctl launch /);
  assert.equal(calls[0][1].timeout, 120000);
  assert.equal(calls[0][1].killSignal, "SIGKILL");
  assert.equal(calls[0][1].retries, 0);
  reject = true;
  await assert.rejects(
    utils._launchMagically("/framework", "simulator", "app", {}, {}, undefined),
    (e) => e === failure,
  );
  assert.equal(calls.length, 2);
  const runner = load(exec),
    pidfile = path.join(stage, "child.pid");
  const program = `require('fs').writeFileSync(${JSON.stringify(pidfile)},String(process.pid));setInterval(()=>{},1000)`;
  const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  await assert.rejects(
    runner.execWithRetriesAndLogs(
      "exec " + quote(process.execPath) + " -e " + quote(program),
      {
        retries: 0,
        timeout: 1000,
        killSignal: "SIGKILL",
        verbosity: "low",
      },
    ),
  );
  const pid = Number(fs.readFileSync(pidfile, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(
    (
      await runner.execWithRetriesAndLogs("printf ready", {
        retries: 0,
        timeout: 1000,
      })
    ).stdout,
    "ready",
  );
  console.log(
    "PASS: patch applies; launch bounded; failure propagates; timed-out child reaped; normal command unchanged",
  );
})()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(stage, { recursive: true, force: true }));
