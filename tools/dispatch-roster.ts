// The controller owns both the policy and the roster. Board edits cannot pick a
// file to read or enable a destination merely by reusing an eligible host name.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { HOST_PATTERN } from "./dispatch-config.ts";

type Destination = { host: string; ssh?: string };
export type WorkerEligibility = (destination: Destination) => boolean;

export type WorkerRoster = () => WorkerEligibility;

export class RosterError extends Error {}

function parse(policy: string): WorkerEligibility {
  const raw: unknown = JSON.parse(policy);
  if (!raw || typeof raw !== "object" || !("path" in raw) || typeof raw.path !== "string" ||
      !isAbsolute(raw.path) || !("flags" in raw) || !raw.flags || typeof raw.flags !== "object" ||
      Array.isArray(raw.flags) || Object.keys(raw).length !== 2) {
    throw new Error("expected an absolute path and a flags object");
  }
  const rules = new Map(Object.entries(raw.flags));
  const required: string[] = [];
  for (const [flag, rule] of rules) {
    if (!HOST_PATTERN.test(flag) || !["require", "deny", "ignore"].includes(rule)) throw new Error("invalid flag rule");
    if (rule === "require") required.push(flag);
  }

  const hosts = new Set<string>();
  const targets = new Set<string>();
  const eligible = new Map<string, string>();
  const text = readFileSync(raw.path, "utf8");
  if (!text.trim()) throw new Error("empty roster");
  for (const [index, line] of text.split("\n").entries()) {
    const row = line.replace(/#.*/, "").trim();
    if (!row) continue;
    const [target, host, list, extra] = row.split(/\s+/);
    const flags = list?.split(",") ?? [];
    if (!target || target.startsWith("-") || !host || !HOST_PATTERN.test(host) || extra ||
        hosts.has(host) || targets.has(target) || new Set(flags).size !== flags.length ||
        flags.some(flag => !rules.has(flag))) {
      throw new Error(`invalid or duplicate entry at line ${index + 1}`);
    }
    hosts.add(host);
    targets.add(target);
    if (required.every(flag => flags.includes(flag)) && !flags.some(flag => rules.get(flag) === "deny")) {
      eligible.set(host, target);
    }
  }
  return ({ host, ssh }) => eligible.get(host) === (ssh ?? "local") && ssh !== "local";
}

function checked<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    const reason = error instanceof SyntaxError ? "invalid policy JSON" : (error as Error).message;
    throw new RosterError("worker roster: " + reason);
  }
}

/** Once enabled, a policy disappearing during a run must fail closed on reload. */
export function workerRoster(home = homedir()): WorkerRoster | null {
  const path = join(home, ".config/dcl/worker-roster.json");
  // A broken policy symlink is a configuration error, not an opt-out.
  if (!checked(() => lstatSync(path, { throwIfNoEntry: false }))) return null;
  return () => checked(() => parse(readFileSync(path, "utf8")));
}
