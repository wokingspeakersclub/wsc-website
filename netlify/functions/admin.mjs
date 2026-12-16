// =============================================================
//  WSC COMMITTEE EDITOR — server side
//  -------------------------------------------------------------
//  Powers the page at /admin. It checks the committee member's
//  passcode, then edits wsc-config.js (and uploads photos to
//  images/) by committing to GitHub. Netlify republishes the site
//  automatically after each commit, usually within a minute.
//
//  ONE-OFF SETUP (Netlify > Site configuration > Environment variables):
//
//    GITHUB_TOKEN  A fine-grained GitHub token made on the club
//                  GitHub account: access to ONLY this repository,
//                  permission "Contents: Read and write".
//
//    ADMIN_USERS   One entry per committee member, separated by
//                  semicolons, each as  Name=passcode
//                  e.g.  Rameez=correct-horse-battery;Milica=blue-kettle-42
//                  Passcodes must be at least 10 characters.
//                  To remove someone, delete their entry and save.
//
//  Optional: GITHUB_REPO (default wokingspeakersclub/wsc-website)
//            GITHUB_BRANCH (default main)
//
//  You should not need to edit this file.
// =============================================================

import crypto from 'node:crypto';

const REPO   = process.env.GITHUB_REPO   || 'wokingspeakersclub/wsc-website';
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const CONFIG_PATH = 'wsc-config.js';
const API = 'https://api.github.com/repos/' + REPO;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

// ── helpers ───────────────────────────────────────────────────
const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

class UserError extends Error {}
const fail = msg => { throw new UserError(msg); };

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

function users() {
  const out = [];
  for (const part of String(process.env.ADMIN_USERS || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    const pass = part.slice(i + 1).trim();
    if (name && pass.length >= 10) out.push({ name, pass });
  }
  return out;
}

function authenticate(name, passcode) {
  let match = null;
  // Check every entry (no early exit) so timing doesn't reveal names.
  for (const u of users()) {
    const ok = sameSecret(u.name.toLowerCase(), String(name || '').trim().toLowerCase())
             & sameSecret(u.pass, String(passcode || ''));
    if (ok) match = u;
  }
  return match;
}

async function gh(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: {
      authorization: 'Bearer ' + process.env.GITHUB_TOKEN,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'wsc-committee-editor',
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`GitHub ${res.status}: ${body.message || 'request failed'}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ── reading wsc-config.js ─────────────────────────────────────
function evalConfig(text) {
  const window = {};
  new Function('window', text)(window);
  if (!window.WSC_CONFIG) fail('wsc-config.js no longer sets window.WSC_CONFIG.');
  return window.WSC_CONFIG;
}

const BLOCK = key => new RegExp(`(\\n  ${key}:\\s*\\[)[\\s\\S]*?(\\n  \\],)`);

function cancelledWithReasons(text, cfg) {
  const m = text.match(BLOCK('cancelledDates'));
  const reasons = {};
  if (m) {
    for (const line of m[0].split('\n')) {
      const r = line.match(/^\s*'(\d{4}-\d{2}-\d{2})',?\s*(?:\/\/\s*(.*))?$/);
      if (r) reasons[r[1]] = (r[2] || '').trim();
    }
  }
  return (cfg.cancelledDates || []).map(date => ({ date, reason: reasons[date] || '' }));
}

function readState(text) {
  const cfg = evalConfig(text);
  const events = [...(cfg.specialEvents || [])];
  if (cfg.specialEvent && cfg.specialEvent.date) events.push(cfg.specialEvent);
  return {
    meeting: {
      day: cfg.meetingDay ?? 4,
      weeks: cfg.meetingWeeks ?? [2, 4],
      time: cfg.meetingTime || '',
    },
    cancelled: cancelledWithReasons(text, cfg),
    events: events.map(e => ({
      date: e.date || '', title: e.title || '', time: e.time || '',
      blurb: e.blurb || '', ctaText: e.ctaText || '', ctaLink: e.ctaLink || '',
    })),
    photos: (cfg.galleryPhotos || []).map(p => ({ file: p.file, date: p.date || '', desc: p.desc || '' })),
  };
}

// ── validation ────────────────────────────────────────────────
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d + 'T12:00:00Z').getTime())
  && new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) === d;
const clean = (v, max, label) => {
  const s = String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (s.length > max) fail(`${label} is too long (max ${max} characters).`);
  return s;
};
const isFile = f => /^[a-z0-9][a-z0-9-]{0,60}\.(webp|jpe?g|png)$/.test(f);

function checkCancelled(list) {
  if (!Array.isArray(list) || list.length > 200) fail('Invalid list of cancelled dates.');
  const seen = new Set();
  return list.map(x => {
    const date = String(x && x.date || '');
    if (!isDate(date)) fail(`"${date}" isn't a real date.`);
    if (seen.has(date)) return null;
    seen.add(date);
    return { date, reason: clean(x.reason, 60, 'A reason') };
  }).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));
}

function checkEvents(list) {
  if (!Array.isArray(list) || list.length > 30) fail('Invalid list of events.');
  return list.map(e => {
    const out = {
      date: String(e && e.date || ''),
      title: clean(e.title, 80, 'An event title'),
      time: clean(e.time, 10, 'An event time'),
      blurb: clean(e.blurb, 400, 'An event description'),
      ctaText: clean(e.ctaText, 40, 'A button label'),
      ctaLink: clean(e.ctaLink, 300, 'A button link'),
    };
    if (!isDate(out.date)) fail(`Event "${out.title}" needs a real date.`);
    if (!out.title) fail('Every event needs a title.');
    if (out.time && !/^\d{1,2}:\d{2}\s*(am|pm)$/i.test(out.time)) fail(`Event time should look like 7:30 pm (found "${out.time}").`);
    if (out.ctaLink && !/^(#[\w-]+|https:\/\/\S+)$/.test(out.ctaLink)) fail('A button link must start with https:// or be #contact.');
    return out;
  }).sort((a, b) => a.date.localeCompare(b.date));
}

function checkPhotos(list) {
  if (!Array.isArray(list) || list.length > 60) fail('Invalid list of photos.');
  return list.map(p => {
    const out = {
      file: String(p && p.file || ''),
      date: String(p.date || ''),
      desc: clean(p.desc, 160, 'A caption'),
    };
    if (!isFile(out.file)) fail(`"${out.file}" isn't a valid photo file name.`);
    if (out.date && !isDate(out.date)) fail(`Photo date "${out.date}" isn't a real date.`);
    return out;
  });
}

function checkUpload(up) {
  if (!up) return null;
  const file = String(up.file || '');
  if (!isFile(file)) fail('Invalid photo file name.');
  const buf = Buffer.from(String(up.base64 || ''), 'base64');
  if (!buf.length) fail('The photo was empty.');
  if (buf.length > MAX_UPLOAD_BYTES) fail('That photo is too large even after resizing.');
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng  = buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
  if (!(isJpeg || isPng || isWebp)) fail('That file is not a JPEG, PNG or WebP image.');
  return { file, base64: buf.toString('base64') };
}

// ── writing wsc-config.js ─────────────────────────────────────
const q = s => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

function replaceBlock(text, key, inner, insertBefore) {
  const re = BLOCK(key);
  const body = inner.length ? '\n' + inner.join('\n') : '';
  if (re.test(text)) return text.replace(re, (_, a, b) => a + body + b);
  // Block missing (older config): insert it before another section.
  const at = text.indexOf(insertBefore);
  if (at < 0) fail(`Couldn't find where to put ${key} in wsc-config.js.`);
  return text.slice(0, at) + `  ${key}: [${body}\n  ],\n\n` + text.slice(at);
}

function writeCancelled(text, list) {
  const lines = list.map(x => `    ${q(x.date)},` + (x.reason ? `   // ${x.reason.replace(/\*\//g, '')}` : ''));
  return replaceBlock(text, 'cancelledDates', lines, '  // ----- VENUE');
}

function writeEvents(text, list) {
  const lines = list.map(e => {
    const parts = [`date: ${q(e.date)}`, `title: ${q(e.title)}`];
    for (const k of ['time', 'blurb', 'ctaText', 'ctaLink']) if (e[k]) parts.push(`${k}: ${q(e[k])}`);
    return `    { ${parts.join(', ')} },`;
  });
  let out = replaceBlock(text, 'specialEvents', lines, '  // ----- CLUB ACTIVITY GALLERY');
  // Retire the old single-event setting so it can't show alongside the list.
  out = out.replace(/(\n  specialEvent:\s*\{[\s\S]*?\n\s*date:\s*)'[^']*'/, "$1''");
  return out;
}

function writePhotos(text, list) {
  const lines = list.map(p => {
    const parts = [`file: ${q(p.file)}`];
    if (p.date) parts.push(`date: ${q(p.date)}`);
    if (p.desc) parts.push(`desc: ${q(p.desc)}`);
    return `    { ${parts.join(', ')} },`;
  });
  return replaceBlock(text, 'galleryPhotos', lines, '\n};');
}

// ── committing ────────────────────────────────────────────────
async function loadConfig() {
  const ref = await gh(`/git/ref/heads/${BRANCH}`);
  const head = ref.object.sha;
  const file = await gh(`/contents/${CONFIG_PATH}?ref=${head}`);
  const text = Buffer.from(file.content, 'base64').toString('utf8');
  return { head, text };
}

async function commit({ head, files, message, who }) {
  const commitObj = await gh(`/git/commits/${head}`);
  const tree = [];
  for (const f of files) {
    if (f.delete) { tree.push({ path: f.path, mode: '100644', type: 'blob', sha: null }); continue; }
    const blob = await gh('/git/blobs', {
      method: 'POST',
      body: JSON.stringify(f.base64 ? { content: f.base64, encoding: 'base64' } : { content: f.text, encoding: 'utf-8' }),
    });
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await gh('/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: commitObj.tree.sha, tree }) });
  const newCommit = await gh('/git/commits', {
    method: 'POST',
    body: JSON.stringify({
      message: `${message} (via /admin, by ${who})`,
      tree: newTree.sha,
      parents: [head],
    }),
  });
  await gh(`/git/refs/heads/${BRANCH}`, { method: 'PATCH', body: JSON.stringify({ sha: newCommit.sha, force: false }) });
  return newCommit.sha;
}

async function save(section, payload, who) {
  // Retry once if someone else committed in between (non-fast-forward).
  for (let attempt = 0; attempt < 3; attempt++) {
    const { head, text } = await loadConfig();
    const before = readState(text);
    let newText, message;
    const files = [];

    if (section === 'cancelled') {
      const list = checkCancelled(payload.cancelled);
      newText = writeCancelled(text, list);
      const was = new Set(before.cancelled.map(x => x.date));
      const now = new Set(list.map(x => x.date));
      const added = [...now].filter(d => !was.has(d));
      const removed = [...was].filter(d => !now.has(d));
      message = [added.length && `Cancel meeting ${added.join(', ')}`, removed.length && `Reinstate meeting ${removed.join(', ')}`]
        .filter(Boolean).join('; ') || 'Update cancelled-meeting notes';
    } else if (section === 'events') {
      const list = checkEvents(payload.events);
      newText = writeEvents(text, list);
      message = 'Update special events';
    } else if (section === 'photos') {
      const list = checkPhotos(payload.photos);
      const upload = checkUpload(payload.upload);
      if (upload) {
        if (!list.some(p => p.file === upload.file)) fail('The new photo is missing from the list.');
        files.push({ path: 'images/' + upload.file, base64: upload.base64 });
      }
      newText = writePhotos(text, list);
      // Remove gallery image files that are no longer listed.
      const keep = new Set(list.map(p => p.file));
      for (const p of before.photos) {
        if (!keep.has(p.file) && p.file.startsWith('gallery-')) files.push({ path: 'images/' + p.file, delete: true });
      }
      message = upload ? `Add gallery photo ${upload.file}` : 'Update gallery';
    } else {
      fail('Unknown section.');
    }

    // Safety net: the new file must still load and keep everything else intact.
    const after = evalConfig(newText);
    const old = evalConfig(text);
    for (const k of Object.keys(old)) {
      if (['cancelledDates', 'specialEvents', 'specialEvent', 'galleryPhotos'].includes(k)) continue;
      if (JSON.stringify(old[k]) !== JSON.stringify(after[k])) fail(`Safety check: saving would have changed ${k}, so nothing was saved.`);
    }
    if (newText === text && files.length === 0) return { unchanged: true, state: readState(text) };

    files.unshift({ path: CONFIG_PATH, text: newText });
    try {
      const sha = await commit({ head, files, message, who });
      return { commit: sha.slice(0, 7), state: readState(newText) };
    } catch (e) {
      if (e.status === 422 && attempt < 2) continue; // branch moved; reload and retry
      throw e;
    }
  }
  fail('The site was being changed by someone else at the same moment. Please try again.');
}

// ── entry point ───────────────────────────────────────────────
export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'POST only' });
  if (!process.env.GITHUB_TOKEN || !users().length) {
    return json(500, { error: 'The editor is not set up yet: GITHUB_TOKEN and ADMIN_USERS must be added in Netlify.' });
  }
  let body;
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request.' }); }

  const user = authenticate(body.name, body.passcode);
  if (!user) {
    await new Promise(r => setTimeout(r, 1200)); // slow down guessing
    return json(401, { error: 'Name or passcode not recognised.' });
  }

  try {
    if (body.action === 'load') {
      const { text } = await loadConfig();
      return json(200, { user: user.name, state: readState(text) });
    }
    if (body.action === 'save') {
      const result = await save(body.section, body, user.name);
      return json(200, { user: user.name, ...result });
    }
    return json(400, { error: 'Unknown action.' });
  } catch (e) {
    if (e instanceof UserError) return json(400, { error: e.message });
    console.error(e);
    return json(502, { error: 'Could not reach GitHub to save. ' + (e.message || '') });
  }
};

export const config = { path: '/api/admin' };
