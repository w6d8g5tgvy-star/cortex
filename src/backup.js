'use strict';
// Version history (every save keeps the previous copy) and daily vault backups (.zip).
const fs = require('fs');
const path = require('path');
const { zip } = require('./skills');

const KEEP_VERSIONS = 30;
const KEEP_BACKUPS = 14;
const histDir = (vault, id) => path.join(vault, '.cortex', 'history', String(id).replace(/[\\/]/g, '__'));

/** Called by the store just before it overwrites a file. */
function snapshot(vault, id, file) {
  try {
    if (!fs.existsSync(file)) return;
    const dir = histDir(vault, id);
    fs.mkdirSync(dir, { recursive: true });
    const prev = fs.readFileSync(file, 'utf8');
    const files = fs.readdirSync(dir).sort();
    if (files.length && fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8') === prev) return; // unchanged
    fs.writeFileSync(path.join(dir, new Date().toISOString().replace(/[:.]/g, '-') + '.md'), prev);
    for (const old of files.slice(0, Math.max(0, files.length + 1 - KEEP_VERSIONS))) fs.rmSync(path.join(dir, old), { force: true });
  } catch { /* history is best effort; never block a save */ }
}

function versions(vault, id) {
  const dir = histDir(vault, id);
  try { return fs.readdirSync(dir).sort().reverse().map((f) => ({ version: f.replace(/\.md$/, ''), size: fs.statSync(path.join(dir, f)).size })); } catch { return []; }
}

function readVersion(vault, id, version) {
  const f = path.join(histDir(vault, id), String(version).replace(/[^\w-]/g, '') + '.md');
  return fs.readFileSync(f, 'utf8');
}

function walk(dir, base, out, skip) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const rel = path.relative(base, p).split(path.sep).join('/');
    if (skip(rel)) continue;
    if (e.isDirectory()) walk(p, base, out, skip);
    else out.push({ rel, p });
  }
}

/** Zip the whole vault (minus backups/history/trash) into .cortex/backups. */
function backupNow(vault) {
  const dir = path.join(vault, '.cortex', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  walk(vault, vault, files, (rel) => /^\.cortex\/(backups|history|trash)(\/|$)/.test(rel) || /^\.obsidian\/(workspace|cache)/.test(rel) || rel.endsWith('.tmp'));
  let total = 0;
  const entries = [];
  for (const f of files) {
    const st = fs.statSync(f.p);
    if (st.size > 50 * 1024 * 1024) continue;
    total += st.size;
    if (total > 400 * 1024 * 1024) break;
    entries.push({ name: f.rel, data: fs.readFileSync(f.p) });
  }
  const name = `cortex-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.zip`;
  fs.writeFileSync(path.join(dir, name), zip(entries));
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.zip')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) fs.rmSync(path.join(dir, old), { force: true });
  let offsite = null;
  try { const to = require('./settings').load(vault).backups.copyTo; if (to) offsite = offsiteCopy(vault, to); } catch { /* optional */ }
  return { file: path.join(dir, name), files: entries.length, offsite };
}

function listBackups(vault) {
  const dir = path.join(vault, '.cortex', 'backups');
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.zip')).sort().reverse().map((f) => ({ name: f, size: fs.statSync(path.join(dir, f)).size, path: path.join(dir, f) })); } catch { return []; }
}

// ---------- off-PC copy of the vault (reliability brief A) ----------
// SmartSave protects project CODE folders; the vault itself (memories, tasks, projects) had no copy off the PC.
// With settings.backups.copyTo = a folder that syncs elsewhere (OneDrive, Dropbox, Google Drive, a USB/NAS drive),
// each daily backup also writes an ENCRYPTED copy there: AES-256-GCM with the SmartSave key (its recovery key is in
// Settings → SmartSave → Show recovery key). Nothing from .cortex/ goes in it (settings, keys, tokens, caches).
const crypto = require('crypto');
const zlib = require('zlib');
const MAGIC = Buffer.from('CXB1');
const KEEP_OFFSITE = 14;

function vaultKey(vault) {
  const f = path.join(vault, '.cortex', 'smartsave', 'key'); // same key file and format as SmartSave
  try { const k = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'base64url'); if (k.length === 32) return k; } catch { /* first use */ }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, k.toString('base64url'), { flag: 'wx' }); // never overwrite a key another process just made
  try { fs.chmodSync(f, 0o600); } catch { /* windows */ }
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'base64url');
}
const keyFromRecovery = (s) => { const m = String(s || '').trim().match(/^CSK1-([A-Za-z0-9_-]{43})$/); if (!m) throw new Error('That is not a Cortex recovery key (it starts with CSK1-).'); return Buffer.from(m[1], 'base64url'); };

function seal(buf, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}
function unseal(buf, key) {
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('Not a Cortex encrypted backup (.cxb).');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAuthTag(buf.subarray(16, 32));
  try { return Buffer.concat([d.update(buf.subarray(32)), d.final()]); } catch { throw new Error('The backup failed its integrity check: wrong recovery key, or the file is damaged.'); }
}

/** Read a zip made by skills.zip (deflate or stored), checking every file's CRC. → [{ name, data }] */
function unzip(buf) {
  let e = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (e < 0) throw new Error('Not a complete zip (end of archive missing).');
  const count = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Damaged zip (central directory).');
    const method = buf.readUInt16LE(p + 10); const crc = buf.readUInt32LE(p + 16); const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28); const xlen = buf.readUInt16LE(p + 30); const clen = buf.readUInt16LE(p + 32); const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnl = buf.readUInt16LE(off + 26); const lxl = buf.readUInt16LE(off + 28);
    const comp = buf.subarray(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize);
    const data = method === 8 ? zlib.inflateRawSync(comp) : comp;
    if ((zlib.crc32 ? zlib.crc32(data) : crc) >>> 0 !== crc >>> 0) throw new Error(`Damaged file in backup: ${name}`);
    out.push({ name, data });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

function offsiteStatusFile(vault) { return path.join(vault, '.cortex', 'backups', 'offsite.json'); }
function offsiteStatus(vault) { try { return JSON.parse(fs.readFileSync(offsiteStatusFile(vault), 'utf8')); } catch { return null; } }

/** Write an encrypted copy of the vault (no .cortex/) into `folder`; keep the last 14 there. */
function offsiteCopy(vault, folder) {
  const status = { at: new Date().toISOString(), folder, ok: false };
  try {
    if (!folder || !path.isAbsolute(folder)) throw new Error('The copy folder must be a full path (for example C:\\Users\\you\\OneDrive\\Cortex backups).');
    if (path.resolve(folder).toLowerCase().startsWith(path.resolve(vault).toLowerCase())) throw new Error('The copy folder must be outside the vault.');
    fs.mkdirSync(folder, { recursive: true });
    const files = [];
    walk(vault, vault, files, (rel) => /^\.cortex(\/|$)/.test(rel) || /^\.obsidian\/(workspace|cache)/.test(rel) || /\.(tmp|lock)$/.test(rel) || /(^|\/)\.git(\/|$)/.test(rel));
    const entries = files.filter((f) => fs.statSync(f.p).size <= 50 * 1024 * 1024).map((f) => ({ name: f.rel, data: fs.readFileSync(f.p) }));
    const sealed = seal(require('./skills').zip(entries), vaultKey(vault));
    const name = `cortex-vault-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.cxb`;
    const tmp = path.join(folder, `.${name}.tmp`);
    fs.writeFileSync(tmp, sealed); fs.renameSync(tmp, path.join(folder, name));
    unzip(unseal(fs.readFileSync(path.join(folder, name)), vaultKey(vault))); // read it back: verified, not just written
    const all = fs.readdirSync(folder).filter((f) => /^cortex-vault-.*\.cxb$/.test(f)).sort();
    for (const old of all.slice(0, Math.max(0, all.length - KEEP_OFFSITE))) fs.rmSync(path.join(folder, old), { force: true });
    Object.assign(status, { ok: true, file: name, files: entries.length, bytes: sealed.length });
  } catch (e) { status.error = String(e.message || e).slice(0, 300); }
  try { fs.mkdirSync(path.dirname(offsiteStatusFile(vault)), { recursive: true }); fs.writeFileSync(offsiteStatusFile(vault), JSON.stringify(status)); } catch { /* status is optional */ }
  return status;
}

/** Restore an encrypted backup into an EMPTY folder (never over the live vault). → { files, dest } */
function restoreOffsite(file, recoveryKeyOrBuffer, dest) {
  const key = Buffer.isBuffer(recoveryKeyOrBuffer) ? recoveryKeyOrBuffer : keyFromRecovery(recoveryKeyOrBuffer);
  const entries = unzip(unseal(fs.readFileSync(file), key));
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) throw new Error('Restore into an empty folder, then point Cortex at it (the live vault is never overwritten).');
  for (const { name, data } of entries) {
    if (!name || name.startsWith('/') || /^[a-z]:/i.test(name) || name.split('/').includes('..')) throw new Error(`Unsafe path in backup: ${name}`);
    const out = path.join(dest, ...name.split('/'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
  }
  return { files: entries.length, dest };
}

/** Make one backup per day (call on startup and periodically). */
function daily(vault) {
  const today = new Date().toISOString().slice(0, 10);
  if (listBackups(vault).some((b) => b.name.startsWith(`cortex-${today}`))) return null;
  return backupNow(vault);
}

module.exports = { snapshot, versions, readVersion, backupNow, listBackups, daily, offsiteCopy, offsiteStatus, restoreOffsite, unzip, vaultKey };
