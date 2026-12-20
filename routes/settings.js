const express = require('express');
const router = express.Router();
const { getSettings, setSetting } = require('../services/db');
const { sendTestEmail, parseRecipients } = require('../services/mailer');
const login = require('../services/wp-login');
const admin = require('../services/admin-session');
const requireWpPassword = admin.requireAdmin;
const wordpress = require('../services/wordpress-reporting');
const { execFile } = require('child_process');

router.get('/', (req, res) => {
  res.render('settings', { title: 'Settings', settings: getSettings(), message: req.query.message || '' });
});

router.post('/', (req, res) => {
  const allowed = [
    'check_interval_seconds',
    'fail_threshold',
    'recovery_threshold',
  ];

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(req.body, key)) {
      const value = Number(req.body[key]);
      if (!Number.isInteger(value) || value < 1 || value > 3600) {
        return res.redirect('/settings?message=' + encodeURIComponent('Monitoring values must be whole numbers between 1 and 3600.'));
      }
    }
  }
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(req.body, key)) setSetting(key, String(req.body[key]));
  }

  res.redirect('/settings?message=' + encodeURIComponent('Settings saved. Restart the service if you changed the check interval.'));
});

router.post('/advanced/test-email', requireWpPassword, async (req, res) => {
  try {
    await sendTestEmail();
    res.redirect('/settings/advanced?message=' + encodeURIComponent('Test email sent.') + '#email');
  } catch (err) {
    res.redirect('/settings/advanced?message=' + encodeURIComponent('Email failed: ' + err.message) + '#email');
  }
});

function renderLogin(res, status, message, next) {
  res.set('Cache-Control','no-store');
  return res.status(status).render('admin-login', { layout:'login-layout',
    title:'Dashboard Login', message, next:admin.safeNext(next) });
}
router.get('/login',(req,res)=>{
  res.set('Cache-Control','no-store');
  if(admin.get(req)) return res.redirect(admin.safeNext(req.query.next));
  return renderLogin(res,200,'',req.query.next);
});
router.post('/login',(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!admin.sameOrigin(req)) return res.status(403).send('Invalid request origin.');
  const body=req.body || {};
  const retry=admin.loginRetryAfter(req);
  if(retry) {
    res.set('Retry-After',String(retry));
    return renderLogin(res,429,'Too many unsuccessful attempts. Try again in a few minutes.',body.next);
  }
  if(!login.verify(String(body.username||''),String(body.password||''))) {
    admin.failedLogin(req);
    return renderLogin(res,401,'Incorrect username or password.',body.next);
  }
  admin.resetLoginAttempts(req);
  admin.create(req,res);
  res.redirect(303,admin.safeNext(body.next));
});
router.post('/logout',requireWpPassword,(req,res)=>{
  admin.clear(req,res);
  res.redirect(303,'/settings/login');
});
router.get('/advanced', requireWpPassword, (req, res) => {
  res.render('advanced-settings', { title: 'Advanced Settings', settings: getSettings(), message: req.query.message || '', mustChange: req.wpLogin.mustChange, hostname: require('os').hostname() });
});
router.post('/advanced', requireWpPassword, (req, res) => {
  const allowed = ['site_name','subnet','smtp_host','smtp_port','smtp_secure','smtp_user','smtp_pass','alert_from','alert_to'];
  try {
    const values = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) values[key] = String(req.body[key]);
    }
    if (Object.prototype.hasOwnProperty.call(values, 'alert_to')) {
      const recipients = parseRecipients(values.alert_to);
      if (recipients.length > 50) throw Error('Maximum 50 alert recipients.');
      values.alert_to = recipients.join(', ');
    }
    if (Object.prototype.hasOwnProperty.call(values, 'smtp_port')) {
      const port = Number(values.smtp_port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid SMTP port.');
    }
    // An empty password retains the existing SMTP password.
    if (!values.smtp_pass) delete values.smtp_pass;
    for (const [key, value] of Object.entries(values)) setSetting(key, value);
    const section = req.body.section === 'email' ? 'email' : 'network';
    res.redirect('/settings/advanced?message=' + encodeURIComponent('Advanced settings saved.') + '#' + section);
  } catch (err) {
    const section = req.body.section === 'email' ? 'email' : 'network';
    res.redirect('/settings/advanced?message=' + encodeURIComponent(err.message + ' No settings were saved.') + '#' + section);
  }
});
router.post('/advanced/https', requireWpPassword, (req, res) => {
  // Permit initial HTTPS bootstrap with default credentials; keep the warning in the GUI.
  // Restrict access to a trusted LAN and change the administrator password immediately after testing.
  const mode = String(req.body.https_mode || '');
  const hostname = String(req.body.https_hostname || '').trim().toLowerCase();
  if (!['local','public'].includes(mode) || hostname.length > 253 ||
      !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(hostname) ||
      hostname.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) ||
      (mode === 'local' && !hostname.endsWith('.local')) ||
      (mode === 'public' && (hostname.endsWith('.local') || !hostname.includes('.')))) {
    return res.redirect('/settings/advanced?message=' + encodeURIComponent('Invalid HTTPS mode or hostname.') + '#https');
  }
  execFile('/usr/bin/sudo', ['-n','/usr/local/libexec/orb-monitor/configure-https.py', mode, hostname],
    { timeout: 65000, maxBuffer: 20000 }, (err, stdout, stderr) => {
      const msg = err ? 'HTTPS configuration failed: ' + String(stderr || err.message).trim().slice(-1200)
                      : 'HTTPS proxy configured for https://' + hostname + '. ' + String(stdout).slice(0, 200);
      res.redirect('/settings/advanced?message=' + encodeURIComponent(msg) + '#https');
    });
});
function renderWp(req, res, message, status = 200) {
  res.status(status).render('wordpress-settings', {
    title: 'WordPress Reporting', settings: getSettings(),
    wp: wordpress.publicConfig(), message, mustChange: req.wpLogin.mustChange,
    loginUsername: req.wpLogin.username
  });
}
router.post('/wordpress/change-login', requireWpPassword, (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (password !== String(req.body.confirm_password || '')) throw Error('Passwords do not match');
    login.change(username, password);
    admin.clear(req,res);
    res.redirect(303,'/settings/login');
  } catch (e) { renderWp(req, res, e.message, 400); }
});
router.get('/wordpress', requireWpPassword, (req, res) => {
  renderWp(req, res, req.query.message || '');
});
router.post('/wordpress', requireWpPassword, (req, res) => {
  try { wordpress.save(req.body); res.redirect('/settings/wordpress?message=Configuration saved'); }
  catch (e) { renderWp(req, res, e.message, 400); }
});
router.post('/wordpress/test', requireWpPassword, async (req, res) => {
  const result = await wordpress.send();
  res.redirect('/settings/wordpress?message=' + encodeURIComponent(result.status));
});
router.post('/security/alerts',requireWpPassword,(req,res)=>{
  const hours=Number(req.body.hours);
  if(!Number.isInteger(hours)||hours<1||hours>168||!['red','orange'].includes(req.body.level)) return res.redirect('/settings/security?message='+encodeURIComponent('Invalid schedule or alert severity.'));
  setSetting('security_alert_enabled',req.body.enabled==='on'?'true':'false');
  setSetting('security_alert_hours',String(hours));
  setSetting('security_alert_level',req.body.level);
  setSetting('security_alert_changes_only',req.body.changes_only==='on'?'true':'false');
  res.redirect('/settings/security?message='+encodeURIComponent('Security alert schedule saved.'));
});
router.post('/security/test-alert',requireWpPassword,async(req,res)=>{
  try{
    const result=await require('../services/security-alerts').runNow({test:true});
    res.redirect('/settings/security?message='+encodeURIComponent(result.sent?'Security test email sent.':'No email sent.'));
  }catch(e){res.redirect('/settings/security?message='+encodeURIComponent('Security test failed: '+e.message));}
});
router.get('/security', requireWpPassword, async (req, res) => {
  try {
    const security = await require('../services/security-status').status();
    const audit=await require('../services/security-audit').scan();
    const alerts=require('../services/security-alerts').state();
    res.render('security', { title: 'Security Status', settings: getSettings(), security, audit, alerts, message:req.query.message||'' });
  } catch (err) {
    res.status(500).send('Security checks unavailable.');
  }
});
module.exports = router;

