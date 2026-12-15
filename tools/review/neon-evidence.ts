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

// Preserve line positions. Literal delimiters must not affect scope. A
// template interpolation re-enters code and can contain its own templates.
function maskLiterals(text: string, path: string): string {
  const token =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?<=(?:^|[=(:,;!?&|{}[>]|\breturn|\bthrow|\bcase)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*|[`{}]/gm;
  const template = /\\[\s\S]|`|\$\{/g;
  const braces: number[] = [];
  let inTemplate = false;
  let offset = 0;
  const parts: string[] = [];
  const blank = (value: string) => value.replace(/[^\n]/g, " ");
  for (;;) {
    const pattern = inTemplate ? template : token;
    pattern.lastIndex = offset;
    const match = pattern.exec(text);
    if (!match) break;
    const value = match[0];
    const gap = text.slice(offset, match.index);
    parts.push(inTemplate ? blank(gap) : gap);
    offset = pattern.lastIndex;
    if (value === "`") inTemplate = !inTemplate;
    else if (inTemplate && value === "${") {
      braces.push(0);
      inTemplate = false;
    } else if (!inTemplate && (value === "{" || value === "}")) {
      if (braces.length && value === "}" && braces.at(-1) === 0) {
        braces.pop();
        inTemplate = true;
      } else {
        if (braces.length) braces[braces.length - 1] += value === "{" ? 1 : -1;
        parts.push(value);
        continue;
      }
    }
    parts.push(blank(value));
  }
  if (inTemplate || braces.length) throw new Error("Antigravity ambiguous template nesting: " + path);
  return parts.join("") + text.slice(offset);
}

/**
 * Evidence invariants: include complete changed sources and diffs, bind every
 * included path to all requested revisions, charge identical content once per
 * path, and reject overflow without trimming. Reference searches start at
 * touched declarations (including edits inside their bodies) and specific
 * code paths. Document contents stay in evidence without seeding searches.
 * Calls and unchanged declarations do not define the search surface. A
 * signature continuation, template body or regex cannot terminate its declaration.
 * Reject ambiguous script nesting before a partial search can be submitted.
 * This is a lexical index, so a reviewer needing more must report incomplete.
 */
function changedSymbols(
  path: string,
  text: string,
  patch: string | undefined,
  before: boolean,
  members: Set<string>,
): Set<string> {
  const symbols = new Set<string>();
  const spans: {start: number; end: number}[] = [];
  if (patch === undefined) spans.push({start: 1, end: Infinity});
  else
    for (const hunk of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(hunk[before ? 1 : 3]);
      spans.push({start, end: start + Number(hunk[before ? 2 : 4] ?? 1)});
    }
  // A module-local binding cannot be imported by spelling its name elsewhere.
  // Keep explicit re-exports and search the module path for default/aliased imports.
  // Keep source line numbers and columns. A brace or apparent declaration
  // in a string, template or comment must not close the current owner.
  const script = /\.[cm]?[jt]sx?$/.test(path);
  const code = script ? maskLiterals(text, path) : text;
  const moduleScope = script && /^(?:import|export)\b/m.test(code);
  const namedExports = new Set(
    Array.from(code.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)).flatMap((match) =>
      match[1].split(",").map((binding) => binding.trim().split(/\s+/)[0]),
    ),
  );
  let span = 0;
  const delimiters: string[] = [];
  function ambiguous(): never {
    throw new Error("Antigravity ambiguous source nesting: " + path);
  }
  const enclosing: {name: string; level: number; member: boolean}[] = [];
  for (const [index, line] of code.split("\n").entries()) {
    const number = index + 1;
    while (spans[span]?.end <= number) span++;
    if (script && delimiters.length && /^export\b/.test(line)) ambiguous();
    const indent = line.search(/\S/);
    // Nesting covers multiline signatures (including parameter objects)
    // and template-only edits. Keep indentation for non-script languages.
    const level = script ? delimiters.length : indent;
    if (indent >= 0 && (!script || /^(?:export|import)\b/.test(line))) {
      while (enclosing.length && enclosing.at(-1)!.level >= level) enclosing.pop();
    }
    const declaration = line
      .trimStart()
      .replace(/^(?:(?:export|default|declare|public|protected|private|static|async|abstract|pub)\s+)+/, "");
    const binding = /^(?:function\*?|class|def|func|fn|interface|type|enum|struct|const|let|var)\s+([\w$]+)/.exec(
      declaration,
    )?.[1];
    const method = /^([\w$]+)\s*\([^();]*\)\s*(?::[^{}]+)?\s*\{/.exec(declaration)?.[1];
    const name = binding ?? method;
    if (name && !["if", "for", "while", "switch", "catch", "return"].includes(name)) {
      while (enclosing.length && enclosing.at(-1)!.level >= level) enclosing.pop();
      const visible =
        method || (level === 0 && (!moduleScope || /^export\b/.test(line) || namedExports.has(name)));
      if (visible) enclosing.push({name, level, member: !!method});
    }
    if (spans[span] && number >= spans[span].start)
      for (const owner of enclosing) (owner.member ? members : symbols).add(owner.name);
    if (script) {
      for (const delimiter of line.match(/[{}()[\]]/g) ?? []) {
        const open = "({[".indexOf(delimiter);
        if (open >= 0) delimiters.push(")}]"[open]);
        else if (delimiters.pop() !== delimiter) ambiguous();
      }
      if (/[};]\s*$/.test(line)) {
        while (enclosing.length && enclosing.at(-1)!.level >= delimiters.length) enclosing.pop();
      }
    }
  }
  if (delimiters.length) ambiguous();
  return symbols;
}

export function codeEvidence(
  cwd: string,
  ranges: string[],
  manifest: ReviewManifest,
  required: string[],
  documents: ReviewContextDocument[] = [],
  dataRepo?: string,
  priorFindings: {revision: string; path: string}[] = [],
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
  for (const revision of new Set([...revisions, ...priorFindings.map((finding) => finding.revision)])) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("Antigravity invalid prior revision");
    const tree = new Map<string, string>();
    for (const row of git(["ls-tree", "-rz", revision]).split("\0").filter(Boolean)) {
      const match = row.match(/^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/);
      if (match) tree.set(match[2], match[1]);
    }
    trees.set(revision, tree);
  }
  const sources = new Map<string, {revisions: string[]; path: string; text: string}>();
  const terms = new Set<string>();
  const members = new Set<string>();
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
      const oldId = before && trees.get(base)!.get(before);
      const newId = after && trees.get(head)!.get(after);
      const patch = oldId && newId ? git([...args, "-U0", oldId, newId]) : undefined;
      for (const [revision, name] of [
        [base, before],
        [head, after],
      ] as const) {
        if (!name) continue;
        const text = include(revision, name);
        const {name: stem, ext} = posix.parse(name);
        if ([".md", ".mdx", ".txt", ".rst"].includes(ext.toLowerCase())) continue;
        terms.add(name);
        if (stem !== "index" && ext) terms.add("/" + stem);
        for (const symbol of changedSymbols(name, text, patch, revision === base, members)) terms.add(symbol);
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
  // A prior finding can refer to a file introduced and then removed before
  // the current range ends. Keep the original blob with an explicit label.
  const historical = priorFindings.map(({revision, path}) => {
    const available = [...new Set([revision, ...revisions])].filter((ref) => trees.get(ref)!.has(path));
    if (!available.length) throw new Error("Antigravity missing prior finding evidence: " + path);
    for (const ref of available) include(ref, path);
    return {revision, path, absentAtHead: !trees.get(manifest.headSha)!.has(path)};
  });
  const search = [...terms].filter(Boolean).sort();
  // A method called run is referenced as an access, not by every use of
  // the English word. Search literal member syntax without word boundaries.
  const accesses = [...members].sort().flatMap((name) => ["." + name, '["' + name + '"]', "['" + name + "']"]);
  const matches = revisions.map((revision) => {
    function find(patterns: string[], flags: string[]) {
      if (!patterns.length) return [];
      return git(
        ["grep", "--no-textconv", "-Ilz", ...flags, "-F", "-f", "-", revision, "--"],
        patterns.join("\n") + "\n",
      )
        .split("\0")
        .filter(Boolean)
        .map((value) => value.slice(revision.length + 1));
    }
    const paths = [...new Set([...find(search, ["-w"]), ...find(accesses, [])])].sort();
    for (const path of paths) include(revision, path);
    return {revision, paths};
  });
  const paths = [...new Set([...contextPaths, ...[...sources.values()].map((source) => source.path)])];
  const text = JSON.stringify({
    changes,
    historical,
    search: {scope: "tracked text, whole words", terms: search, literalMemberAccesses: accesses, matches},
    sources: [...sources.values()],
  });
  return {kind: "code", paths, text};
}
