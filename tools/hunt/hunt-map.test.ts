import { describe, expect, test } from "bun:test";
import { ancestorKeys, buildAreas, changesOf, countLines, commitsAfter, excluded, pathsTouchedSince, readFiles, resolveRef } from "./hunt-map.ts";
import { spawnSync } from "node:child_process";
import { fixtureRepo, run } from "./test-fixture.ts";

const f = (path: string, lines: number) => ({ path, lines });

describe("buildAreas", () => {
  test("a repository within the limit is one area", () => {
    expect(buildAreas([f("a.ts", 10), f("src/b.ts", 10)], 100)).toEqual([{ key: ".", files: ["a.ts", "src/b.ts"], lines: 20 }]);
  });

  test("a folder over the limit splits into subfolders and its loose files", () => {
    const areas = buildAreas([f("README.md", 5), f("backend/x.ts", 60), f("frontend/y.ts", 60), f("infra/z.ts", 10)], 100);
    expect(areas.map((a) => a.key)).toEqual(["*", "backend", "frontend", "infra"]);
  });

  test("splits recursively and puts loose files of a split folder in <folder>/*", () => {
    const areas = buildAreas([f("backend/index.ts", 20), f("backend/api/a.ts", 60), f("backend/jobs/b.ts", 60), f("web/c.ts", 10)], 100);
    expect(areas.map((a) => a.key)).toEqual(["backend/*", "backend/api", "backend/jobs", "web"]);
  });

  test("a single file over the limit is an area by itself", () => {
    const areas = buildAreas([f("big.ts", 500), f("small.ts", 10), f("lib/c.ts", 10)], 100);
    expect(areas.map((a) => a.key)).toEqual(["*", "big.ts", "lib"]);
    expect(areas.find((a) => a.key === "*")!.files).toEqual(["small.ts"]);
  });

  test("loose files over the limit are chunked in name order", () => {
    const areas = buildAreas([f("a/one.ts", 60), f("a/two.ts", 60), f("a/three.ts", 60), f("a/sub/x.ts", 10)], 100);
    expect(areas.map((a) => [a.key, a.files])).toEqual([
      ["a/*:one.ts", ["a/one.ts"]],
      ["a/*:three.ts", ["a/three.ts"]],
      ["a/*:two.ts", ["a/two.ts"]],
      ["a/sub", ["a/sub/x.ts"]],
    ]);
  });

  test("a new folder becomes a new area", () => {
    const before = buildAreas([f("backend/a.ts", 60), f("frontend/b.ts", 60)], 100).map((a) => a.key);
    const after = buildAreas([f("backend/a.ts", 60), f("frontend/b.ts", 60), f("foo/c.ts", 5)], 100).map((a) => a.key);
    expect(before).toEqual(["backend", "frontend"]);
    expect(after).toEqual(["backend", "foo", "frontend"]);
  });

  test("every file belongs to exactly one area", () => {
    const files = [f("a.ts", 40), f("x/b.ts", 70), f("x/y/c.ts", 70), f("x/y/d.ts", 10), f("z/e.ts", 300)];
    const listed = buildAreas(files, 100).flatMap((a) => a.files).sort();
    expect(listed).toEqual(files.map((file) => file.path).sort());
  });
});

describe("ancestorKeys", () => {
  test.each([
    [".", []],
    ["*", ["."]],
    ["backend", ["."]],
    ["backend/api", ["backend", "."]],
    ["backend/*", ["backend", "."]],
    ["backend/api/x.ts", ["backend/api", "backend", "."]],
    ["backend/*:a.ts", ["backend/*", "backend", "."]],
    ["*:a.ts", ["*", "."]],
  ])("%s", (key, expected) => {
    expect(ancestorKeys(key)).toEqual(expected as string[]);
  });
});

describe("countLines", () => {
  test("counts lines with and without a trailing newline, and refuses binary", () => {
    expect(countLines(Buffer.from("a\nb\n"))).toBe(2);
    expect(countLines(Buffer.from("a\nb"))).toBe(2);
    expect(countLines(Buffer.from(""))).toBe(0);
    expect(countLines(Buffer.from([1, 0, 2]))).toBeNull();
  });
});

describe("git readers", () => {
  test("readFiles reads tracked text files at a ref, minus excludes and binaries", () => {
    const repo = fixtureRepo();
    repo.commit({ "src/a.ts": "1\n2\n3\n", "yarn.lock": "x\n", "img.png": "\u0000\u0001", "README.md": "hi" });
    const files = readFiles(repo.dir, "master", ["**/*.lock", "*.lock"]);
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([f("README.md", 1), f("src/a.ts", 3)]);
  });

  test("commitsAfter and changesOf follow the first-parent history, renames split", () => {
    const repo = fixtureRepo();
    const first = repo.commit({ "a.ts": "1\n", "old.ts": "x\ny\nz\n" });
    const second = repo.commit({ "b.ts": "1\n" });
    const third = repo.commit({ "a.ts": "2\n", "c.ts": "1\n" });
    expect(commitsAfter(repo.dir, first, resolveRef(repo.dir, "master"))).toEqual([second, third]);
    expect(changesOf(repo.dir, third).changed.sort()).toEqual(["a.ts", "c.ts"]);
    run(repo.dir, ["mv", "old.ts", "new.ts"]);
    run(repo.dir, ["commit", "-q", "-m", "rename"]);
    expect(changesOf(repo.dir, "HEAD")).toEqual({ changed: ["new.ts"], removed: [{ path: "old.ts", lines: 3 }] });
  });

  test("pathsTouchedSince sees reverted edits and deletions", () => {
    const repo = fixtureRepo();
    const base = repo.commit({ "a.ts": "1\n", "b.ts": "1\n" });
    repo.commit({ "a.ts": "2\n" });
    repo.commit({ "a.ts": "1\n" });
    repo.commit({ "b.ts": null });
    expect(pathsTouchedSince(repo.dir, base, resolveRef(repo.dir, "master")).sort()).toEqual(["a.ts", "b.ts"]);
  });

  test("paths with unusual characters keep their literal spelling", () => {
    const repo = fixtureRepo();
    repo.commit({ "src/Grüße.ts": "1\n", "src/tab\tname.ts": "1\n" });
    const files = readFiles(repo.dir, "master", ["src/Grü*"]).map((f) => f.path);
    expect(files).toEqual(["src/tab\tname.ts"]);
    expect(changesOf(repo.dir, "HEAD").changed.sort()).toEqual(["src/Grüße.ts", "src/tab\tname.ts"]);
  });
});

describe("review round 2: literal paths and excludes", () => {
  test("touched paths keep a leading newline in a file name", () => {
    const repo = fixtureRepo();
    const base = repo.commit({ "a.ts": "a\n" });
    const head = repo.commit({ "\nodd.ts": "x\n", "a.ts": "b\n" });
    expect(pathsTouchedSince(repo.dir, base, head).sort()).toEqual(["\nodd.ts", "a.ts"]);
  });

  test("excludes match the same paths under any runtime, dot files included", () => {
    const cases: [string, string, boolean][] = [
      ["**/*.md", ".github/a.md", true],
      ["**/*.test.ts", "c.test.ts", true],
      ["**/__tests__/**", "x/__tests__/y.ts", true],
      ["docs/**", "docsx/a.ts", false],
      ["*.md", "a/b.md", false],
      ["**/*.{ts,js}", "a/b.js", true],
      ["a.b", "axb", false],
    ];
    for (const [pattern, path, expected] of cases) expect([pattern, path, excluded(path, [pattern])]).toEqual([pattern, path, expected]);
  });
});

describe("review round 3: links and deleted blobs", () => {
  test("a committed symlink is not mapped, and its deletion is not a removed text file", () => {
    const repo = fixtureRepo();
    repo.commit({ "src/a.ts": "a\n", "bin.dat": "x\0y" });
    // A symlink blob pointing outside the project, added through the index.
    const sha = spawnSync("git", ["-C", repo.dir, "hash-object", "-w", "--stdin"], { input: "/home/worker/.config/gh/hosts.yml", encoding: "utf8" }).stdout.trim();
    run(repo.dir, ["update-index", "--add", "--cacheinfo", `120000,${sha},src/creds.ts`]);
    run(repo.dir, ["commit", "-q", "-m", "link"]);
    expect(readFiles(repo.dir, "HEAD", []).map((file) => file.path).sort()).toEqual(["src/a.ts"]);
    run(repo.dir, ["rm", "-q", "--cached", "src/creds.ts", "bin.dat"]);
    run(repo.dir, ["commit", "-q", "-m", "remove"]);
    expect(changesOf(repo.dir, "HEAD").removed).toEqual([]);
  });
});
