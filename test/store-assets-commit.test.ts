import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  commitApprovedStoreAssetsOnRoot,
  isSeatMemoryRelativePathAllowed,
} from "../src/index.ts";
import { createFactory as createPluginFactory } from "../plugin/server/core/factory.ts";
import { checkRepoReleaseIntegrity, isTrustedStoreAssetCommitPath } from "../plugin/server/release.ts";
import { disposeDir, gitCommitAll, gitCommitChanges, makeTempDir } from "./helpers.ts";

function initRepo(t: TestContext): string {
  const dir = makeTempDir("store-assets-commit-");
  disposeDir(t, dir);
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "src.ts"), "export const v = 1;\n");
  writeFileSync(join(repo, "package.json"), '{"name":"store-assets-fixture"}\n');
  gitCommitAll(repo, "initial commit");
  return repo;
}

function gitStdout(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function landAcceptedWave(t: TestContext, repo: string, task = "T-LAND"): { factory: ReturnType<typeof createPluginFactory>; landedSha: string } {
  const stateDir = makeTempDir("store-assets-state-");
  disposeDir(t, stateDir);
  const factory = createPluginFactory({ stateDir });
  const headSha = gitStdout(repo, ["rev-parse", "HEAD"]);
  factory.setContract({ task, workspace: repo, gate: "true", artifact: "src.ts" });
  factory.ledger.append({ event: "claim_reported", task, attempt: 1, sha: headSha });
  factory.ledger.append({ event: "gate_started", task, attempt: 1, cmd: "true" });
  factory.ledger.append({ event: "gate_finished", task, attempt: 1, exit: 0, verdict: "green", note: "ok", sha: headSha });
  factory.ledger.append({ event: "report_written", task, attempt: 1, path: `report-${task}-1.md` });
  return { factory, landedSha: headSha };
}

test("commitApprovedStoreAssetsOnRoot returns nothing-to-commit on clean repo and ignores untracked install artifacts", (t) => {
  const repo = initRepo(t);
  const initialHead = gitStdout(repo, ["rev-parse", "HEAD"]);

  const cleanRes = commitApprovedStoreAssetsOnRoot(repo);
  assert.deepEqual(cleanRes, {
    ok: true,
    committed: false,
    reason: "nothing-to-commit",
    headSha: initialHead,
  });

  mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  mkdirSync(join(repo, "supabase", ".temp"), { recursive: true });
  writeFileSync(join(repo, "supabase", ".temp", "cli-latest"), "2.0.0\n");

  const artifactsOnly = commitApprovedStoreAssetsOnRoot(repo);
  assert.deepEqual(artifactsOnly, {
    ok: true,
    committed: false,
    reason: "nothing-to-commit",
    headSha: initialHead,
  });
});

test("commitApprovedStoreAssetsOnRoot commits allowlisted store assets, native icons, and custom draft message", (t) => {
  const repo = initRepo(t);
  const initialHead = gitStdout(repo, ["rev-parse", "HEAD"]);

  writeFileSync(join(repo, ".gitignore"), "node_modules/\n.store-release/screenshots/framed/\n");
  mkdirSync(join(repo, ".store-release", "day0-kit", "graphics", "en-US"), { recursive: true });
  writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":true}\n');
  writeFileSync(join(repo, ".store-release", "day0-kit", "graphics", "en-US", "icon.png"), "png-bytes");

  const nativeAndroidIcon = "app/src/main/res/drawable-nodpi/ic_launcher_studio_foreground.png";
  const iosAppIcon = "ios/App/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png";
  mkdirSync(join(repo, "app/src/main/res/drawable-nodpi"), { recursive: true });
  mkdirSync(join(repo, "ios/App/Images.xcassets/AppIcon.appiconset"), { recursive: true });
  writeFileSync(join(repo, nativeAndroidIcon), "android-png");
  writeFileSync(join(repo, iosAppIcon), "ios-png");

  const res = commitApprovedStoreAssetsOnRoot(repo, [`./${nativeAndroidIcon}`, iosAppIcon]);
  assert.equal(res.ok, true);
  assert.equal(res.committed, true);
  if (res.ok && res.committed) {
    assert.notEqual(res.commitSha, initialHead);
    assert.equal(gitStdout(repo, ["log", "-1", "--pretty=%s"]), "chore(store-assets): approve Store Asset Studio assets");
    assert.deepEqual(
      res.committedPaths.slice().sort(),
      [
        ".gitignore",
        ".store-release/asset-studio.json",
        ".store-release/day0-kit/graphics/en-US/icon.png",
        nativeAndroidIcon,
        iosAppIcon,
      ].sort(),
    );
  }
  assert.equal(gitStdout(repo, ["status", "--porcelain"]), "");

  // Custom draft commitMessage
  writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":false}\n');
  const draftRes = commitApprovedStoreAssetsOnRoot(repo, undefined, {
    commitMessage: "chore(store-assets): save Store Asset Studio draft",
  });
  assert.equal(draftRes.ok, true);
  assert.equal(draftRes.committed, true);
  assert.equal(gitStdout(repo, ["log", "-1", "--pretty=%s"]), "chore(store-assets): save Store Asset Studio draft");
});

test("commitApprovedStoreAssetsOnRoot falls back to Paseo Factory git identity when repo has no author configured", (t) => {
  const repo = initRepo(t);
  execFileSync("git", ["config", "--unset", "user.name"], { cwd: repo });
  execFileSync("git", ["config", "--unset", "user.email"], { cwd: repo });

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevSystem = process.env.GIT_CONFIG_SYSTEM;
  const prevAuthorName = process.env.GIT_AUTHOR_NAME;
  const prevCommitterName = process.env.GIT_COMMITTER_NAME;
  const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
  const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";
  delete process.env.GIT_AUTHOR_NAME;
  delete process.env.GIT_COMMITTER_NAME;
  delete process.env.GIT_AUTHOR_EMAIL;
  delete process.env.GIT_COMMITTER_EMAIL;

  try {
    mkdirSync(join(repo, ".store-release"), { recursive: true });
    writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":true}\n');
    const res = commitApprovedStoreAssetsOnRoot(repo);
    assert.equal(res.ok, true);
    assert.equal(res.committed, true);
    assert.equal(gitStdout(repo, ["log", "-1", "--pretty=%an <%ae>"]), "Paseo Factory <factory@paseo.local>");
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = prevSystem;
    if (prevAuthorName === undefined) delete process.env.GIT_AUTHOR_NAME;
    else process.env.GIT_AUTHOR_NAME = prevAuthorName;
    if (prevCommitterName === undefined) delete process.env.GIT_COMMITTER_NAME;
    else process.env.GIT_COMMITTER_NAME = prevCommitterName;
    if (prevAuthorEmail === undefined) delete process.env.GIT_AUTHOR_EMAIL;
    else process.env.GIT_AUTHOR_EMAIL = prevAuthorEmail;
    if (prevCommitterEmail === undefined) delete process.env.GIT_COMMITTER_EMAIL;
    else process.env.GIT_COMMITTER_EMAIL = prevCommitterEmail;
  }
});

test("commitApprovedStoreAssetsOnRoot fails closed on unrelated dirty files, .scratch/, and sanitized traversal in allowedRelPaths", (t) => {
  const repo = initRepo(t);
  const headBefore = gitStdout(repo, ["rev-parse", "HEAD"]);

  mkdirSync(join(repo, ".store-release"), { recursive: true });
  writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":true}\n');
  writeFileSync(join(repo, "src.ts"), "export const v = 2;\n");

  const dirtyRes = commitApprovedStoreAssetsOnRoot(repo);
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.committed, false);
  if (!dirtyRes.ok) {
    assert.equal(dirtyRes.reason, "unrelated-dirty-files");
    assert.deepEqual(dirtyRes.blockedPaths, ["src.ts"]);
  }
  assert.equal(gitStdout(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(gitStdout(repo, ["diff", "--cached", "--name-only"]), "", "nothing staged on refusal");

  // Clean src.ts, introduce .scratch/todo.md and pass unsafe entries in allowedRelPaths
  execFileSync("git", ["checkout", "--", "src.ts"], { cwd: repo });
  mkdirSync(join(repo, ".scratch"), { recursive: true });
  writeFileSync(join(repo, ".scratch", "todo.md"), "scratch note\n");
  writeFileSync(join(repo, "outside.png"), "outside\n");

  const scratchAndTraversalRes = commitApprovedStoreAssetsOnRoot(repo, [
    "",
    "../outside.png",
    "/outside.png",
    ".scratch/todo.md",
    "a/../outside.png",
  ]);
  assert.equal(scratchAndTraversalRes.ok, false);
  if (!scratchAndTraversalRes.ok) {
    assert.equal(scratchAndTraversalRes.reason, "unrelated-dirty-files");
    assert.deepEqual(scratchAndTraversalRes.blockedPaths?.slice().sort(), [".scratch/todo.md", "outside.png"]);
  }
  assert.equal(gitStdout(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(gitStdout(repo, ["diff", "--cached", "--name-only"]), "");
});

test("commitApprovedStoreAssetsOnRoot handles allowed renames and rejects renames involving non-allowlisted paths", (t) => {
  const repo = initRepo(t);
  mkdirSync(join(repo, ".store-release"), { recursive: true });
  writeFileSync(join(repo, ".store-release", "old.png"), "same-icon-content-for-rename-detection\n");
  gitCommitChanges(repo, "add old store asset");

  execFileSync("git", ["mv", ".store-release/old.png", ".store-release/new.png"], { cwd: repo });
  const okRename = commitApprovedStoreAssetsOnRoot(repo);
  assert.equal(okRename.ok, true);
  assert.equal(okRename.committed, true);
  assert.equal(gitStdout(repo, ["status", "--porcelain"]), "");

  const headBeforeBadRename = gitStdout(repo, ["rev-parse", "HEAD"]);
  execFileSync("git", ["mv", "src.ts", ".store-release/sneaky.ts"], { cwd: repo });
  const badRename = commitApprovedStoreAssetsOnRoot(repo);
  assert.equal(badRename.ok, false);
  if (!badRename.ok) {
    assert.equal(badRename.reason, "unrelated-dirty-files");
    assert.deepEqual(badRename.blockedPaths, ["src.ts"]);
  }
  assert.equal(gitStdout(repo, ["rev-parse", "HEAD"]), headBeforeBadRename);
});

test("checkRepoReleaseIntegrity accepts trusted Store Asset Studio approve/draft commits and custom app.json Expo icons without weakening isSeatMemoryRelativePathAllowed", async (t) => {
  // isSeatMemoryRelativePathAllowed stays strictly limited to seat memory/docs.
  assert.equal(isSeatMemoryRelativePathAllowed(".store-release/asset-studio.json"), false);
  assert.equal(isSeatMemoryRelativePathAllowed("assets/icon.png"), false);
  assert.equal(isSeatMemoryRelativePathAllowed("app/src/main/res/mipmap-xxhdpi/ic_launcher.png"), false);

  const repo = initRepo(t);
  mkdirSync(join(repo, "branding"), { recursive: true });
  writeFileSync(
    join(repo, "app.json"),
    JSON.stringify({
      expo: {
        icon: "./branding/custom-icon.png",
        android: {
          adaptiveIcon: {
            foregroundImage: "./branding/custom-foreground.png",
          },
        },
      },
    }),
  );
  gitCommitChanges(repo, "add app.json");

  const { factory } = landAcceptedWave(t, repo, "T-STORE-1");
  await factory.accept({ task: "T-STORE-1", attempt: 1, accepted_by: "lead" });

  // 1. Seat memory commit after landing
  writeFileSync(join(repo, "CONTEXT.md"), "# Updated context\n");
  gitCommitChanges(repo, "docs: update context");

  // 2. Draft commit after landing
  mkdirSync(join(repo, ".store-release"), { recursive: true });
  writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":false}\n');
  writeFileSync(join(repo, ".gitignore"), ".store-release/screenshots/framed/\n");
  const draftRes = commitApprovedStoreAssetsOnRoot(repo, undefined, {
    commitMessage: "chore(store-assets): save Store Asset Studio draft",
  });
  assert.equal(draftRes.ok, true);

  // 3. Approve commit touching .store-release, assets/**.png, custom app.json Expo icons, iOS AppIcon, Android app/ & android/app/ res
  const trustedPaths = [
    ".store-release/asset-studio.json",
    ".store-release/brand/icon.svg",
    ".store-release/day0-kit/graphics/en-US/icon.png",
    "assets/icon.png",
    "assets/images/adaptive-icon.png",
    "branding/custom-icon.png",
    "branding/custom-foreground.png",
    "ios/App/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png",
    "ios/App/Images.xcassets/AppIcon.appiconset/Contents.json",
    "app/src/main/res/drawable-nodpi/ic_launcher_studio_foreground.png",
    "app/src/main/res/drawable-nodpi/ic_launcher_studio_background.png",
    "app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml",
    "app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml",
    "app/src/main/res/mipmap-xxxhdpi/ic_launcher.png",
    "android/app/src/main/res/mipmap-xxhdpi/ic_launcher_round.png",
  ];
  for (const rel of trustedPaths) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), `content:${rel}\n`);
  }
  writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":true}\n');
  const approveRes = commitApprovedStoreAssetsOnRoot(repo, trustedPaths);
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.committed, true);

  const okIntegrity = await checkRepoReleaseIntegrity({ factory, projectRoot: repo });
  assert.equal(okIntegrity.ok, true, okIntegrity.ok ? "ok" : okIntegrity.message);
});

test("checkRepoReleaseIntegrity fails closed on forged commit subjects, untrusted subjects, and unsafe app.json paths", async (t) => {
  // Case A: forged subject touching src/app.ts
  {
    const repo = initRepo(t);
    const { factory } = landAcceptedWave(t, repo, "T-FORGE-SRC");
    await factory.accept({ task: "T-FORGE-SRC", attempt: 1, accepted_by: "lead" });

    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".store-release"), { recursive: true });
    writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":true}\n');
    writeFileSync(join(repo, "src", "app.ts"), "export const hacked = true;\n");
    gitCommitChanges(repo, "chore(store-assets): approve Store Asset Studio assets");

    const res = await checkRepoReleaseIntegrity({ factory, projectRoot: repo });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "head-not-accepted");
      assert.match(res.message, /src\/app\.ts/);
    }
  }

  // Case B: forged subject touching app/build.gradle
  {
    const repo = initRepo(t);
    const { factory } = landAcceptedWave(t, repo, "T-FORGE-GRADLE");
    await factory.accept({ task: "T-FORGE-GRADLE", attempt: 1, accepted_by: "lead" });

    mkdirSync(join(repo, "app"), { recursive: true });
    writeFileSync(join(repo, "app", "build.gradle"), "// modified\n");
    gitCommitChanges(repo, "chore(store-assets): approve Store Asset Studio assets");

    const res = await checkRepoReleaseIntegrity({ factory, projectRoot: repo });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "head-not-accepted");
      assert.match(res.message, /app\/build\.gradle/);
    }
  }

  // Case C: untrusted commit subject touching .store-release/asset-studio.json
  {
    const repo = initRepo(t);
    const { factory } = landAcceptedWave(t, repo, "T-UNTRUSTED-SUBJ");
    await factory.accept({ task: "T-UNTRUSTED-SUBJ", attempt: 1, accepted_by: "lead" });

    mkdirSync(join(repo, ".store-release"), { recursive: true });
    writeFileSync(join(repo, ".store-release", "asset-studio.json"), '{"approved":true}\n');
    gitCommitChanges(repo, "feat: manually edit asset studio");

    const res = await checkRepoReleaseIntegrity({ factory, projectRoot: repo });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "head-not-accepted");
      assert.match(res.message, /\.store-release\/asset-studio\.json/);
    }
  }

  // Case D: unsafe app.json icon declarations (.scratch/ or non-png or traversal) cannot whitelist arbitrary files
  assert.equal(isTrustedStoreAssetCommitPath(".scratch/icon.png", new Set([".scratch/icon.png"])), false);
  assert.equal(isTrustedStoreAssetCommitPath("../escape.png", new Set(["../escape.png"])), false);
  assert.equal(isTrustedStoreAssetCommitPath("/abs/icon.png", new Set(["/abs/icon.png"])), false);
  assert.equal(isTrustedStoreAssetCommitPath("src/sneaky.ts", new Set(["src/sneaky.ts"])), false);
  {
    const repo = initRepo(t);
    writeFileSync(
      join(repo, "app.json"),
      JSON.stringify({
        expo: {
          icon: "../escape.png",
          android: {
            adaptiveIcon: {
              foregroundImage: "src/sneaky.ts",
            },
          },
        },
      }),
    );
    gitCommitChanges(repo, "add unsafe app.json");
    const { factory } = landAcceptedWave(t, repo, "T-UNSAFE-APPJSON");
    await factory.accept({ task: "T-UNSAFE-APPJSON", attempt: 1, accepted_by: "lead" });

    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "sneaky.ts"), "export const sneaky = true;\n");
    gitCommitChanges(repo, "chore(store-assets): approve Store Asset Studio assets");

    const res = await checkRepoReleaseIntegrity({ factory, projectRoot: repo });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "head-not-accepted");
      assert.match(res.message, /src\/sneaky\.ts/);
    }
  }
});
