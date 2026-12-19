import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { CapabilityMcp } from "./plugins/capability-mcp.ts";

async function mock(t) {
  const secrets = new Map(), requests = [], calls = [];
  const state = { user: "abc", mismatch: false, grants: 0, refreshes: 0, revocations: 0 };
  const server = createServer(async (req, res) => {
    let payload = "";
    for await (const chunk of req) payload += chunk;
    requests.push(req.url);
    const json = (value) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    switch (req.url) {
      case "/.well-known/oauth-protected-resource/mcp":
        return json({ resource: origin + "/mcp", authorization_servers:[origin] });
      case "/.well-known/oauth-authorization-server":
        return json({
          issuer: origin + "/", authorization_endpoint: origin + "/grant",
          registration_endpoint: origin + "/register", token_endpoint: origin + "/token",
          revocation_endpoint: origin + "/revoke", code_challenge_methods_supported:["S256"],
        });
      case "/register": {
        const info = JSON.parse(payload);
        assert.equal(info.token_endpoint_auth_method, "none");
        assert.match(info.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
        return json({ client_id:"client" });
      }
      case "/token": {
        const args = new URLSearchParams(payload);
        assert.equal(args.get("resource"), origin + "/mcp");
        assert.equal(args.get("client_id"), "client");
        if (args.get("grant_type") === "refresh_token") {
          ++state.refreshes;
          assert.equal(args.get("refresh_token"), "fake-refresh");
          return json({ token_type:"Bearer", access_token:"renewed-credential", expires_in:900 });
        }
        ++state.grants;
        assert.equal(args.get("code"), "test-code");
        assert.equal(createHash("sha256").update(args.get("code_verifier")).digest("base64url"), state.challenge);
        return json({ token_type:"Bearer", access_token:"test-credential", refresh_token:"fake-refresh", expires_in: 1 });
      }
      case "/revoke": ++state.revocations; return json({});
      case "/mcp": {
        assert.equal(req.headers.authorization, "Bearer renewed-credential");
        const { id, method, params } = JSON.parse(payload);
        const frame = result => ({ jsonrpc:"2.0", id, result });
        if (method === "initialize") {
          res.setHeader("MCP-Session-Id", "session");
          return json(frame({ protocolVersion: "2025-06-18", capabilities: { tools: {} } }));
        }
        assert.equal(req.headers["mcp-protocol-version"], "2025-06-18");
        assert.equal(req.headers["mcp-session-id"], "session");
        if (method === "notifications/initialized") return res.writeHead(202).end();
        if (method === "tools/list") return json(frame(params.cursor ? { tools:[
          { name:"task_status" }, { name:"list_projects" },
          { name:"generation_submit", inputSchema:{ properties: { idempotency_key:{} } }, annotations:{readOnlyHint:false} },
        ] } : { nextCursor:"p2", tools:[
          { name:"doctor" }, { name:"target_project", inputSchema:{properties:{project_id:{}}} },
        ] }));
        assert.equal(method, "tools/call");
        calls.push(params);
        const result = {
          doctor:{userId:state.user}, target_project:{project_id: state.mismatch ? "wrong" : params.arguments.project_id},
          list_projects:{projects:[{project_id:"p", name:"My Project"}]},
          generation_submit:{task_id:"42", status:"queued"},
          task_status:{task_id:"42", status:"completed"},
        }[params.name];
        res.writeHead(200, {"Content-Type":"text/event-stream"});
        res.write(": keepalive\r\n\r\ndata: {\"method\":\"notifications/progress\"}\r\n\r\n");
        res.write("data: " + JSON.stringify(frame({ content:[{type:"text",text:JSON.stringify(result)}] })) + "\r\n\r\n");
        return; // Reply is complete even if the SSE socket remains open.
      }
      default: return res.writeHead(404).end();
    }
  });
  await new Promise((resolve,reject) => server.once("error", reject).listen(0,"127.0.0.1", resolve));
  t.after(() => {server.close(); server.closeAllConnections();});
  const origin = "http://127.0.0.1:" + server.address().port;
  const account = {
    pluginSlug:"test", accountId:"studio", mcpUrl:origin+"/mcp",
    mcpPlan:{doctor:"doctor", target:"target_project", projectKey:"projectId",
      projectUrl:"https://example.org/canvas?id={id}", taskKey:"task_id", requestKey:"idempotency_key", scopes:["read"]},
  };
  const deps = {
    allowLoopback:true,
    hostSecretGet: async (k) => secrets.get(k),
    hostSecretSet: async (k,v) => { secrets.set(k,v); },
    hostSecretDelete: async (k) => { secrets.delete(k); },
  };
  return { deps, account, requests, calls, state, secrets };
}

test("MCP protocol uses PKCE, private storage, pinned grant, exact target, server paging and one paid submission", async t => {
  const { deps, account, calls, state, secrets } = await mock(t);
  const first = new CapabilityMcp(deps);
  t.after(() => first.close());
  const { url } = await first.authorize(account);
  assert.equal((await first.status(account)).pending, true);
  const params = new URL(url).searchParams;
  assert.equal(params.get("scope"), "read");
  assert.equal(params.get("code_challenge_method"), "S256");
  state.challenge = params.get("code_challenge");
  const reply = new URL(params.get("redirect_uri"));
  reply.searchParams.set("state","stale");
  reply.searchParams.set("code","test-code");
  assert.equal((await fetch(reply)).status,400);
  assert.equal(state.grants,0);
  reply.searchParams.set("state",params.get("state"));
  assert.equal((await fetch(reply)).status,200);
  const status = await first.status(account);
  assert.ok(status.connected && status.identity);
  assert.doesNotMatch(JSON.stringify(status),/credential|refresh/);
  assert.equal((await first.status({...account,pluginSlug:"second"})).connected,false);
  assert.equal((await first.status({...account,mcpPlan:{...account.mcpPlan,scopes:["edit"]}})).connected,false);
  first.close();

  const mcp = new CapabilityMcp(deps);
  const invoke = (tool,input,risk="read") => mcp.invoke(account,{handler:"mcp."+tool,risk,input,requestId:"paid-1"});
  const list = await invoke("list_projects",{});
  assert.equal(list.data.items[0].input.projectId,"p");
  assert.equal(state.refreshes,1);
  assert.equal((await mcp.status(account)).identity,status.identity);
  const input = {projectId:"p",request:{model:"example"}};
  await assert.rejects(invoke("generation_submit",input), /授权不符/);
  state.mismatch = true;
  await assert.rejects(invoke("generation_submit",input,"paid"), /项目/);
  state.mismatch = false;
  const submitted = await invoke("generation_submit",input,"paid");
  assert.equal(submitted.status,"running");
  assert.equal(submitted.url,"https://example.org/canvas?id=p");
  assert.deepEqual(submitted.nextInput,{projectId:"p",task_id:"42"});
  const done = await invoke("task_status",submitted.nextInput);
  assert.equal(done.status,"success");
  state.user = "somebody else";
  await assert.rejects(invoke("generation_submit",input,"paid"),/账号发生变化/);
  const paid = calls.filter(x => x.name === "generation_submit");
  assert.equal(paid.length,1);
  assert.equal(paid[0].arguments.idempotency_key,"paid-1");
  await mcp.disconnect(account);
  assert.equal(state.revocations,2);
  assert.equal(secrets.size,0);
  await assert.rejects(invoke("list_projects",{}),/授权/);
  mcp.close();
});

test("MCP loopback endpoints are unavailable to manifests by default", async t => {
  const {account,requests} = await mock(t);
  const mcp = new CapabilityMcp();
  await assert.rejects(mcp.authorize(account),/授权/);
  assert.deepEqual(requests,[]);
  mcp.close();
});
