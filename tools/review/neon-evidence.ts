import {spawnSync} from "node:child_process";
import {realpathSync} from "node:fs";
import {createHash} from "node:crypto";
import type {ReviewContextDocument} from "./review-prompt.ts";
import {isUtf8} from "node:buffer";
import {relative, resolve} from "node:path";
import type {ReviewManifest} from "./review-manifest.ts";

export type PreparedEvidence =
  | {readonly kind: "draft"; readonly paths: readonly string[]}
  | {
      readonly kind: "code";
      readonly paths: readonly string[];
      readonly text: string;
      readonly files: readonly IndexedFile[];
    };

const limit = 2 ** 21;
const decode = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

export interface IndexedFile {
  readonly path: string;
  readonly revisions: readonly string[];
  readonly location: string;
  readonly content: string;
}

// Paths from the repository are labels only. Flat, generated names prevent
// checkout metadata, instructions and plugins from becoming active files.
function indexTrees(cwd: string, trees: Map<string, Map<string, string>>) {
  const entries = new Map<string, {id: string; path: string; revisions: string[]}>();
  for (const [revision, tree] of trees)
    for (const [path, id] of tree) {
      if (
        /[\\\x00-\x1f\x7f]/.test(path) ||
        path.split("/").some((part) => !part || [".", "..", ".git"].includes(part.toLowerCase()))
      ) {
        throw new Error("Antigravity ambiguous indexed path");
      }
      const key = id + ":" + path;
      const entry = entries.get(key) ?? {id, path, revisions: []};
      entry.revisions.push(revision);
      entries.set(key, entry);
      // Each file consumes three of bubblewrap's 9000 arguments. Reserve space for CLI flags.
      if (entries.size > 2048) throw new Error("Antigravity index exceeds 2048 entries");
    }
  const files: IndexedFile[] = [];
  const unavailable: {path: string; revisions: string[]}[] = [];
  if (!entries.size) return {files, unavailable};
  const result = spawnSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
    cwd,
    input: [...entries.values()].map((entry) => entry.id + "\n").join(""),
    timeout: 30000,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error("Antigravity unreadable or oversized snapshot");
  const data = result.stdout;
  let offset = 0;
  for (const {id, path, revisions} of entries.values()) {
    const end = data.indexOf(10, offset);
    const [hash, type, size] = data.toString("ascii", offset, end).split(" ");
    offset = end + 1;
    const bytes = data.subarray(offset, offset + Number(size));
    offset += bytes.length;
    if (end < 0 || hash !== id || type !== "blob" || bytes.length !== Number(size) || data[offset++] !== 10)
      throw new Error("Antigravity missing or truncated snapshot");
    if (bytes.includes(0) || !isUtf8(bytes)) {
      unavailable.push({path, revisions});
      continue;
    }
    files.push({path, revisions, location: "/work/files/" + files.length + ".txt", content: decode.decode(bytes)});
  }
  if (offset !== data.length) throw new Error("Antigravity ambiguous snapshot");
  return {files, unavailable};
}

export function codeEvidence(
  cwd: string,
  ranges: string[],
  manifest: ReviewManifest,
  required: string[],
  documents: ReviewContextDocument[] = [],
  dataRepo?: string,
  priorFindings: {revision: string; path: string; required?: boolean}[] = [],
): Extract<PreparedEvidence, {kind: "code"}> {
  function git(args: string[], input?: string): string {
    const result = spawnSync("git", ["--no-replace-objects", ...args], {
      cwd,
      input,
      timeout: 30000,
      maxBuffer: 32 * limit,
    });
    if (result.error || result.status !== 0) {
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
  // Only range endpoints require full trees. Old review heads can disappear
  // after a rebase or garbage collection. Distinguish a missing object from
  // a failed Git command, and never index unrelated files from old snapshots.
  const history = new Map<string, Set<string>>();
  for (const {revision, path} of priorFindings) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("Antigravity invalid prior revision");
    if (revisions.includes(revision)) continue;
    const paths = history.get(revision) ?? new Set<string>();
    paths.add(path);
    history.set(revision, paths);
  }
  for (const revision of [...revisions, ...history.keys()]) {
    const selected = history.get(revision);
    if (selected && git(["cat-file", "--batch-check"], revision + "\n") === revision + " missing\n") continue;
    const tree = new Map<string, string>();
    for (const row of git(["ls-tree", "-rz", revision]).split("\0").filter(Boolean)) {
      const match = row.match(/^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/);
      if (match && (!selected || selected.has(match[2]))) tree.set(match[2], match[1]);
    }
    trees.set(revision, tree);
  }
  const sources = new Map<string, {revisions: string[]; path: string; text: string}>();
  const {files, unavailable} = indexTrees(cwd, trees);
  let bytes = 0;
  function count(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > limit) throw new Error("Antigravity evidence exceeds input limit");
  }
  function include(revision: string, path: string) {
    const id = trees.get(revision)?.get(path);
    if (!id || /[\r\n\t]/.test(path)) throw new Error("Antigravity missing or ambiguous required source: " + path);
    const key = id + ":" + path;
    let source = sources.get(key);
    if (!source) {
      const text = git(["cat-file", "blob", id]);
      count(text);
      if (text.includes("\0")) throw new Error("Antigravity cannot review binary evidence");
      source = {revisions: [], path, text};
      sources.set(key, source);
    }
    if (!source.revisions.includes(revision)) source.revisions.push(revision);
    return source.text;
  }
  // The item is an explicit snapshot in the data repo. A linked project
  // document also has to match the committed blob, never a local override.
  if (documents.length !== manifest.contextReferences.length) throw new Error("Antigravity missing context");
  // Findings may cite a document by its manifest name or its absolute
  // snapshot path. Bind both to the same verified content before accepting it.
  const contextDigests = new Map<string, string>();
  documents.forEach((doc, index) => {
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
    const dataPath = dataRepo && relative(dataRepo, doc.path);
    const portable = dataPath && !dataPath.startsWith("../") ? dataPath : path;
    if (reference.path !== portable) throw new Error("Antigravity ambiguous context path");
    for (const name of [doc.path, portable]) {
      if (contextDigests.has(name) && contextDigests.get(name) !== reference.digest)
        throw new Error("Antigravity ambiguous context snapshot");
      contextDigests.set(name, reference.digest);
    }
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
      if (before) include(base, before);
      if (after) include(head, after);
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
  // A prior finding can refer to a file introduced and then removed before
  // the current range ends. Keep the original blob with an explicit label.
  const historical = priorFindings.map(({revision, path, required}) => {
    const available = [...new Set([revision, ...revisions])].filter((ref) => trees.get(ref)?.has(path));
    const contextDigest = contextDigests.get(path);
    if (required && !available.length && !contextDigest)
      throw new Error("Antigravity missing prior finding evidence: " + path);
    for (const ref of available) include(ref, path);
    return {
      revision,
      path,
      absentAtHead: !trees.get(manifest.headSha)!.has(path),
      ...(contextDigest ? {contextDigest} : {}),
      ...(!available.includes(revision) ? {unavailable: true} : {}),
    };
  });
  const paths = [...new Set([...contextDigests.keys(), ...[...sources.values()].map((source) => source.path)])];
  const text = JSON.stringify({
    changes,
    historical,
    index: files.map(({path, location, revisions}) => ({path, location, revisions})),
    unavailable,
    sources: [...sources.values()],
  });
  if (Buffer.byteLength(text) > limit) throw new Error("Antigravity index and evidence exceed input limit");
  return {kind: "code", paths, text, files};
}
