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
  const run = (expected=0,...args) => {
    const result=spawnSync(process.execPath,[file('sync.cjs'),...args],{cwd:root,encoding:'utf8'});
    assert.equal(result.status,expected,result.stderr || result.stdout);
    if (!expected) return JSON.parse(result.stdout);
  };
  return {root,file,write,read,run};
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
  const { root, file } = fixture(t);
  const home = path.join(root, 'portable-home');
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(file('config.json'), path.join(home, 'config.json'));
  const res = spawnSync(process.execPath, [file('sync.cjs')], {
    cwd: home,
    env: { ...process.env, AI_USAGE_HOME: home },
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
