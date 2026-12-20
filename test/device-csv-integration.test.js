const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const layouts = require('express-ejs-layouts');
const csv = require('../services/device-csv');

// Test against real SQLite. Use better-sqlite3 on the Pi; newer development
// environments without its native binding can use node:sqlite as a fallback.
function openDb() {
  try { return new (require('better-sqlite3'))(':memory:'); }
  catch (e) {
    let SQLite;
    try { SQLite = require('node:sqlite').DatabaseSync; }
    catch { throw e; }
    const db = new SQLite(':memory:');
    db.transaction = fn => ({ immediate: () => {
      db.exec('BEGIN IMMEDIATE');
      try { const r = fn(); db.exec('COMMIT'); return r; }
      catch (err) { db.exec('ROLLBACK'); throw err; }
    } });
    return db;
  }
}
const dbSource = fs.readFileSync(path.join(__dirname,'../services/db.js'),'utf8');
const schema = dbSource.match(/db\.exec\(`([\s\S]*?)`\);/)[1];
const createDb = () => { const db = openDb(); db.exec(schema); return db; };
const parse = rows => csv.parseCsv(csv.template + rows);
test('transaction preserves history, revalidates stale previews and rolls back failures', () => {
  const db = createDb();
  db.prepare("INSERT INTO devices (name,ip,mac,check_type,monitored,status,fail_count) VALUES ('Old','192.168.1.2','aa:bb:cc:dd:ee:ff','arp',1,'offline',3)").run();
  db.prepare("INSERT INTO alerts (device_id,type,message) VALUES (1,'offline','prior alert')").run();
  const records = parse('New name,,aa:bb:cc:dd:ee:ff,arp,,1\nServer,192.168.1.3,,tcp,443,1\nBad,,,ping,,1');
  const preview = csv.plan(records,csv.list(db),true);
  assert.equal(csv.list(db).length, 1);
  db.prepare("UPDATE devices SET name='Concurrent edit' WHERE id=1").run();
  assert.equal(csv.commit(db,records,true,preview).changed,true);
  assert.equal(csv.list(db).length,1);
  const updated = csv.plan(records,csv.list(db),true);
  assert.equal(csv.commit(db,records,true,updated).changed,false);
  const device = db.prepare('SELECT * FROM devices WHERE id=1').get();
  assert.equal(device.name,'New name');
  assert.equal(device.ip,'192.168.1.2');
  assert.equal(device.status,'offline');
  assert.equal(device.fail_count,3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n,1);
  assert.equal(db.prepare('SELECT status FROM devices WHERE id=2').get().status,'unknown');
  const failing = parse('A,192.168.1.4,,ping,,1\nB,192.168.1.5,,ping,,1');
  db.exec("CREATE TRIGGER reject_b BEFORE INSERT ON devices WHEN NEW.name='B' BEGIN SELECT RAISE(ABORT,'test failure'); END");
  assert.throws(() => csv.commit(db,failing,false,csv.plan(failing,csv.list(db))));
  assert.equal(csv.list(db).length,2);
  db.close();
});
test('administrator route protects preview, commit and downloads; confirmation is one-use', async () => {
  const db = createDb();
  // Isolate administrator credential storage and use the real session middleware.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'orb-csv-test-'));
  fs.mkdirSync(path.join(dir,'services'));
  for (const name of ['wp-login.js','admin-session.js']) {
    fs.copyFileSync(path.join(__dirname,'../services',name),path.join(dir,'services',name));
  }
  const login = require(path.join(dir,'services/wp-login'));
  const admin = require(path.join(dir,'services/admin-session'));
  const dbPath = require.resolve('../services/db');
  const adminPath = require.resolve('../services/admin-session');
  require.cache[dbPath] = { exports: { db, getSettings: () => ({site_name:'Test'}) } };
  require.cache[adminPath] = { exports: admin };
  const route = require('../routes/device-csv');
  const app = express();
  app.set('view engine','ejs');
  app.set('views',path.join(__dirname,'../views'));
  app.set('layout','layout');
  app.use(layouts);
  app.use('/settings/device-csv', route);
  app.post('/settings/test-login',(req,res)=>{admin.create(req,res);res.sendStatus(204);});
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = origin + '/settings/device-csv';
  const rows = csv.template + 'PC,192.168.1.2,,ping,,1';
  const call = (url, options={}) => fetch(url,{redirect:'manual',...options});
  let cookie;
  const post = (route, fields, sameOrigin=true) => call(base+route,{
    method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Cookie:cookie || '',...(sameOrigin?{Origin:origin}:{})},
    body:new URLSearchParams(fields)
  });
  try {
    for (const suffix of ['', '/template','/export']) assert.equal((await call(base+suffix)).status,303);
    assert.equal((await post('/preview',{csv:rows})).status,303);
    assert.equal((await post('/commit',{token:'fake'})).status,303);
    cookie = (await call(origin+'/settings/test-login',{method:'POST'})).headers.get('set-cookie').split(';')[0];
    const defaultPage = await call(base,{headers:{Cookie:cookie}});
    assert.equal(defaultPage.status,200);
    assert.match(await defaultPage.text(),/Default administrator password in use/);
    assert.equal((await call(base+'/export',{headers:{Cookie:cookie}})).status,200);
    assert.equal((await post('/preview',{csv:rows},false)).status,403);
    const template = await call(base+'/template',{headers:{Cookie:cookie}});
    assert.equal(template.status,200);
    assert.match(template.headers.get('content-disposition'),/orb-device-template.csv/);
    const preview = await post('/preview',{csv:rows});
    assert.equal(preview.status,200);
    const html = await preview.text();
    const token = html.match(/name="token" value="([a-f0-9]+)"/)[1];
    assert.equal(csv.list(db).length,0);
    assert.equal((await post('/commit',{token},false)).status,403);
    assert.equal((await post('/commit',{token})).status,200);
    assert.equal(csv.list(db).length,1);
    assert.equal((await post('/commit',{token})).status,409);
    const exported = await call(base+'/export',{headers:{Cookie:cookie}});
    assert.equal(exported.status,200);
    assert.equal(csv.validate(csv.parseCsv(await exported.text())[0]).ip,'192.168.1.2');
    login.change('admin','test-unique-password');
    assert.equal((await call(base,{headers:{Cookie:cookie}})).status,303);
    cookie = (await call(origin+'/settings/test-login',{method:'POST'})).headers.get('set-cookie').split(';')[0];
    const changedPage = await call(base,{headers:{Cookie:cookie}});
    assert.equal(changedPage.status,200);
    assert.doesNotMatch(await changedPage.text(),/Default administrator password in use/);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    db.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
