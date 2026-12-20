const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('whole dashboard requires login, safe return, CSRF, logout, expiry and rate limit', async () => {
  // A disposable copy exercises the production app and routes without touching
  // an installed monitor's database, credentials or background reporting.
  const root = path.join(__dirname,'..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'orb-dashboard-auth-'));
  for (const name of ['app.js','services','routes','views','public']) {
    fs.cpSync(path.join(root,name),path.join(dir,name),{recursive:true});
  }
  fs.symlinkSync(path.join(root,'node_modules'),path.join(dir,'node_modules'),'dir');
  const app = require(path.join(dir,'app.js'));
  const db = require(path.join(dir,'services/db'));
  db.setSetting('site_name','PRIVATE-SITE-NAME');
  const admin = require(path.join(dir,'services/admin-session'));
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const call=(url,options={})=>fetch(base+url,{redirect:'manual',...options});
  let cookie;
  const post=(url,body={},headers={})=>call(url,{method:'POST',headers:{
    'Content-Type':'application/x-www-form-urlencoded',Origin:base,...(cookie?{Cookie:cookie}:{}),...headers
  },body:new URLSearchParams(body)});
  try {
    for (const url of ['/','/devices','/alerts','/settings','/settings/advanced','/settings/security','/settings/wordpress','/settings/device-csv','/settings/device-csv/export','/device-csv.js']) {
      const r=await call(url);
      assert.equal(r.status,303,url);
      assert.match(r.headers.get('location'),/^\/settings\/login/);
      assert.equal(r.headers.get('cache-control'),'no-store');
    }
    for (const url of ['/devices/add','/devices/discover','/devices/1/delete','/alerts/clear','/settings','/settings/device-csv/commit']) {
      assert.equal((await post(url)).status,303,url);
    }
    const health=await call('/health');
    assert.equal(health.status,200);
    assert.equal((await health.json()).ok,true);
    assert.equal((await call('/style.css')).status,200);
    const page=await call('/settings/login?next=%2Fdevices');
    assert.equal(page.status,200);
    const html=await page.text();
    assert.match(html,/Sign in to Orb Monitor/);
    assert.doesNotMatch(html,/PRIVATE-SITE-NAME|href="\/devices"/);
    assert.equal((await post('/settings/login',{username:'pimon',password:'pimon'},{Origin:'http://other.example'})).status,403);
    assert.equal((await post('/settings/login',{username:'pimon',password:'incorrect'})).status,401);
    const result=await post('/settings/login',{username:'pimon',password:'pimon',next:'/devices'});
    assert.equal(result.status,303);
    assert.equal(result.headers.get('location'),'/devices');
    assert.match(result.headers.get('set-cookie'),/Path=\/; HttpOnly; SameSite=Strict/);
    cookie=result.headers.get('set-cookie').split(';')[0];
    for (const url of ['/','/devices','/alerts','/settings','/settings/advanced','/settings/wordpress','/settings/device-csv','/settings/device-csv/export','/device-csv.js']) {
      assert.equal((await call(url,{headers:{Cookie:cookie}})).status,200,url);
    }
    const dashboard=await call('/',{headers:{Cookie:cookie}});
    assert.match(await dashboard.text(),/Log out/);
    assert.equal((await post('/alerts/clear',{}, {Origin:'http://other.example'})).status,403);
    assert.equal((await post('/alerts/clear')).status,302);
    assert.equal(admin.safeNext('//example.com'),'/');
    assert.equal(admin.safeNext('/\\example.com'),'/');
    assert.equal(admin.safeNext('https://example.com'),'/');
    assert.equal(admin.safeNext('/settings/device-csv'),'/settings/device-csv');
    const logout=await post('/settings/logout');
    assert.equal(logout.status,303);
    assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
    assert.equal((await call('/',{headers:{Cookie:cookie}})).status,303);
    cookie=undefined;
    const secure=await post('/settings/login',{username:'pimon',password:'pimon',next:'//evil.example'},
      {Origin:base.replace('http:','https:'),'X-Forwarded-Proto':'https'});
    assert.equal(secure.status,303);
    assert.equal(secure.headers.get('location'),'/');
    assert.match(secure.headers.get('set-cookie'),/; Secure/);
    cookie=secure.headers.get('set-cookie').split(';')[0];
    const now=Date.now;
    try {
      const ts=now();
      Date.now=()=>ts+16*60*1000;
      assert.equal((await call('/',{headers:{Cookie:cookie}})).status,303);
    } finally { Date.now=now; }
    cookie=undefined;
    for(let i=0;i<10;i++) assert.equal((await post('/settings/login',{username:'pimon',password:'wrong'})).status,401);
    const limited=await post('/settings/login',{username:'pimon',password:'pimon'});
    assert.equal(limited.status,429);
    assert.ok(Number(limited.headers.get('retry-after'))>0);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    db.db.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
