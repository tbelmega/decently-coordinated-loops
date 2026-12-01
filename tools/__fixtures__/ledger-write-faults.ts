// Test-only Bun preload: wraps writeFileAtomically so a review command's first JSON or
// Markdown ledger write fails once, the way a full disk or a transient filesystem error
// would. Loaded with `bun --preload <this file> run cli-review.ts ...`; shipped code has no
// fault switch of its own.
//
// LEDGER_WRITE_FAULT = "json" | "markdown": the extension whose first write fails.
// LEDGER_WRITE_FAULT_STATE: a file created when the fault fires, so it fires only once.
import { plugin } from "bun";

plugin({
  name: "ledger-write-faults",
  setup(build) {
    build.onLoad({ filter: /\/tools\/review\/atomic-write\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const renamed = source.replace(
        "export async function writeFileAtomically(",
        "async function realWriteFileAtomically(",
      );
      if (renamed === source) throw new Error("ledger-write-faults: writeFileAtomically not found");
      return {
        loader: "ts",
        contents: `${renamed}
import { existsSync as faultStateExists, writeFileSync as writeFaultState } from "node:fs";
export async function writeFileAtomically(...args: Parameters<typeof realWriteFileAtomically>): Promise<void> {
  const [path] = args;
  const fault = process.env.LEDGER_WRITE_FAULT;
  const state = process.env.LEDGER_WRITE_FAULT_STATE;
  const extension = fault === "json" ? ".json" : fault === "markdown" ? ".md" : undefined;
  if (extension && state && path.endsWith(extension) && !faultStateExists(state)) {
    writeFaultState(state, path);
    throw Object.assign(new Error("ENOSPC: injected ledger write fault"), {code: "ENOSPC"});
  }
  await realWriteFileAtomically(...args);
}
`,
      };
    });
  },
});
