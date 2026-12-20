const crypto = require('crypto');
const net = require('net');
const login = require('./wp-login');
const sessions = new Map();
const attempts = new Map();
const IDLE_MS = 15 * 60 * 1000;
const MAX_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX = 10;
const cookieName = 'orb_dashboard_session';
const loopback = req => ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function secureRequest(req) {
  return !!req.socket.encrypted || (loopback(req) && req.headers['x-forwarded-proto'] === 'https');
}
function parseCookie(req) {
  const raw = (req.headers.cookie || '').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='));
  return raw ? raw.slice(cookieName.length+1) : '';
}
function cookie(req, token, maxAge) {
  return cookieName+'='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(secureRequest(req)?'; Secure':'');
}
function get(req) {
  const token = parseCookie(req);
  const s = sessions.get(token);
  if (!s) return null;
  const now = Date.now();
  if (now-s.last>IDLE_MS || now-s.created>MAX_MS || s.passwordHash!==login.ensure().passwordHash) {sessions.delete(token);return null;}
  s.last=now;
  return s;
}
function create(req,res) {
  sessions.delete(parseCookie(req));
  const token=crypto.randomBytes(32).toString('hex');
  const now=Date.now();
  for (const [k,s] of sessions) if (now-s.last>IDLE_MS || now-s.created>MAX_MS) sessions.delete(k);
  if (sessions.size>=1000) sessions.delete(sessions.keys().next().value);
  sessions.set(token,{created:now,last:now,passwordHash:login.ensure().passwordHash});
  res.setHeader('Set-Cookie',cookie(req,token,Math.floor(MAX_MS/1000)));
}
function clear(req,res) {
  sessions.delete(parseCookie(req));
  res.setHeader('Set-Cookie',cookie(req,'',0));
}
function sameOrigin(req) {
  const origin=req.get('origin');
  if(!origin) return false;
  try {
    const url=new URL(origin);
    return url.host===req.get('host') && url.protocol===(secureRequest(req)?'https:':'http:');
  } catch {return false;}
}
// Only known, local GET pages can be used as the return destination.
function safeNext(value) {
  const next=typeof value==='string' ? value : '';
  return /^\/(?:devices|alerts|settings(?:\/(?:advanced|wordpress|security|device-csv))?)?(?:\?[^#\\\r\n]*)?$/.test(next) ? next : '/';
}
function requireAdmin(req,res,next) {
  res.set('Cache-Control','no-store');
  const s=get(req);
  if(!s) return res.redirect(303,'/settings/login?next='+encodeURIComponent(safeNext(['GET','HEAD'].includes(req.method)?req.originalUrl:'/')));
  if(!['GET','HEAD','OPTIONS'].includes(req.method) && !sameOrigin(req)) return res.status(403).send('Invalid request origin.');
  req.wpLogin=login.ensure();
  next();
}
// Everything is private by default. Only the login and its stylesheet, plus
// the minimal health probe used by the installer, are publicly available.
function dashboardGate(req,res,next) {
  const read = ['GET','HEAD'].includes(req.method);
  if ((req.path==='/settings/login' && (read || req.method==='POST')) ||
      (read && ['/style.css','/health'].includes(req.path))) return next();
  return requireAdmin(req,res,next);
}
function source(req) {
  // Caddy runs on loopback and sets X-Forwarded-For to the connected client.
  // Never trust forwarding headers from direct remote connections.
  if (loopback(req)) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (net.isIP(forwarded)) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}
function loginRetryAfter(req) {
  const entry = attempts.get(source(req));
  if (!entry || entry.until<=Date.now() || entry.count<LOGIN_MAX) return 0;
  return Math.max(1,Math.ceil((entry.until-Date.now())/1000));
}
function failedLogin(req) {
  const now=Date.now(), key=source(req);
  for (const [k,v] of attempts) if (v.until<=now) attempts.delete(k);
  let entry=attempts.get(key);
  if (!entry) {
    if (attempts.size>=1000) attempts.delete(attempts.keys().next().value);
    entry={count:0,until:now+LOGIN_WINDOW_MS};
    attempts.set(key,entry);
  }
  entry.count++;
}
function resetLoginAttempts(req) { attempts.delete(source(req)); }
module.exports={get,create,clear,requireAdmin,dashboardGate,sameOrigin,safeNext,loginRetryAfter,failedLogin,resetLoginAttempts};
