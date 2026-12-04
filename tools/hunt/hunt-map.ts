// The area map of a project: the tracked files on its integration branch, minus excludes and
// binary files, grouped into areas by a fixed rule so that every file belongs to exactly one
// area and new code is mapped without anyone registering it. `buildAreas` is pure; the
// readers below it are the only IO.
import { spawnSync } from "node:child_process";
import { git } from "../dispatch-git.ts";

export interface MappedFile {
  path: string;
  lines: number;
}

export interface Area {
  /** `.` for a repository that fits whole, a folder path, `<folder>/*` (or `*` at the root)
   * for the files lying directly in a split folder, `<folder>/*:<name>` for a chunk of them,
   * or a file path for an oversized file. */
  key: string;
  files: string[];
  lines: number;
}

const ROOT = ".";

function looseKey(folder: string): string {
  return folder === ROOT ? "*" : `${folder}/*`;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The files lying directly in a split folder: one `<folder>/*` area when they fit the
 * limit, otherwise chunks in name order, each keyed by its first file's name
 * (`<folder>/*:<name>`), so no area exceeds the limit unless a single file does. */
function looseAreas(folder: string, loose: readonly MappedFile[], maxLines: number): Area[] {
  if (loose.length === 0) return [];
  const sorted = [...loose].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const total = sorted.reduce((sum, file) => sum + file.lines, 0);
  if (total <= maxLines) return [{ key: looseKey(folder), files: sorted.map((f) => f.path), lines: total }];
  const chunks: Area[] = [];
  let current: MappedFile[] = [];
  let lines = 0;
  const flush = () => {
    if (current.length === 0) return;
    chunks.push({ key: `${looseKey(folder)}:${baseName(current[0]!.path)}`, files: current.map((f) => f.path), lines });
    current = [];
    lines = 0;
  };
  for (const file of sorted) {
    if (current.length > 0 && lines + file.lines > maxLines) flush();
    current.push(file);
    lines += file.lines;
  }
  flush();
  return chunks;
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? ROOT : path.slice(0, slash);
}

/**
 * Groups files into areas. Starting at the root, a folder whose files total at most
 * `maxLines` lines is one area. A folder over the limit is split: each subfolder is handled
 * the same way, a file over the limit becomes an area of its own, and the remaining files
 * lying directly in the folder form `<folder>/*`. Areas come back sorted by key.
 */
export function buildAreas(files: readonly MappedFile[], maxLines: number): Area[] {
  const areas: Area[] = [];
  const visit = (folder: string, inside: readonly MappedFile[]): void => {
    const total = inside.reduce((sum, file) => sum + file.lines, 0);
    if (total <= maxLines) {
      if (inside.length > 0) areas.push({ key: folder, files: inside.map((f) => f.path).sort(), lines: total });
      return;
    }
    const prefix = folder === ROOT ? "" : `${folder}/`;
    const direct: MappedFile[] = [];
    const sub = new Map<string, MappedFile[]>();
    for (const file of inside) {
      const rest = file.path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) direct.push(file);
      else {
        const child = `${prefix}${rest.slice(0, slash)}`;
        if (!sub.has(child)) sub.set(child, []);
        sub.get(child)!.push(file);
      }
    }
    const loose: MappedFile[] = [];
    for (const file of direct) {
      if (file.lines > maxLines) areas.push({ key: file.path, files: [file.path], lines: file.lines });
      else loose.push(file);
    }
    areas.push(...looseAreas(folder, loose, maxLines));
    for (const [child, childFiles] of sub) visit(child, childFiles);
  };
  visit(ROOT, files);
  return areas.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The nearest enclosing area key of an earlier map that `key` was split from: its parent
 * folders upwards, ending at the root. */
export function ancestorKeys(key: string): string[] {
  if (key === ROOT) return [];
  // `a/b/*` (and its chunks `a/b/*:<name>`) was split out of the folder `a/b` itself; `a/b`
  // out of `a`. A root chunk `*:<name>` came from the root.
  const loose = /^(?:(.*)\/)?\*(?::.*)?$/.exec(key);
  let current = loose !== null ? (loose[1] ?? ROOT) : parentOf(key);
  const result: string[] = [];
  // A chunk was split out of its folder's single loose-file area first.
  if (loose !== null && key.includes("*:")) result.push(looseKey(current));
  result.push(current);
  while (current !== ROOT) {
    current = parentOf(current);
    result.push(current);
  }
  return result;
}

/** Which area of `areas` holds `path`, if any. */
export function areaOfFile(areas: readonly Area[], path: string): string | undefined {
  return areas.find((area) => area.files.includes(path))?.key;
}

// A glob as a regular expression: a double star spans folders (followed by a slash it also
// matches no folder at all), `*` and `?` stay within one folder, `{a,b}` is an alternative,
// and dot files match like any other file. Written out rather than taken from a runtime,
// because Bun's and Node's matchers disagree on dot files.
export function globPattern(glob: string): RegExp {
  let source = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      const atStart = i === 0 || glob[i - 1] === "/";
      if (atStart && slashAfter) {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "{") {
      source += "(?:";
      depth += 1;
    } else if (char === "}" && depth > 0) {
      source += ")";
      depth -= 1;
    } else if (char === "," && depth > 0) source += "|";
    else source += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  if (depth !== 0) throw new Error(`glob "${glob}" has an unclosed {`);
  return new RegExp(`^${source}$`, "s");
}

/** Whether `path` matches any of the exclude globs. */
export function excluded(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globPattern(pattern).test(path));
}

/** Counts lines; null for content that looks binary (a NUL byte in the first 8000 bytes). */
export function countLines(content: Buffer): number | null {
  const head = content.subarray(0, 8000);
  if (head.includes(0)) return null;
  if (content.length === 0) return 0;
  let lines = 0;
  for (const byte of content) if (byte === 10) lines += 1;
  return content[content.length - 1] === 10 ? lines : lines + 1;
}

/** Runs git with NUL-delimited output and returns the raw fields, so paths with unusual
 * characters keep their literal spelling. */
function gitFields(repo: string, args: string[]): string[] {
  const result = spawnSync("git", ["-C", repo, ...args], { maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed in ${repo}: ${result.stderr?.toString().trim()}`);
  const out = (result.stdout as Buffer).toString("utf8");
  return out.split("\0").filter((field) => field !== "");
}

/** Reads every tracked text file at `ref`, minus `exclude`, with its line count. Reads blobs
 * through one `git cat-file --batch`; never touches the working tree. */
export function readFiles(repo: string, ref: string, exclude: readonly string[]): MappedFile[] {
  // The default `<mode> <type> <object>\t<path>` form: with -z its path is never quoted,
  // while a --format %(path) still is.
  const blobs = gitFields(repo, ["ls-tree", "-r", "-z", ref])
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode, type, sha] = entry.slice(0, tab).split(" ");
      return { mode, type, sha: sha!, path: entry.slice(tab + 1) };
    })
    // A committed symlink (mode 120000) is not source: reading its checkout path would follow
    // it out of the project.
    .filter((blob) => blob.type === "blob" && blob.mode !== "120000")
    .filter((blob) => !excluded(blob.path, exclude));
  const counts = blobLines(repo, blobs.map((blob) => blob.sha));
  const files: MappedFile[] = [];
  blobs.forEach((blob, index) => {
    const lines = counts[index];
    if (lines !== null && lines !== undefined) files.push({ path: blob.path, lines });
  });
  return files;
}

/** Line counts of blobs, null for a binary one, through one `git cat-file --batch`. */
function blobLines(repo: string, shas: readonly string[]): (number | null)[] {
  if (shas.length === 0) return [];
  const batch = spawnSync("git", ["-C", repo, "cat-file", "--batch"], {
    input: shas.join("\n") + "\n",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (batch.status !== 0) throw new Error(`git cat-file --batch failed in ${repo}: ${batch.stderr?.toString()}`);
  const out = batch.stdout as Buffer;
  const result: (number | null)[] = [];
  let offset = 0;
  for (let i = 0; i < shas.length; i += 1) {
    const newline = out.indexOf(10, offset);
    const header = out.subarray(offset, newline).toString();
    const size = Number(header.split(" ")[2]);
    const content = out.subarray(newline + 1, newline + 1 + size);
    offset = newline + 1 + size + 1;
    result.push(countLines(content));
  }
  return result;
}

export function resolveRef(repo: string, ref: string): string {
  const result = git(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!result.ok) throw new Error(`cannot resolve ${ref} in ${repo}: ${result.err}`);
  return result.out;
}

/** First-parent commits after `from` up to `to`, oldest first. */
export function commitsAfter(repo: string, from: string, to: string): string[] {
  const result = git(repo, ["rev-list", "--reverse", "--first-parent", `${from}..${to}`]);
  if (!result.ok) throw new Error(`git rev-list ${from}..${to} failed in ${repo}: ${result.err}`);
  return result.out === "" ? [] : result.out.split("\n");
}

export interface RemovedFile {
  path: string;
  /** Lines of the deleted text file. */
  lines: number;
}

export interface CommitChanges {
  /** Paths the commit added or modified (a rename counts as a delete plus an add). */
  changed: string[];
  /** Text files the commit deleted, including the old side of a rename; deleted symlinks and
   * binary files are left out, as the map leaves them out. */
  removed: RemovedFile[];
}

/** What a commit changed against its first parent, renames split into delete plus add. */
export function changesOf(repo: string, commit: string): CommitChanges {
  // --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>" NUL "<path>" NUL.
  const fields = gitFields(repo, ["diff-tree", "--root", "--no-commit-id", "-r", "-z", "--no-renames", "--raw", "-m", "--first-parent", commit]);
  const changed = new Set<string>();
  const deleted = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, , oldSha, , status] = fields[i]!.replace(/^:/, "").split(" ");
    const path = fields[i + 1]!;
    if (status?.startsWith("D")) {
      if (oldMode !== "120000" && oldMode !== "160000") deleted.set(path, oldSha!);
    } else changed.add(path);
  }
  const paths = [...deleted.keys()];
  const counts = blobLines(repo, paths.map((path) => deleted.get(path)!));
  const removed = paths.flatMap((path, index) => (counts[index] === null || counts[index] === undefined ? [] : [{ path, lines: counts[index]! }]));
  return { changed: [...changed], removed };
}

/** Every path any first-parent commit after `from` up to `to` touched, deleted and
 * renamed-away paths included. Unlike a net diff, an edit later reverted still counts. */
export function pathsTouchedSince(repo: string, from: string, to: string): string[] {
  if (from === to) return [];
  // Per commit through `changesOf`, whose NUL-delimited fields keep every path literal; a
  // combined log output separates commits with newlines a path may also contain.
  const touched = new Set<string>();
  for (const commit of commitsAfter(repo, from, to)) {
    const { changed, removed } = changesOf(repo, commit);
    for (const path of [...changed, ...removed.map((file) => file.path)]) touched.add(path);
  }
  return [...touched];
}
