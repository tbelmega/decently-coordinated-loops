import {spawnSync} from "node:child_process";
import {realpathSync} from "node:fs";
import {createHash} from "node:crypto";
import type {ReviewContextDocument} from "./review-prompt.ts";
import {posix, relative, resolve} from "node:path";
import type {ReviewManifest} from "./review-manifest.ts";

export type PreparedEvidence =
  | {readonly kind: "draft"; readonly paths: readonly string[]}
  | {readonly kind: "code"; readonly paths: readonly string[]; readonly text: string};

const limit = 2 ** 21;
const decode = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

export function codeEvidence(
  cwd: string,
  ranges: string[],
  manifest: ReviewManifest,
  required: string[],
  documents: ReviewContextDocument[] = [],
  dataRepo?: string,
): Extract<PreparedEvidence, {kind: "code"}> {
  function git(args: string[], input?: string): string {
    const result = spawnSync("git", ["--no-replace-objects", ...args], {
      cwd,
      input,
      timeout: 30000,
      maxBuffer: 32 * limit,
    });
    if (result.error || (result.status !== 0 && !(args[0] === "grep" && result.status === 1))) {
      throw new Error("Antigravity cannot read bounded Git evidence");
    }
    return decode.decode(result.stdout);
  }
  if (
    ranges[0] !== manifest.baseSha + ".." + manifest.headSha ||
    ranges.some((range) => !/^([a-f0-9]{40}|[a-f0-9]{64})\.\.([a-f0-9]{40}|[a-f0-9]{64})$/.test(range))
  ) {
    throw new Error("Antigravity requires immutable Git ranges");
  }
  const revisions = [...new Set(ranges.flatMap((range) => range.split("..")))];
  const trees = new Map<string, Map<string, string>>();
  for (const revision of revisions) {
    const tree = new Map<string, string>();
    for (const row of git(["ls-tree", "-rz", revision]).split("\0").filter(Boolean)) {
      const match = row.match(/^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/);
      if (match) tree.set(match[2], match[1]);
    }
    trees.set(revision, tree);
  }
  const sources = new Map<string, {revision: string; path: string; text: string}>();
  const terms = new Set<string>();
  let bytes = 0;
  function count(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > limit) throw new Error("Antigravity evidence exceeds input limit");
  }
  function include(revision: string, path: string) {
    const key = revision + ":" + path;
    if (!sources.has(key)) {
      const id = trees.get(revision)?.get(path);
      if (!id || /[\r\n\t]/.test(path))
        throw new Error("Antigravity missing or ambiguous required source: " + path);
      const text = git(["cat-file", "blob", id]);
      count(text);
      if (text.includes("\0")) throw new Error("Antigravity cannot review binary evidence");
      sources.set(key, {revision, path, text});
    }
    return sources.get(key)!.text;
  }
  // The item is an explicit snapshot in the data repo. A linked project
  // document also has to match the committed blob, never a local override.
  if (documents.length !== manifest.contextReferences.length) throw new Error("Antigravity missing context");
  const contextPaths = documents.map((doc, index) => {
    const reference = manifest.contextReferences[index];
    const path = relative(cwd, doc.path);
    if (
      realpathSync(doc.path) !== resolve(doc.path) ||
      doc.label !== reference.label ||
      createHash("sha256").update(doc.content).digest("hex") !== reference.digest
    ) {
      throw new Error("Antigravity ambiguous context snapshot");
    }
    if (!path.startsWith("../")) {
      if (include(manifest.headSha, path) !== doc.content) throw new Error("Antigravity dirty context");
    } else if (!dataRepo || relative(dataRepo, doc.path).startsWith("../")) {
      throw new Error("Antigravity context outside review roots");
    }
    return doc.path;
  });
  const changes = ranges.map((range) => {
    const [base, head] = range.split("..");
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M"];
    const diff = git([...args, range, "--"]);
    count(diff);
    const fields = git([...args, "--name-status", "-z", range, "--"]).split("\0");
    const files = [];
    for (let i = 0; i < fields.length - 1;) {
      const status = fields[i++];
      if (!/^(A|M|D|R\d+)$/.test(status)) throw new Error("Antigravity unsupported Git change");
      const path = fields[i++];
      const before = status === "A" ? null : path;
      const after = status === "D" ? null : status.startsWith("R") ? fields[i++] : path;
      files.push({status, before, after});
      for (const [revision, name] of [
        [base, before],
        [head, after],
      ] as const) {
        if (!name) continue;
        const text = include(revision, name);
        terms.add(name);
        terms.add(posix.parse(name).name);
        // Include declarations even when only their body changed.
        for (const match of text.matchAll(
          /\b(?:function\*?|class|def|func|fn|interface|type|const|let|var|enum|struct)\s+([\w$]+)|\b([\w$]+)\s*\(/g,
        )) {
          const symbol = match[1] ?? match[2];
          if (!["if", "for", "while", "switch", "catch", "return"].includes(symbol)) terms.add(symbol);
        }
        for (const match of text.matchAll(
          /(?:\bfrom\s*|\b(?:require|import)\s*\(?\s*)["'](\.\.?\/[^"'\n]+)["']/g,
        )) {
          const target = posix.join(posix.dirname(name), match[1]);
          const candidates = ["", ".ts", ".tsx", ".js", ".jsx", ".json", "/index.ts", "/index.js"].map(
            (ext) => target + ext,
          );
          if (target.endsWith(".js")) candidates.push(target.slice(0, -3) + ".ts");
          const found = candidates.filter((file) => trees.get(revision)!.has(file));
          if (found.length !== 1) throw new Error("Antigravity missing or ambiguous relative dependency");
          include(revision, found[0]);
        }
      }
    }
    return {range, files, diff};
  });
  for (const path of manifest.instructionFiles) include(manifest.headSha, path);
  for (const path of new Set([
    ...required,
    ...manifest.files.map((f) => f.path),
    ...manifest.metadataFiles.map((f) => f.path),
  ])) {
    const matches = revisions.filter((rev) => trees.get(rev)!.has(path));
    if (!matches.length) throw new Error("Antigravity missing required evidence: " + path);
    for (const revision of matches) include(revision, path);
  }
  const search = [...terms].filter(Boolean).sort();
  const matches = revisions.map((revision) => {
    const paths = search.length
      ? git(["grep", "--no-textconv", "-Ilz", "-w", "-F", "-f", "-", revision, "--"], search.join("\n") + "\n")
          .split("\0")
          .filter(Boolean)
          .map((value) => value.slice(revision.length + 1))
      : [];
    for (const path of paths) include(revision, path);
    return {revision, paths};
  });
  const paths = [...new Set([...contextPaths, ...[...sources.values()].map((source) => source.path)])];
  const text = JSON.stringify({
    changes,
    search: {scope: "tracked text, whole words", terms: search, matches},
    sources: [...sources.values()],
  });
  return {kind: "code", paths, text};
}
