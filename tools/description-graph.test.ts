import {execFileSync} from "node:child_process";
import {TEST_IDENTITIES} from "./test-identities.ts";
import {test, expect} from "bun:test";
import {mkdtempSync, writeFileSync, symlinkSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {resolveProduct} from "./description-graph.ts";

test("product context follows explicit edges breadth first within safe roots", () => {
  const root = mkdtempSync(join(tmpdir(), "graph-"));
  const links = (cap: string, value: string) =>
    "## Product context\n- Capability: [area](" + cap + ")\n- Value proposition: [need](" + value + ")";
  const source = {path: join(root, "spec.md"), content: links("a.md", "b.md") + "\n- Capability: [b](b.md)"};
  for (const file of ["a.md", "b.md"]) writeFileSync(join(root, file), links("ignored.md", "v.md"));
  writeFileSync(join(root, "v.md"), links("spec.md", "a.md"));
  const run = () => resolveProduct(source, root);
  expect(run().pages.map((p) => p.path)).toEqual(["a.md", "b.md", "v.md"]);
  expect(run().omitted).toBe(false);
  source.content = "```md\n" + source.content + "\n```";
  expect(run().pages).toEqual([]);
  symlinkSync(join(root, "v.md"), join(root, "sym.md"));
  writeFileSync(join(root, "big.md"), "a".repeat(32769));
  for (const path of [
    "missing.md",
    "sym.md",
    "big.md",
    "../outside.md",
    "/abs.md",
    "https://example.test/x.md",
    "notes.txt",
  ]) {
    source.content = links(path, "spec.md");
    expect(run()).toEqual({pages: [], omitted: true});
  }
});

test("optional context stays bounded and skips whole excess pages", () => {
  const root = mkdtempSync(join(tmpdir(), "graph-"));
  let content = "## Product context\n";
  for (let n = 0; n < 5; n++) {
    writeFileSync(join(root, n + ".md"), "é".repeat(16384));
    content += "- Capability: [page](" + n + ".md)\n";
  }
  const result = resolveProduct({path: join(root, "spec.md"), content}, root);
  expect(result.pages).toHaveLength(4);
  expect(result.omitted).toBe(true);
});

test("review pins private pages independently and filters parents before inheritance", () => {
  const project = mkdtempSync(join(tmpdir(), "graph-"));
  const dataRepo = mkdtempSync(join(tmpdir(), "data-"));
  function git(root: string, ...args: string[]) {
    return execFileSync("git", args, {cwd: root, encoding: "utf8"}).trim();
  }
  const value = "## Product context\n- Value proposition: [goal](goal.md)";
  const source = {
    path: join(dataRepo, "draft.md"),
    content: "## Product context\n- Capability: [area](area.md)\n- Capability: `queue.md`",
  };
  writeFileSync(join(dataRepo, "area.md"), "Private rationale");
  writeFileSync(join(project, "queue.md"), value);
  writeFileSync(join(project, "goal.md"), "Preserve attention");
  for (const root of [project, dataRepo]) {
    git(root, "init", "-q");
    git(root, "add", ".");
    git(
      root,
      "-c",
      "user.name=" + TEST_IDENTITIES.owner,
      "-c",
      "user.email=alice@example.test",
      "commit",
      "-qm",
      "Record product",
    );
  }
  const head = git(project, "rev-parse", "HEAD");
  writeFileSync(join(dataRepo, "area.md"), "unsaved");
  writeFileSync(join(project, "goal.md"), "unsaved");
  const local = resolveProduct(source, project, {head, dataRepo});
  expect(local.pages.map((p) => p.content)).toEqual(["Private rationale", value, "Preserve attention"]);
  expect(local.pages[0].revision).toBe(git(dataRepo, "rev-parse", "HEAD"));
  expect(resolveProduct(source, project, {head, permit: (content) => content !== value})).toEqual({
    pages: [],
    omitted: true,
  });
});
