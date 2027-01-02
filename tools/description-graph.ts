import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {lstatSync, readFileSync, realpathSync} from "node:fs";
import {dirname, isAbsolute, relative, resolve, sep} from "node:path";

interface Document {
  path: string;
  content: string;
}
interface Edge {
  role: "Capability" | "Value proposition";
  target: string;
  project: boolean;
}
export interface ProductPage extends Document {
  root: "project" | "data";
  revision: string;
  digest: string;
  roles: Edge["role"][];
}
export interface ProductContext {
  pages: ProductPage[];
  omitted: boolean;
}
interface Options {
  dataRepo?: string;
  head?: string;
  permit?: (content: string) => boolean;
}
const pageLimit = 32 * 1024;

function* links(text: string): Generator<Edge | undefined> {
  let active = false,
    fence = "";
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().split(fence[0]).join("")) fence = "";
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (/^ {0,3}#{1,6}\s/.test(line)) active = line.trim() === "## Product context";
    if (!active) continue;
    const match = /^- (Capability|Value proposition): (?:\[[^\]]+\]\(([^)]+)\)|`([^`]+)`)\s*$/.exec(line);
    if (!match && /^- (Capability|Value proposition):/.test(line)) yield undefined;
    if (match) yield {role: match[1] as Edge["role"], target: match[2] ?? match[3], project: !!match[3]};
  }
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

function git(root: string, ...args: string[]): Buffer {
  return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: pageLimit,
    env: {...process.env, GIT_NO_LAZY_FETCH: "1"},
  });
}

function readPage(root: string, path: string, revision: string): string {
  const name = relative(root, path).split(sep).join("/");
  let bytes: Buffer;
  if (revision === "working") {
    if (realpathSync(path) !== path) throw new Error("symlink");
    const file = lstatSync(path);
    if (!file.isFile() || file.size > pageLimit) throw new Error("invalid page");
    bytes = readFileSync(path);
  } else {
    const entry = git(root, "ls-tree", "-z", revision, "--", name).toString();
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry);
    if (!match || entry.slice(match[0].length) !== name + "\0") throw new Error("not a regular blob");
    if (Number(git(root, "cat-file", "-s", match[1])) > pageLimit) throw new Error("oversized");
    bytes = git(root, "cat-file", "blob", match[1]);
  }
  if (bytes.length > pageLimit || bytes.includes(0)) throw new Error("invalid text");
  return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
}

/** Optional evidence only. Check eligibility before following a page's own links. */
export function resolveProduct(source: Document, repository: string, options: Options = {}): ProductContext {
  const result: ProductContext = {pages: [], omitted: false};
  const seen = new Map<string, ProductPage>();
  const children: Document[] = [];
  let remaining = 128 * 1024,
    attempts = 0,
    dataHead: string | undefined;
  function visit(doc: Document, inherited: boolean) {
    for (const edge of links(doc.content)) {
      if (!edge) {
        result.omitted = true;
        continue;
      }
      if (inherited && edge.role !== "Value proposition") continue;
      if (++attempts > 256) {
        result.omitted = true;
        break;
      }
      try {
        const target = decodeURIComponent(edge.target);
        if (
          !/\.md$/i.test(target) ||
          /[:\\?#\x00-\x1f]/.test(target) ||
          isAbsolute(target) ||
          target.startsWith("~")
        )
          throw new Error("invalid reference");
        const project = edge.project || inside(repository, doc.path);
        const root = project ? repository : options.dataRepo;
        if (!root || (!edge.project && !inside(root, doc.path))) throw new Error("outside source");
        const path = resolve(edge.project ? repository : dirname(doc.path), target);
        const name = relative(root, path).split(sep).join("/");
        if (!inside(root, path) || name.split("/").some((part) => part.startsWith(".")))
          throw new Error("outside root");
        if (path === source.path) continue;
        let page = seen.get(path);
        if (!page) {
          const revision = !options.head
            ? "working"
            : project
              ? options.head
              : (dataHead ??= git(root, "rev-parse", "--verify", "HEAD^{commit}").toString().trim());
          const content = readPage(root, path, revision);
          if (
            !content.trim() ||
            Buffer.byteLength(content) > remaining ||
            (options.permit && !options.permit(content))
          )
            throw new Error("unavailable");
          remaining -= Buffer.byteLength(content);
          page = {
            path: name,
            content,
            root: project ? "project" : "data",
            revision,
            digest: createHash("sha256").update(content).digest("hex"),
            roles: [],
          };
          seen.set(path, page);
          result.pages.push(page);
        }
        if (page.roles.includes(edge.role)) continue;
        page.roles.push(edge.role);
        if (edge.role === "Capability") children.push({path, content: page.content});
      } catch {
        result.omitted = true;
      }
    }
  }
  visit(source, false);
  for (const child of children) visit(child, true);
  return result;
}
