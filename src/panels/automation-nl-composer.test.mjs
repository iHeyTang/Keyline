import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as jsx from "react/jsx-runtime";

const source = readFileSync(new URL("./AutomationNLComposer.tsx", import.meta.url),"utf8");
const {code} = transformSync(source,{loader:"tsx",jsx:"automatic",format:"cjs"});

// Exercise the actual event handlers without a desktop webview or an agent.
// Keep hook slots between renders and control when the draft and dry run resolve.
function mount(invoke) {
  let cursor = 0;
  const slots = [];
  const hooks = {
    useRef(value) { return slots[cursor++] ??= {current:value}; },
    useState(initial) {
      const i=cursor++;
      if (!(i in slots)) slots[i]=initial;
      return [slots[i], next=>{ slots[i]=typeof next==="function"?next(slots[i]):next; }];
    },
  };
  const stubs = {
    react:hooks, "react/jsx-runtime":jsx, "@tauri-apps/api/core":{invoke},
    "../../packages/ui/index.js":{Button:"button",Tooltip:"tooltip",Switch:"input"},
    "../shared/FloatingNotice":{useNotice:()=>()=>{}},
    "../shared/i18n":{useI18n:()=>({tr:zh=>zh})},
    "../shared/useImeGuard":{useImeCompositionGuard:()=>({shouldIgnoreKeyDown:()=>false})},
  };
  const module={};
  runInNewContext(code,{module,require:name=>stubs[name],requestAnimationFrame:fn=>fn()});
  return (visible=true)=>{
    cursor=0;
    const elements=[];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      elements.push(node.props);
      visit(node.props.children);
    }
    visit(module.exports.AutomationNLComposer({visible,renderStarters:choose=>jsx.jsx("button",{children:"示例",onClick:()=>choose("检查订单")})}));
    return key=>elements.find(p=>p.className===key || p.children===key);
  };
}
const enter = input => input.onKeyDown({key:"Enter",preventDefault(){}});
const edit = (input,value) => input.onChange({target:{value}});
const tick = () => new Promise(resolve=>setImmediate(resolve));

test("a starter runs once, tab switches retain title edits and changed text cannot enable an old draft",async()=>{
  const calls=[];
  const render=mount(async(_,request)=>{
    calls.push(request.method);
    return {kind:"schedule",title:"检查订单",schedule:{text:"检查订单"}};
  });
  await render()("示例").onClick();
  assert.equal(render()("执行动作"),undefined,"an identical title and action only need one line");
  edit(render()("pp-nl-auto-title-input"),"手工改名");
  assert.equal(render()("pp-nl-auto-cell-value pp-nl-auto-cell-clamp").title,"检查订单","renaming must reveal the unchanged action");
  assert.equal(render(false)("确认启用"),undefined);
  enter(render()("pp-nl-auto-input"));
  await tick();
  assert.equal(render()("pp-nl-auto-title-input").value,"手工改名");
  assert.deepEqual(calls,["automation_draft_from_text"]);
  edit(render()("pp-nl-auto-input"),"检查退款");
  assert.equal(render()("示例"),undefined);
  assert.equal(render()("确认启用"),undefined);
  render()("pp-nl-auto-clear").onClick();
  assert.ok(render()("示例"));
});

test("while a dry run is pending, edits discard its results and prevent enabling it",async()=>{
  const dry = Promise.withResolvers();
  const render=mount(async(_,request)=>request.method==="signal_flow_dry_run" ? dry.promise :
    {kind:"signal_flow",title:request.args.prompt,signalFlow:{}});
  await render()("示例").onClick();
  render()("试跑预览").onClick();
  assert.equal(render()("确认启用").disabled,true);
  edit(render()("pp-nl-auto-input"),"检查退款");
  enter(render()("pp-nl-auto-input"));
  await tick();
  dry.resolve({ok:true,samples:[]});
  await tick();
  assert.equal(render()("pp-nl-auto-title-input").value,"检查退款");
  assert.equal(render()("pp-auto-dryrun-box"),undefined);
  assert.equal(render()("确认启用").disabled,false);
});
