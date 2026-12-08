'use strict';
// GreenChit practice build. Synthetic training system - not a real product.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Transform } = require('stream');
const { Pool, types } = require('pg');
types.setTypeParser(1082, (v) => v); // keep DATE columns as plain YYYY-MM-DD strings
const multer = require('multer');
const jwt = require('jsonwebtoken');

const PORT = 3000;
const AUTH_PORT = 8081;
const SECRET = process.env.JWT_SECRET || 'greenchit-practice-secret';
const PUBLIC_BASE = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
const BLOB_DIR = process.env.BLOB_DIR || '/data/blobs';
const BUILD = process.env.BUILD_VERSION || '0.4.2';

const FINANCE_THRESHOLD = 50000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_RECEIPTS = 5;
// Receipt uploads are read at this rate (KB/s) so that DevTools "Offline" can interrupt one
// on localhost, where an unthrottled upload finishes in under a second. 0 turns it off.
const UPLOAD_KBPS = Number(process.env.UPLOAD_KBPS ?? 256);
const CATEGORIES = ['Meals', 'Travel', 'Stationery', 'Accommodation', 'Other'];
const ALLOWED_EXT = ['.jpg', '.jpeg', '.png'];

// ---- synthetic accounts -------------------------------------------------
const USERS = {
  'acct-claimant-01': { pw: process.env.PW_CLAIMANT || 'claimant-pass', role: 'claimant', name: 'Test Claimant', lm: 'acct-manager-01' },
  'acct-manager-01':  { pw: process.env.PW_MANAGER  || 'manager-pass',  role: 'manager',  name: 'Test Manager',  lm: 'acct-director-01' },
  'acct-finance-01':  { pw: process.env.PW_FINANCE  || 'finance-pass',  role: 'finance',  name: 'Test Finance',  lm: 'acct-director-01' },
  'acct-director-01': { pw: process.env.PW_DIRECTOR || 'director-pass', role: 'director', name: 'Test Director', lm: null }
};
const lineManagerOf = (username) => (USERS[username] ? USERS[username].lm : null);

const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://greenchit:greenchit@localhost:5432/greenchit' });
const q = (text, params) => pool.query(text, params);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, status, error, message) => res.status(status).json({ error, message });

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---- auth ---------------------------------------------------------------
function issueToken(username, password) {
  const u = USERS[username];
  if (!u || u.pw !== password) return null;
  return jwt.sign({ sub: username, preferred_username: username, role: u.role }, SECRET, { expiresIn: '1h' });
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return fail(res, 401, 'unauthorized', 'Missing bearer token');
  try {
    const p = jwt.verify(token, SECRET);
    const u = USERS[p.preferred_username];
    if (!u) throw new Error('unknown');
    req.user = { username: p.preferred_username, role: u.role, name: u.name };
    next();
  } catch (e) {
    fail(res, 401, 'unauthorized', 'Invalid or expired token');
  }
}

// Keycloak-shaped token endpoint (port 8081)
const authApp = express();
authApp.use(express.urlencoded({ extended: false }));
authApp.post('/realms/greenchit/protocol/openid-connect/token', (req, res) => {
  const { grant_type, username, password } = req.body || {};
  if (grant_type !== 'password') return res.status(400).json({ error: 'unsupported_grant_type' });
  const t = issueToken(username, password);
  if (!t) return res.status(401).json({ error: 'invalid_grant', error_description: 'Invalid user credentials' });
  res.json({ access_token: t, token_type: 'Bearer', expires_in: 3600 });
});

// ---- domain rules -------------------------------------------------------
function requiredRoles(claim) {
  const roles = ['line_manager'];
  if (Number(claim.amount_lkr) >= FINANCE_THRESHOLD || claim.category === 'Travel') roles.push('finance');
  const claimantRole = USERS[claim.claimant] && USERS[claim.claimant].role;
  if (claimantRole === 'manager') roles.push('director');
  return roles;
}

function candidateRoles(user, claim) {
  const c = [];
  if (lineManagerOf(claim.claimant) === user.username) c.push('line_manager');
  if (user.role === 'finance') c.push('finance');
  if (user.role === 'director') c.push('director');
  return c;
}

function canView(user, claim) {
  if (claim.claimant === user.username) return true;
  if (lineManagerOf(claim.claimant) === user.username) return true;
  if (user.role === 'finance' || user.role === 'audit') return true;
  if (user.role === 'director') return true;
  return false;
}

const toClaim = (r) => ({
  id: r.id, claimant: r.claimant, category: r.category,
  date: typeof r.claim_date === 'string' ? r.claim_date : r.claim_date.toISOString().slice(0, 10),
  amountLkr: Number(r.amount_lkr), description: r.description, status: r.status,
  createdAt: r.created_at, updatedAt: r.updated_at
});

async function audit(client, claimId, actor, from, to, reason) {
  await client.query(
    'INSERT INTO audit_log(claim_id, at, actor, from_state, to_state, reason) VALUES ($1, clock_timestamp(), $2, $3, $4, $5)',
    [claimId, actor, from, to, reason === undefined ? null : reason]
  );
}

function validateClaimFields(b, partial) {
  const out = {};
  if (!partial || b.category !== undefined) {
    if (!CATEGORIES.includes(b.category)) return { error: `category must be one of ${CATEGORIES.join(', ')}` };
    out.category = b.category;
  }
  if (!partial || b.date !== undefined) {
    if (typeof b.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.date) || isNaN(Date.parse(b.date))) return { error: 'date must be YYYY-MM-DD' };
    out.claim_date = b.date;
  }
  if (!partial || b.amountLkr !== undefined) {
    const a = Number(b.amountLkr);
    if (b.amountLkr === '' || b.amountLkr === null || !Number.isFinite(a)) return { error: 'amountLkr must be a number' };
    if (a <= 0) return { error: 'amountLkr must be greater than 0' };
    if (Math.abs(a * 100 - Math.round(a * 100)) > 1e-6) return { error: 'amountLkr allows at most 2 decimal places' };
    if (a > 9999999999.99) return { error: 'amountLkr is too large' };
    out.amount_lkr = a.toFixed(2);
  }
  if (!partial || b.description !== undefined) {
    if (typeof b.description !== 'string' || !b.description.trim()) return { error: 'description is required' };
    if (b.description.length > 500) return { error: 'description must be 500 characters or fewer' };
    out.description = b.description;
  }
  return { value: out };
}

// ---- app ----------------------------------------------------------------
const app = express();
app.use((req, res, next) => {
  req.id = req.headers['x-request-id'] || crypto.randomUUID();
  res.setHeader('x-request-id', req.id);
  res.on('finish', () => console.log(`${new Date().toISOString()} ${req.id} ${req.method} ${req.originalUrl} -> ${res.statusCode}`));
  next();
});
app.use(express.json());
fs.mkdirSync(BLOB_DIR, { recursive: true });
app.use('/blobs', express.static(BLOB_DIR));
app.use(express.static(path.join(__dirname, 'public')));

const api = express.Router();
app.use('/api', api);

api.get('/health', (req, res) => res.json({ status: 'ok', build: BUILD }));

api.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const t = issueToken(username, password);
  if (!t) return fail(res, 401, 'invalid_credentials', 'Invalid username or password');
  res.json({ access_token: t, username, role: USERS[username].role, name: USERS[username].name, build: BUILD });
});

api.get('/me', auth, (req, res) => res.json({ username: req.user.username, role: req.user.role, name: req.user.name, build: BUILD }));

// load claim + visibility
const loadClaim = wrap(async (req, res, next) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || String(id) !== req.params.id) return fail(res, 404, 'not_found', 'Claim not found');
  const { rows } = await q('SELECT * FROM claims WHERE id = $1', [id]);
  if (!rows[0]) return fail(res, 404, 'not_found', 'Claim not found');
  if (!canView(req.user, rows[0])) return fail(res, 403, 'forbidden', 'You do not have access to this claim');
  req.claim = rows[0];
  next();
});

api.post('/claims', auth, wrap(async (req, res) => {
  const v = validateClaimFields(req.body || {}, false);
  if (v.error) return fail(res, 400, 'validation_error', v.error);
  const f = v.value;
  const row = await withTx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO claims(claimant, category, claim_date, amount_lkr, description, status)
       VALUES ($1,$2,$3,$4,$5,'Draft') RETURNING *`,
      [req.user.username, f.category, f.claim_date, f.amount_lkr, f.description]);
    await audit(c, rows[0].id, req.user.username, null, 'Draft');
    return rows[0];
  });
  res.status(201).json(toClaim(row));
}));

api.get('/claims', auth, wrap(async (req, res) => {
  const u = req.user;
  let rows;
  if (u.role === 'finance' || u.role === 'audit') {
    ({ rows } = await q('SELECT * FROM claims ORDER BY id DESC'));
  } else {
    const reports = Object.keys(USERS).filter((n) => USERS[n].lm === u.username);
    ({ rows } = await q('SELECT * FROM claims WHERE claimant = $1 OR claimant = ANY($2) ORDER BY id DESC', [u.username, reports]));
  }
  res.json(rows.map(toClaim));
}));

api.get('/claims/:id', auth, loadClaim, wrap(async (req, res) => {
  const id = req.claim.id;
  const [rc, ap, au] = await Promise.all([
    q('SELECT id, filename, blob_url, size_bytes, created_at FROM receipts WHERE claim_id = $1 ORDER BY id', [id]),
    q('SELECT approver_role, approver, approved_at FROM approvals WHERE claim_id = $1 ORDER BY id', [id]),
    q('SELECT at, actor, from_state, to_state, reason FROM audit_log WHERE claim_id = $1 ORDER BY id', [id])
  ]);
  const required = requiredRoles(req.claim);
  const recorded = ap.rows.map((r) => r.approver_role);
  res.json({
    ...toClaim(req.claim),
    receipts: rc.rows.map((r) => ({ id: r.id, filename: r.filename, blobUrl: r.blob_url, sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes) })),
    approvals: ap.rows.map((r) => ({ role: r.approver_role, approver: r.approver, at: r.approved_at })),
    requiredApprovals: required,
    pendingApprovals: required.filter((r) => !recorded.includes(r)),
    audit: au.rows
  });
}));

api.get('/claims/:id/audit', auth, loadClaim, wrap(async (req, res) => {
  const { rows } = await q('SELECT at, actor, from_state, to_state, reason FROM audit_log WHERE claim_id = $1 ORDER BY id', [req.claim.id]);
  res.json(rows);
}));

api.put('/claims/:id', auth, loadClaim, wrap(async (req, res) => {
  const c = req.claim;
  if (c.claimant !== req.user.username) return fail(res, 403, 'forbidden', 'Only the claimant can edit a claim');
  if (c.status !== 'Draft') return fail(res, 409, 'invalid_state', `Claim is ${c.status}; only Draft claims can be edited`);
  const v = validateClaimFields(req.body || {}, true);
  if (v.error) return fail(res, 400, 'validation_error', v.error);
  const keys = Object.keys(v.value);
  if (!keys.length) return fail(res, 400, 'validation_error', 'Nothing to update');
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const { rows } = await q(`UPDATE claims SET ${sets}, updated_at = now() WHERE id = $1 RETURNING *`, [c.id, ...keys.map((k) => v.value[k])]);
  res.json(toClaim(rows[0]));
}));

// ---- receipts -----------------------------------------------------------
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, BLOB_DIR),
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: MAX_FILE_BYTES + 1 }, // busboy flags a file that reaches the limit, so allow 10 MiB exactly
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase())) {
      const e = new Error('Only JPG and PNG receipts are accepted'); e.code = 'BAD_TYPE'; return cb(e);
    }
    cb(null, true);
  }
});

// Slow the request body down before multer reads it. multer only touches req.pipe/req.unpipe,
// so those are pointed at a rate-limited copy of the stream.
function throttleUpload(req, res, next) {
  if (!(UPLOAD_KBPS > 0)) return next();
  const bytesPerMs = (UPLOAD_KBPS * 1024) / 1000;
  const started = Date.now();
  let seen = 0;
  const slow = new Transform({
    transform(chunk, enc, cb) {
      seen += chunk.length;
      setTimeout(() => cb(null, chunk), Math.max(0, started + seen / bytesPerMs - Date.now()));
    }
  });
  req.pipe(slow);
  req.pipe = (dest, opts) => slow.pipe(dest, opts);
  req.unpipe = (dest) => slow.unpipe(dest);
  next();
}

api.post('/claims/:id/receipts', auth, loadClaim,
  wrap(async (req, res, next) => {
    const c = req.claim;
    if (c.claimant !== req.user.username) return fail(res, 403, 'forbidden', 'Only the claimant can add receipts');
    if (c.status !== 'Draft') return fail(res, 409, 'invalid_state', `Claim is ${c.status}; receipts can only be added to Draft claims`);
    const { rows: [{ count }] } = await q('SELECT count(*) FROM receipts WHERE claim_id = $1', [c.id]);
    if (Number(count) > MAX_RECEIPTS) return fail(res, 409, 'limit_reached', `A claim can have at most ${MAX_RECEIPTS} receipts`);
    // reserve the row before the file arrives
    const r = await q('INSERT INTO receipts(claim_id) VALUES ($1) RETURNING id', [c.id]);
    req.receiptId = r.rows[0].id;
    next();
  }),
  throttleUpload,
  upload.single('file'),
  wrap(async (req, res) => {
    if (!req.file) {
      await q('DELETE FROM receipts WHERE id = $1', [req.receiptId]);
      return fail(res, 400, 'validation_error', 'Attach a file in the "file" field');
    }
    const blobUrl = `${PUBLIC_BASE}/blobs/${req.file.filename}`;
    await q('UPDATE receipts SET blob_url = $1, filename = $2, size_bytes = $3 WHERE id = $4',
      [blobUrl, req.file.originalname, req.file.size, req.receiptId]);
    res.status(201).json({ id: req.receiptId, claimId: req.claim.id, filename: req.file.originalname, sizeBytes: req.file.size, blobUrl });
  }),
  // cleanup for errors we anticipated
  // eslint-disable-next-line no-unused-vars
  function receiptUploadError(err, req, res, next) {
    const known = { LIMIT_FILE_SIZE: [413, 'File too large (limit 10 MB)'], BAD_TYPE: [415, err.message] };
    if (known[err.code]) {
      const done = () => fail(res, known[err.code][0], err.code === 'BAD_TYPE' ? 'unsupported_type' : 'file_too_large', known[err.code][1]);
      if (!req.receiptId) return done();
      return q('DELETE FROM receipts WHERE id = $1', [req.receiptId]).then(done, next);
    }
    next(err); // anything else (e.g. connection dropped) falls through to the generic handler
  }
);

// ---- transitions --------------------------------------------------------
api.post('/claims/:id/submit', auth, loadClaim, wrap(async (req, res) => {
  const out = await withTx(async (c) => {
    const { rows: [claim] } = await c.query('SELECT * FROM claims WHERE id = $1 FOR UPDATE', [req.claim.id]);
    if (claim.claimant !== req.user.username) return { s: 403, e: 'forbidden', m: 'Only the claimant can submit a claim' };
    if (claim.status !== 'Draft') return { s: 409, e: 'invalid_state', m: `Claim is ${claim.status}; only Draft claims can be submitted` };
    if (!lineManagerOf(claim.claimant)) return { s: 422, e: 'no_approval_route', m: 'No approver is configured for this claimant' };
    const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM receipts WHERE claim_id = $1', [claim.id]);
    if (n < 1) return { s: 422, e: 'guard_failed', m: 'At least one receipt is required' };
    await c.query("UPDATE claims SET status = 'Submitted', updated_at = now() WHERE id = $1", [claim.id]);
    await audit(c, claim.id, req.user.username, 'Draft', 'Submitted');
    return { ok: true, claim };
  });
  if (!out.ok) return fail(res, out.s, out.e, out.m);
  // stands in for the Teams Adaptive Card sent to the line manager
  console.log('[teams-card]', JSON.stringify({
    type: 'AdaptiveCard', to: lineManagerOf(out.claim.claimant),
    title: `Claim ${out.claim.id} awaiting your approval`,
    body: `${out.claim.category}, LKR ${Number(out.claim.amount_lkr).toFixed(2)}`,
    actions: ['Approve', 'Reject', 'Request more info']
  }));
  res.json({ id: out.claim.id, status: 'Submitted', message: 'Claim submitted' });
}));

api.post('/claims/:id/approve', auth, loadClaim, wrap(async (req, res) => {
  const out = await withTx(async (c) => {
    const { rows: [claim] } = await c.query('SELECT * FROM claims WHERE id = $1 FOR UPDATE', [req.claim.id]);
    if (claim.claimant === req.user.username) return { s: 403, e: 'forbidden', m: 'You cannot approve your own claim' };
    if (claim.status !== 'Submitted') return { s: 409, e: 'invalid_state', m: `Claim is ${claim.status}; only Submitted claims can be approved` };
    const cands = candidateRoles(req.user, claim);
    if (!cands.length) return { s: 403, e: 'forbidden', m: 'You are not an approver for this claim' };
    const required = requiredRoles(claim);
    const { rows: ap } = await c.query('SELECT approver_role FROM approvals WHERE claim_id = $1', [claim.id]);
    const recorded = ap.map((r) => r.approver_role);
    let role = cands.find((r) => required.includes(r) && !recorded.includes(r));
    if (!role) role = cands.find((r) => required.includes(r));
    if (!role) return { s: 409, e: 'not_required', m: `${cands[0]} approval is not required for this claim` };
    if (role !== 'line_manager' && !recorded.includes('line_manager')) {
      return { s: 409, e: 'invalid_order', m: 'The line manager must approve first' };
    }
    await c.query('INSERT INTO approvals(claim_id, approver_role, approver, approved_at) VALUES ($1,$2,$3,clock_timestamp())', [claim.id, role, req.user.username]);
    const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM approvals WHERE claim_id = $1', [claim.id]);
    const { rows: all } = await c.query('SELECT approver_role FROM approvals WHERE claim_id = $1', [claim.id]);
    const done = all.map((r) => r.approver_role);
    if (n >= required.length) {
      await c.query("UPDATE claims SET status = 'Approved', updated_at = now() WHERE id = $1", [claim.id]);
      await audit(c, claim.id, req.user.username, 'Submitted', 'Approved');
      return { ok: true, status: 'Approved', done, required };
    }
    await audit(c, claim.id, req.user.username, 'Submitted', 'Submitted');
    return { ok: true, status: 'Submitted', done, required };
  });
  if (!out.ok) return fail(res, out.s, out.e, out.m);
  res.json({
    id: req.claim.id, status: out.status,
    approvalsRecorded: out.done,
    pendingApprovals: out.required.filter((r) => !out.done.includes(r)),
    message: out.status === 'Approved' ? 'Claim approved' : 'Approval recorded'
  });
}));

api.post('/claims/:id/reject', auth, loadClaim, wrap(async (req, res) => {
  const reason = req.body && req.body.reason;
  const out = await withTx(async (c) => {
    const { rows: [claim] } = await c.query('SELECT * FROM claims WHERE id = $1 FOR UPDATE', [req.claim.id]);
    if (lineManagerOf(claim.claimant) !== req.user.username) return { s: 403, e: 'forbidden', m: 'Only the line manager can reject this claim' };
    if (claim.status === 'Paid') return { s: 409, e: 'invalid_state', m: 'Paid claims cannot be rejected' };
    if (claim.status !== 'Submitted') return { s: 409, e: 'invalid_state', m: `Claim is ${claim.status}; only Submitted claims can be rejected` };
    if (typeof reason !== 'string' || !reason.trim()) return { s: 400, e: 'validation_error', m: 'A rejection reason is required' };
    const stored = reason.replace(/[^\x20-\x7E]/g, '').trim();
    await c.query("UPDATE claims SET status = 'Rejected', updated_at = now() WHERE id = $1", [claim.id]);
    await audit(c, claim.id, req.user.username, 'Submitted', 'Rejected', stored);
    return { ok: true };
  });
  if (!out.ok) return fail(res, out.s, out.e, out.m);
  res.json({ id: req.claim.id, status: 'Rejected', message: 'Claim rejected' });
}));

api.post('/claims/:id/request-info', auth, loadClaim, wrap(async (req, res) => {
  const note = req.body && typeof req.body.reason === 'string' ? req.body.reason : null;
  const out = await withTx(async (c) => {
    const { rows: [claim] } = await c.query('SELECT * FROM claims WHERE id = $1 FOR UPDATE', [req.claim.id]);
    if (lineManagerOf(claim.claimant) !== req.user.username) return { s: 403, e: 'forbidden', m: 'Only the line manager can request more information' };
    if (claim.status !== 'Submitted') return { s: 409, e: 'invalid_state', m: `Claim is ${claim.status}; only Submitted claims can be returned` };
    await c.query('DELETE FROM approvals WHERE claim_id = $1', [claim.id]);
    await c.query("UPDATE claims SET status = 'Draft', updated_at = now() WHERE id = $1", [claim.id]);
    await audit(c, claim.id, req.user.username, 'Submitted', 'Draft', note);
    return { ok: true };
  });
  if (!out.ok) return fail(res, out.s, out.e, out.m);
  res.json({ id: req.claim.id, status: 'Draft', message: 'Returned to claimant for more information' });
}));

const csvCell = (v) => {
  const s = String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

api.get('/exports/payroll', auth, wrap(async (req, res) => {
  if (req.user.role !== 'finance') return fail(res, 403, 'forbidden', 'Only Finance can export to payroll');
  const rows = await withTx(async (c) => {
    const { rows } = await c.query("SELECT * FROM claims WHERE status = 'Approved' ORDER BY id FOR UPDATE");
    for (const r of rows) {
      await c.query("UPDATE claims SET status = 'Paid', updated_at = now() WHERE id = $1", [r.id]);
      await audit(c, r.id, req.user.username, 'Approved', 'Paid');
    }
    return rows;
  });
  const lines = ['claim_id,claimant,category,claim_date,amount_lkr,description'];
  for (const r of rows) {
    const d = toClaim(r);
    lines.push([d.id, d.claimant, d.category, d.date, Number(r.amount_lkr).toFixed(2), d.description].map(csvCell).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="payroll-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(lines.join('\n') + '\n');
}));

api.use((req, res) => fail(res, 404, 'not_found', 'Unknown endpoint'));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return fail(res, 400, 'bad_request', 'Invalid JSON body');
  console.error(`[error] ${req.id}`, err && err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: 'internal_error', message: 'Something went wrong', requestId: req.id });
});

(async () => {
  for (let i = 0; i < 40; i++) {
    try { await pool.query('SELECT 1'); break; } catch (e) { if (i === 39) throw e; await sleep(1000); }
  }
  app.listen(PORT, () => console.log(`GreenChit practice build ${BUILD}: UI+API on :${PORT}`));
  authApp.listen(AUTH_PORT, () => console.log(`Token endpoint on :${AUTH_PORT}`));
})();
