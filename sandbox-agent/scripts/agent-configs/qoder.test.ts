import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("dump Qoder's native table without overwriting a good snapshot on errors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qoder models "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "dump.ts");
  const binary = join(dir, "qoder cli");
  const snapshot = join(dir, "resources/qoder.json");
  copyFileSync(join(__dirname, "dump.ts"), script);
  function dump(body: string) {
    writeFileSync(
      binary,
      `#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = --list-models ] || exit 1
${body}
`,
      { mode: 0o755 },
    );
    return spawnSync(process.execPath, [...process.execArgv, script, "--agent", "qoder", "--qoder-path", binary], { encoding: "utf8" });
  }
  const result = dump("printf 'Starting...\\n\\033[1mMODEL\\033[0m\\r\\nFast Model\\nAuto\\nAuto\\nPrivate (custom/key)\\nLong (truncated…)\\n'");
  assert.equal(result.status, 0, result.stderr);
  const good = readFileSync(snapshot, "utf8");
  assert.deepEqual(JSON.parse(good), {
    defaultModel: "Auto",
    models: [
      { id: "Fast Model", name: "Fast Model" },
      { id: "Auto", name: "Auto" },
      { id: "custom/key", name: "Private" },
    ],
  });
  for (const body of ["echo MODEL", "echo 'Unexpected output'", "echo 'Not logged in' >&2; exit 1"]) {
    assert.equal(dump(body).status, 1);
    assert.equal(readFileSync(snapshot, "utf8"), good);
  }
});
