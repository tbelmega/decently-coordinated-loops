import {spawnSync} from "node:child_process";
import {realpathSync} from "node:fs";
import {createHash} from "node:crypto";
import type {ReviewContextDocument} from "./review-prompt.ts";
import {relative, resolve} from "node:path";
import type {ReviewManifest} from "./review-manifest.ts";

export type PreparedEvidence =
  | {readonly kind: "draft"; readonly paths: readonly string[]}
  | {
      readonly kind: "code";
      readonly paths: readonly string[];
      readonly text: string;
      readonly contextDocuments: ReviewContextDocument[];
      readonly tracked: ReadonlySet<string>;
    };

const limit = 2 ** 21;
const decode = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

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
  const contextDocuments = documents.map((doc, index) => {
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
    // Only project documents were verified against the exact head above.
    return path.startsWith("../") ? doc : {
      ...doc, content: "Read the complete committed document with git show " + JSON.stringify(manifest.headSha + ":" + path),
    };
  });
  // Let the reviewer inspect changes with Git. Inlining even just the changed
  // blobs can exhaust the request budget before the first tool call.
  const changedPaths = new Set<string>();
  for (const path of manifest.instructionFiles) include(manifest.headSha, path);
  for (const path of new Set([
    ...required,
    ...manifest.files.map((f) => f.path),
    ...manifest.metadataFiles.map((f) => f.path),
  ])) {
    const matches = revisions.filter((rev) => trees.get(rev)!.has(path));
    if (!matches.length) throw new Error("Antigravity missing required evidence: " + path);
    changedPaths.add(path);
  }
  // A prior finding can refer to a file introduced and then removed before
  // the current range ends. Keep the original blob with an explicit label.
  const historical = priorFindings.map(({revision, path, required}) => {
    const available = [...new Set([revision, ...revisions])].filter((ref) => trees.get(ref)?.has(path));
    const contextDigest = contextDigests.get(path);
    if (required && !available.length && !contextDigest)
      throw new Error("Antigravity missing prior finding evidence: " + path);
    for (const ref of available) {
      if (!revisions.includes(ref)) include(ref, path);
      changedPaths.add(path);
    }
    return {
      revision,
      path,
      absentAtHead: !trees.get(manifest.headSha)!.has(path),
      ...(contextDigest ? {contextDigest} : {}),
      ...(!available.includes(revision) ? {unavailable: true} : {}),
    };
  });
  const paths = [...new Set([...contextDigests.keys(), ...changedPaths, ...[...sources.values()].map((source) => source.path)])];
  const text = JSON.stringify({
    ranges,
    historical,
    // Keep small snapshots inline. For large sets retain every revision and
    // path so the reviewer can retrieve the exact blobs without prompt clipping.
    sources: [...sources.values()].map(({revisions, path, text}) =>
      bytes > 32768 ? {revisions, path} : {revisions, path, text}),
  });
  if (Buffer.byteLength(text) > limit) throw new Error("Antigravity evidence exceeds input limit");
  // A rename source or a deleted caller may exist only at an earlier
  // endpoint. Unrelated historical trees do not authorize citations.
  const tracked = new Set<string>();
  for (const revision of revisions) {
    for (const path of trees.get(revision)!.keys()) tracked.add(path);
  }
  return {kind: "code", paths, text, tracked, contextDocuments};
}
