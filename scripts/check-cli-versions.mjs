import {runtimeCommand, spawnRuntime} from "../packages/agent/runtime-command.ts";
import {join, toNamespacedPath, basename} from "node:path";
import {createInterface} from "node:readline";
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
const bin=process.env.ENGINE_BIN;
for (const name of ["codex","claude","gemini","opencode"]) {
  const shim=join(bin,name+".cmd");
  for (const mode of ["normal","verbatim"]) {
    try {
      const path = mode === "normal" ? shim : toNamespacedPath(shim);
      const plan=runtimeCommand(path,["--version"]);
      assert.doesNotMatch(plan.executable, /cmd\.exe$/i);
      const child=spawnSync(plan.executable,plan.args,{windowsHide:true,timeout:30000,encoding:"utf8"});
      console.log("ENGINE version",name,mode,basename(plan.executable),child.status,child.error?.code||"",child.stdout?.trim().slice(0,110),child.stderr?.slice(0,120));
      assert.equal(child.status,0);
      assert.match(child.stdout,/\d+\.\d+\.\d+/);
      if (name === "claude") {
        const args=["--version","--append-system-prompt",'中文 & 符号\n{"value":"带空格"}'];
        const native=runtimeCommand(path,args);
        assert.deepEqual(native.args,args);
        assert.match(native.executable,/claude\.exe$/i);
        const out=spawnSync(native.executable,native.args,{windowsHide:true,timeout:15000,encoding:"utf8"});
        assert.equal(out.status,0);
        console.log("ENGINE PASS Claude multiline argv and version",mode);
      }
    }catch(e){console.log("ENGINE issue",name,mode,e.message.slice(0,220));process.exitCode=1}
  }
}
async function handshake(name,args,params) {
  const child=spawnRuntime(toNamespacedPath(join(bin,name+".cmd")),args,{cwd:process.env.RUNNER_TEMP,env:process.env,stdio:"pipe"});
  child.stderr.resume();
  const lines=createInterface({input:child.stdout});
  try {
    const result=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("timeout")),30000);
      timer.unref();
      child.once("error",reject);
      child.once("exit",code=>reject(new Error("exit "+code)));
      lines.on("line",line=>{
        try {
          const obj=JSON.parse(line);
          if(obj.id===1){clearTimeout(timer);resolve(obj.result);}
        }catch{}
      });
      child.stdin.on("error", reject);
      child.stdin.write(JSON.stringify({id:1,jsonrpc:"2.0",method:"initialize",params})+"\n");
    });
    assert(result && (result.userAgent || result.protocolVersion));
    console.log("ENGINE PASS initialize",name,String(result.userAgent||result.protocolVersion).slice(0,55));
  }finally{lines.close();child.stdin.end();child.kill();}
}
for (const config of [
  ["codex",["app-server","--listen","stdio://"],{clientInfo:{name:"keyline",version:"0.4.0"}}],
  ["opencode",["acp"],{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}}],
]) {
  try {await handshake(...config);}
  catch(e){ console.log("ENGINE issue initialize",config[0],e.message.slice(0,130));process.exitCode=1;}
}
