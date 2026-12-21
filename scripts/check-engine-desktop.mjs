// Run only inside the disposable Windows installer job. Exercise the desktop's
// own child, including startup RPCs and the native credential backend on login.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runKeylineCli } from "./keyline-cli.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const dir = process.argv[2];
const data = join(process.env.APPDATA, "dev.keyline.launcher", "agent");
const bridge = join(data, "cli-bridge.json");
assert(!existsSync(data), "Requires a fresh Windows user profile");
const email = "windows-smoke@example.invalid";
const code = "246810";
const calls = [];
let session;
const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (aiFixture(req,res)) return;
  if (req.method === "POST" && req.url === "/v1/auth/refresh") {
    // The fixture declines WebSocket upgrades. Repeated connection attempts
    // legitimately refresh the session and require a full authentication reply.
    assert(session, "Unexpected session refresh before login");
    req.resume();
    res.end(JSON.stringify(session));
    console.log("Served local test session refresh");
    return;
  }
  if (req.method === "POST" && ["/v1/auth/email/code", "/v1/auth/email/verify"].includes(req.url)) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.email, email);
    calls.push(req.url);
    if (req.url.endsWith("/code")) {
      res.end(JSON.stringify({ ok: true, sent: true, expiresInSeconds: 60 }));
      return;
    }
    assert.equal(body.code, code);
    session = {
      ok: true, user: { id: "fixture-user", email, displayName: "Smoke", plan: "free", region: "test" },
      device: { deviceId: body.device.deviceId, name: "Test PC" },
      tokens: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 },
      regionRouting: { region: "test" },
    };
    res.end(JSON.stringify(session));
    return;
  }
  res.end(JSON.stringify({ ok: true, devices: [], items: [] }));
});
server.on("upgrade", (_req, socket) => socket.destroy());
server.listen(0, "127.0.0.1");
await once(server, "listening");
const serverUrl = "http://127.0.0.1:" + server.address().port;
const env = { ...process.env, KEYLINE_CLOUD_SERVER_URL: serverUrl };
delete env.KEYLINE_DISABLE_CLI_BRIDGE;
const app = spawn(join(dir, "keyline.exe"), ["--show"], { cwd: dir, env, stdio: "ignore" });
const cli = async (...args) => (await runKeylineCli([...args, "--bridge", bridge, "--json"])).data;
const rpc = (method, args = {}) => cli("rpc", method, "--args", JSON.stringify(args));
try {
  for (let i = 0; i < 120 && app.exitCode === null && !existsSync(bridge); i++) await delay(500);
  assert.equal(app.exitCode, null, "Desktop exited during startup");
  assert(existsSync(bridge) && existsSync(join(data, "agent.sqlite")), "Desktop Agent did not start");
  const worker = await cli("status");
  assert(worker.pid > 0);
  assert(Array.isArray((await rpc("channel_workspace_bundle")).snapshot.messages));
  const initial = await rpc("cloud_status_get");
  assert.equal(initial.signedIn, false);
  assert.equal(initial.serverUrl, serverUrl);
  console.log("Installed desktop opened workspace and loaded signed-out status");
  assert.equal((await rpc("cloud_auth_send_code", { email, serverUrl })).sent, true);
  console.log("Local email code request passed");
  const signedIn = await rpc("cloud_auth_verify_code", { email, code, serverUrl });
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.user.email, email);
  assert.deepEqual(calls, ["/v1/auth/email/code", "/v1/auth/email/verify"]);
  await delay(6000);
  assert.equal((await cli("status")).pid, worker.pid, "Desktop replaced the Agent during sign-in");
  assert.equal((await rpc("cloud_status_get")).signedIn, true);
  assert(Array.isArray((await rpc("snapshot")).messages));
  assert.equal(app.exitCode, null);
  console.log("Verified mock sign-in and post-login snapshot on one continuous desktop Agent");
  await runChecks(worker);
} finally {
  if (app.exitCode === null) {
    const closed = once(app, "exit");
    app.kill();
    await closed;
  }
  server.close();
  server.closeAllConnections();
}

import {writeMockRuntime} from "../packages/agent/test-runtime-fixture.mjs";
import {mkdirSync} from "node:fs";
import {toNamespacedPath} from "node:path";

function aiFixture(req,res) {
  if(req.url === "/v1/ai/status"){
    res.end(JSON.stringify({enabled:true,model:"deepseek-flash",remainingTokens:85000,limitTokens:100000,resetsAt: Date.now()+3600000}));
    return true;
  }
  if(req.url === "/v1/ai/chat/completions"){
    req.resume();
    res.setHeader("Content-Type","text/event-stream");
    const frames = [{role:"assistant"},{content:"WIN_AI_OK"},{}].map((delta,i)=>({
      id:"chatcmpl-local",created:1,model:"deepseek-flash",object:"chat.completion.chunk",
      choices:[{index:0,delta,finish_reason:i===2?"stop":null}],
    }));
    frames.push({...frames.at(-1),choices:[],usage:{prompt_tokens:22,completion_tokens:7,total_tokens:29}});
    res.end(frames.map(x=>"data: "+JSON.stringify(x)+"\n\n").join("")+"data: [DONE]\n\n");
    console.log("ENGINE builtin local model received request");
    return true;
  }
  return false;
}
async function runChecks(worker) {
  const discovery = async()=>{
    const list=await rpc("runtime_discover");
    for(const p of ["keyline","codex","claude","gemini","opencode"]){
      const provider=list.find(r=>r.id==="rt:"+p||r.preset===p);
      console.log("ENGINE discover",p,!!provider?.available,provider?.detectedVersion||"unknown",provider?.command?.includes("\\\\?\\")?"verbatim":"regular");
    }
  };
  if (process.env.ENGINE_BIN) {
    await discovery();
    return;
  }
  const managed=join(data,"cli-tools","npm","node_modules",".bin");
  const regular=join(process.env.RUNNER_TEMP,"本地 助手");
  mkdirSync(regular,{recursive:true});mkdirSync(managed,{recursive:true});
  const mock = 'import {readFileSync,writeFileSync} from "node:fs";import {join} from "node:path";\n'+
    'if(process.argv.includes("--version")) {console.log("mock 1.2.3");process.exit(0);}\n'+
    'const inp=readFileSync(0,"utf8");const resumed=process.argv.includes("mock-session");\n'+
    'console.log(JSON.stringify({type:"thread.started",thread_id:"mock-session"}));\n'+
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:resumed?"RESUME_OK":inp.includes("中文测试")?"CLI_OK":"MISSED"}}));\n'+
    'if(process.env.KEYLINE_OUTPUT_DIR) writeFileSync(join(process.env.KEYLINE_OUTPUT_DIR,"结果.md"),"ok");';
  const plain=writeMockRuntime(regular,"helper",mock);
  const controlled=writeMockRuntime(managed,"helper",mock);
  writeMockRuntime(managed,"codex",mock);
  await discovery();
  let errors=0;
  async function trial(label, fn) {
    try {await fn(); console.log("ENGINE PASS",label)}
    catch(e){console.log("ENGINE FAIL",label,String(e.message).slice(0,300));errors++}
  }
  async function conversation(label, providerId, expected) {
    const a=await rpc("agent_upsert",{id:"agent:"+label,slug:label,name:label,runtimeProviderId:providerId,workspacePolicy:"isolated_dir"});
    const c=await rpc("channel_create",{kind:"team",title:label,primaryAgentId:a.id});
    for (let i=0;i<expected.length;i++){
      const ret=await rpc("send",{channelId:c.id,requestId:label+"-turn-"+i,text:"中文测试 文件 & spaces，回复 OK"});
      let done=false;
      for(let k=0;k<120;k++){
        await delay(180);
        const s=await rpc("snapshot",{channelId:c.id});
        const r=s.runs.find(x=>x.id===ret.runId);
        if(!r||r.status==="running"||r.status==="queued")continue;
        console.log("ENGINE turn",label,i,r.status,r.runtimeProviderId, "artifacts=",r.artifacts?.length);
        if(r.status!=="completed")throw new Error(r.error||r.status);
        assert(s.messages.some(m=>m.text?.includes(expected[i])), "Expected reply missing");
        if(expected[i]==="CLI_OK")assert(r.artifacts?.some(a=>a.name==="结果.md"),"Artifact missing");
        done=true;break;
      }
      assert(done,"No terminal result");
    }
  }
  await trial("builtin",async()=>{
    const auth=await rpc("runtime_auth_status",{providerId:"rt:keyline",force:true});
    assert(auth.some(x=>x.status==="authenticated"));
    await conversation("builtin","rt:keyline",["WIN_AI_OK"]);
  });
  for (const [label,command] of [["ordinary",plain],["managed",toNamespacedPath(controlled)],["managed-plain",controlled]]){
    await trial(label,async()=>{
      const p=await rpc("runtime_provider_upsert",{id:"rt:probe-"+label,name:label,kind:"cli_process",preset:"custom",command,config:{argsTemplate:[],resumeArgsTemplate:["--resume-id","{{sessionId}}"],promptMode:"stdin",outputMode:"jsonl",mcpInjectMode:"env_only"},available:true});
      const [probe]=await rpc("runtime_probe",{providerId:p.id});
      console.log("ENGINE mock probe",label,probe.probe.available,probe.probe.version);
      assert.equal(probe.probe.version,"mock 1.2.3");
      await conversation(label,p.id,["CLI_OK","RESUME_OK"]);
    });
  }
  await testPresets({rpc,trial,conversation,regular});
  assert.equal((await cli("status")).pid,worker.pid);
  console.log("ENGINE desktop Agent stayed connected; failed cases",errors);
  if(errors) process.exitCode=1;
}

async function testPresets({rpc,trial,conversation,regular}) {
  const common = String.raw`#!/usr/bin/env node
import {createInterface} from "node:readline";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("mock 1.2.3"); process.exit(0); }
const lines = createInterface({input:process.stdin,crlfDelay:Infinity});
const send = (message) => process.stdout.write(JSON.stringify(message)+"\n");
`;
  const codex = common + String.raw`
if (!args.includes("app-server")) process.exit(1);
const threadId = "win-codex-thread";
let mode;
for await (const line of lines) {
  if (!line.trim()) continue;
  const {id,method,params} = JSON.parse(line);
  const reply = (result) => send({jsonrpc:"2.0",id,result});
  if (method === "initialize") {
    reply({userAgent:"mock-codex/1.2.3"});
  } else if (method === "thread/start" || method === "thread/resume") {
    mode = method === "thread/start" ? "FIRST" : params.threadId === threadId ? "RESUMED" : "BAD_ID";
    reply({thread:{id:threadId},model:"gpt-5.4"});
  } else if (method === "turn/start") {
    const turnId = "win-turn-"+mode;
    const hasPrompt = params.threadId === threadId && params.input.some(x => x.text?.includes("中文测试"));
    reply({turn:{id:turnId,status:"inProgress",items:[]}});
    send({jsonrpc:"2.0",method:"item/agentMessage/delta",params:{threadId,turnId,
      delta:hasPrompt ? "WIN_CODEX_"+mode : "MISSING_PROMPT"}});
    send({jsonrpc:"2.0",method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed"}}});
  } else if (id != null) {
    send({jsonrpc:"2.0",id,error:{code:-32601,message:"Unsupported method"}});
  }
}
`;
  const claude = common + String.raw`
if (!args.includes("stream-json")) process.exit(1);
const session_id = "545293d4-d824-4ecc-84ab-8ed166d79650";
const index = args.indexOf("--resume");
const mode = index < 0 ? "FIRST" : args[index+1] === session_id ? "RESUMED" : "BAD_ID";
for await (const line of lines) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  const result = frame.message?.content?.includes("中文测试") ? "WIN_CLAUDE_"+mode : "MISSING_PROMPT";
  send({type:"system",subtype:"init",session_id});
  send({type:"result",subtype:"success",is_error:false,session_id,result});
}
`;
  for (const [preset,source] of [["codex",codex],["claude",claude]]) {
    const label = "preset-"+preset;
    await trial(label, async () => {
      const command = writeMockRuntime(regular,preset,source);
      const provider = await rpc("runtime_provider_upsert", {
        id:"rt:"+label,name:label,kind:"cli_process",preset,command,config:{},available:true,
      });
      const prefix = "WIN_"+preset.toUpperCase()+"_";
      await conversation(label,provider.id,[prefix+"FIRST",prefix+"RESUMED"]);
    });
  }
}
