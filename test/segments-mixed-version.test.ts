// Segment versions are checked PER LINE. This build writes v3 and reads v2
// and v3, mixed in one file; a line of any other version (v1 included, a
// future v4) is refused loudly and its segment is never truncated or
// appended after.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { checkSegmentVersion } from "../src/fleet-hazards.js";
import { manifestSelfConsistent, writeManifestFile } from "../src/segment-manifest.js";
import {
  decodeLine,
  discoverPeers,
  encodeSegmentLine,
  flushSegment,
  ingestSegment,
  localMachineId,
  readManifest,
  SEGMENT_FORMAT_VERSION,
  SEGMENT_READ_VERSIONS,
  segmentPath,
  verifyAgainstManifest,
} from "../src/segments.js";
import { sha256Digest, sha256Initial, sha256Update } from "../src/sha256-resumable.js";
import { foreignVersionMessage } from "../src/sync.js";
import { setSyncDirGuardForTests } from "../src/sync-dir-guard.js";
import { addTask } from "../src/tasks/edit.js";
import { ensureWorkstream } from "../src/workstream.js";
import { rmFixtureDir } from "./_fs.js";

describe("segment versions are checked per line", () => {
  let tempDir: string;
  let dir: string;
  let a: Db;
  let b: Db;

  beforeEach(() => {
    // These tests write foreign-version lines on purpose; the guard has its own file.
    setSyncDirGuardForTests(true);
    tempDir = mkdtempSync(join(tmpdir(), "mu-seg-mixed-"));
    dir = join(tempDir, "sync");
    mkdirSync(dir, { recursive: true });
    a = openDb({ path: join(tempDir, "a.db") });
    b = openDb({ path: join(tempDir, "b.db") });
  });

  afterEach(() => {
    setSyncDirGuardForTests(false);
    for (const db of [a, b]) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
    rmFixtureDir(tempDir);
  });

  const seed = (db: Db, ...ids: string[]): void => {
    ensureWorkstream(db, "demo");
    for (const id of ids) {
      addTask(db, { workstream: "demo", localId: id, title: id, impact: 50, effortDays: 1 });
    }
  };
  const hasTask = (db: Db, id: string): boolean =>
    db.prepare("SELECT 1 FROM tasks WHERE local_id = ?").get(id) !== undefined;
  const linesOf = (path: string): string[] =>
    readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  const segA = (): string => segmentPath(dir, localMachineId(a));

  /** The same op re-encoded at `version` (the crc covers `v`). */
  const reencode = (raw: string, version: number): string => {
    const d = decodeLine(raw);
    if (!d.ok) throw new Error(`cannot re-encode: ${d.detail}`);
    return encodeSegmentLine(
      {
        hlc: d.line.hlc,
        machineId: d.line.machine,
        groupId: d.line.group,
        intent: d.line.intent,
        actor: d.line.actor,
        entity: d.line.entity,
        key: d.line.key,
        op: d.line.op,
        payload: d.payloadText,
      },
      version,
    );
  };

  /** A's current history as a segment whose line i is written at
   *  `versions[i]` (default v2), with a fresh (v2) manifest. */
  const writeVersions = async (versions?: readonly number[]): Promise<string[]> => {
    await flushSegment(a, dir);
    const lines = linesOf(segA()).map((l, i) => reencode(l, versions?.[i] ?? 2));
    writeFileSync(segA(), `${lines.join("\n")}\n`);
    stampManifest(2, lines.length);
    return lines;
  };
  const stampManifest = (v: number, count: number): void => {
    const bytes = readFileSync(segA());
    const shaState = sha256Update(sha256Initial(), bytes);
    const last = decodeLine(linesOf(segA()).at(-1) ?? "");
    writeManifestFile(segA(), {
      v,
      machine: localMachineId(a),
      count,
      lastHlc: last.ok ? last.line.hlc : null,
      sha256: sha256Digest(shaState),
      size: bytes.length,
      mtimeMs: statSync(segA()).mtimeMs,
      shaState,
    });
  };
  const peerOfA = () => {
    const peer = discoverPeers(dir, localMachineId(b))[0];
    if (peer === undefined) throw new Error("expected a peer");
    return peer;
  };

  it("writes v3, reads v2 and v3; a v1 line is refused as an unknown version", async () => {
    expect(SEGMENT_FORMAT_VERSION).toBe(3);
    expect(SEGMENT_READ_VERSIONS).toEqual([2, 3]);
    seed(a, "t1", "t2");
    const lines = await writeVersions([1]);
    expect(decodeLine(lines[0] ?? "")).toMatchObject({
      ok: false,
      kind: "unknown-version",
      version: 1,
    });
    expect(ingestSegment(b, peerOfA()).defects).toEqual([
      expect.objectContaining({ kind: "unknown-version", line: 1, version: 1 }),
    ]);
  });

  const rot = (raw: string): string => raw.replace('"crc":"', '"crc":"0');
  const versionsOf = (path: string): number[] =>
    linesOf(path).map((l) => (JSON.parse(l) as { v: number }).v);
  const manifestFile = (): string => segA().replace(/\.jsonl$/, ".manifest");
  const manifestOk = (): void => {
    expect(verifyAgainstManifest(segA()).ok).toBe(true);
    const m = readManifest(segA());
    if (m !== null) expect(manifestSelfConsistent(m)).toBe(true);
  };
  /** Pretend this build was upgraded to read v4 (restored by the caller). */
  const upgrade = (): (() => void) => {
    (SEGMENT_READ_VERSIONS as number[]).push(4);
    return () => {
      (SEGMENT_READ_VERSIONS as number[]).pop();
    };
  };

  describe("a segment holding a line of an unknown version is read-only to this build", () => {
    it("(d) flush appends nothing, repairs nothing, deletes the manifest and reports the segment", async () => {
      seed(a, "t1", "t2");
      await flushSegment(a, dir);
      const n = linesOf(segA()).length;
      await writeVersions(Array.from({ length: n }, (_, i) => (i === n - 1 ? 4 : 2)));
      const bytes = readFileSync(segA());

      seed(a, "t3");
      for (const verify of [false, true, false]) {
        const flushed = await flushSegment(a, dir, { verify });
        expect(flushed).toMatchObject({
          segmentPath: segA(),
          appended: 0,
          selfRepaired: null,
          foreignVersionAt: n,
          foreignVersion: 4,
        });
        expect(readFileSync(segA()).equals(bytes)).toBe(true);
        expect(existsSync(manifestFile())).toBe(false);
      }
    });

    it("the message names the segment and tells the operator to upgrade", async () => {
      seed(a, "t1");
      await writeVersions([4]);
      const flushed = await flushSegment(a, dir, { verify: true });
      expect(foreignVersionMessage(flushed)).toBe(
        `segment ${segA()} has a v4 line written by a newer mu; upgrade mu on this machine`,
      );
    });

    it("mu doctor reports it (segment-version row), and is ok on a readable segment", async () => {
      seed(a, "t1");
      await flushSegment(a, dir);
      expect(checkSegmentVersion(a, dir)).toMatchObject({ severity: "ok" });
      await writeVersions([4]);
      expect(checkSegmentVersion(a, dir)).toMatchObject({
        name: "segment-version",
        severity: "warn",
        detail: `segment ${segA()} has a v4 line written by a newer mu; upgrade mu on this machine`,
      });
    });

    it("rv6r2_segments_placeholder_loss: [v2, corrupt v2, v4, v2] is untouched; after the upgrade the corrupt op is regenerated, nothing lost", async () => {
      seed(a, "t1", "t2", "t3");
      const lines = await writeVersions([2, 2, 4, 2]);
      expect(lines.length).toBeGreaterThanOrEqual(4);
      const damaged = [lines[0], rot(lines[1] ?? ""), ...lines.slice(2)];
      writeFileSync(segA(), `${damaged.join("\n")}\n`);
      const bytes = readFileSync(segA());

      const flushed = await flushSegment(a, dir, { verify: true });
      expect(flushed).toMatchObject({ appended: 0, selfRepaired: null, foreignVersionAt: 3 });
      expect(readFileSync(segA()).equals(bytes)).toBe(true);
      // A peer that was behind stops at the corrupt line, as always.
      expect(ingestSegment(b, peerOfA(), { verify: true }).watermark).toBe(1);

      const restore = upgrade();
      try {
        await flushSegment(a, dir, { verify: true });
        const c = openDb({ path: join(tempDir, "c.db") });
        try {
          expect(ingestSegment(c, peerOfA(), { verify: true }).defects).toEqual([]);
          for (const id of ["t1", "t2", "t3"]) expect(hasTask(c, id)).toBe(true);
        } finally {
          c.close();
        }
        // The behind peer resumes and converges too.
        ingestSegment(b, peerOfA(), { verify: true });
        for (const id of ["t1", "t2", "t3"]) expect(hasTask(b, id)).toBe(true);
      } finally {
        restore();
      }
    });

    it("rv6r2_segments_foreign_manifest: a manifest that vouches for a v4 file is dropped by the scan and never trusted again", async () => {
      seed(a, "t1", "t2");
      await writeVersions([2, 4, 2]);
      expect(existsSync(manifestFile())).toBe(true); // vouching, as an earlier build wrote it
      const bytes = readFileSync(segA());

      const scan = await flushSegment(a, dir, { verify: true });
      expect(scan).toMatchObject({ appended: 0, foreignVersionAt: 2, foreignVersion: 4 });
      expect(existsSync(manifestFile())).toBe(false);

      seed(a, "pending");
      for (const verify of [false, false, true]) {
        const next = await flushSegment(a, dir, { verify });
        expect(next).toMatchObject({ appended: 0, foreignVersionAt: 2, foreignVersion: 4 });
        expect(readFileSync(segA()).equals(bytes)).toBe(true);
        expect(existsSync(manifestFile())).toBe(false);
      }
    });

    it("a foreign line after a corrupt one is found: nothing is repaired or truncated", async () => {
      seed(a, "t1", "t2", "t3");
      const lines = await writeVersions([2, 2, 4, 2]);
      writeFileSync(segA(), `${[lines[0], rot(lines[1] ?? ""), ...lines.slice(2)].join("\n")}\n`);
      const bytes = readFileSync(segA());

      const flushed = await flushSegment(a, dir, { verify: true });

      expect(flushed).toMatchObject({ appended: 0, selfRepaired: null, foreignVersionAt: 3 });
      expect(readFileSync(segA()).equals(bytes)).toBe(true);
    });

    it("pending ops are written after the upgrade, with no loss", async () => {
      seed(a, "t1", "t2");
      await flushSegment(a, dir);
      const n = linesOf(segA()).length;
      await writeVersions(Array.from({ length: n }, (_, i) => (i === n - 1 ? 4 : 2)));
      seed(a, "p1", "p2");
      expect(await flushSegment(a, dir)).toMatchObject({ appended: 0, foreignVersionAt: n });
      expect(await flushSegment(a, dir, { verify: true })).toMatchObject({ appended: 0 });

      const restore = upgrade();
      try {
        const flushed = await flushSegment(a, dir);
        expect(flushed.foreignVersionAt).toBeNull();
        expect(flushed.appended).toBeGreaterThanOrEqual(2);
        expect(versionsOf(segA()).slice(0, n)).toEqual([...Array(n - 1).fill(2), 4]);
        manifestOk();
        expect(ingestSegment(b, peerOfA(), { verify: true }).defects).toEqual([]);
        for (const id of ["t1", "t2", "p1", "p2"]) expect(hasTask(b, id)).toBe(true);
      } finally {
        restore();
      }
    });
  });

  describe("repair of a segment with only readable lines", () => {
    it("a damaged line between valid lines is regenerated from ops, at its own position", async () => {
      seed(a, "t1", "t2", "t3");
      const lines = await writeVersions([2, 2, 2, 2]);
      writeFileSync(segA(), `${[lines[0], rot(lines[1] ?? ""), ...lines.slice(2)].join("\n")}\n`);

      await flushSegment(a, dir, { verify: true });

      // Regenerated from ops (full v12 payload, written as v3), at line 2's
      // own position: same op, so same hlc.
      const regenerated = decodeLine(linesOf(segA())[1] ?? "");
      const original = decodeLine(lines[1] ?? "");
      expect(regenerated.ok && original.ok).toBe(true);
      if (regenerated.ok && original.ok) {
        expect(regenerated.line.v).toBe(SEGMENT_FORMAT_VERSION);
        expect(regenerated.line.hlc).toBe(original.line.hlc);
      }
      expect(linesOf(segA())).toHaveLength(lines.length);
      expect(linesOf(segA())[0]).toBe(lines[0]); // the good prefix keeps its v2 bytes
      // The regenerated tail is written as v3: the same op, so the same hlc.
      const tail = decodeLine(linesOf(segA())[3] ?? "");
      const was = decodeLine(lines[3] ?? "");
      expect(tail.ok && was.ok && tail.line.hlc === was.line.hlc && tail.line.v).toBe(3);
    });

    it("a damaged line the DB cannot regenerate falls back to truncate-and-regenerate", async () => {
      seed(a, "t1", "t2", "t3");
      const lines = await writeVersions([2, 2, 2, 2]);
      const lostOp = decodeLine(lines[1] ?? "");
      if (!lostOp.ok) throw new Error("setup");
      a.prepare("DELETE FROM ops WHERE hlc = ?").run(lostOp.line.hlc);
      writeFileSync(segA(), `${[lines[0], rot(lines[1] ?? ""), ...lines.slice(2)].join("\n")}\n`);

      const flushed = await flushSegment(a, dir, { verify: true });

      expect(flushed.selfRepaired).toMatchObject({ kind: "crc-mismatch", line: 2 });
      expect(linesOf(segA())).toHaveLength(lines.length - 1);
      manifestOk();
      expect(ingestSegment(b, peerOfA(), { verify: true }).defects).toEqual([]);
    });
  });

  it("a corrupt line with NO foreign line later is still truncated and regenerated", async () => {
    seed(a, "t1", "t2", "t3");
    const lines = await writeVersions();
    const corrupt = (lines[1] ?? "").replace('"crc":"', '"crc":"0');
    writeFileSync(segA(), `${[lines[0], corrupt, ...lines.slice(2)].join("\n")}\n`);

    const flushed = await flushSegment(a, dir, { verify: true });

    expect(flushed.selfRepaired).toMatchObject({ kind: "crc-mismatch", line: 2 });
    expect(flushed.foreignVersionAt).toBeNull();
    expect(linesOf(segA())).toHaveLength(lines.length); // regenerated
    expect(ingestSegment(b, peerOfA()).defects).toEqual([]);
  });

  it("peer ingest of a v4 line is an unknown-version defect, stops there, watermark not advanced past it", async () => {
    seed(a, "t1", "t2", "t3", "t4");
    const lines = await writeVersions([2, 2, 2, 4, 2]);

    const result = ingestSegment(b, peerOfA());

    expect(result.defects).toEqual([
      expect.objectContaining({ kind: "unknown-version", line: 4, version: 4 }),
    ]);
    expect(result.truncatedAt).toBe(4);
    expect(result.watermark).toBe(3);
    expect(lines.length).toBeGreaterThanOrEqual(5);
  });

  describe("the v2/v3 seam", () => {
    it("a [v2, v2, v3, v3] segment ingests cleanly on a peer", async () => {
      seed(a, "t1", "t2", "t3");
      const lines = await writeVersions([2, 2, 3, 3]);
      expect(versionsOf(segA()).slice(0, 4)).toEqual([2, 2, 3, 3]);
      const r = ingestSegment(b, peerOfA(), { verify: true });
      expect(r.defects).toEqual([]);
      expect(r.watermark).toBe(lines.length);
      for (const id of ["t1", "t2", "t3"]) expect(hasTask(b, id)).toBe(true);
    });

    it("the owner keeps a good v2 prefix byte-for-byte, appends v3, and trusts a v2 sidecar", async () => {
      seed(a, "t1", "t2");
      const lines = await writeVersions(); // all v2, v2 manifest
      seed(a, "t3");
      const flushed = await flushSegment(a, dir); // fast path: the v2 sidecar is trusted
      expect(flushed).toMatchObject({ selfRepaired: null, foreignVersionAt: null });
      expect(flushed.appended).toBeGreaterThan(0);
      const after = linesOf(segA());
      expect(after.slice(0, lines.length)).toEqual(lines);
      expect(
        versionsOf(segA())
          .slice(lines.length)
          .every((v) => v === 3),
      ).toBe(true);
      expect(readManifest(segA())?.v).toBe(3); // new sidecars are stamped v3
      manifestOk();
      expect(ingestSegment(b, peerOfA(), { verify: true }).defects).toEqual([]);
    });

    it("a corrupt v2 line before v3 lines is regenerated as v3 at its own position", async () => {
      seed(a, "t1", "t2", "t3");
      const lines = await writeVersions([2, 2, 3, 3]);
      writeFileSync(segA(), `${[lines[0], rot(lines[1] ?? ""), ...lines.slice(2)].join("\n")}\n`);

      const flushed = await flushSegment(a, dir, { verify: true });

      expect(flushed.foreignVersionAt).toBeNull();
      expect(versionsOf(segA()).slice(0, 4)).toEqual([2, 3, 3, 3]);
      expect(linesOf(segA())[0]).toBe(lines[0]);
      manifestOk();
      expect(ingestSegment(b, peerOfA(), { verify: true }).defects).toEqual([]);
    });
  });
});
