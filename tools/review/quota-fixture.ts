import {mkdirSync, mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

export const quotaRoute = {
  when: {model: "writer"},
  reviewer: "claude",
  model: "primary",
  effort: "medium",
  onQuotaExhausted: {reviewer: "opencode", model: "opencode-go/secondary", effort: "high"},
};

export function quotaFixture() {
  const root = mkdtempSync(join(tmpdir(), "quota-review-"));
  mkdirSync(join(root, "opencode"));
  writeFileSync(join(root, "opencode", "auth.json"), JSON.stringify({"opencode-go": {type: "api", key: "fixture"}}));
  const bin = join(root, "review");
  writeFileSync(
    bin,
    String.raw`#!/usr/bin/env bun
import {appendFileSync, existsSync, readFileSync, readdirSync} from "node:fs";
const args = process.argv.slice(2);
const primary = args.includes("-p");
const prompt = primary ? args.at(-1) : readFileSync(0, "utf8");
const draft = prompt.split("DRAFT_REVIEW_INPUT\n")[1];
const input = JSON.parse(draft ? draft.split("\n")[0] : prompt.split("AUDIT_INPUT=")[1].split("\n")[0]);
const model = args[args.indexOf(primary ? "--model" : "-m")+1];
const log = import.meta.dir + "/calls";
appendFileSync(log, JSON.stringify({model, pass: input.pass, args:args.slice(0,primary ? 6 : 10), files:readdirSync("."), prompt, ambient:process.env.PRIVATE_MARKER})+"\n");
if (primary && (!process.env.LIMIT_PASS || process.env.LIMIT_PASS === input.pass)) {
  console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,api_error_status:429,
    api_error_type:"rate_limit_error",api_error_origin:"first_party",api_error:"usage_limit_reached",
    result:"You've hit your weekly limit", ...JSON.parse(process.env.ERROR_FIELDS || "{}")}));
  process.exit(1);
}
if (!primary && existsSync(import.meta.dir+"/fail")) process.exit(2);
const coverage = input.coverage ?? {files:input.manifest.files,instructionFiles:input.manifest.instructionFiles,callsites:[]};
const review = {pass:input.pass,summary:"clean",coverage,findings:JSON.parse(process.env.FAKE_FINDINGS_JSON || "[]"),obligations:[],notes:[]};
if (!primary) console.log(JSON.stringify({type:"step_finish",part:{tokens:{input:7,output:2}}}));
console.log(JSON.stringify(primary ? {is_error:false, structured_output:review} : {type:"text",part:{text:JSON.stringify(review)}}));
`,
    {mode: 0o755},
  );
  return {
    env: {XDG_DATA_HOME: root, CLAUDE_BIN: bin, OPENCODE_BIN: bin, PRIVATE_MARKER: "private-value"},
    log: join(root, "calls"),
    fail: join(root, "fail"),
  };
}
