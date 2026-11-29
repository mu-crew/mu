// worktreeHolders' lsof scan must not resolve names: `-n -P` turn off the DNS
// and port-name lookups that made the scan take 20-40 s on a host with a slow
// resolver (0.1 s without), and the scan only needs pids and paths.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { worktreeHolders } from "../src/worktree.js";

describe("worktreeHolders lsof arguments", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "mu-lsof-args-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("runs lsof with -n -P (no name resolution) and the field output flags", async () => {
    const log = join(tmp, "args.txt");
    const fake = join(tmp, "lsof");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nexit 0\n`);
    chmodSync(fake, 0o755);
    // No /proc, so the scan falls to lsof; the fake prints nothing, so the result is unknown.
    await worktreeHolders(tmp, { proc: join(tmp, "no-proc"), lsof: fake });
    const args = readFileSync(log, "utf8").trim().split("\n");
    expect(args).toEqual(expect.arrayContaining(["-n", "-P", "-Fpcfan"]));
    expect(args).toContain("-w");
  });
});
