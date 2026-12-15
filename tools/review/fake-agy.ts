import {mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

export const neon = "gemini-4-neon-high";
export const pin = ["--reviewer", "antigravity", "--model", neon];

export function fakeAgy(mode = "ok") {
  const root = mkdtempSync(join(tmpdir(), "fake-agy-"));
  const bin = join(root, "agy");
  writeFileSync(
    bin,
    `#!${process.execPath}
import fs from "node:fs";
import {execSync} from "node:child_process";
const mode = ${JSON.stringify(mode)}, model = "${neon}";
const args = process.argv.slice(2);
const home = process.env.HOME, config = home + "/.gemini/config";
fs.appendFileSync(${JSON.stringify(bin)}+".homes", home+"\\n");
if (process.env.SECRET || fs.existsSync(home+"/.gemini/GEMINI.md") || fs.existsSync("AGENTS.md") || fs.existsSync(home+"/.gemini/plugins")) process.exit(6);
if (args[0] === "models") {
  if (mode === "login") {console.error("not authenticated PRIVATE"); process.exit(1)}
  console.log(model+(mode==="missing"?"-other":"")+"\\tNeon"); process.exit(0);
}
if (mode==="close") process.exit(1);
if (mode==="timeout") await Bun.sleep(60000);
if (!args.includes("--model="+model) || !args.includes("--disable-slash-commands") || args.some(x=>x.includes("effort")||x.includes("PRIVATE"))) process.exit(7);
const content = JSON.parse(await Bun.stdin.text()).message.content;
const emit = value => console.log(JSON.stringify(value));
emit({event:"init",conversation_id:"session",init:{permission_mode:"request-review",model:mode==="drift"?"other":model}});
const hooks = JSON.parse(fs.readFileSync(config+"/hooks.json"));
const command = Object.values(hooks)[0].PreToolUse[0].hooks[0].command;
function hook(name) {
  return JSON.parse(execSync(command,{cwd:config,input:JSON.stringify({toolCall:{name}})})).decision;
}
if (mode==="bypass") process.exit(0);
if (mode==="tool" && content.includes("PRIVATE") && hook("run_command")!=="deny") throw Error("unsafe");
if (hook("finish")==="deny") {
  emit({event:"step_update",step_update:{conversation_id:"session",state:"ERROR",step_type:"finish"}});
  process.exit(0);
}
if (mode==="quota") {console.error("quota exceeded PRIVATE");process.exit(1)}
const audit = content.match(/^AUDIT_INPUT=(.*)$/m);
const draft = content.split("DRAFT_REVIEW_INPUT\\n")[1];
const input = audit ? JSON.parse(audit[1]) : draft ? JSON.parse(draft) : {};
const coverage = input.coverage ?? {files:input.manifest?.files??[],instructionFiles:[],callsites:[]};
if (mode==="outside") coverage.callsites=["unknown.ts"];
if (mode==="uncovered") coverage.files=[];
const review = {pass:input.pass??"diff",summary:"check quota and login credentials",coverage,obligations:(input.requiredObligationIds??[]).map(findingId=>({findingId,status:"fixed",evidence:"verified"})),findings:[],notes:[]};
emit({event:"step_update",step_update:{conversation_id:"session",state:"DONE",step_type:"finish"}});
const end = {event:"result",result:{conversation_id:"session",status:"SUCCESS",structured_output:{complete:mode!=="incomplete",review},usage:{input_tokens:10,output_tokens:4,total_tokens:14}}};
if(mode==="result-drift") end.result.model="other";
if(mode==="error") end.result.error="failure";
if(mode==="ambiguous") end.result.structured_output.missingEvidence=["unknown.ts"];
if(mode==="early-success") emit({event:"result",result:{status:"SUCCESS"}});
if(mode==="tool-error") emit({event:"step_update",step_update:{conversation_id:"session",state:"ERROR",step_type:"tool"}});
if(mode==="truncated") console.log("{"); else emit(end);
if(mode==="duplicate") emit(end);
if(mode==="exit") process.exit(1);
`,
    {mode: 0o700},
  );
  return bin;
}
