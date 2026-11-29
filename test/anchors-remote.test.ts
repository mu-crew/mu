// The remote anchor (`remoteAnchorWrapper`, `newRemoteKey`): src/agents/spawn.ts and spawn-plugin.ts
// still wrap a remote hook-harness launch in it. Pinned here, apart from the remote hooks channel
// (a stub until ut-hooks-osc u6), so the anchor keeps its own test.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newRemoteKey, remoteAnchorWrapper } from "../src/anchors.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mu-anchors-remote-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the remote anchor", () => {
  it("is written under the remote HOME alone with the worker's key, then the command runs in place", () => {
    const home = join(dir, "remote-home");
    mkdirSync(home);
    const key = newRemoteKey("auth", "cw");
    expect(key).toMatch(/^[^/]+\/auth\.cw\.[0-9a-f]{12}$/);
    const out = execFileSync(
      "/bin/sh",
      [
        "-c",
        remoteAnchorWrapper("echo ran:$$", {
          agent_name: "cw",
          workstream: "auth",
          role: "worker",
          cli: "claude",
          orchestrator: false,
          remote_key: key,
        }),
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          SHELL: "/bin/sh",
          // The home dir is read first, so the XDG state home gets nothing.
          XDG_STATE_HOME: join(dir, "remote-xdg"),
        },
      },
    );
    const pid = /^ran:(\d+)$/m.exec(out)?.[1];
    const anchors = join(home, ".local", "state", "mu-next", "anchors");
    expect(readdirSync(anchors)).toEqual([`${pid}.json`]);
    expect(existsSync(join(dir, "remote-xdg"))).toBe(false);
    expect(JSON.parse(readFileSync(join(anchors, `${pid}.json`), "utf8"))).toMatchObject({
      agent_name: "cw",
      cli: "claude",
      remote_key: key,
      start_time: expect.any(Number),
    });
  });
});
