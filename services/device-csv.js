// CSV device configuration only: never import status, counters, alerts or credentials.
const net = require('node:net');
const HEADERS = ['name', 'ip', 'mac', 'check_type', 'check_port', 'monitored'];
const MAX_BYTES = 100 * 1024;
const MAX_ROWS = 500;
const macKey = value => String(value || '').trim().toLowerCase().replace(/-/g, ':');
const validMac = value => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(value);
function ipKey(value) {
  const ip = String(value || '').trim().toLowerCase();
  if (net.isIP(ip) === 6) {
    try { return new URL('http://[' + ip + ']').hostname.slice(1, -1); }
    catch { return ip; } // Scoped IPv6 addresses retain their scope.
  }
  return ip;
}

function parseCsv(input) {
  if (typeof input !== 'string' || !input.trim()) throw Error('Choose a CSV file or paste CSV content.');
  if (Buffer.byteLength(input) > MAX_BYTES) throw Error('CSV exceeds 100 KB.');
  input = input.replace(/^\uFEFF/, '');
  if (input.includes('\0') || input.includes('\uFFFD')) throw Error('Save the CSV as UTF-8 text.');
  const records = [];
  let row = [], field = '', quoted = false, closed = false, line = 1, start = 1;
  const finishField = () => { row.push(field); field = ''; closed = false; };
  const finishRow = () => {
    finishField();
    if (row.some(v => v.trim())) records.push({ line: start, values: row });
    if (records.length > MAX_ROWS + 1) throw Error('Maximum 500 device rows per import.');
    row = [];
  };
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else { field += c; if (c === '\n' || (c === '\r' && input[i+1] !== '\n')) line++; }
    } else if (c === ',') finishField();
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && input[i+1] === '\n') i++;
      finishRow(); start = ++line;
    } else {
      if (closed) throw Error('Unexpected character after quoted field on line ' + line + '.');
      if (c === '"') {
        if (field) throw Error('Unexpected quote on line ' + line + '.');
        quoted = true;
      } else field += c;
    }
  }
  if (quoted) throw Error('Unclosed quote starting on line ' + start + '.');
  if (row.length || field || closed) finishRow();
  if (!records.length) throw Error('CSV has no header.');
  const headers = records.shift().values.map(v => v.trim().toLowerCase());
  if (new Set(headers).size !== headers.length || headers.some(h => !HEADERS.includes(h)) ||
      !headers.includes('check_type') || (!headers.includes('ip') && !headers.includes('mac'))) {
    throw Error('Use the template headers. check_type and at least ip or mac are required.');
  }
  if (!records.length) throw Error('CSV has no device rows.');
  return records.map(({line, values}) => ({
    line,
    data: Object.fromEntries(headers.map((h,i) => [h, values[i] || ''])),
    error: values.length !== headers.length ? 'Wrong number of columns.' : ''
  }));
}

// Prefix formula-like names for spreadsheet safety; double a leading apostrophe
// so exported names round-trip. This escaping applies only to the name column.
const formula = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/;
const safeName = name => name.startsWith("'") || formula.test(name) ? "'" + name : name;
const readName = name => name.startsWith("'") && (name[1] === "'" || formula.test(name.slice(1))) ? name.slice(1) : name;

function validate(record) {
  if (record.error) throw Error(record.error);
  const d = record.data;
  const ip = ipKey(d.ip), mac = macKey(d.mac), type = String(d.check_type || '').trim().toLowerCase();
  const name = readName(String(d.name || '')).trim() || mac || ip;
  if (name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) throw Error('Name must be at most 200 characters and contain no control characters.');
  if (!['arp','ping','tcp'].includes(type)) throw Error('Method must be arp, ping or tcp.');
  if (ip && !net.isIP(ip)) throw Error('Invalid IP address.');
  if (mac && !validMac(mac)) throw Error('Invalid MAC address.');
  if (type === 'arp' && !mac) throw Error('ARP requires a MAC address.');
  if (type !== 'arp' && !ip) throw Error('Ping/TCP requires an IP address.');
  const portText = String(d.check_port || '').trim();
  const port = Number(portText);
  if (type === 'tcp' && (!/^\d+$/.test(portText) || port < 1 || port > 65535)) throw Error('TCP requires a port from 1 to 65535.');
  if (type !== 'tcp' && portText) throw Error('Port is only applicable to TCP.');
  const enabled = String(d.monitored === undefined ? '' : d.monitored).trim().toLowerCase();
  if (!['','1','0','yes','no','true','false'].includes(enabled)) throw Error('monitored must be yes/no, true/false or 1/0.');
  return { name, ip: ip || 'mac:' + mac, mac: mac || null, check_type: type,
    check_port: type === 'tcp' ? port : null, monitored: ['0','no','false'].includes(enabled) ? 0 : 1 };
}

function collides(a, b) {
  return ipKey(a.ip) === ipKey(b.ip) || (a.mac && macKey(a.mac) === macKey(b.mac) &&
    (a.check_type === 'arp' || b.check_type === 'arp'));
}

function plan(records, existing, update = false) {
  const seen = [], matchedIds = new Set();
  return records.map(record => {
    let device;
    try { device = validate(record); }
    catch (e) { return { line: record.line, status: 'invalid', reason: e.message, device: record.data }; }
    const result = { line: record.line, device };
    if (seen.some(d => collides(device, d))) return { ...result, status: 'skipped', reason: 'Duplicate identity in CSV.' };
    seen.push(device);
    const matches = existing.filter(d => collides(device, d));
    if (!matches.length) return { ...result, status: 'add', reason: 'New device.' };
    if (matches.length !== 1) return { ...result, status: 'skipped', reason: 'Matches multiple existing devices; resolve manually.' };
    const match = matches[0];
    if (matchedIds.has(match.id)) return { ...result, status: 'skipped', reason: 'Another CSV row already matches this device.' };
    matchedIds.add(match.id);
    if (!update) return { ...result, status: 'skipped', reason: 'Already exists; left unchanged.' };
    // Never change the stored identity or merge rows. MAC-only ARP may update
    // an existing device with a real IP, but a conflicting supplied IP may not.
    const sameIp = ipKey(match.ip) === device.ip;
    const sameMac = device.mac && macKey(match.mac) === device.mac;
    if ((!sameIp && !(device.check_type === 'arp' && device.ip.startsWith('mac:') && sameMac)) ||
        (device.mac && !sameMac)) {
      return { ...result, status: 'skipped', reason: 'Conflicting IP or MAC; resolve manually.' };
    }
    return { ...result, status: 'update', reason: 'Update name and monitoring settings; retain identity and history.', id: match.id, previous: match };
  });
}

function summarize(rows) {
  return { add: rows.filter(r => r.status === 'add').length, update: rows.filter(r => r.status === 'update').length,
    skipped: rows.filter(r => r.status === 'skipped').length, invalid: rows.filter(r => r.status === 'invalid').length };
}
const list = db => db.prepare('SELECT id, name, ip, mac, check_type, check_port, monitored FROM devices ORDER BY id').all();

function commit(db, records, update, expected) {
  return db.transaction(() => {
    const rows = plan(records, list(db), update);
    // Revalidate inside a write transaction. A changed preview requires explicit reconfirmation.
    if (JSON.stringify(rows) !== JSON.stringify(expected)) return { changed: true, rows };
    const insert = db.prepare('INSERT INTO devices (name, ip, mac, check_type, check_port, monitored) VALUES (@name,@ip,@mac,@check_type,@check_port,@monitored)');
    const modify = db.prepare('UPDATE devices SET name=?, check_type=?, check_port=?, monitored=?, updated_at=CURRENT_TIMESTAMP WHERE id=?');
    for (const r of rows) {
      const d = r.device;
      if (r.status === 'add') insert.run(d);
      if (r.status === 'update') modify.run(d.name,d.check_type,d.check_port,d.monitored,r.id);
    }
    return { changed: false, rows };
  }).immediate();
}

const quote = value => '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
function exportCsv(devices) {
  const rows = devices.map(d => [safeName(String(d.name || '')), d.ip.startsWith('mac:') ? '' : d.ip,
    d.mac || '', d.check_type, d.check_type === 'tcp' ? d.check_port : '', d.monitored ? '1' : '0']);
  // All text columns are quoted; names are formula-escaped. Other fields are
  // normally validated identifiers, but legacy rows may contain arbitrary text.
  return '\uFEFF' + HEADERS.join(',') + '\r\n' + rows.map(r => r.map((v,i) =>
    quote(i === 0 ? v : formula.test(String(v || '')) ? "'" + v : v)).join(',')).join('\r\n') + (rows.length ? '\r\n' : '');
}
const template = HEADERS.join(',') + '\r\n';
module.exports = { parseCsv, validate, plan, summarize, list, commit, exportCsv, template, MAX_BYTES };
