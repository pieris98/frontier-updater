import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, createBackupFile } from "../src/fs-utils.js";

describe("fs-utils hardening", () => {
  it("prunes old backups beyond maxBackups", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-bak-"));
    try {
      const target = join(dir, "opencode.json");
      await writeFile(target, '{"model":"a/b"}\n', "utf8");

      for (let i = 0; i < 6; i++) {
        await createBackupFile(target, { maxBackups: 3 });
        await new Promise((r) => setTimeout(r, 5));
      }

      const files = await readdir(dir);
      const baks = files.filter((f) => f.endsWith(".bak"));
      assert.equal(baks.length, 3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("acquireLock prevents concurrent runs and recovers stale locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-lock-"));
    try {
      const lockPath = join(dir, "run.lock");
      const first = await acquireLock(lockPath);
      assert.ok(first);

      // Active lock held by current PID must block second acquirer.
      const second = await acquireLock(lockPath);
      assert.equal(second, null);

      await first.release();

      // Write a stale lock with a dead PID and verify automatic recovery.
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 999_999_999, acquiredAt: Date.now() }),
        "utf8",
      );
      const recovered = await acquireLock(lockPath);
      assert.ok(recovered);
      await recovered.release();

      // Expired TTL lock even with a LIVE PID (current process) must be recovered.
      let now = 1_700_000_000_000;
      const heldLive = await acquireLock(lockPath, { ttlMs: 1_000, now: () => now });
      assert.ok(heldLive);
      now += 2_000;
      const recoveredExpired = await acquireLock(lockPath, { ttlMs: 1_000, now: () => now });
      assert.ok(recoveredExpired);
      await recoveredExpired.release();

      // Corrupt lockfile JSON must be recovered cleanly.
      await writeFile(lockPath, "{not valid json", "utf8");
      const recoveredCorrupt = await acquireLock(lockPath);
      assert.ok(recoveredCorrupt);
      await recoveredCorrupt.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
