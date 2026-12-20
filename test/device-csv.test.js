const { test } = require('node:test');
const assert = require('node:assert/strict');
const csv = require('../services/device-csv');
const header = csv.template;
const parse = rows => csv.parseCsv(header + rows);
test('CSV parser supports UTF-8 BOM, CRLF, quotes, commas and blank lines', () => {
  const rows = csv.parseCsv('\uFEFF' + header + '"Printer, ""North""",,AA-BB-CC-DD-EE-FF,arp,,yes\r\n\r\nPC,192.168.1.5,,ping,,0');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].line, 4);
  assert.deepEqual(csv.validate(rows[0]), {name:'Printer, "North"',ip:'mac:aa:bb:cc:dd:ee:ff',mac:'aa:bb:cc:dd:ee:ff',check_type:'arp',check_port:null,monitored:1});
  assert.equal(csv.validate(rows[1]).monitored, 0);
  assert.throws(() => parse('"bad,ip,mac,arp,,1'), /Unclosed quote/);
  assert.throws(() => csv.parseCsv('name,ip,ip,check_type\na,,,ping'), /headers/);
  assert.throws(() => parse('a,192.168.1.1,,ping,,1\n'.repeat(501)), /Maximum/);
  assert.throws(() => parse('x'.repeat(csv.MAX_BYTES + 1)), /100 KB/);
});
test('validation handles all modes and rejects incorrect addresses, ports and flags', () => {
  const rows = parse('PC,192.168.1.2,,ping,,1\nWeb,2001:0db8::1,,tcp,443,yes\nBad,999.1.1.1,,ping,,1\nBad,,,arp,,1\nBad,192.168.1.5,,tcp,65536,1\nBad,192.168.1.6,,ping,,maybe\nBad,192.168.1.7,,ping,123,1\nShort,192.168.1.8');
  const p = csv.plan(rows, []);
  assert.deepEqual(p.map(r => r.status), ['add','add','invalid','invalid','invalid','invalid','invalid','invalid']);
  assert.equal(p[1].device.ip, '2001:db8::1');
});
test('duplicate handling is conservative, including MAC-only, IPv6 and cross-mode conflicts', () => {
  const existing = [{id:1,ip:'192.168.1.2',mac:'aa:bb:cc:dd:ee:ff',check_type:'ping',monitored:0},
    {id:2,ip:'2001:0db8::1',mac:null,check_type:'tcp',monitored:1}];
  const rows = parse('Printer,,AA-BB-CC-DD-EE-FF,arp,,1\nDuplicate,192.168.1.2,,ping,,1\nWeb,2001:db8::1,,tcp,443,1\nNew,192.168.1.9,,ping,,1\nDuplicate,192.168.1.9,,tcp,80,1');
  assert.deepEqual(csv.plan(rows, existing).map(r => r.status), ['skipped','skipped','skipped','add','skipped']);
  assert.deepEqual(csv.plan(rows, existing, true).map(r => r.status), ['update','skipped','update','add','skipped']);
  assert.equal(csv.plan(parse('Conflict,192.168.1.3,aa:bb:cc:dd:ee:ff,arp,,1'),existing,true)[0].status,'skipped');
  assert.equal(csv.plan(parse('Conflict,192.168.1.2,aa:bb:cc:dd:ee:01,arp,,1'),existing,true)[0].status,'skipped');
});
test('export round-trips MAC-only and spreadsheet formula names, monitoring mode and flags', () => {
  const device = { name:'=SUM(1,2)', ip:'mac:aa:bb:cc:dd:ee:ff', mac:'aa:bb:cc:dd:ee:ff', check_type:'arp', check_port:null, monitored:0 };
  const exported = csv.exportCsv([device]);
  assert.match(exported, /"'=SUM/);
  assert.deepEqual(csv.validate(csv.parseCsv(exported)[0]),device);
  const apostrophe = {...device,name:"'=literal"};
  assert.deepEqual(csv.validate(csv.parseCsv(csv.exportCsv([apostrophe]))[0]),apostrophe);
});
