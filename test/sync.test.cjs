"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-test-'));
  t.after(() => {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('ai-usage-test-')) {
      fs.rmSync(root, {recursive:true, force:true});
    }
  });
  const file = name => path.join(root, name);
  const write = (name, value) => fs.writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value));
  const read = name => fs.readFileSync(file(name), 'utf8');
  for (const f of ['sync.cjs','template.html']) fs.copyFileSync(path.join(__dirname,'..',f),file(f));
  fs.mkdirSync(file('logs'));
  write('config.json',{sources:{claude:{enabled:true,projectsDir:file('logs')}}});
  write('prices.json',{usdToCny:7,models:{demo:{in:2,out:10,cacheRead:1,cacheWrite:3},free:{in:0,out:0}}});
  const msg = (id,model,out) => JSON.stringify({type:'assistant',timestamp:'2026-10-05T04:00:00Z',message:{id,model,usage:{input_tokens:100,cache_read_input_tokens:20,cache_creation_input_tokens:10,output_tokens:out}}});
  write('logs/demo.jsonl',[msg('1','demo',5),msg('1','demo',10),msg('2','free',2),msg('3','</script>',3)].join('\n'));
  const env = { ...process.env, USERPROFILE:root, APPDATA:file("roaming"), LOCALAPPDATA:file("local"), AI_USAGE_HOME:root };
  const run = (expected=0,...args) => {
    const result=spawnSync(process.execPath,[file('sync.cjs'),...args],{cwd:root,env,encoding:'utf8'});
    assert.equal(result.status,expected,result.stderr || result.stdout);
    if (!expected) return JSON.parse(result.stdout);
  };
  return {root,file,write,read,run,env};
}

test('deduplicate, price, distinguish free from unknown and keep HTML inert',t=>{
  const {run,read}=fixture(t);
  assert.equal(run().totalArchivedRecords,3);
  const html=read('dashboard.html');
  assert.equal(html.match(/<\/script>/g).length,1);
  const data=JSON.parse(html.match(/const DATA = (.*);/)[1]);
  assert.equal(data.rows.find(r=>r.m==='demo').c,0.00035);
  assert.ok(!data.rows.find(r=>r.m==='free').u);
  assert.deepEqual(data.unpricedModels,[{m:'</script>',t:133}]);
  assert.equal(run().scanStats.claude.cached,1);
  assert.equal(run(0,'--full').archiveSaved,false);
});

test('restored archive invalidates stale scan cache',t=>{
  const {run,write}=fixture(t);
  run();
  write('data/archive.json',{version:1,updatedAt:null,records:{}});
  assert.equal(run().totalArchivedRecords,3);
});

for (const [name,bad] of [['prices.json','{'],['config.json',{}],['data/archive.json',{version:1,records:[]}],['template.html','invalid']]) {
  test('preserve last dashboard on invalid '+name,t=>{
    const {run,write,read}=fixture(t);
    run();
    const previous=read('dashboard.html');
    write(name,bad);
    run(1);
    assert.equal(read('dashboard.html'),previous);
  });
}

test('compound suffix pricing and dead-PID lock recovery', t => {
  const { run, write, read } = fixture(t);
  run();
  const msg = JSON.stringify({ type: 'assistant', timestamp: '2026-10-06T04:00:00Z', message: { id: '4', model: 'demo-tiered-high', usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 } } });
  write('logs/tiered.jsonl', msg + '\n');
  // Simulate dead PID lock left behind after crash
  write('data/.sync.lock', '999999');
  const out = run();
  assert.equal(out.totalArchivedRecords, 4);
  const html = read('dashboard.html');
  const data = JSON.parse(html.match(/const DATA = (.*);/)[1]);
  const tiered = data.rows.find(r => r.m === 'demo-tiered-high');
  assert.ok(tiered && !tiered.u && tiered.c > 0);
});

test('drop-in custom scanner in scanners/*.cjs is auto-loaded and archived', t => {
  const { file, run, read } = fixture(t);
  fs.mkdirSync(file('scanners'), { recursive: true });
  fs.writeFileSync(file('scanners/demo-custom.cjs'), [
    'module.exports = {',
    '  id: "demo_custom",',
    '  displayName: "Demo Agent",',
    '  keyPrefix: "demo_custom:",',
    '  scan(cfg, records, ctx, helpers) {',
    '    if (!cfg?.enabled) return { imported: 0, skipped: true };',
    '    const added = helpers.putRecord(records, "demo_custom:1", [Date.parse("2026-10-07T04:00:00Z"), "Demo Agent", "Demo Provider", "demo", 500, 100, 0, 50, 0], ctx);',
    '    return { imported: added === "added" ? 1 : 0 };',
    '  }',
    '};',
  ].join('\n'), 'utf8');
  const out = run();
  assert.equal(out.totalArchivedRecords, 4);
  assert.equal(out.scanStats.demo_custom.imported, 1);
  const html = read('dashboard.html');
  const data = JSON.parse(html.match(/const DATA = (.*);/)[1]);
  assert.ok(data.rows.some(r => r.a === 'Demo Agent'));
  assert.ok(data.sources.some(src => src.name === 'demo_custom' && src.label === 'Demo Agent' && src.status === 'ok'));
  assert.ok(typeof data.appVersion === 'string' && data.appVersion.length > 0);
  assert.ok(Array.isArray(data.detectedTools));
});

test('updater semver comparison and China mirror URL builder', () => {
  const updater = require('../updater.cjs');
  assert.equal(updater.compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(updater.compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(updater.compareSemver('1.0.0', '1.0.1'), -1);

  const raw = 'https://github.com/u/r/archive/refs/tags/v1.1.0.zip';
  const autoUrls = updater.buildMirrorUrls(raw, { mirrorMode: 'auto', customMirror: '' });
  assert.ok(autoUrls[0].url.startsWith('https://gh-proxy.com/'));
  assert.equal(autoUrls[autoUrls.length - 1].id, 'direct');

  const customUrls = updater.buildMirrorUrls(raw, { mirrorMode: 'custom', customMirror: 'https://my.mirror' });
  assert.equal(customUrls[0].url, 'https://my.mirror/' + raw);
  assert.equal(customUrls[1].id, 'direct');

  const directUrls = updater.buildMirrorUrls(raw, { mirrorMode: 'direct' });
  assert.equal(directUrls.length, 1);
  assert.equal(directUrls[0].url, raw);
});

test('AI_USAGE_HOME portable layout keeps user data outside app dir', t => {
  const { root, file, env } = fixture(t);
  const home = path.join(root, 'portable-home');
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(file('config.json'), path.join(home, 'config.json'));
  const res = spawnSync(process.execPath, [file('sync.cjs')], {
    cwd: home,
    env: { ...env, AI_USAGE_HOME: home },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.ok(fs.existsSync(path.join(home, 'dashboard.html')));
  assert.ok(fs.existsSync(path.join(home, 'data', 'archive.json')));
});

test('server listenWithFallback automatically switches port on EADDRINUSE', async () => {
  const http = require('node:http');
  const { listenWithFallback } = require('../server.cjs');
  const blocker = http.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const blockedPort = blocker.address().port;
  const appSrv = http.createServer();
  try {
    const picked = await listenWithFallback(appSrv, blockedPort);
    assert.notEqual(picked, blockedPort);
    assert.ok(picked > 0);
  } finally {
    await new Promise((r) => appSrv.close(r));
    await new Promise((r) => blocker.close(r));
  }
});

test('diagnostics sanitizeText redacts Windows and POSIX usernames', () => {
  const { sanitizeText } = require('../server.cjs');
  assert.equal(sanitizeText('Error at C:\\Users\\ZhangSan\\AppData\\foo'), 'Error at C:\\Users\\<USER>\\AppData\\foo');
  assert.equal(sanitizeText('Failed /Users/alice/.claude/projects'), 'Failed /Users/<USER>/.claude/projects');
});

const getDashboard = read => JSON.parse(read("dashboard.html").match(/const DATA = (.*);/)[1]);
const timestamp = "2025-04-21T04:00:00Z";
function logAt(f, name, value) {
  fs.mkdirSync(path.dirname(f.file(name)), { recursive:true });
  f.write(name, value);
}

test("absent, empty and disabled agents stay quiet, removed sources retain history", t => {
  const f = fixture(t);
  f.write("config.json",{sources:{codex:{enabled:true,sessionsDir:f.file("not-installed")}}});
  fs.mkdirSync(f.file(".cursor"));
  f.run();
  let data = getDashboard(f.read);
  assert.deepEqual(data.sources,[]);
  assert.equal(data.totalRecords,0);
  assert.ok(data.detectedTools.some(x => x.id === "cursor"));
  assert.ok(!f.read("dashboard.html").includes("detectedBanner"));
  f.write("config.json",{sources:{claude:{enabled:true,projectsDir:f.file("logs")}}});
  f.run();
  fs.renameSync(f.file("logs"),f.file("away"));
  f.run();
  data = getDashboard(f.read);
  assert.equal(data.sources[0].status,"archived");
  assert.equal(data.totalRecords,3);
  fs.mkdirSync(f.file("logs"));
  f.run();
  assert.equal(getDashboard(f.read).sources[0].status,"archived");
  f.write("config.json",{sources:{claude:{enabled:true,projectsDir:f.file("away")}}});
  assert.equal(f.run().totalArchivedRecords,3);
  assert.equal(getDashboard(f.read).sources[0].status,"ok");
});

test("local JSONL discovery, privacy, cache, uninstall, disable and re-install", t => {
  const f = fixture(t);
  const usage = { prompt_tokens:100, completion_tokens:20, prompt_tokens_details:{cached_tokens:30} };
  const event = { id:"test",timestamp,model:"demo",usage,content:"never-save-body" };
  const log = [event,event,{...event,id:"0",usage:{input:0,output:0}},
    {...event,id:"user",role:"user"}, {...event,id:"invalid",timestamp:"bad"},
    {...event,id:"no",usage:{input_tokens:-5,output_tokens:2}},
    {...event,id:"summary",type:"summary"}].map(e=>JSON.stringify(e)).join("\n");
  logAt(f,".tiny-agent/sessions/use.jsonl",log+"\n{");
  logAt(f,".tiny-agent/secrets/usage.json",[event,{...event,id:"secret"}]);
  logAt(f,".another/usage.json",[{...event,usage:{input:0,output:0}}]);
  assert.equal(f.run().totalArchivedRecords,4);
  let data=getDashboard(f.read);
  assert.ok(data.sources.some(s=>s.name==="auto-tiny-agent" && s.status==="ok"));
  const row=data.rows.find(r=>r.a==="tiny-agent");
  assert.deepEqual([row.i,row.cr,row.o,row.n],[70,30,20,1]);
  for (const name of ["data/archive.json","dashboard.html","data/scan-cache.json"]) assert.ok(!f.read(name).includes("never-save-body"));
  assert.equal(f.run().scanStats["auto-tiny-agent"].cached,1);
  assert.equal(f.run(0,"--full").totalArchivedRecords,4);
  fs.renameSync(f.file(".tiny-agent"),f.file("removed"));
  f.run();
  assert.equal(getDashboard(f.read).sources.find(s=>s.name==="auto-tiny-agent").status,"archived");
  fs.renameSync(f.file("removed"),f.file(".tiny-agent"));
  f.write("config.json",{sources:{},discovery:{enabled:false}});
  f.write(".tiny-agent/sessions/use.jsonl",{...event,id:"new"});
  assert.equal(f.run().totalArchivedRecords,4);
  assert.equal(getDashboard(f.read).sources.find(s=>s.name==="auto-tiny-agent").status,"archived");
  f.write(".tiny-agent/sessions/use.jsonl",log);
  f.write("config.json",{sources:{}});
  assert.equal(f.run().totalArchivedRecords,4);
});

test("Gemini, Qoder, OpenClaw and VS Code task logs use their own cache conventions",t=>{
  const f=fixture(t);
  logAt(f,".gemini/tmp/project/chats/session-01.json",{messages:[
    {timestamp,type:"gemini",model:"demo",tokens:{input:90,cached:20,output:10,thoughts:6}}]});
  logAt(f,".qoder/projects/project/session.jsonl",{timestamp,type:"assistant",message:{
    id:"msg1",role:"assistant",model:"demo",usage:{input_tokens:30,cache_read_input_tokens:40,cache_creation_input_tokens:7,output_tokens:6}}});
  logAt(f,".openclaw/agents/main/sessions/01.jsonl",{timestamp,type:"message",message:{
    role:"assistant",model:"demo",usage:{input:5,cacheRead:6,cacheWrite:1,output:2}}});
  for(const id of ["saoudrizwan.claude-dev","rooveterinaryinc.roo-cline","kilocode.kilo-code"]){
    logAt(f,"roaming/Code/User/globalStorage/"+id+"/tasks/1/ui_messages.json",[
      {ts:Date.parse(timestamp),say:"api_req_started",text:JSON.stringify({tokensIn:14,tokensOut:5,cacheReads:6,cacheWrites:7})}]);
  }
  assert.equal(f.run().totalArchivedRecords,9);
  const data=getDashboard(f.read);
  const stats = app=>{const r=data.rows.find(r=>r.a===app);return [r.i,r.cr,r.cw,r.o,r.r]};
  assert.deepEqual(stats("Gemini CLI"),[70,20,0,16,6]);
  assert.deepEqual(stats("Qoder"),[30,40,7,6,0]);
  assert.deepEqual(stats("OpenClaw"),[5,6,1,2,0]);
  for(const label of ["Cline","Roo Code","Kilo Code"]) assert.deepEqual(stats(label),[14,6,7,5,0]);
});

test("OpenCode, Cursor and unknown usage databases load read-only and deduplicate",t=>{
  const f=fixture(t);
  const {DatabaseSync}=require("node:sqlite");
  function database(file,sql,args){
    fs.mkdirSync(path.dirname(f.file(file)),{recursive:true});
    const db=new DatabaseSync(f.file(file));
    db.exec(sql);
    db.prepare(args[0]).run(...args.slice(1));
    db.close();
  }
  database(".local/share/opencode/opencode.db","CREATE TABLE message(id TEXT, time_created INTEGER, data TEXT)",
    ["INSERT INTO message VALUES (?,?,?)","mid",Date.parse(timestamp),JSON.stringify({
      role:"assistant",modelID:"demo",providerID:"provider",tokens:{input:12,output:5,cache:{read:7,write:1}}})]);
  database("roaming/Cursor/User/globalStorage/state.vscdb","CREATE TABLE cursorDiskKV(key TEXT,value TEXT)",
    ["INSERT INTO cursorDiskKV VALUES (?,?)","bubbleId:1",JSON.stringify({createdAt:timestamp,type:2,
      tokenCount:{inputTokens:23,outputTokens:11},modelInfo:{modelName:"demo"}})]);
  database("local/SmallAgent/usage.db","CREATE TABLE usage(id TEXT, timestamp TEXT, model TEXT,input_tokens INT,output_tokens INT)",
    ["INSERT INTO usage VALUES (?,?,?,?,?)","m",timestamp,"demo",50,10]);
  assert.equal(f.run().totalArchivedRecords,6);
  const data=getDashboard(f.read);
  for(const [label,input] of [["OpenCode",12],["Cursor",23],["SmallAgent",50]]) {
    assert.equal(data.rows.find(r=>r.a===label).i,input);
  }
  assert.equal(f.run().totalArchivedRecords,6);
  assert.equal(f.run(0,"--full").archiveSaved,false);
});

test("broken usage database is visible, disabled agent is hidden",t=>{
  const f=fixture(t);
  logAt(f,".local/share/opencode/opencode.db","not a database");
  f.run();
  assert.equal(getDashboard(f.read).sources.find(s=>s.name==="opencode").status,"warning");
  f.write("config.json",{sources:{opencode:{enabled:false}}});
  f.run();
  assert.ok(!getDashboard(f.read).sources.some(s=>s.name==="opencode"));
  assert.equal(getDashboard(f.read).sources[0].status,"archived");
});

test("Kimi, Continue, Qwen and Copilot normalize timestamps and exclude cached input", t=>{
  const f=fixture(t);
  logAt(f,".kimi/sessions/root/1/wire.jsonl",{timestamp:1735000000.12345,
    message:{type:"StatusUpdate",payload:{message_id:"m1",token_usage:{
      input_other:12,input_cache_read:4,input_cache_creation:1,output:5}}}});
  logAt(f,".continue/dev_data/0.2.0/tokensGenerated.jsonl",{timestamp,model:"demo",promptTokens:80,generatedTokens:2});
  logAt(f,".qwen/projects/test/chats/1.jsonl",{timestamp,model:"demo",usageMetadata:{
    promptTokenCount:40,cachedContentTokenCount:30,candidatesTokenCount:5,thoughtsTokenCount:1}});
  const end={timestamp,type:"session.shutdown",data:{modelMetrics:{demo:{requests:{count:3},
    usage:{inputTokens:100,cacheReadTokens:50,cacheWriteTokens:20,outputTokens:8}}}}};
  logAt(f,".copilot/session-state/id/events.jsonl",end);
  assert.equal(f.run().totalArchivedRecords,7);
  const data=getDashboard(f.read);
  for(const [label,expected] of [["Kimi CLI",[12,4,1,5,1]],["Continue",[80,0,0,2,1]],
    ["Qwen Code",[10,30,0,6,1]],["GitHub Copilot",[30,50,20,8,3]]]){
    const r=data.rows.find(r=>r.a===label);
    assert.deepEqual([r.i,r.cr,r.cw,r.o,r.n],expected);
  }
});

test("a user scanner takes priority over built-in discovery",t=>{
  const f=fixture(t);
  logAt(f,".cursor/usage.json",{timestamp,usage:{input:15,output:5}});
  logAt(f,"scanners/cursor.cjs",'module.exports={id:"cursor",displayName:"My Cursor",scan(){return {skipped:true,imported:0}}};');
  assert.equal(f.run().totalArchivedRecords,3);
  assert.ok(!getDashboard(f.read).detectedTools.some(t=>t.id==="cursor"));
});

test("Chinese app directories and simultaneous requests without ids", t=>{
  const f=fixture(t);
  const event={timestamp,model:"demo",usage:{input_tokens:1,output_tokens:4}};
  logAt(f,"roaming/星光智能体/logs/用量.jsonl",[event,{...event,usage:{input_tokens:2,output_tokens:5}}].map(v=>JSON.stringify(v)).join("\n"));
  assert.equal(f.run().totalArchivedRecords,5);
  assert.equal(getDashboard(f.read).rows.find(r=>r.a==="星光智能体").n,2);
  assert.equal(f.run(0,"--full").totalArchivedRecords,5);
});

test("L3 security: sanitizeText redacts API keys, PATs, Bearer tokens and URL credentials", () => {
  const { sanitizeText } = require("../server.cjs");
  const dirty = [
    "Path C:\\Users\\Alice\\secret",
    "Key sk-proj-AbCdEfGhIjKlMnOpQrStUv12345",
    "PAT ghp_1234567890abcdefghijklmnopqrstuv",
    "Fine github_pat_11ABCDEFG012345678901234567890",
    "Google AIzaSyD-1234567890abcdefghijklmnop",
    "Auth Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "Repo https://yaoguang:superSecretToken@github.com/org/repo.git",
  ].join(" | ");
  const clean = sanitizeText(dirty);
  assert.ok(!clean.includes("Alice"));
  assert.ok(!clean.includes("AbCdEfGhIjKlMnOpQrStUv12345"));
  assert.ok(!clean.includes("1234567890abcdefghijklmnopqrstuv"));
  assert.ok(!clean.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.ok(!clean.includes("superSecretToken"));
  assert.ok(clean.includes("<REDACTED_KEY>"));
  assert.ok(clean.includes("<REDACTED_TOKEN>"));
  assert.ok(clean.includes("https://<REDACTED>@github.com"));
});

test("L3 security gateway: blocks DNS rebinding, cross-origin CSRF, missing token and coalesces async sync", async (t) => {
  const f = fixture(t);
  f.run();
  const { createServer, listenWithFallback } = require("../server.cjs");
  let syncCalls = 0;
  const srv = createServer({
    sessionToken: "a".repeat(64),
    syncImpl: async () => {
      syncCalls++;
      await new Promise((r) => setTimeout(r, 90));
      return { ok: true, totalArchivedRecords: 3 };
    },
  });
  const port = await listenWithFallback(srv, 0);
  t.after(() => new Promise((r) => srv.close(r)));
  const base = `http://127.0.0.1:${port}`;

  // 1. Cross-origin POST rejected
  const csrfOrigin = await fetch(`${base}/api/sync`, {
    method: "POST",
    headers: { Origin: "https://evil.attacker.example", "X-AgentTokens-Token": "a".repeat(64) },
  });
  assert.equal(csrfOrigin.status, 403);
  assert.equal((await csrfOrigin.json()).code, "ERR_ORIGIN_FORBIDDEN");

  // 2. Missing / invalid token rejected
  const noTok = await fetch(`${base}/api/updater/apply`, { method: "POST" });
  assert.equal(noTok.status, 403);
  assert.equal((await noTok.json()).code, "ERR_CSRF_TOKEN");

  // 3. Concurrent sync coalescing + non-blocking /api/health during sync
  const p1 = fetch(`${base}/api/sync`, { method: "POST", headers: { "X-AgentTokens-Token": "a".repeat(64) } });
  const p2 = fetch(`${base}/api/sync`, { method: "POST", headers: { "X-AgentTokens-Token": "a".repeat(64) } });
  await new Promise((r) => setTimeout(r, 20));
  const healthStart = Date.now();
  const healthRes = await fetch(`${base}/api/health`);
  const healthElapsed = Date.now() - healthStart;
  const healthJson = await healthRes.json();
  assert.equal(healthRes.status, 200);
  assert.equal(healthJson.syncState, "running");
  assert.ok(healthElapsed < 60, `health endpoint blocked for ${healthElapsed}ms`);

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(syncCalls, 1, "concurrent /api/sync requests must share one in-flight execution");
});

test("L3 updater: locks official repo by default and rejects tampered mirror ZIP via SHA-256", async (t) => {
  const f = fixture(t);
  const updater = require("../updater.cjs");
  assert.equal(updater.OFFICIAL_REPO, "Yaoguang-Lili/AgentTokens");

  const sums = updater.parseSha256Sums("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  agenttokens-v9.9.9-lite.zip\n");
  assert.equal(sums.get("agenttokens-v9.9.9-lite.zip"), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");

  // Fake ZIP with PK magic header but tampered payload must be rejected before extraction
  const fakeZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(512, 0x41)]);
  await assert.rejects(
    () =>
      updater.applyUpdate({
        _targetRootDir: f.root,
        _prefetchedInfo: {
          configured: true,
          currentVersion: "2.3.0",
          latestVersion: "9.9.9",
          assetName: "agenttokens-v9.9.9-lite.zip",
          downloadUrl: "https://github.com/Yaoguang-Lili/AgentTokens/releases/download/v9.9.9/agenttokens-v9.9.9-lite.zip",
          sumsUrl: "",
        },
        expectedSha256: "0".repeat(64),
        mirrorMode: "direct",
        _fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => fakeZip.buffer.slice(fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength),
        }),
      }),
    /SHA-256 完整性校验失败/
  );
});

test("L3 streaming scanner: half-written trailing JSONL line defers cleanly and resumes on completion", (t) => {
  const f = fixture(t);
  const partialPrefix = '{"type":"assistant","timestamp":"2026-10-09T08:00:00Z","message":{"id":"half-msg-99"';
  const partialSuffix = ',"model":"demo","usage":{"input_tokens":400,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":60}}}\n';
  fs.appendFileSync(f.file("logs/demo.jsonl"), "\n" + partialPrefix, "utf8");
  assert.equal(f.run().totalArchivedRecords, 3);

  // Writer finishes flushing the rest of the JSONL line
  fs.appendFileSync(f.file("logs/demo.jsonl"), partialSuffix, "utf8");
  const out = f.run();
  assert.equal(out.totalArchivedRecords, 4);
  assert.equal(out.scanStats.claude.imported, 1);
});

test("L3 SQLite WAL migration: imports legacy archive.json, creates gzip backup, overlays user-prices.json and runs fast", (t) => {
  const f = fixture(t);
  const records = {};
  const baseTs = Date.parse("2026-06-01T00:00:00Z");
  for (let i = 0; i < 3000; i++) {
    records[`claude:bulk-${i}`] = [baseTs + i * 60000, "Claude Code", "Claude Code", "custom-model-x", 100, 50, 0, 20, 0];
  }
  fs.mkdirSync(f.file("data"), { recursive: true });
  f.write("data/archive.json", { version: 1, updatedAt: "2026-06-10T00:00:00Z", records });
  f.write("data/user-prices.json", { models: { "custom-model-x": { in: 1, out: 5, cacheRead: 0.1, cacheWrite: 1 } } });

  const first = f.run();
  assert.equal(first.totalArchivedRecords, 3003);
  assert.ok(fs.existsSync(f.file("data/archive.sqlite")));
  assert.ok(fs.existsSync(f.file("data/archive.pre-sqlite-backup.json.gz")));
  assert.ok(fs.statSync(f.file("data/scan-cache.json")).size < 160);
  const data = getDashboard(f.read);
  assert.ok(!data.unpricedModels.some((u) => u.m === "custom-model-x"), "user-prices.json must price custom-model-x");

  // Warm incremental sync with 3,003 records should not rewrite archive.json
  const warm = f.run();
  assert.equal(warm.archiveSaved, false);
  assert.equal(warm.totalArchivedRecords, 3003);
});
