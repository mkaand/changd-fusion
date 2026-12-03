import assert from "node:assert/strict";
import test from "node:test";
import { selectJsonFields, parseJsonPath, validJsonPath, JsonSelectionError } from "../server/dist/json-fields.js";
import { monitorInput } from "../server/dist/monitor-schema.js";
import { captureFailure } from "../server/dist/errors.js";
import { compareCaptures, textDirectionMatches } from "./engine.mjs";

const ips=["212.174.15.22","195.142.118.22","185.68.223.42","185.68.222.42"];
const response=(records)=>({
  Status:0,TC:false,Question:[{name:"hls.ibb.gov.tr.",type:1}],
  Answer:records.map(([data,TTL])=>({name:"hls.ibb.gov.tr.",type:1,TTL,data})),
});
const sample=response(ips.map(data=>[data,27]));
const path="$.Answer[*].data";

test("DNS selected wildcard ignores TTL and answer order, but detects changed IP membership",async()=>{
  const reference=selectJsonFields(sample,[path]);
  const mutated=response([...ips].reverse().map(data=>[data,8]));
  assert.deepEqual(selectJsonFields(mutated,[path]),reference);
  const removed=response(ips.slice(0,3).map(data=>[data,30]));
  const changed=selectJsonFields(removed,[path]);
  assert.notDeepEqual(changed,reference);
  const monitor={kind:"api",text_enabled:true,visual_enabled:false,normalize_whitespace:true,ignore_text:[],ignore_case:false};
  const diff=await compareCaptures({text_content:JSON.stringify(reference)},{text:JSON.stringify(changed),screenshot:null},monitor,"/tmp");
  assert.equal(diff.textChanged,true);
  assert.equal(textDirectionMatches(diff.textDiff,"removed"),true);
  const added=response([...ips,"203.0.113.3"].map(data=>[data,40]));
  const addition=await compareCaptures({text_content:JSON.stringify(reference)},
    {text:JSON.stringify(selectJsonFields(added,[path])),screenshot:null},monitor,"/tmp");
  assert.equal(addition.textChanged,true);
  assert.equal(textDirectionMatches(addition.textDiff,"added"),true);
});

test("full JSON stays the default; selecting a key is explicit, schema-validated and kind-scoped",()=>{
  const args={name:"DNS",url:"https://dns.google/resolve?name=hls.ibb.gov.tr&type=A",kind:"api",
    text_enabled:true,visual_enabled:false};
  assert.deepEqual(monitorInput.parse(args).json_paths,[]);
  assert.equal(monitorInput.parse(args).json_array_order,"unordered");
  assert.deepEqual(monitorInput.parse({...args,json_paths:[path]}).json_paths,[path]);
  assert.throws(()=>monitorInput.parse({...args,kind:"browser",json_paths:[path]}));
  assert.throws(()=>monitorInput.parse({...args,json_paths:["$..Answer"]}));
  assert.throws(()=>monitorInput.parse({...args,json_paths:[path,path]}));
});

test("path parser supports nested fields, explicit indexes and quoted keys; rejects expressions",()=>{
  assert.equal(validJsonPath("$.Answer[*].data"),true);
  assert.equal(validJsonPath('$["service.name"][0].ttl'),true);
  assert.equal(parseJsonPath("$.items[2].value").length,3);
  const value={"service.name":[{ttl:33}],other:null};
  assert.equal(selectJsonFields(value,['$["service.name"][0].ttl'])['$["service.name"][0].ttl'],33);
  for(const invalid of ["", "Answer", "$..Answer", "$.Answer[?(@.TTL)]", "$.a[99999999]", "$.a.constructor()"])
    assert.equal(validJsonPath(invalid),false,invalid);
  assert.throws(()=>selectJsonFields(sample,["$.Missing.value"]),JsonSelectionError);
  assert.equal(captureFailure(new JsonSelectionError(),"navigation").code,"json_selection_missing");
  assert.equal(captureFailure(new SyntaxError("invalid response"),"navigation").code,"json_invalid_response");
  assert.deepEqual(selectJsonFields({Answer:[]},[path])[path],[]);
  assert.deepEqual(selectJsonFields({Answer:[{data:"x"},{data:"x"}]},[path])[path],["x"]);
  assert.deepEqual(selectJsonFields({Answer:[{data:"z"},{data:"a"}]},[path],"ordered")[path],["z","a"]);
});
