import {appendProduct, reviewProduct, type ProductEvidence} from "./product-context.ts";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {homedir, tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {reviewPrompt, type ReviewPromptInput} from "./review-prompt.ts";
import {invokePublicOpenCode, type RangeDiff} from "./reviewers.ts";
import type {PreparedReview} from "./invoke-pass.ts";

interface Snapshot {
  files: Map<string, Buffer>;
  prompt: string;
  diffs: RangeDiff[];
}

function snapshot(cwd: string, branch: string, input: ReviewPromptInput, ranges: string[], committedOnly: boolean, evidence: ProductEvidence): Snapshot {
  const git = (args: string[], stdin?: string) =>
    execFileSync("git", ["--no-replace-objects", ...args], {
      cwd,
      input: stdin,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  const tree = (ref: string) => git(["ls-tree", "-rz", ref, "--"]).toString().split("\0").filter(Boolean);
  const published = new Set<string>();
  for (const record of tree(committedOnly ? input.manifest.headSha : "refs/remotes/origin/" + branch)) {
    const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(record);
    if (blob) published.add(blob[1]);
  }
  const algorithm = git(["rev-parse", "--show-object-format"]).toString().trim();
  function requirePublished(text: string) {
    const hash = createHash(algorithm)
      .update("blob " + Buffer.byteLength(text) + "\0")
      .update(text)
      .digest("hex");
    if (!published.has(hash)) throw new Error("unpublished context");
  }
  // Consent covers the committed project, never its private tracker. A linked
  // spec must still match a committed blob, even in a repository without origin.
  const include = (doc: {label: string}) => !committedOnly || doc.label !== "item";
  const contextDocuments = input.contextDocuments.filter(include).map((doc) => {
    requirePublished(doc.content);
    return {...doc, path: doc.label + ".md"};
  });
  for (const note of input.priorNotes) requirePublished(note);
  for (const extra of [...input.obligations, ...(input.classGuidance ?? [])]) requirePublished(JSON.stringify(extra));
  const {manifest} = input;
  const entries = tree(manifest.headSha).map((record) => {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(record);
    if (
      !match ||
      match[2].includes("\uFFFD") ||
      match[2]
        .split(/[\\/]/)
        .some((part) => !part || [".", "..", ".git", ".reviews", ".opencode"].includes(part.toLowerCase()))
    ) {
      throw new Error("unsupported public tree");
    }
    return {hash: match[1], path: match[2]};
  });
  // Read raw Git blobs. Checkout filters, links, the worktree and private Git
  // administration files must never become part of the reviewer filesystem.
  const blobs = git(["cat-file", "--batch"], entries.map((entry) => entry.hash + "\n").join(""));
  let offset = 0;
  const files = new Map<string, Buffer>();
  for (const entry of entries) {
    const end = blobs.indexOf(10, offset);
    const [hash, type, size] = blobs.toString("ascii", offset, end).split(" ");
    if (hash !== entry.hash || type !== "blob" || !/^\d+$/.test(size)) throw new Error("invalid public blob");
    offset = end + 1 + Number(size);
    if (blobs[offset] !== 10) throw new Error("incomplete public blob");
    files.set(entry.path, blobs.subarray(end + 1, offset++));
  }
  for (const path of [...manifest.instructionFiles, ...(manifest.instructionFilesUnderRevision ?? [])]) {
    if (!files.has(path)) throw new Error("unavailable instruction file");
  }
  for (const artifact of input.docArtifacts ?? []) {
    if (!files.get(artifact.path)?.equals(Buffer.from(artifact.content))) throw new Error("unverified artifact");
  }
  const diffs = ranges.map((range) => ({
    range,
    text: git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", range, "--"]).toString(),
  }));
  // The manifest already lists every excluded metadata file. Do not transmit
  // private matching patterns or data-repo paths to explain those exclusions.
  const prompt = reviewPrompt({
    ...input,
    contextDocuments,
    manifest: {
      ...manifest,
      metadataPaths: undefined,
      contextReferences: manifest.contextReferences.filter(include).map((ref) => ({...ref, path: ref.label + ".md"})),
    },
  });
  // Resolve anew from the permitted spec only. Never follow a private parent
  // and then export its selection of otherwise public children.
  const product = reviewProduct(input.contextDocuments.filter(include), cwd, manifest.headSha, undefined, text => {
    requirePublished(text);
    return true;
  });
  return {prompt:appendProduct(prompt,product,evidence,true), files, diffs};
}

export function preparePublicReview(
  cwd: string,
  branch: string,
  input: ReviewPromptInput,
  ranges: string[],
  model: string,
  effort?: string,
  committedOnly = false,
  evidence: ProductEvidence = [],
): PreparedReview | undefined {
  let root: string | undefined;
  try {
    const view = snapshot(cwd, branch, input, ranges, committedOnly, evidence);
    root = mkdtempSync(join(tmpdir(), "public-review-"));
    const workspace = join(root, "source");
    const home = join(root, "home");
    mkdirSync(workspace);
    for (const [name, content] of view.files) {
      const path = join(workspace, name);
      mkdirSync(dirname(path), {recursive: true});
      writeFileSync(path, content, {flag: "wx", mode: 0o400});
    }
    mkdirSync(home);
    const authPath = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json");
    const auth = JSON.parse(readFileSync(authPath, "utf8"))["opencode-go"];
    if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key) throw new Error("missing Go account");

    const env = {
      PATH: process.env.PATH,
      HOME: home,
      OPENCODE_AUTH_CONTENT: JSON.stringify({"opencode-go": {type: "api", key: auth.key}}),
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    };
    const cleanup = root;
    return async () => {
      try {
        const requiredObligations = input.classifyObligations ? input.obligations : [];
        return await invokePublicOpenCode({cwd: workspace, prompt: view.prompt, model, effort, requiredObligations}, view.diffs, env);
      } finally {
        rmSync(cleanup, {recursive: true, force: true});
      }
    };
  } catch {
    if (root) rmSync(root, {recursive: true, force: true});
    // Uncertain provenance or an incomplete isolated view disqualifies this
    // route before any provider is invoked.
    return undefined;
  }
}
