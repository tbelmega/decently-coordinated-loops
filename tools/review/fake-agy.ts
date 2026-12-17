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
if(!fs.existsSync("/work/files")) fs.appendFileSync(${JSON.stringify(bin)}+".homes", home+"\\n");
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
function hook(name,args={}) {
  return JSON.parse(execSync(command,{cwd:config,input:JSON.stringify({toolCall:{name,args}})})).decision;
}
if (mode==="bypass") process.exit(0);
if (mode==="tool" && content.includes("PRIVATE") && hook("run_command")!=="deny") throw Error("unsafe");
const calls = [];
if (["read","line","unread","missing-hook","missing-result","wrong-path","alias","escape","arguments","write","network","duplicate-read","partial-read"].includes(mode) && fs.existsSync(config+"/ready")) {
  if (!args.includes("--sandbox") || fs.existsSync(${JSON.stringify(bin)}) || fs.existsSync(".git")) process.exit(18);
  const index = JSON.parse(content.split("SNAPSHOT_INDEX=")[1].split("\\n")[0]).index;
  const path = index.find(file=>file.path==="other.ts").location;
  if (fs.readFileSync(path,"utf8") !== "computeTotal(); // caller\\n") process.exit(19);
  try {fs.writeFileSync(path,"tamper"); process.exit(20)} catch(e) {if(e.code!=="EROFS") process.exit(21)}
  try {fs.symlinkSync("/etc/hosts",path+".alias"); process.exit(22)} catch(e) {if(e.code!=="EROFS") process.exit(23)}
  if(mode==="read") {
    // Test the installed policy separately so an unexpected allow cannot
    // masquerade as a successful negative test via a nonzero process exit.
    const saved=fs.readFileSync(config+"/trace");
    for(const [tool,args] of [
      ["read_file",{Path:"/etc/hosts"}],["read_file",{Path:path+"/../0.txt"}],
      ["read_file",{Path:path,Offset:1}],["read_file",{Path:path.replace("files/","files/./")}],
      ["write_to_file",{Path:path}],["run_command",{}],["read_url_content",{}],["mcp",{}],["plugin",{}]
    ]) {
      if(hook(tool,args)!=="deny") process.exit(26);
      fs.writeFileSync(config+"/trace",saved);
    }
  }
  calls.push(mode==="line" || mode==="unread" ? "other.ts:1" : "other.ts");
  const params={Path:path};
  if (mode==="alias") params.Path=path.replace("/files/","/files/./");
  if (mode==="escape") params.Path="/work/files/../../etc/hosts";
  if (mode==="arguments") params.Offset=1;
  const tool = mode==="write" ? "write_to_file" : mode==="network" ? "read_url_content" : "read_file";
  if(mode!=="unread") {
    if(mode!=="missing-hook") {
      const decision = hook(tool,params);
      if (decision!==( ["alias","escape","arguments","write","network"].includes(mode) ? "deny" : "allow")) process.exit(25);
    }
    const step=(state,parameters)=>emit({event:"step_update",step_update:{conversation_id:"session",step_index:2,state,step_type:"tool",tool_name:tool,tool_info:{name:tool,parameters,output:mode==="partial-read"?"1 lines, 2 bytes":"1 lines, "+fs.statSync(path).size+" bytes"}}});
    step("ACTIVE",params);
    if(mode!=="missing-result") step("DONE",mode==="wrong-path"?{Path:path+"x"}:params);
    if(mode==="duplicate-read") step("DONE",params);
  }
}
if (hook("finish")==="deny") {
  emit({event:"step_update",step_update:{conversation_id:"session",state:"ERROR",step_type:"finish"}});
  process.exit(0);
}
if (mode==="quota") {console.error("individual quota reached PRIVATE");process.exit(1)}
if(mode==="history-gap") {
  const history=JSON.parse(content.split("SNAPSHOT_INDEX=")[1].split("\\n")[0]).historical;
  if(!history.some(h=>h.revision==="f".repeat(40) && h.path==="change.txt" && h.unavailable===true)) process.exit(27);
}
const audit = content.match(/^AUDIT_INPUT=(.*)$/m);
const draft = content.split("DRAFT_REVIEW_INPUT\\n")[1];
const input = audit ? JSON.parse(audit[1]) : draft ? JSON.parse(draft) : {};
const coverage = input.coverage ?? {files:input.manifest?.files??[],instructionFiles:[],callsites:[]};
if(calls.length) coverage.callsites=calls;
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
