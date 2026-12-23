import test from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { loadConfig } from "../src/config.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { installHooks, uninstallHooks } from "../src/installer.js";

const events = ["UserPromptSubmit","Stop","SessionEnd"];
type Group = { hooks: Array<{ type:string; command:string; timeout?:number }>; matcher?:string };
const other: Group = { hooks:[{ type:"command",command:"echo keep" }] };
const client = String.raw`
const fs=require("node:fs"), path=require("node:path"), home=process.env.HOME;
const file=path.join(home,"hooks.file"), target=fs.readFileSync(file,"utf8");
const config=fs.readFileSync(path.join(home,"config.file"),"utf8");
const mode=fs.readFileSync(path.join(home,"mode"),"utf8");
const script=path.join(home,"writes.json");
let saved={};
const names={UserPromptSubmit:["userPromptSubmit","user_prompt_submit"],Stop:["stop","stop"],SessionEnd:["sessionEnd","session_end"]};
function list(){
 const doc=JSON.parse(fs.readFileSync(target,"utf8"));
 const rows=[];
 for(const [event,[wire,slug]] of Object.entries(names)){
  (doc.hooks[event]||[]).forEach((g,i)=>g.hooks.forEach((h,j)=>{
    const key=target+":"+slug+":"+i+":"+j;
    const currentHash="sha256:"+require("node:crypto").createHash("sha256").update(h.command).digest("hex");
    const stop=event==="Stop", modified=stop&&mode==="modified";
    const disabled=stop&&["disabled","mixed"].includes(mode);
    const row={sourcePath:target,source:"user",pluginId:null,eventName:wire,handlerType:h.type,command:h.command,timeoutSec:h.timeout,
      isManaged:false,matcher:null,async:false,enabled:!disabled,currentHash,key,
      trustStatus:modified?"modified":(mode==="disabled"||disabled||mode==="trusted"||saved[key]?"trusted":"untrusted")};
    if(stop&&mode==="misbound")row.key=target+":stop:11:0";
    if(stop&&mode==="unknown-enabled")delete row.enabled;
    if(stop&&mode==="invalid-hash")row.currentHash="not-a-digest";
    if(stop&&mode==="duplicate")rows.push({...row});
    if(mode==="partial"&&!stop)row.trustStatus="trusted";
    if(mode==="stale-readback"&&saved[key])row.currentHash="sha256:"+"c".repeat(64);
    rows.push(row);
  }));
 }
 return {data:[{cwd:process.cwd(),hooks:rows}]};
}
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line); if(id==null)return;
 let result={};
 if(method==="hooks/list"){
  result=list();
  if(mode==="simultaneous")fs.writeFileSync(target,JSON.stringify({hooks:{},custom:"owner edit"}));
 }
 if(method==="config/read"){
  result={layers:[{name:{type:"user",file:config},version:"sha256:"+"a".repeat(64),config:{},disabledReason:null}]};
  if(mode==="changed")fs.writeFileSync(config,"title = 'updated locally'\n");
  if(mode==="no-layer")result.layers=[];
 }
 if(method==="config/batchWrite"){
  fs.writeFileSync(script,JSON.stringify(params));
  if(mode==="refused"){console.log(JSON.stringify({id,error:{message:"private client details"}}));return}
  saved=params.edits[0].value;
  result={filePath:config,status:'ok',version:'sha256:'+'b'.repeat(64),overriddenMetadata:null};
 }
 console.log(JSON.stringify({id,result}));
});
`;

async function fixture(frontend:"codex"|"traex"|"claude", operation:(tools:{
  file:string; settings:string; install:(mode:string,refreshing?:boolean)=>ReturnType<typeof installHooks>; document:()=>{hooks:Record<string,Group[]>};
  read:()=>string; writes:()=>Record<string,unknown>|null; reset:()=>void; root:string;
})=>Promise<void>) {
 const root=mkdtempSync(join(tmpdir(),"hook-test-"));
 const previous={...process.env};
 try {
  process.env.HOME=root;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  const file=frontend==="codex"?join(root,".codex","hooks.json"):frontend==="traex"?join(root,".trae","cli","hooks.json"):join(root,".claude","settings.json");
  const settings=frontend==="traex"?join(root,".trae","traecli.toml"):join(dirname(file),"config.toml");
  const cli=join(root,"test-provider");
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(cli,"#!"+process.execPath+"\n"+client,{mode:0o700});
  writeFileSync(join(root,"hooks.file"),file);
  writeFileSync(join(root,"config.file"),settings);
  const w=join(root,"workspace");mkdirSync(w);initializeWorkspace(w,{rootsMode:"none"});
  const cfg=loadConfig(join(w,".business-wiki-oss"));
  Object.assign(cfg[frontend]!,{executable:cli});
  const trace=join(root,"writes.json");
  const read=()=>readFileSync(file,"utf8");
  await operation({file,settings,root,read,document:()=>JSON.parse(read()),
    install:(mode,refreshing=false)=>{writeFileSync(join(root,"mode"),mode);return installHooks(cfg,frontend,refreshing)},
    writes:()=>existsSync(trace)?JSON.parse(readFileSync(trace,"utf8")):null,reset:()=>rmSync(trace,{force:true})});
 }finally{
  for(const k of ["HOME","CODEX_HOME","CLAUDE_CONFIG_DIR"])if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];
  rmSync(root,{recursive:true,force:true});
 }
}
for(const name of ["codex","traex"] as const){
 test(name+" installs new hooks against a specific user config version and verifies the exact keys",()=>fixture(name,async t=>{
   const result=await t.install("fresh"); assert.equal(result.trusted,true); assert.equal(result.enabled,true);
   assert.equal(result.trust_changed,true);
   const w=t.writes()!;assert.equal(w.expectedVersion,"sha256:"+"a".repeat(64));assert.equal(w.filePath,t.settings);
   const edit=(w.edits as Array<{keyPath:string;value:Record<string,{enabled?:boolean;trusted_hash:string}>}>)[0]!;
   assert.equal(edit.keyPath,"hooks.state");
   assert.deepEqual(Object.keys(edit.value).sort(),["user_prompt_submit","stop","session_end"].map(k=>t.file+":"+k+":0:0").sort());
   for(const item of Object.values(edit.value))assert.match(item.trusted_hash,/^sha256:[a-f0-9]{64}$/);
 }));
 for(const mode of ["disabled","mixed","modified","untrusted"]){
  test(name+" preserves "+mode+" decisions on repeat install",()=>fixture(name,async t=>{
    await t.install("fresh"); t.reset();const original=t.read();
    const result=await t.install(mode); assert.equal(result.changed,false);
    assert.equal(t.read(),original);assert.equal(t.writes(),null);
    assert.equal(result.trusted,false);assert.equal(result.trust_changed,false);
    if(mode==="disabled"||mode==="mixed")assert.equal(result.enabled,false);
    assert.match(String(result.trust_warning),/review|disabled/i);
  }));
 }
 test(name+" refuses invalid, stale and concurrent approvals",()=>fixture(name,async t=>{
    for(const issue of ["unknown-enabled","invalid-hash","misbound","duplicate","changed","no-layer","simultaneous"]){
      rmSync(t.file,{force:true});rmSync(t.settings,{force:true}); t.reset();
      const r=await t.install(issue);
      assert.equal(r.trusted,false,issue);assert.equal(t.writes(),null,issue);
      if(issue==="simultaneous")assert.ok(t.read().includes("owner edit"));
      if(issue==="changed")assert.ok(readFileSync(t.settings,"utf8").includes("updated locally"));
    }
 }));
 test(name+" respects stored decisions that the active client did not report",()=>fixture(name,async t=>{
   writeFileSync(t.settings,"[hooks.state."+JSON.stringify(t.file+":stop:0:0")+"]\nenabled = false\n");
   const r=await t.install("fresh");assert.equal(t.writes(),null);assert.equal(r.trusted,false);
   assert.match(readFileSync(t.settings,"utf8"),/enabled = false/);
 }));
 test(name+" keeps foreign hook positions and custom group fields across refresh and removal",()=>fixture(name,async t=>{
   await t.install("fresh");t.reset();const d=t.document();
   for(const event of events){d.hooks[event]!.push(other)}
   const encoded=JSON.stringify(d);writeFileSync(t.file,encoded);
   const result=await t.install("trusted");assert.equal(result.changed,false);
   assert.equal(t.read(),encoded);assert.equal(t.writes(),null);
   uninstallHooks(name);const after=t.document();
   for(const event of events)assert.deepEqual(after.hooks[event],[{hooks:[]},other]);
 }));
 test(name+" does not renumber other commands in a shared matcher without review",()=>fixture(name,async t=>{
   await t.install("fresh");t.reset();const doc=t.document();doc.hooks.Stop![0]!.hooks.push(other.hooks[0]!);
   const encoded=JSON.stringify(doc);writeFileSync(t.file,encoded);
   assert.throws(()=>uninstallHooks(name),/shared|position/i);
   assert.equal(t.read(),encoded);
 }));
 test(name+" update keeps a removed handler absent",()=>fixture(name,async t=>{
   await t.install("fresh");t.reset();
   const d=t.document();delete d.hooks.Stop;
   const original=JSON.stringify(d);writeFileSync(t.file,original);
   const r=await t.install("fresh",true);
   assert.equal(r.changed,false);assert.equal(r.trusted,false);
   assert.equal(t.read(),original);assert.equal(t.writes(),null);
 }));
 test(name+" only writes new decisions and detects a changed readback",()=>fixture(name,async t=>{
   const first=await t.install("partial");assert.equal(first.trusted,true);
   const write=t.writes()!;
   const edit=(write.edits as Array<{value:Record<string,unknown>}>)[0]!;
   assert.deepEqual(Object.keys(edit.value),[t.file+":stop:0:0"]);
   t.reset();rmSync(t.file);
   const changed=await t.install("stale-readback");assert.equal(changed.trusted,false);
   assert.equal(changed.trust_changed,true);
 }));
 test(name+" does not expose protocol errors in the receipt",()=>fixture(name,async t=>{
   const r=await t.install("refused");assert.equal(r.trusted,false);assert.equal(r.trust_changed,false);
   assert.doesNotMatch(JSON.stringify(r),/private client details/);
 }));
}
test("A malformed hook registry or linked file cannot be silently overwritten",()=>fixture("codex",async t=>{
  for(const bad of ["null",'{"hooks":[]}','{"hooks":{"Stop":{}}}',"[]"]){
   writeFileSync(t.file,bad);
   await assert.rejects(t.install("fresh"));assert.equal(t.read(),bad);
   assert.throws(()=>uninstallHooks("codex"));assert.equal(t.read(),bad);
  }
  rmSync(t.file);
  const original=join(t.root,"original");writeFileSync(original,'{"hooks":{}}');symlinkSync(original,t.file);
  await assert.rejects(t.install("fresh"));assert.equal(readFileSync(original,"utf8"),'{"hooks":{}}');
}));
test("Claude keeps its disable switch and the positions of existing custom groups",()=>fixture("claude",async t=>{
  const original={hooks:{Stop:[other]},disableAllHooks:true};
  writeFileSync(t.file,JSON.stringify(original));
  const r=await t.install("fresh");assert.equal(r.enabled,false);
  const d=t.document();d.hooks.Stop!.push(other);
  writeFileSync(t.file,JSON.stringify(d));
  assert.equal((await t.install("fresh")).changed,false);
  assert.deepEqual(t.document(),d);
  uninstallHooks("claude");assert.deepEqual(t.document().hooks.Stop,[other,other]);
  const invalid=JSON.stringify({...original,disableAllHooks:"true"});writeFileSync(t.file,invalid);
  await assert.rejects(t.install("fresh"));assert.equal(t.read(),invalid);
}));
