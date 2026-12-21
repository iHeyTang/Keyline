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
assert(process.env.FIXTURE_DEVICE ? existsSync(join(data,"agent.sqlite")) : !existsSync(join(data,"agent.sqlite")), "Unexpected Windows test profile");
const email = "windows-smoke@example.invalid";
const code = "246810";
const calls = [];
let session;
const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (aiFixture(req,res) || await serveLocalModel(req,res)) return;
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
  let orgId;
  if (process.env.FIXTURE_DEVICE) {
    assert.equal((await rpc("cloud_status_get")).deviceId,process.env.FIXTURE_DEVICE);
    const org=(await rpc("channel_workspace_bundle")).organizations.find(o=>o.slug==="fixture");
    assert(org?.workspaceDir && !org.workspaceDir.startsWith("\\\\?\\"));
    assert.equal(readFileSync(join(org.workspaceDir,"prior.txt"),"utf8").trim(),"existing fixture");
    orgId=org.id;
    console.log("ENGINE PASS prior workspace, file and device");
  }
  const detected = new Map();
  const discovery = async()=>{
    const list=await rpc("runtime_discover");
    for(const p of ["keyline","codex","claude","opencode","gemini"]){
      const provider=list.find(r=>r.id==="rt:"+p||r.preset===p);
      if (process.env.ENGINE_BIN && p!=="keyline") {
        detected.set(p,provider);
        assert(provider?.available && provider?.detectedVersion, p+" discovery failed");
        assert(provider.command.toLowerCase().startsWith(process.env.ENGINE_BIN.toLowerCase()),p+" unexpected install path");
      }
      console.log("ENGINE discover",p,!!provider?.available,provider?.detectedVersion||"unknown",provider?.command?.includes("\\\\?\\")?"verbatim":"regular");
    }
  };
  let errors=0;
  if (process.env.ENGINE_BIN) {
    try {await discovery();} catch {console.log("ENGINE retry cold discovery");await discovery();}
    await realLocalClients(trial,conversation,detected);
    assert.equal((await cli("status")).pid,worker.pid);
    assert.equal(errors,0);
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
  // The generic stdin fixture is not a Codex App Server. Register each preset separately below.
  await discovery();
  async function trial(label, fn) {
    try {await fn(); console.log("ENGINE PASS",label)}
    catch(e){console.log("ENGINE FAIL",label,String(e.message).slice(0,300));errors++}
  }
  async function conversation(label, providerId, expected) {
    const a=await rpc("agent_upsert",{orgId,id:"agent:"+label,slug:label,name:label,runtimeProviderId:providerId,workspacePolicy:"shared",defaultCwd:process.env.EMPTY_PROJECT});
    const c=await rpc("channel_create",{orgId:a.orgId,defaultCwd:process.env.EMPTY_PROJECT,kind:"team",title:label,primaryAgentId:a.id});
    for (let i=0;i<expected.length;i++){
      const ret=await rpc("send",{channelId:c.id,requestId:label+"-turn-"+i,text:"中文测试 文件 & spaces，回复 OK"});
      let done=false;
      for(let k=0;k<240;k++){
        await delay(180);
        const s=await rpc("snapshot",{channelId:c.id});
        const r=s.runs.find(x=>x.id===ret.runId);
        if(k===10||k===60||k===190){
          console.log("ENGINE wait",label,k,r?.status,r?.runtimeProviderId);
          if (!process.env.ENGINE_BIN && existsSync(join(regular,"trace.log"))) console.log("ENGINE handshake",readFileSync(join(regular,"trace.log"),"utf8").slice(0,240));
        }
        if(!r||r.status==="running"||r.status==="queued")continue;
        assert.equal(r.runtimeProviderId,providerId);
        console.log("ENGINE turn",label,i,r.status,r.runtimeProviderId, "artifacts=",r.artifacts?.length);
        if(r.status!=="completed" || !s.messages.some(m=>m.text?.includes(expected[i]))) {
          console.log("ENGINE client result",label,String(r.error||s.messages.at(-1)?.text||"").replace(/[\r\n]/g," ").replace(/[A-Za-z0-9_-]{25,}/g,"...").slice(-450));
        }

        if(r.status!=="completed")throw new Error(r.status);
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
import {appendFileSync} from "node:fs";
const mark = what => appendFileSync(new URL("./trace.log",import.meta.url),what+" ");
const args = process.argv.slice(2);
mark(args.includes("app-server")?"app-server":args.includes("--version")?"version":"cli");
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
  mark(method||"result");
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

import {writeFileSync, readFileSync} from "node:fs";

async function serveLocalModel(req,res) {
  const path=new URL(req.url,"http://127.0.0.1").pathname;
  if(path === "/v1/chat/completions" || path.includes("/models/") && path.includes(":")){
    let body="";
    for await(const chunk of req)body+=chunk;
    if(path.endsWith(":countTokens")){res.end(JSON.stringify({totalTokens:25}));return true;}
    const json=JSON.parse(body);
    const matches=body.includes("中文测试");
    const names=(json.tools||[]).flatMap(t=>t.functionDeclarations||t.function_declarations||[]).map(t=>t.name);
    const keyline=names.filter(name=>/keyline|workspace_snapshot|list_partners|search_memory|list_agents/i.test(name));
    if(matches && keyline.length) globalThis.keylineToolsSeen=true;
    console.log("ENGINE catalog",names.length,keyline.length,names.slice(0,16));
    if (path==="/v1/chat/completions"){
      console.log("ENGINE local endpoint OpenCode user text",matches);
      const text=matches?"OPENCODE_REAL_CLIENT_OK":"Fixture title";
      const base={id:"chatcmpl-fixture",model:json.model,object:"chat.completion",created:100};
      if(!json.stream){
        res.end(JSON.stringify({...base,choices:[{index:0,message:{role:"assistant",content:text},finish_reason:"stop"}]}));
      } else {
        res.setHeader("Content-Type","text/event-stream");
        for(const [i,delta] of [{role:"assistant"},{content:text},{}].entries()){
          res.write("data: "+JSON.stringify({...base,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason:i===2?"stop":null}]})+"\n\n");
        }
        res.end("data: [DONE]\n\n");
      }
    } else {
      console.log("ENGINE local endpoint Gemini user text",matches);
      const streaming=path.endsWith(":streamGenerateContent");
      const text=matches?"GEMINI_REAL_CLIENT_OK":"Fixture title";
      const message={candidates:[{content:{role:"model",parts:[{text}]},index:0,finishReason:"STOP"}],
        usageMetadata:{promptTokenCount:25,candidatesTokenCount:5,totalTokenCount:30},modelVersion:"gemini-2.5-flash",responseId:"local-id"};
      if(streaming)res.setHeader("Content-Type","text/event-stream");
      res.end(streaming?"data: "+JSON.stringify(message)+"\n\n":JSON.stringify(message));
    }
    return true;
  }
  if(!["/v1/responses","/v1/messages","/v1/messages/count_tokens","/v1/models"].includes(path))return false;
  let raw="";
  for await(const chunk of req)raw+=chunk;
  if(path==="/v1/models"){res.end(JSON.stringify({object:"list",data:[]}));return true;}
  if(path.endsWith("count_tokens")){res.end(JSON.stringify({input_tokens:25}));return true;}
  const body=JSON.parse(raw);
  const prompt=JSON.stringify(body.input||body.messages||[]);
  const isCodex=path==="/v1/responses";
  console.log("ENGINE local endpoint",path,"user text",prompt.includes("中文测试"));
  const text=prompt.includes("中文测试")?(isCodex?"CODEX_REAL_CLIENT_OK":"CLAUDE_REAL_CLIENT_OK"):"TEST_NO_USER_TEXT";
  const send=(type,fields)=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...fields})+"\n\n");
  if(!isCodex) {
    const message={id:"msg_local",type:"message",role:"assistant",content:[],model:body.model,stop_reason:null,stop_sequence:null,usage:{input_tokens:25,output_tokens:0}};
    if(!body.stream){
      res.end(JSON.stringify({...message,content:[{type:"text",text}],stop_reason:"end_turn"}));return true;
    }
    res.setHeader("Content-Type","text/event-stream");
    send("message_start",{message});
    send("content_block_start",{index:0,content_block:{type:"text",text:""}});
    send("content_block_delta",{index:0,delta:{type:"text_delta",text}});
    send("content_block_stop",{index:0});
    send("message_delta",{delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:6}});
    send("message_stop",{});
    res.end();
  } else {
    const response={id:"resp_local",object:"response",created_at:Math.floor(Date.now()/1000),model:body.model,status:"in_progress",output:[]};
    const item={id:"msg_local",type:"message",role:"assistant",status:"in_progress",content:[]};
    const part={type:"output_text",text,annotations:[]};
    const done={...item,status:"completed",content:[part]};
    const completed={...response,status:"completed",output:[done],usage:{input_tokens:25,output_tokens:6,total_tokens:31}};
    if(!body.stream){res.end(JSON.stringify(completed));return true;}
    res.setHeader("Content-Type","text/event-stream");
    send("response.created",{response,sequence_number:0});
    send("response.output_item.added",{output_index:0,item,sequence_number:1});
    const ix={output_index:0,item_id:item.id,content_index:0};
    send("response.content_part.added",{...ix,part:{...part,text:""},sequence_number:2});
    send("response.output_text.delta",{...ix,delta:text,sequence_number:3});
    send("response.output_text.done",{...ix,text,sequence_number:4});
    send("response.content_part.done",{...ix,part,sequence_number:5});
    send("response.output_item.done",{output_index:0,item:done,sequence_number:6});
    send("response.completed",{response:completed,sequence_number:7});
    res.end();
  }
  return true;
}

async function realLocalClients(trial,conversation,detected) {
  for(const name of ["gemini","opencode","codex","claude"]){
    const label="local-"+name;
    await trial(label,async()=>{
      const home=join(process.env.RUNNER_TEMP,"test-"+name);
      mkdirSync(home,{recursive:true});
      const configPath=join(home,"opencode.json");
      const oc={model:"fixture/keyline",providers:{fixture:{name:"Local test service",env:["FIXTURE_KEY"],package:"@opencode/ai/providers/openai-compatible",
        settings:{baseURL:serverUrl+"/v1"},models:{keyline:{name:"Keyline fixture"}}}}};
      if(name==="opencode")writeFileSync(configPath,JSON.stringify(oc));
      const env=name==="opencode"?{OPENCODE_CONFIG:configPath,OPENCODE_CONFIG_DIR:home,FIXTURE_KEY:"local-placeholder",OPENCODE_DISABLE_AUTOUPDATE:"1"}:
        name==="gemini"?{GEMINI_API_KEY:"local-placeholder",GOOGLE_GEMINI_BASE_URL:serverUrl,GEMINI_CLI_NO_UPDATE_NOTIFIER:"1"}:
        name==="codex"?{CODEX_HOME:home,OPENAI_BASE_URL:serverUrl+"/v1"}:
        {CLAUDE_CONFIG_DIR:home,ANTHROPIC_BASE_URL:serverUrl,ANTHROPIC_AUTH_TOKEN:"fixture-placeholder",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_AUTOUPDATER:"1"};
      if(name==="codex")writeFileSync(join(home,"config.toml"),[
        'model = "gpt-5.4"','model_provider = "local_test"','[model_providers.local_test]','name = "Test fixture"',
        'base_url = "'+serverUrl+'/v1"','wire_api = "responses"','requires_openai_auth = false','supports_websockets = false',
      ].join("\n"));
      const preset=detected.get(name);
      assert.equal(preset.kind,name==="opencode"?"acp_local":"cli_process");
      const p=await rpc("runtime_provider_upsert",{id:"rt:"+name,name:label,kind:preset.kind,preset:name,command:preset.command,
        config:{...(preset.config||{}),...(name==="opencode"?{args:["acp"]}:{}),env,model:({codex:"gpt-5.4",claude:"sonnet",gemini:"gemini-2.5-flash",opencode:"fixture/keyline"})[name]},available:true});
      assert.equal(p.id,"rt:"+name);
      try{
        console.log("ENGINE configured",p.kind);
        await conversation(label,p.id,[name.toUpperCase()+"_REAL_CLIENT_OK"]);
        if(name==="gemini")assert(globalThis.keylineToolsSeen,"No Keyline tools in Gemini request");
      }finally{
        if(name==="gemini")await trial("standalone",async()=>{
          const main=join(process.env.ENGINE_BIN,"..","@google","gemini-cli","bundle","gemini.js");
          const child=spawn(join(dir,"keyline-node.exe"),[main,"-m","gemini-2.5-flash","-p","中文测试 文件 & spaces，回复 OK","--output-format","stream-json"],{cwd:process.env.EMPTY_PROJECT,env:{...process.env,...env},windowsHide:true,stdio:["ignore","pipe","pipe"],timeout:45000});
          let out="";
          child.stdout.on("data",chunk=>{out+=chunk;logTest("standalone-out",String(chunk))});
          child.stderr.on("data",chunk=>logTest("standalone-err",String(chunk)));
          const [code]=await once(child,"close");
          console.log("ENGINE standalone exit",code,out.includes("GEMINI_REAL_CLIENT_OK"));
          assert.equal(code,0);assert(out.includes("GEMINI_REAL_CLIENT_OK"));
        });
      }
    });
  }
}

function logTest(stream,line){
  const safe=String(line).replace(/[A-Za-z0-9_-]{20,}/g,"...").replace(/\s+/g," ").slice(0,740);
  if(!/authorization:|bearer |KEYLINE_MCP_TOKEN|x-goog-api-key|token=|code=/i.test(safe))console.log("ENGINE Gemini",stream,safe);
}
