import {runtimeCommand} from "../packages/agent/runtime-command.ts";
import {join, toNamespacedPath, basename} from "node:path";
import {spawnSync} from "node:child_process";
import {existsSync} from "node:fs";
for (const name of ["codex","claude","gemini","opencode"]) {
  const shim=join(process.env.ENGINE_BIN,name+".cmd");
  if(!existsSync(shim)){console.log("ENGINE MISSING",name);continue;}
  for (const mode of ["normal","verbatim"]) {
    try {
      const path = mode === "normal" ? shim : toNamespacedPath(shim);
      const plan=runtimeCommand(path,["--version"]);
      const child=spawnSync(plan.executable,plan.args,{windowsVerbatimArguments:plan.windowsVerbatimArguments,windowsHide:true,timeout:30000,encoding:"utf8"});
      console.log("ENGINE version",name,mode,basename(plan.executable),child.status,child.error?.code||"",child.stdout?.trim().slice(0,110),child.stderr?.match(/EISDIR|ENOENT|MODULE_NOT_FOUND|EINVAL/)?.[0]||child.stderr?.slice(0,170));
    }catch(e){console.log("ENGINE issue",name,mode,e.message.slice(0,150))}
  }
}
