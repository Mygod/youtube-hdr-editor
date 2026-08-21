import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RunAlreadyActiveError, RunLock } from "../src/runLock.ts";

test("RunLock excludes another run until the owner releases it", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-run-lock-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const first = await RunLock.acquire(dbPath);

  try {
    await assert.rejects(() => RunLock.acquire(dbPath), RunAlreadyActiveError);
  } finally {
    first.release();
  }

  const second = await RunLock.acquire(dbPath);
  second.release();
  second.release();
});

test("RunLock excludes symlink aliases of the same database", {
  skip: process.platform === "win32" ? "Symlink creation may require elevated privileges on Windows" : false,
}, async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-run-lock-alias-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const aliasPath = path.join(tempDir, "youtube-hdr-alias.sqlite");
  const first = await RunLock.acquire(dbPath);
  await fs.symlink(dbPath, aliasPath);

  try {
    await assert.rejects(() => RunLock.acquire(aliasPath), RunAlreadyActiveError);
  } finally {
    first.release();
  }

  const viaAlias = await RunLock.acquire(aliasPath);
  assert.equal(viaAlias.databasePath, await fs.realpath(dbPath));
  viaAlias.release();
});

test("RunLock rejects hard-linked database aliases", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-run-lock-hardlink-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const aliasPath = path.join(tempDir, "youtube-hdr-hardlink.sqlite");
  await fs.writeFile(dbPath, "");
  await fs.link(dbPath, aliasPath);

  await assert.rejects(() => RunLock.acquire(dbPath), /hard-linked database/);
  await assert.rejects(() => RunLock.acquire(aliasPath), /hard-linked database/);
});

test("RunLock is released when its owner is killed", {
  skip: process.platform === "win32" ? "SIGKILL is not available on Windows" : false,
}, async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-hdr-run-lock-kill-"));
  const dbPath = path.join(tempDir, "youtube-hdr.sqlite");
  const moduleUrl = new URL("../src/runLock.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--experimental-transform-types",
      "--input-type=module",
      "--eval",
      [
        `import { RunLock } from ${JSON.stringify(moduleUrl)};`,
        "const lock = await RunLock.acquire(process.argv[1]);",
        "process.send?.('locked');",
        "setInterval(() => void lock, 1_000);",
      ].join("\n"),
      dbPath,
    ],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  child.stderr.setEncoding("utf8");
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  let readinessTimeout: ReturnType<typeof setTimeout> | undefined;

  try {
    const ready = Promise.race([
      once(child, "message").then(([message]) => String(message)),
      once(child, "exit").then(([code, signal]) => {
        throw new Error(`Lock owner exited before acquiring the lease (${code ?? signal}): ${stderr}`);
      }),
      new Promise<never>((_resolve, reject) => {
        readinessTimeout = setTimeout(
          () => reject(new Error(`Timed out waiting for lock owner: ${stderr}`)),
          5_000,
        );
      }),
    ]);
    assert.match(await ready, /locked/);
    await assert.rejects(() => RunLock.acquire(dbPath), RunAlreadyActiveError);

    assert.equal(child.kill("SIGKILL"), true);
    await once(child, "exit");

    const recovered = await RunLock.acquire(dbPath);
    recovered.release();
  } finally {
    if (readinessTimeout !== undefined) {
      clearTimeout(readinessTimeout);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  }
});
