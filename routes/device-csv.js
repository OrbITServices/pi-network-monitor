const express = require('express');
const crypto = require('node:crypto');
const admin = require('../services/admin-session');
const { db, getSettings } = require('../services/db');
const csv = require('../services/device-csv');
const router = express.Router();
const base = '/settings/device-csv';
const TTL = 10 * 60 * 1000;

router.use(admin.requireAdmin);
router.use((req, res, next) => {
  if (req.wpLogin.mustChange) {
    return res.status(403).render('device-csv', { title: 'Bulk Device Import / Export',
      settings: getSettings(), mustChange: true, message: '', preview: null, result: null });
  }
  req.csvSession = admin.get(req);
  next();
});

function render(res, { message = '', preview = null, result = null, status = 200 } = {}) {
  return res.status(status).render('device-csv', { title: 'Bulk Device Import / Export',
    settings: getSettings(), mustChange: false, message, preview, result });
}
function storePreview(req, records, update, rows) {
  const preview = { token: crypto.randomBytes(32).toString('hex'), expires: Date.now() + TTL,
    records, update, rows, counts: csv.summarize(rows) };
  req.csvSession.csvPreview = preview;
  return preview;
}
router.get('/', (req, res) => { delete req.csvSession.csvPreview; return render(res); });
function download(res, filename, data) {
  return res.attachment(filename).type('text/csv; charset=utf-8').set('X-Content-Type-Options','nosniff').send(data);
}
router.get('/template', (req, res) => download(res, 'orb-device-template.csv', csv.template));
router.get('/export', (req, res) => download(res, 'orb-devices.csv', csv.exportCsv(csv.list(db))));

// Scoped larger form limit; other application endpoints keep their existing limit.
const form = express.urlencoded({ extended: false, limit: '512kb', parameterLimit: 10 });
router.post('/preview', form, (req, res) => {
  delete req.csvSession.csvPreview;
  try {
    const records = csv.parseCsv(req.body.csv);
    const update = req.body.duplicates === 'update';
    return render(res, { preview: storePreview(req, records, update, csv.plan(records, csv.list(db), update)) });
  } catch(e) { return render(res, { message: e.message, status: 400 }); }
});
router.post('/commit', form, (req, res) => {
  const preview = req.csvSession.csvPreview;
  if (!preview || preview.expires <= Date.now() || preview.token !== req.body?.token) {
    return render(res, { message: 'Preview expired or was replaced. Please preview the CSV again.', status: 409 });
  }
  delete req.csvSession.csvPreview;
  try {
    const result = csv.commit(db, preview.records, preview.update, preview.rows);
    if (result.changed) {
      return render(res, { message: 'Device records changed since preview. Check the refreshed results and confirm again.',
        preview: storePreview(req, preview.records, preview.update, result.rows), status: 409 });
    }
    return render(res, { result: csv.summarize(result.rows), message: 'Import complete.' });
  } catch(e) {
    console.error('CSV import failed:', e.message);
    return render(res, { message: 'Import failed. No device changes were saved. Please preview and try again.', status: 500 });
  }
});
router.use((err, req, res, next) => {
  if (err.type === 'entity.too.large' || err.type === 'parameters.too.many')
    return render(res, { message: 'CSV submission is too large. Split it into smaller files.', status: 413 });
  next(err);
});
module.exports = router;
