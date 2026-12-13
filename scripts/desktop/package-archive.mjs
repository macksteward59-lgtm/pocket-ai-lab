import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { EXPERIMENTAL_GGUF } from "./launcher-lib.mjs";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

const FORBIDDEN = /(^|\/)(\.env($|\..*)|node_modules|dist|models|\.git|\.governance-inbox|\.governance-outbox)(\/|$)|(\.gguf|\.pem|\.key)$|id_rsa|credentials\.json|(^|\/)secret/i;
const PUBLISHED_MANIFEST = "pocket-ai-lab-desktop-manifest.json";
const HASH_EXCLUDED = new Set(["manifest.json", "START-HERE.txt"]);

export function isForbiddenRelative(relative) {
  const normalized = relative.split(path.sep).join("/");
  if (normalized === ".env.example" || normalized.endsWith("/.env.example")) return false;
  if (path.basename(normalized) === EXPERIMENTAL_GGUF) return true;
  return FORBIDDEN.test(normalized);
}

export function stagePath(record) {
  const tab = record.indexOf("\t");
  if (tab < 0) throw new Error("Unexpected git ls-files --stage record");
  const mode = record.slice(0, tab).split(" ")[0];
  if (mode === "160000") return "";
  return record.slice(tab + 1).split(path.sep).join("/");
}

export async function collectFiles(root) {
  const { stdout } = await execFileAsync("git", ["ls-files", "-z", "--stage"], { cwd: root });
  const files = stdout.split("\0").filter(Boolean)
    .map(stagePath)
    .filter(file => file && !isForbiddenRelative(file))
    .sort();
  for (const required of ["scripts/local-gguf/lib.mjs", "scripts/desktop/launcher-lib.mjs", "tsconfig.json", "package.json"]) {
    if (!files.includes(required)) throw new Error("Archive is missing " + required);
  }
  if (!files.some(file => file.endsWith(".test.mjs") || file.endsWith(".test.ts"))) {
    throw new Error("Archive includes no tests, so packaged npm test would not match the repository.");
  }
  return files;
}

export async function assertNoSecrets(root, files) {
  for (const relative of files) {
    if (isForbiddenRelative(relative)) throw new Error("Refusing to package " + relative);
    const absolute = path.join(root, relative);
    const info = await stat(absolute);
    if (info.size > 2_000_000) continue;
    const text = (await readFile(absolute)).toString("utf8");
    const privateKey = "-----BEGIN " + "PRIVATE KEY-----";
    const opensshKey = "-----BEGIN " + "OPENSSH PRIVATE KEY-----";
    if (text.includes(privateKey) || text.includes(opensshKey)) {
      throw new Error("Refusing to package a private key in " + relative);
    }
  }
}

export async function buildArchive({ root = repoRoot, destDir, archiveName = "pocket-ai-lab-desktop.zip", beforeCommit } = {}) {
  const files = await collectFiles(root);
  await assertNoSecrets(root, files);
  const sourceCommit = await gitCommit(root);
  const stagingParent = await mkdtemp(path.join(os.tmpdir(), "pocket-desktop-"));
  let stageDir = "";
  try {
    const staging = path.join(stagingParent, "stage");
    const packedRoot = path.join(staging, "pocket-ai-lab");
    await mkdir(packedRoot, { recursive: true });
    for (const relative of files) {
      await copyInto(path.join(root, relative), path.join(packedRoot, relative));
    }
    await writeFile(path.join(packedRoot, "start-pocket-ai-lab.sh"), rootShell(), { mode: 0o755 });
    await writeFile(path.join(packedRoot, "Start Pocket AI Lab.command"), macCommand(), { mode: 0o755 });
    await writeFile(path.join(packedRoot, "Start Pocket AI Lab.bat"), windowsBat());
    const manifestFiles = await hashPackedFiles(packedRoot);
    const manifest = {
      name: "pocket-ai-lab-desktop",
      kind: "portable-source-and-launcher",
      sourceCommit,
      scope: "Tracked repository files for this commit, including tests and tsconfig, plus generated root start scripts. The launcher stays at scripts/desktop so its import of scripts/local-gguf/lib.mjs resolves. No node_modules, models, or secrets.",
      standaloneNativeInstaller: false,
      windowsTested: false,
      macTested: false,
      linuxVerifiedByArchiveBuild: true,
      iphoneIncluded: false,
      weightsIncluded: false,
      experimentalCustomGgufIncluded: false,
      authorized: false,
      production: false,
      greetingQualityFixed: false,
      launcherModule: "scripts/desktop/launcher.mjs",
      prerequisites: [
        "Node.js 22 or newer, installed by you",
        "npm install once in the unpacked folder while online",
        "Optional llama-server installed by you",
        "Optional local GGUF selected with POCKET_GGUF_PATH or ~/.pocket-ai-lab/model.json"
      ],
      files: manifestFiles
    };
    await writeFile(path.join(packedRoot, "manifest.json"), JSON.stringify(manifest, null, 2));
    await writeFile(path.join(packedRoot, "START-HERE.txt"), startHere(sourceCommit));

    await mkdir(destDir, { recursive: true });
    stageDir = path.join(destDir, ".pocket-desktop-staging-" + process.pid + "-" + Date.now() + "-" + randomBytes(4).toString("hex"));
    await mkdir(stageDir);
    const tempArchive = path.join(stageDir, archiveName);
    const tempSha = path.join(stageDir, archiveName + ".sha256");
    const tempManifest = path.join(stageDir, PUBLISHED_MANIFEST);
    await zip(staging, tempArchive);
    const archiveBytes = await readFile(tempArchive);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
    const shaText = sha256 + "  " + archiveName + "\n";
    const manifestText = JSON.stringify(manifest, null, 2);
    await writeFile(tempSha, shaText);
    await writeFile(tempManifest, manifestText);
    await validateStagedArchive({
      tempArchive,
      tempSha,
      tempManifest,
      archiveBytes,
      sha256,
      shaText,
      manifestText,
      manifestFiles,
      extractDir: path.join(stagingParent, "verify")
    });
    if (typeof beforeCommit === "function") await beforeCommit();

    const archivePath = path.join(destDir, archiveName);
    await publishFiles([
      { from: tempArchive, to: archivePath },
      { from: tempSha, to: archivePath + ".sha256" },
      { from: tempManifest, to: path.join(destDir, PUBLISHED_MANIFEST) }
    ]);
    return { archivePath, sha256, bytes: archiveBytes.length, fileCount: manifestFiles.length, manifest };
  } finally {
    await rm(stagingParent, { recursive: true, force: true });
    if (stageDir) await rm(stageDir, { recursive: true, force: true });
  }
}

async function hashPackedFiles(packedRoot) {
  const relative = (await listFiles(packedRoot)).filter(file => !HASH_EXCLUDED.has(file)).sort();
  const manifestFiles = [];
  for (const file of relative) {
    const bytes = await readFile(path.join(packedRoot, file));
    manifestFiles.push({ path: file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return manifestFiles;
}

async function listFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(path.join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

async function validateStagedArchive({ tempArchive, tempSha, tempManifest, archiveBytes, sha256, shaText, manifestText, manifestFiles, extractDir }) {
  if (archiveBytes.length === 0) throw new Error("The archive is empty.");
  if (archiveBytes.length > 25 * 1024 * 1024) throw new Error("The archive is larger than 25MB.");
  const stagedBytes = await readFile(tempArchive);
  if (stagedBytes.length === 0) throw new Error("The archive is empty.");
  if (stagedBytes.length > 25 * 1024 * 1024) throw new Error("The archive is larger than 25MB.");
  if (!stagedBytes.equals(archiveBytes)) throw new Error("The staged archive failed integrity verification.");
  if (createHash("sha256").update(stagedBytes).digest("hex") !== sha256) throw new Error("The staged archive failed integrity verification.");
  await verifyZipIntegrity(tempArchive);
  await assertManifestMatchesArchive(tempArchive, manifestFiles, extractDir);
  if (await readFile(tempSha, "utf8") !== shaText) throw new Error("Staged checksum sidecar failed verification.");
  if (await readFile(tempManifest, "utf8") !== manifestText) throw new Error("Staged manifest sidecar failed verification.");
}

async function assertManifestMatchesArchive(archivePath, manifestFiles, extractDir) {
  await mkdir(extractDir, { recursive: true });
  await runCommand("unzip", ["-qq", archivePath, "-d", extractDir]);
  const packed = path.join(extractDir, "pocket-ai-lab");
  for (const entry of manifestFiles) {
    const bytes = await readFile(path.join(packed, entry.path));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== entry.sha256 || bytes.length !== entry.bytes) {
      throw new Error("Archive file hash does not match the manifest for " + entry.path);
    }
  }
}

function verifyZipIntegrity(archivePath) {
  return runCommand("unzip", ["-tqq", archivePath]);
}

function runCommand(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", code => {
      if (code === 0) resolve();
      else reject(new Error(file + " exited " + code + (stderr ? ": " + stderr.trim() : "")));
    });
  });
}

async function publishFiles(pairs) {
  const backups = [];
  try {
    for (const pair of pairs) {
      const backup = pair.to + ".pocket-desktop-backup";
      let had = false;
      try {
        await rename(pair.to, backup);
        had = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      backups.push({ to: pair.to, backup, had });
      await rename(pair.from, pair.to);
    }
  } catch (error) {
    for (const item of [...backups].reverse()) {
      await rm(item.to, { force: true });
      if (item.had) await rename(item.backup, item.to);
    }
    throw error;
  }
  for (const item of backups) {
    if (item.had) await rm(item.backup, { force: true });
  }
}

async function gitCommit(root) {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

async function copyInto(source, target) {
  await mkdir(path.dirname(target), { recursive: true });
  const data = await readFile(source);
  await writeFile(target, data);
  try {
    const info = await stat(source);
    await chmod(target, info.mode & 0o777);
  } catch {
    // Some artifact filesystems reject mode changes. The bytes are still copied.
  }
}

function rootShell() {
  return `#!/bin/sh
set -eu
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22 or newer is required. This portable launcher does not install Node and is not a standalone native installer."
  exit 1
fi
exec node scripts/desktop/launcher.mjs "$@"
`;
}

function macCommand() {
  return `#!/bin/sh
cd "$(dirname "$0")"
exec ./start-pocket-ai-lab.sh "$@"
`;
}

function windowsBat() {
  return [
    "@echo off",
    "cd /d \"%~dp0\"",
    "where node >nul 2>&1",
    "if errorlevel 1 (",
    "  echo Node.js 22 or newer is required. This portable launcher does not install Node and is not a standalone native installer.",
    "  exit /b 1",
    ")",
    "node \"scripts\\desktop\\launcher.mjs\" %*",
    ""
  ].join("\r\n");
}

function startHere(sourceCommit) {
  return [
    "Pocket AI Lab portable package",
    "Source commit: " + sourceCommit,
    "",
    "This is not a standalone native installer and not an iPhone app.",
    "Windows and macOS scripts are included and have not been run on those systems.",
    "No model weights are included. The experimental custom GGUF is not included.",
    "A Qwen 0.5B greeting can still be a poor or echoed sentence when the HTTP status is 200. This package does not hide that.",
    "authorized is false. This program does not grant permission.",
    "",
    "First run, while online:",
    "1. Install Node.js 22 or newer yourself.",
    "2. In this folder run: npm install",
    "The launcher will not run that install for you.",
    "After that, npm test and npm run build use the tests and tsconfig.json in this folder.",
    "",
    "Later runs can stay offline for chat. The first governance start needs Python 3.10 or newer and a network once, to create .venv and install the sidecar. If Python is missing, chat still starts and governance is reported unavailable.",
    "One command starts chat, the local model when a GGUF is configured, and governance review:",
    "Linux: ./start-pocket-ai-lab.sh",
    "Headless: ./start-pocket-ai-lab.sh --headless",
    "Skip governance: ./start-pocket-ai-lab.sh --no-governance",
    "macOS: double-click \"Start Pocket AI Lab.command\" after chmod +x, if you choose to try it.",
    "Windows: double-click \"Start Pocket AI Lab.bat\" if you choose to try it.",
    "",
    "Chat listens on 127.0.0.1:4173. Governance review listens on 127.0.0.1:8765/dashboard/.",
    "The start script runs scripts/desktop/launcher.mjs. It listens on 127.0.0.1 only.",
    "Ctrl-C stops the chat server, llama-server if this launcher started it, and the governance sidecar.",
    "Memory stays in your home directory under .pocket-ai-lab/memory.",
    "To use a model you already have, set POCKET_GGUF_PATH to that .gguf file.",
    "Install llama-server yourself. The launcher does not download weights."
  ].join("\n");
}

function zip(staging, archivePath) {
  return new Promise((resolve, reject) => {
    const child = spawn("zip", ["-r", "-X", "-q", archivePath, "pocket-ai-lab"], { cwd: staging });
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolve() : reject(new Error("zip exited " + code)));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = process.argv[2] || process.env.POCKET_DESKTOP_DIST || path.join(repoRoot, "dist", "desktop");
  const result = await buildArchive({ destDir: dest });
  process.stdout.write(result.archivePath + "\n" + result.sha256 + "\n" + result.bytes + "\n");
}
