import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { RELEASE as R, apiClient, verifyReceipt, verifiedInput, publish } from "./publish-redwallet-public-beta.mjs";

function fixture(options = {}) {
  const state = { assigned: false, auto: false, external: "READY_FOR_BETA_SUBMISSION", review: null, ...options };
  const writes = [], checkpoints = [];
  const receipt = {
    publicSourceCommit: R.source, sourceCommit: R.source, orchestrationCommit: R.orchestration,
    ipaSha256: R.ipa, lightningNetwork: "mainnet", keystoneScope: "standard", signatureVerification: "passed", sourceMappingVerification: "passed",
    bundles: [R.bundle, R.bundle + ".Stickers"].map(bundleId => ({
      bundleId, version: R.version, build: R.build, architectures: ["arm64"]
    }))
  };
  const app = { id: R.app, attributes: { bundleId: R.bundle } };
  const group = { id: R.group, attributes: { name: R.groupName, isInternalGroup: false,
    publicLinkEnabled: true, publicLink: R.publicLink }, relationships: { app: { data: { id: R.app } } } };
  const internalGroup = { id: R.internalGroup, attributes: {
    name: R.internalGroupName, isInternalGroup: true, publicLinkEnabled: false, publicLink: null } };
  state.staff = options.staff ?? state.assigned;
  const memberships = () => [state.assigned && group, state.staff && internalGroup].filter(Boolean);
  const info = () => ({
    data: { type: "builds", id: R.appleBuild, attributes: { version: R.build, processingState: "VALID",
      expired: false, usesNonExemptEncryption: false, buildAudienceType: "APP_STORE_ELIGIBLE", ...state.buildAttributes },
      relationships: { betaGroups: { data: memberships().map(g => ({ type: "betaGroups", id: g.id })) },
        app: { data: { id: R.app } }, preReleaseVersion: { data: { id: "version-1" } },
        buildBetaDetail: { data: { id: "detail-1" } }, betaAppReviewSubmission: { data: state.review ? { id: "review-1" } : null } } },
    included: [
      { id: "version-1", type: "preReleaseVersions", attributes: { version: R.version, platform: "IOS" } },
      { id: "detail-1", type: "buildBetaDetails", attributes: { internalBuildState: state.internal || "IN_BETA_TESTING",
        externalBuildState: state.external, autoNotifyEnabled: state.auto } },
      ...(state.review ? [{ id: "review-1", type: "betaAppReviewSubmissions", attributes: { betaReviewState: state.review } }] : []),
      ...memberships().map(g => ({ ...g, type: "betaGroups" }))
    ]
  });
  const api = async (method, path, query, payload) => {
    if (method !== "GET") {
      writes.push({ method, path, payload });
      if (state.failAt === path) throw Error("Apple operation failed: HTTP 503");
      if (path.endsWith("/relationships/betaGroups")) {
        const ids = [!state.assigned && R.group, !state.staff && R.internalGroup].filter(Boolean);
        assert.ok(ids.length > 0);
        assert.deepEqual(payload, { data: ids.map(id => ({ type: "betaGroups", id })) });
        state.staff = true;
        state.assigned = true;
      } else if (method === "PATCH") {
        assert.equal(path, "/v1/buildBetaDetails/detail-1");
        assert.deepEqual(payload.data.attributes, { autoNotifyEnabled: true });
        state.auto = true;
      } else if (path === "/v1/betaAppReviewSubmissions") {
        assert.equal(payload.data.relationships.build.data.id, R.appleBuild);
        state.review = "WAITING_FOR_REVIEW"; state.external = "WAITING_FOR_BETA_REVIEW";
      } else if (path === "/v1/buildBetaNotifications") {
        assert.equal(payload.data.relationships.build.data.id, R.appleBuild);
        state.external = "IN_BETA_TESTING";
      } else assert.fail("Unexpected write");
      return {};
    }
    if (path === "/v1/apps/" + R.app) return { data: app };
    if (path === "/v1/apps/" + R.app + "/betaGroups") return { data: state.missingGroup ? [] : [group, internalGroup] };
    if (path === "/v1/builds") {
      assert.equal(query["filter[app]"], R.app);
      assert.equal(query["filter[version]"], R.build);
      return { data: state.wrongBuildMembership ? [] : [info().data] };
    }
    if (path.endsWith("/betaBuildLocalizations")) return { data: [{ attributes: { locale: "en-US", whatsNew: "Existing release notes" } }] };
    assert.equal(path, "/v1/builds/" + R.appleBuild);
    return info();
  };
  return { state, writes, receipt, app, group, internalGroup, checkpoints, api,
    run: () => publish(api, receipt, R.uploadRun, x => checkpoints.push(x)) };
}

test("only assigns both existing groups and submits exact verified build; repeats do not resubmit", async () => {
  const f = fixture();
  const first = await f.run();
  assert.equal(first.status, "APPLE_BETA_REVIEW_PENDING");
  assert.deepEqual(first.operations, ["assigned_existing_public_group", "assigned_existing_internal_group", "enabled_release_after_approval", "submitted_beta_review"]);
  assert.equal(f.writes.length, 3);
  const again = await f.run();
  assert.equal(again.status, "APPLE_BETA_REVIEW_PENDING");
  assert.deepEqual(again.operations, []);
  assert.equal(f.writes.length, 3);
});
test("already available exact build makes no writes", async () => {
  const f = fixture({ assigned: true, auto: false, external: "IN_BETA_TESTING", review: "APPROVED" });
  assert.equal((await f.run()).status, "AVAILABLE_TO_BOTH_TESTER_GROUPS");
  assert.equal(f.writes.length, 0);
});
test("approved ready build starts external testing once", async () => {
  const f = fixture({ assigned: true, auto: true, external: "READY_FOR_BETA_TESTING", review: "APPROVED" });
  assert.equal((await f.run()).status, "AVAILABLE_TO_BOTH_TESTER_GROUPS");
  assert.equal(f.writes.length, 1);
  await f.run(); assert.equal(f.writes.length, 1);
});
for (const key of ["sourceCommit", "ipaSha256", "orchestrationCommit", "keystoneScope"]) {
  test("wrong receipt " + key + " makes no API calls", async () => {
    const f = fixture(); f.receipt[key] = "different";
    let calls = 0;
    await assert.rejects(publish(async () => { calls++; }, f.receipt, R.uploadRun));
    assert.equal(calls, 0);
  });
}
test("wrong upload or bundle is rejected", () => {
  const f = fixture();
  assert.throws(() => verifyReceipt(f.receipt, "different"));
  f.receipt.bundles[1].bundleId = R.bundle;
  assert.throws(() => verifyReceipt(f.receipt, R.uploadRun));
});
for (const [name, mutate] of [
  ["app", f => { f.app.attributes.bundleId = "another.app"; }],
  ["group missing from app", f => { f.state.missingGroup = true; }],
  ["build missing from app", f => { f.state.wrongBuildMembership = true; }],
  ["group", f => { f.group.attributes.isInternalGroup = true; }],
  ["link", f => { f.group.attributes.publicLink = "https://testflight.apple.com/join/other"; }],
  ["expired", f => { f.state.buildAttributes = { expired: true }; }],
  ["internal only", f => { f.state.buildAttributes = { buildAudienceType: "INTERNAL_ONLY" }; }],
  ["unknown audience", f => { f.state.buildAttributes = { buildAudienceType: undefined }; }],
  ["not ready for testing", f => { f.state.internal = "PROCESSING"; }],
  ["encryption", f => { f.state.buildAttributes = { usesNonExemptEncryption: true }; }],
  ["rejected", f => { f.state.external = "BETA_REJECTED"; f.state.review = "REJECTED"; }]
]) {
  test("reject " + name + " before any write", async () => {
    const f = fixture(); mutate(f); await assert.rejects(f.run()); assert.equal(f.writes.length, 0);
  });
}
test("uncertain submission stops without retry and preserves assignment checkpoint", async () => {
  const f = fixture({ failAt: "/v1/betaAppReviewSubmissions" });
  await assert.rejects(f.run(), /HTTP 503/);
  assert.equal(f.writes.filter(x => x.path === f.state.failAt).length, 1);
  assert.equal(f.checkpoints.at(-1).status, "BLOCKED");
  assert.equal(f.checkpoints.at(-1).groupAssigned, true);
  assert.deepEqual(f.checkpoints.at(-1).operations, ["assigned_existing_public_group", "assigned_existing_internal_group", "enabled_release_after_approval"]);
});
test("transport disallows unrelated writes, deletes, tester reads and credential redirects", async () => {
  let calls = 0;
  const api = apiClient("fixture", async (url, options) => {
    calls++;
    assert.equal(url.origin, "https://api.appstoreconnect.apple.com");
    assert.equal(options.redirect, "error");
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  });
  for (const [method, path] of [["GET", "/v1/betaTesters"], ["DELETE", "/v1/builds/" + R.appleBuild],
    ["POST", "/v1/betaGroups"], ["PATCH", "/v1/apps/" + R.app], ["GET", "https://elsewhere.example/"]]) {
    await assert.rejects(api(method, path), /Unexpected Apple/);
  }
  assert.equal(calls, 0);
  await api("GET", "/v1/apps/" + R.app);
  assert.equal(calls, 1);
});
test("transport rejects incomplete and failed responses", async () => {
  await assert.rejects(apiClient("fixture", async () => new Response(JSON.stringify({ links: { next: "more" } })))("GET", "/v1/apps/" + R.app), /Incomplete/);
  await assert.rejects(apiClient("fixture", async () => new Response("private detail", { status: 403 }))("GET", "/v1/apps/" + R.app), /HTTP 403/);
});

test("transport reports only fixed operation identity on server errors and never retries", async () => {
  let calls = 0;
  const api = apiClient("private-token", async () => {
    calls++;
    return new Response("private-server-response", { status: 500 });
  });
  await assert.rejects(api("GET", "/v1/apps/" + R.app), error => {
    assert.equal(error.message, "Apple operation failed: HTTP 500 (GET /v1/apps/" + R.app + ")");
    assert.ok(!error.message.includes("private"));
    return true;
  });
  assert.equal(calls, 1);
});
test("transport rejects unscoped and different-build membership queries", async () => {
  let calls = 0;
  const api = apiClient("fixture", async () => { calls++; return new Response("{}"); });
  for (const query of [{}, { "filter[app]": "other", "filter[version]": R.build },
    { "filter[app]": R.app, "filter[version]": "other" }]) {
    await assert.rejects(api("GET", "/v1/builds", query), /Unexpected Apple/);
  }
  assert.equal(calls, 0);
});


test("standard build targets the two existing groups only", async () => {
  const f = fixture({ internal: "READY_FOR_BETA_TESTING" });
  const result = await f.run();
  assert.equal(result.groupAssigned, true);
  assert.equal(result.status, "APPLE_BETA_REVIEW_PENDING");
  assert.deepEqual(f.writes[0].payload, { data: [{ type: "betaGroups", id: R.group }, { type: "betaGroups", id: R.internalGroup }] });
});

function runWithSnapshots(f, change) {
  let reads = 0;
  return publish(async (method, path, ...args) => {
    const reply = await f.api(method, path, ...args);
    if (method === "GET" && path === "/v1/builds/" + R.appleBuild) change(reply, ++reads);
    return reply;
  }, f.receipt, R.uploadRun);
}

for (const [name, mutate] of [
  ["other group", b => b.included.push({ type: "betaGroups", id: "unrelated" })],
  ["duplicate group", b => b.included.push({ type: "betaGroups", id: R.group })],
  ["internal group", b => { b.included.find(x => x.type === "betaGroups").attributes.isInternalGroup = true; }],
  ["incomplete membership", b => { b.data.relationships.betaGroups = { links: { next: "next" } }; }],
  ["wrong count", b => { b.data.relationships.betaGroups = { meta: { paging: { total: 3 } } }; }],
  ["unmatched relationship", b => { b.data.relationships.betaGroups = { data: [{ type: "betaGroups", id: "different" }] }; }],
  ["empty relationship", b => { b.data.relationships.betaGroups = { data: [] }; }],
  ["missing group linkage", b => { delete b.data.relationships.betaGroups; }],
  ["changed invite", b => { b.included.find(x => x.type === "betaGroups").attributes.publicLink = "different"; }],
  ["malformed relationship", b => { b.data.relationships.betaGroups = { data: null }; }]
]) {
  test("reject " + name + " before enabling release or notifying testers", async () => {
    const f = fixture({ assigned: true, external: "READY_FOR_BETA_TESTING", review: "APPROVED" });
    await assert.rejects(runWithSnapshots(f, mutate));
    assert.equal(f.writes.length, 0);
  });
}

test("do not add the public group to a build already assigned elsewhere", async () => {
  const f = fixture();
  await assert.rejects(runWithSnapshots(f, b => b.included.push({ type: "betaGroups", id: "other" })));
  assert.equal(f.writes.length, 0);
});

test("do not claim public availability if the build has another audience", async () => {
  const f = fixture({ assigned: true, external: "IN_BETA_TESTING", review: "APPROVED" });
  await assert.rejects(runWithSnapshots(f, b => b.included.push({ type: "betaGroups", id: "other" })));
  assert.equal(f.writes.length, 0);
});

test("stop after the automatic notification change if assignment disappears", async () => {
  const f = fixture({ assigned: true });
  await assert.rejects(runWithSnapshots(f, (b, n) => {
    if (n > 1) {
      b.included = b.included.filter(x => x.type !== "betaGroups");
      b.data.relationships.betaGroups.data = [];
    }
  }));
  assert.deepEqual(f.writes.map(x => x.method), ["PATCH"]);
});

test("matching exact membership can transition from empty to assigned", async () => {
  const f = fixture();
  const result = await runWithSnapshots(f, b => {
    const data = b.included.filter(x => x.type === "betaGroups").map(({ type, id }) => ({ type, id }));
    b.data.relationships.betaGroups = { data, meta: { paging: { total: data.length } } };
  });
  assert.equal(result.status, "APPLE_BETA_REVIEW_PENDING");
  assert.equal(result.groupAssigned, true);
});

test("stop if another complete membership appears after enabling auto notifications", async () => {
  const f = fixture({ assigned: true });
  await assert.rejects(runWithSnapshots(f, (b, n) => {
    if (n > 1) {
      const other = { type: "betaGroups", id: "other" };
      b.included.push(other);
      b.data.relationships.betaGroups.data.push(other);
    }
  }));
  assert.deepEqual(f.writes.map(x => x.method), ["PATCH"]);
});

for (const [name, mutate] of [
  ["missing review resource", b => { b.data.relationships.betaAppReviewSubmission.data = { id: "previous" }; }],
  ["incomplete review linkage", b => { delete b.data.relationships.betaAppReviewSubmission; }],
  ["ambiguous beta detail", b => b.included.push({ type: "buildBetaDetails", id: "other" })],
  ["ambiguous version", b => b.included.push({ type: "preReleaseVersions", id: "other" })],
  ["unknown notification flag", b => { delete b.included.find(x => x.type === "buildBetaDetails").attributes.autoNotifyEnabled; }],
  ["unexpected assignment count", b => { b.data.relationships.betaGroups.meta = { paging: { total: 3 } }; }],
  ["partial group page", b => { b.data.relationships.betaGroups.links = { next: "next" }; }]
]) {
  test("stop before any write on " + name, async () => {
    const f = fixture({ assigned: true });
    await assert.rejects(runWithSnapshots(f, mutate));
    assert.equal(f.writes.length, 0);
  });
}

for (const [name, mutate] of [
  ["no longer ready", b => { b.included.find(x => x.type === "buildBetaDetails").attributes.internalBuildState = "PROCESSING"; }],
  ["unsupported state", b => { b.included.find(x => x.type === "buildBetaDetails").attributes.externalBuildState = "INVALID"; }],
  ["rejected review", b => {
    b.data.relationships.betaAppReviewSubmission.data = { id: "rejected" };
    b.included.push({ type: "betaAppReviewSubmissions", id: "rejected", attributes: { betaReviewState: "REJECTED" } });
  }]
]) {
  test("stop after assignment if build is " + name, async () => {
    const f = fixture();
    await assert.rejects(runWithSnapshots(f, (b, n) => { if (n > 1) mutate(b); }));
    assert.deepEqual(f.writes.map(x => x.path), ["/v1/builds/" + R.appleBuild + "/relationships/betaGroups"]);
  });
}

test("accept only the exact preflight bytes before Apple authentication", () => {
  const item = { ...fixture().receipt, publicProtectedHardware: "enabled",
    sourceRunId: "71", uploadRunId: R.uploadRun, sourceRunAttempt: 2, uploadRunAttempt: 1 };
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const bytes = Buffer.from(JSON.stringify(item));
  const digest = hash(bytes);
  assert.deepEqual(verifiedInput(bytes, digest, R.uploadRun), item);
  for (const invalid of [undefined, "", "0".repeat(64), digest.toUpperCase()]) {
    assert.throws(() => verifiedInput(bytes, invalid, R.uploadRun), /digest/);
  }
  assert.throws(() => verifiedInput(Buffer.concat([bytes, Buffer.from(" ")]), digest, R.uploadRun), /digest/);
  const huge = Buffer.alloc(1048577);
  assert.throws(() => verifiedInput(huge, hash(huge), R.uploadRun), /digest/);
  for (const mutation of [{ publicProtectedHardware: "disabled" }, { uploadRunId: R.uploadRun + "0" },
    { sourceRunId: R.uploadRun }, { sourceRunId: 71 }, { sourceRunAttempt: 0 }, { uploadRunAttempt: true },
    { uploadRunAttempt: "1" }, { keystoneScope: "internal-testing" }, { ipaSha256: "changed" }]) {
    const bad = Buffer.from(JSON.stringify({ ...item, ...mutation }));
    assert.throws(() => verifiedInput(bad, hash(bad), R.uploadRun), /Wrong/);
  }
});

for (const staff of [true, false]) {
  test("submit only the missing membership, internal present=" + staff, async () => {
    const f = fixture({ assigned: !staff, staff, external: "IN_BETA_TESTING", review: "APPROVED" });
    const result = await f.run();
    assert.equal(result.status, "AVAILABLE_TO_BOTH_TESTER_GROUPS");
    assert.deepEqual(f.writes.map(w => w.payload.data), [[{ type: "betaGroups", id: staff ? R.group : R.internalGroup }]]);
    await f.run();
    assert.equal(f.writes.length, 1);
  });
}

for (const [key, value] of Object.entries({ name: "Other", isInternalGroup: false, publicLinkEnabled: true, publicLink: R.publicLink })) {
  test("reject internal group drift in " + key, async () => {
    const f = fixture();
    f.internalGroup.attributes[key] = value;
    await assert.rejects(f.run(), /internal group identity/);
    assert.equal(f.writes.length, 0);
  });
}

test("decline changed group inventory", async () => {
  const f = fixture();
  await assert.rejects(publish(async (...args) => {
    const r = await f.api(...args);
    if (args[1].endsWith("/betaGroups")) r.data.push({ id: "extra" });
    return r;
  }, f.receipt, R.uploadRun), /group inventory/);
  assert.equal(f.writes.length, 0);
});

test("stop after partial assignment, no extra writes", async () => {
  const f = fixture();
  await assert.rejects(runWithSnapshots(f, (b, n) => {
    if (n > 1) {
      b.included = b.included.filter(x => x.id !== R.internalGroup);
      b.data.relationships.betaGroups.data.pop();
    }
  }), /Missing verified/);
  assert.equal(f.writes.length, 1);
});

test("duplicate complete relationship rejected", async () => {
  const f = fixture({ assigned: true });
  await assert.rejects(runWithSnapshots(f, b => {
    b.data.relationships.betaGroups.data[1].id = R.group;
  }));
  assert.equal(f.writes.length, 0);
});

test("uncertain group write is never retried", async () => {
  const f = fixture({ failAt: "/v1/builds/" + R.appleBuild + "/relationships/betaGroups" });
  await assert.rejects(f.run(), /HTTP 503/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.checkpoints.at(-1).status, "BLOCKED");
});

test("external approval alone cannot confirm both audiences", async () => {
  const f = fixture({ assigned: true, external: "IN_BETA_TESTING", review: "APPROVED", internal: "READY_FOR_BETA_TESTING" });
  assert.equal((await f.run()).status, "APPLE_STATE_PROPAGATION_PENDING");
  assert.equal(f.writes.length, 0);
});

test("stop on loss of internal group after enablement", async () => {
  const f = fixture({ assigned: true });
  await assert.rejects(runWithSnapshots(f, (b, n) => {
    if (n > 1) {
      b.included = b.included.filter(x => x.id !== R.internalGroup);
      b.data.relationships.betaGroups.data = [{ type: "betaGroups", id: R.group }];
    }
  }), /Missing verified/);
  assert.deepEqual(f.writes.map(w => w.method), ["PATCH"]);
});

test("reject third complete assignment even if both target groups remain", async () => {
  const f = fixture({ assigned: true });
  await assert.rejects(runWithSnapshots(f, b => {
    const extra = { type: "betaGroups", id: "other" };
    b.included.push(extra);
    b.data.relationships.betaGroups.data.push(extra);
  }), /Unexpected Apple build audience/);
  assert.equal(f.writes.length, 0);
});

test("do not infer approved availability from state alone", async () => {
  const f = fixture({ assigned: true, external: "IN_BETA_TESTING", review: null });
  assert.equal((await f.run()).status, "APPLE_STATE_PROPAGATION_PENDING");
  assert.equal(f.writes.length, 0);
});

test("ready external testing without approved review makes no notification", async () => {
  const f = fixture({ assigned: true, auto: true, external: "READY_FOR_BETA_TESTING", review: null });
  await assert.rejects(f.run(), /approved beta review/);
  assert.equal(f.writes.length, 0);
});
