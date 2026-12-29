import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { makeToken } from "./inspect-ios-store.mjs";


export const RELEASE = Object.freeze({
  app: "6817118871", bundle: "com.romanmodin.redwallet",
  version: "8.0.1", build: "1798539506",
  appleBuild: "512c9b4d-7fc2-4243-9bb3-33f51d73e555",
  group: "463ff340-3283-4f17-949d-39c7aa929da2",
  groupName: "RedWallet Early Testers",
  internalGroup: "0bc2722a-48b6-4520-871d-dd5a4a8988cb",
  internalGroupName: "Roman iPhone Testing",
  publicLink: "https://testflight.apple.com/join/UuExh5RP",
  source: "f6a7acd3c02ccb9ccc34766e15563c748d649670",
  orchestration: "a7d5c3f7aed1f31bcbdf020229600ecac1772d11",
  uploadRun: "52508012891",
  ipa: "7356185af54aeb8581967e0d359d9ee3bf1887e1a4e7d7cdf21d40b3cc558fd9"
});
const buildPath = "/v1/builds/" + RELEASE.appleBuild;
const appGroupsPath = "/v1/apps/" + RELEASE.app + "/betaGroups";
const assert = (condition, message) => { if (!condition) throw Error(message); };
const id = (value) => {
  assert(typeof value === "string" && /^[A-Za-z0-9-]+$/.test(value), "Invalid Apple resource identity");
  return value;
};

export function apiClient(token, request = fetch) {
  return async (method, path, query = {}, payload) => {
    const allowed = method === "GET"
      ? ["/v1/apps/" + RELEASE.app, appGroupsPath, buildPath, buildPath + "/betaBuildLocalizations"].includes(path) ||
        (path === "/v1/builds" && query["filter[app]"] === RELEASE.app && query["filter[version]"] === RELEASE.build)
      : method === "POST"
        ? [buildPath + "/relationships/betaGroups", "/v1/betaAppReviewSubmissions", "/v1/buildBetaNotifications"].includes(path)
        : method === "PATCH" && /^\/v1\/buildBetaDetails\/[A-Za-z0-9-]+$/.test(path);
    assert(allowed, "Unexpected Apple operation");
    const url = new URL(path, "https://api.appstoreconnect.apple.com");
    url.search = new URLSearchParams(query).toString();
    const response = await request(url, {
      method, redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + token, Accept: "application/json",
        ...(payload ? { "Content-Type": "application/json" } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {})
    });
    assert(response.ok, "Apple operation failed: HTTP " + response.status + " (" + method + " " + path + ")");
    const result = response.status === 204 ? {} : await response.json();
    assert(!result.links?.next, "Incomplete Apple response");
    return result;
  };
}

export function verifyReceipt(receipt, uploadRun) {
  assert(uploadRun === RELEASE.uploadRun, "Wrong uploaded release");
  const expected = {
    publicSourceCommit: RELEASE.source, sourceCommit: RELEASE.source,
    orchestrationCommit: RELEASE.orchestration, ipaSha256: RELEASE.ipa,
    lightningNetwork: "mainnet", keystoneScope: "standard", signatureVerification: "passed",
    sourceMappingVerification: "passed"
  };
  assert(Object.entries(expected).every(([k, v]) => receipt[k] === v), "Wrong uploaded package receipt");
  assert(receipt.bundles?.length === 2 &&
    new Set(receipt.bundles.map(x => x.bundleId)).size === 2 &&
    receipt.bundles.every(x => [RELEASE.bundle, RELEASE.bundle + ".Stickers"].includes(x.bundleId) &&
      x.build === RELEASE.build && x.version === RELEASE.version &&
      JSON.stringify(x.architectures) === '["arm64"]'), "Wrong uploaded bundle");
}

function verifyPublicGroup(group) {
  assert(group?.id === RELEASE.group && group.attributes?.name === RELEASE.groupName &&
    group.attributes?.isInternalGroup === false &&
    group.attributes?.publicLinkEnabled === true && group.attributes?.publicLink === RELEASE.publicLink,
    "Existing public group identity or link changed");
}

function verifyInternalGroup(group) {
  assert(group?.id === RELEASE.internalGroup && group.attributes?.name === RELEASE.internalGroupName &&
    group.attributes?.isInternalGroup === true && group.attributes?.publicLinkEnabled !== true &&
    !group.attributes?.publicLink, "Existing internal group identity changed");
}

function verifiedAssignment(build, included) {
  const relationship = build.relationships?.betaGroups;
  const ids = relationship?.data;
  const total = relationship?.meta?.paging?.total;
  const groups = included.filter(item => item.type === "betaGroups");
  assert(Array.isArray(ids) && !relationship.links?.next &&
    (total === undefined || total === ids.length) && groups.length === ids.length,
    "Incomplete Apple build group membership");
  const assigned = new Set();
  for (const ref of ids) {
    assert(ref?.type === "betaGroups" && [RELEASE.group, RELEASE.internalGroup].includes(ref.id) &&
      !assigned.has(ref.id), "Unexpected Apple build audience");
    const matches = groups.filter(g => g.id === ref.id);
    assert(matches.length === 1, "Incomplete Apple build group identity");
    if (ref.id === RELEASE.group) verifyPublicGroup(matches[0]);
    else verifyInternalGroup(matches[0]);
    assigned.add(ref.id);
  }
  return { groupAssigned: assigned.has(RELEASE.group), internalGroupAssigned: assigned.has(RELEASE.internalGroup) };
}

function snapshot(response) {
  const build = response.data, included = response.included || [];
  assert(build?.id === RELEASE.appleBuild && build.type === "builds" &&
    build.attributes?.version === RELEASE.build, "Wrong Apple build identity");
  assert(build.attributes.processingState === "VALID" && build.attributes.expired === false,
    "Build is not valid for testing");
  assert(build.attributes.usesNonExemptEncryption === false, "Existing export compliance requires attention");
  assert(build.attributes.buildAudienceType === "APP_STORE_ELIGIBLE", "Build is internal only");
  const single = type => {
    const items = included.filter(x => x.type === type);
    assert(items.length === 1, "Missing or ambiguous Apple build resource");
    return items[0];
  };
  const version = single("preReleaseVersions");
  assert(version?.id === build.relationships?.preReleaseVersion?.data?.id &&
    version.attributes?.version === RELEASE.version && version.attributes?.platform === "IOS", "Wrong marketing version");
  const detail = single("buildBetaDetails");
  assert(detail?.id === build.relationships?.buildBetaDetail?.data?.id, "Missing build beta detail");
  id(detail.id);
  assert(typeof detail.attributes?.autoNotifyEnabled === "boolean", "Incomplete Apple notification setting");
  const reviews = included.filter(x => x.type === "betaAppReviewSubmissions");
  assert(reviews.length <= 1, "Ambiguous beta review");
  const review = reviews[0];
  const submission = build.relationships?.betaAppReviewSubmission?.data;
  if (review) {
    id(review.id);
    assert(review.id === submission?.id, "Wrong beta review identity");
    assert(["WAITING_FOR_REVIEW", "IN_REVIEW", "APPROVED"].includes(review.attributes?.betaReviewState),
      "External testing requires manual investigation");
  } else {
    assert(submission === null, "Incomplete Apple review membership");
  }
  return {
    processingState: build.attributes.processingState,
    internalBuildState: detail.attributes?.internalBuildState,
    externalBuildState: detail.attributes?.externalBuildState,
    autoNotifyEnabled: detail.attributes?.autoNotifyEnabled === true,
    detailId: detail.id,
    betaReviewState: review?.attributes?.betaReviewState || null,
    reviewId: review?.id || null,
    ...verifiedAssignment(build, included)
  };
}

export async function publish(api, receipt, uploadRun, save = () => {}) {
  verifyReceipt(receipt, uploadRun);
  const report = { appId: RELEASE.app, build: RELEASE.build, version: RELEASE.version,
    appleBuildId: RELEASE.appleBuild, groupId: RELEASE.group, internalGroupId: RELEASE.internalGroup, publicLink: RELEASE.publicLink,
    uploadRunId: RELEASE.uploadRun, sourceCommit: RELEASE.source, ipaSha256: RELEASE.ipa,
    operations: [], status: "CHECKING" };
  const record = (status, state) => {
    Object.assign(report, state || {}, { status, checkedAt: new Date().toISOString() });
    save(structuredClone(report));
  };
  const info = async (requireAssignment = true) => {
    const state = snapshot(await api("GET", buildPath, {
      include: "buildBetaDetail,betaAppReviewSubmission,betaGroups,preReleaseVersion"
    }));
    assert(["READY_FOR_BETA_TESTING", "IN_BETA_TESTING"].includes(state.internalBuildState), "Internal testing prerequisite not met");
    assert(["READY_FOR_BETA_SUBMISSION", "WAITING_FOR_BETA_REVIEW", "IN_BETA_REVIEW", "READY_FOR_BETA_TESTING", "IN_BETA_TESTING"].includes(state.externalBuildState),
      "External testing requires manual investigation");
    if (requireAssignment) assert(state.groupAssigned && state.internalGroupAssigned, "Missing verified tester group assignment");
    return state;
  };
  try {
    const app = (await api("GET", "/v1/apps/" + RELEASE.app)).data;
    assert(app?.id === RELEASE.app && app.attributes?.bundleId === RELEASE.bundle, "Wrong Apple app identity");
    // Verify membership using app-scoped endpoints. The independent live inspector
    // reads the app-scoped relationships successfully; this avoids expanding app data.
    const page = await api("GET", appGroupsPath, { limit: "200" });
    const groups = page.data;
    assert(Array.isArray(groups) && groups.length === 2 && !page.links?.next &&
      (page.meta?.paging?.total === undefined || page.meta.paging.total === groups.length),
      "Unexpected Apple tester group inventory");
    const internal = groups.filter(x => x.id === RELEASE.internalGroup);
    assert(internal.length === 1, "Missing existing internal group");
    verifyInternalGroup(internal[0]);
    const matches = groups.filter(x => x.id === RELEASE.group);
    assert(matches.length === 1, "Existing public group is not in the verified app");
    const group = matches[0];
    verifyPublicGroup(group);
    const builds = (await api("GET", "/v1/builds", {
      "filter[app]": RELEASE.app, "filter[version]": RELEASE.build, limit: "200"
    })).data;
    assert(builds.length === 1 && builds[0].type === "builds" &&
      builds[0].id === RELEASE.appleBuild && builds[0].attributes?.version === RELEASE.build,
      "Wrong Apple build app membership");
    report.appScopedMembershipVerified = true;
    let state = await info(false);
    const locales = (await api("GET", buildPath + "/betaBuildLocalizations", { limit: "200" })).data;
    assert(locales.some(x => x.attributes?.locale === "en-US" &&
      typeof x.attributes?.whatsNew === "string" && x.attributes.whatsNew.trim().length > 0),
      "Existing beta release notes are missing");
    record("PRECHECK_PASSED", state);

    const missing = [];
    if (!state.groupAssigned) missing.push({ type: "betaGroups", id: RELEASE.group });
    if (!state.internalGroupAssigned) missing.push({ type: "betaGroups", id: RELEASE.internalGroup });
    if (missing.length) {
      await api("POST", buildPath + "/relationships/betaGroups", {}, { data: missing });
      if (!state.groupAssigned) report.operations.push("assigned_existing_public_group");
      if (!state.internalGroupAssigned) report.operations.push("assigned_existing_internal_group");
      state = await info();
      record("GROUPS_ASSIGNED", state);
    }
    if (!state.autoNotifyEnabled && state.externalBuildState !== "IN_BETA_TESTING") {
      await api("PATCH", "/v1/buildBetaDetails/" + state.detailId, {}, {
        data: { type: "buildBetaDetails", id: state.detailId, attributes: { autoNotifyEnabled: true } }
      });
      report.operations.push("enabled_release_after_approval");
      state = await info();
      assert(state.autoNotifyEnabled, "Automatic release setting not confirmed");
      record("RELEASE_AFTER_APPROVAL_ENABLED", state);
    }
    if (state.externalBuildState === "READY_FOR_BETA_SUBMISSION" && !state.reviewId) {
      await api("POST", "/v1/betaAppReviewSubmissions", {}, {
        data: { type: "betaAppReviewSubmissions",
          relationships: { build: { data: { type: "builds", id: RELEASE.appleBuild } } } }
      });
      report.operations.push("submitted_beta_review");
      state = await info();
      record("BETA_REVIEW_SUBMITTED", state);
    }
    if (state.externalBuildState === "READY_FOR_BETA_TESTING") {
      assert(state.betaReviewState === "APPROVED", "External testing requires approved beta review");
      await api("POST", "/v1/buildBetaNotifications", {}, {
        data: { type: "buildBetaNotifications",
          relationships: { build: { data: { type: "builds", id: RELEASE.appleBuild } } } }
      });
      report.operations.push("started_approved_external_testing");
      state = await info();
    }
    assert(state.groupAssigned && state.internalGroupAssigned, "Missing verified tester group assignment");
    record(state.externalBuildState === "IN_BETA_TESTING" && state.internalBuildState === "IN_BETA_TESTING" && state.betaReviewState === "APPROVED"
      ? "AVAILABLE_TO_BOTH_TESTER_GROUPS"
      : state.reviewId && ["WAITING_FOR_REVIEW", "IN_REVIEW"].includes(state.betaReviewState)
        ? "APPLE_BETA_REVIEW_PENDING" : "APPLE_STATE_PROPAGATION_PENDING", state);
    return report;
  } catch (error) {
    record("BLOCKED");
    throw error;
  }
}

// Verify exactly the bytes accepted by the previous GitHub-only step, before Apple authentication.
export function verifiedInput(bytes, digest, uploadRun) {
  assert(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 1048576 &&
    createHash("sha256").update(bytes).digest("hex") === digest, "Wrong verification receipt digest");
  const receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  verifyReceipt(receipt, uploadRun);
  assert(receipt.publicProtectedHardware === "enabled" && receipt.uploadRunId === uploadRun &&
    typeof receipt.sourceRunId === "string" && /^[1-9][0-9]*$/.test(receipt.sourceRunId) &&
    receipt.sourceRunId !== uploadRun && [receipt.sourceRunAttempt, receipt.uploadRunAttempt]
      .every(n => Number.isSafeInteger(n) && n > 0), "Wrong protected release handoff");
  return receipt;
}

async function main() {
  try {
    const receipt = verifiedInput(readFileSync(process.env.UPLOAD_RECEIPT_PATH),
      process.env.VERIFIED_RECEIPT_SHA256, process.env.UPLOAD_RUN_ID);
    const token = makeToken(JSON.parse(process.env.APP_STORE_CONNECT_API_KEY_CONTENT || ""));
    const report = await publish(apiClient(token), receipt, process.env.UPLOAD_RUN_ID,
      value => writeFileSync("redwallet-public-beta-verification.json", JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    const safe = /^(Wrong |Invalid Apple |Unexpected Apple |Apple operation failed: HTTP |Incomplete Apple |Build is |Existing |Missing |Ambiguous |Internal testing |External testing |Public group |Automatic release )/;
    console.error(safe.test(error.message) ? error.message : "Public TestFlight release stopped; inspect its saved checkpoint");
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
