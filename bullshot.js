const { Wallet } = require('ethers');
const fs = require('fs');
const readline = require('readline');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');

const BASE_URL = 'https://gemapi.bullshot.io';
const REF_CODE  = '0x413c3593';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const randomDelay = (min = 3000, max = 8000) => sleep(min + Math.random() * (max - min));
const accountDelay = () => sleep(2000 + Math.random() * 4000);

// ─── PARSE AKUN.TXT ───────────────────────────────────────────────────────────
function parseAkun() {
  if (!fs.existsSync('akun.txt')) return [];
  const raw = fs.readFileSync('akun.txt', 'utf-8').trim();
  const blocks = raw.split(/\n\s*\n/);
  return blocks.map(b => {
    const lines = b.trim().split('\n').map(l => l.trim()).filter(Boolean);
    return { authToken: lines[0] || '', ct0: lines[1] || '' };
  }).filter(a => a.authToken && a.ct0);
}

// ─── BULLSHOT API ─────────────────────────────────────────────────────────────
function getHeaders(address = '', token = '') {
  return {
    'Content-Type': 'application/json',
    'Origin': 'https://gem.bullshot.io',
    'Referer': 'https://gem.bullshot.io/',
    'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    ...(address ? { 'X-Wallet-Address': address } : {}),
    ...(token   ? { 'Authorization': `Bearer ${token}` } : {}),
  };
}

function isNetworkError(e) {
  return /fetch failed|aborted|network|ECONN|ETIMEDOUT|socket hang up|timeout/i.test(e?.message || '');
}

// Retry khusus error network (bukan error server): dipakai quest start/
// claim di bawah, dan polanya sama dengan retry deploy mining. Kalau
// server yang menolak (pesan server), langsung throw tanpa retry.
async function apiRetry(method, path, body, address, token, tag, label) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await api(method, path, body, address, token);
    } catch (e) {
      if (!isNetworkError(e) || attempt === 3) throw e;
      console.log(`${tag} [Quest] ${label} gagal network (percobaan ${attempt}/3): ${e.message} | retry 5 detik...`);
      await sleep(5000);
    }
  }
}

async function apiRaw(method, path, body, address, token) {
  const ctrl = new AbortController();
  // Timeout dinaikkan dari 15000 ke 60000: "This operation was aborted"
  // di run user 2026-11-03 itu AbortController yang memutus fetch karena
  // server / jaringan lambat lebih dari 15 detik, bukan karena server
  // menolak. Retry di doMining memang sudah menangkap "aborted", tapi
  // kalau server konsisten lambat >15 detik, retry dengan timeout yang
  // sama juga akan abort lagi — jadi timeout-nya sendiri yang harus naik.
  const to = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: getHeaders(address, token),
      signal: ctrl.signal,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch {
      const err = new Error(`Non-JSON: ${text.slice(0, 100)}`);
      err.status = res.status;
      err.body = text.slice(0, 300);
      throw err;
    }
    if (!res.ok) {
      // Body server disimpan di err.body (pesan tetap seperti dulu):
      // tanpa ini penolakan deploy cuma kelihatan "HTTP 400" dan alasan
      // aslinya (locked / power kurang / level, dll) hilang.
      const msg = typeof data?.message === 'string' ? data.message
        : typeof data?.error === 'string' ? data.error
        : typeof data?.detail === 'string' ? data.detail : null;
      const err = new Error(msg || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  } finally { clearTimeout(to); }
}

// ─── CAPTCHA MANUAL (sekali per akun per sekali jalan) ────────────────────────
// Captcha TIDAK diselesaikan skrip: gambar disajikan lewat link localhost,
// kamu lihat di browser HP lalu ketik kodenya di Termux.
// Dipicu otomatis oleh api(): kalau server menolak sebuah request dengan
// pesan yang menyebut captcha / security check, skrip minta captcha sekali,
// verify, lalu request yang tadi ditolak diulang. Sesudah akun itu lolos,
// semua aksi lain (task, mining, claim, spin) jalan tanpa ditanya lagi.
// !!! ISI/CEK 5 NILAI INI DARI NETWORK TAB (saat tombol captcha muncul) !!!
// CAPTCHA_GET / CAPTCHA_VERIFY dikosongkan = skrip nyoba beberapa path
// sendiri (hanya lanjut ke path berikutnya kalau 404) dan nulis path yang
// ketemu di log. Kalau sudah tahu path aslinya dari Network tab, isi di sini.
const CAPTCHA_GET = '/api/captcha/challenge';  // GET  -> { captchaId, scope, imageDataUri, expiresIn } (terverifikasi Network tab, ?scope=quest|mining ditambah otomatis)
const CAPTCHA_VERIFY = '/api/captcha/verify';  // POST { captchaId, answer, scope } -> { verified, scope, passExpiresIn: 900 } (terverifikasi Network tab)
const CAPTCHA_ID_FIELD = 'captchaId';          // nama field id di body verify
const CAPTCHA_ANSWER_FIELD = 'answer';         // nama field jawaban di body verify
const CAPTCHA_PORT = 8000;
const CAPTCHA_DIR = path.join(process.cwd(), 'captcha');
const captchaSolved = new Map();               // "address|scope" -> waktu lolos (ms). Pass server cuma berlaku passExpiresIn = 900 detik
let captchaServer = null;

function isCaptchaRequired(e) {
  const body = e?.body ? (typeof e.body === 'string' ? e.body : JSON.stringify(e.body)) : '';
  return /captcha|security check/i.test(`${e?.message || ''} ${body}`);
}

function startCaptchaServer() {
  if (captchaServer) return;
  const types = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
  captchaServer = http.createServer((req, res) => {
    let name = '';
    try { name = path.basename(decodeURIComponent((req.url || '').split('?')[0])); } catch {}
    const f = path.join(CAPTCHA_DIR, name);
    if (!name || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {
      'Content-Type': types[path.extname(name).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    fs.createReadStream(f).pipe(res);
  });
  captchaServer.on('error', e => console.log(`[Captcha] Server localhost:${CAPTCHA_PORT} gagal: ${e.message}`));
  captchaServer.listen(CAPTCHA_PORT, '127.0.0.1');
  captchaServer.unref();
}

// Cari id + gambar di respons captcha (bentuk respons belum diketahui pasti,
// jadi dicari rekursif: data URI, <svg ...>, atau base64 panjang).
function extractCaptcha(data) {
  let id = null, img = null;
  const walk = (o, d) => {
    if (!o || typeof o !== 'object' || d > 3) return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string') {
        if (!id && /^(captchaId|captcha_id|id|token|key|sessionId)$/i.test(k)) id = v;
        else if (!img && (/^data:image\//.test(v) || /^\s*<svg/i.test(v) || (v.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(v)))) img = v;
      } else if (v && typeof v === 'object') walk(v, d + 1);
    }
  };
  walk(data, 0);
  return { id, img };
}

function saveCaptchaImage(img, address) {
  let buf, ext;
  const m = img.match(/^data:image\/([a-z+]+);base64,(.+)$/is);
  if (m) {
    buf = Buffer.from(m[2], 'base64');
    ext = m[1].toLowerCase().startsWith('svg') ? 'svg' : m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  } else if (/^\s*<svg/i.test(img)) {
    buf = Buffer.from(img, 'utf-8'); ext = 'svg';
  } else {
    buf = Buffer.from(img, 'base64');
    ext = buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : 'png';
  }
  fs.mkdirSync(CAPTCHA_DIR, { recursive: true });
  const name = `${address.slice(2, 10)}.${ext}`;
  fs.writeFileSync(path.join(CAPTCHA_DIR, name), buf);
  return name;
}

let captchaGetIdx = null, captchaVerifyPath = null;
// Coba path satu per satu; hanya 404 yang lanjut ke kandidat berikutnya,
// error lain (400/401/403...) dilempar supaya alasannya kelihatan.
async function tryCaptchaPaths(method, paths, body, address, token) {
  let last;
  for (const p of paths) {
    try { return { path: p, data: await apiRaw(method, p, body, address, token) }; }
    catch (e) { last = e; if (e.status !== 404) throw e; }
  }
  throw last;
}

async function solveCaptcha(address, token, scope = '') {
  const ctag = `[${address.slice(0, 8)}...][Captcha]`;
  const sc = scope ? encodeURIComponent(scope) : 'quest';
  const getCandidates = CAPTCHA_GET ? [`${CAPTCHA_GET}${CAPTCHA_GET.includes('?') ? '' : `?scope=${sc}`}`] : [
    `/api/captcha?scope=${sc}`, `/api/captcha/${sc}`, `/api/captcha/generate?scope=${sc}`,
    `/api/captcha/new?scope=${sc}`, `/api/captcha/image?scope=${sc}`, '/api/quests/captcha',
    '/api/quest/captcha', '/api/auth/captcha', '/api/verification/captcha', '/api/human-verification',
  ];
  startCaptchaServer();
  while (true) {
    let r;
    try { r = await tryCaptchaPaths('GET', captchaGetIdx !== null ? [getCandidates[captchaGetIdx]] : getCandidates, null, address, token); }
    catch (e) { throw new Error(`Captcha: endpoint ambil gambar tidak ketemu / ditolak (${deployErrorText(e)}). Kirim request captcha dari DevTools (tab Jaringan/Inspect).`); }
    if (captchaGetIdx === null) {
      captchaGetIdx = getCandidates.indexOf(r.path);
      console.log(`${ctag} Endpoint ambil gambar ketemu: GET ${r.path} | keys respons: ${r.data && typeof r.data === 'object' ? Object.keys(r.data).join(',') : typeof r.data}`);
    }
    const { id, img } = extractCaptcha(r.data);
    if (!img) {
      throw new Error(`Captcha: gambar tidak ketemu di respons (keys: ${r.data && typeof r.data === 'object' ? Object.keys(r.data).join(',') : typeof r.data}), cek CAPTCHA_GET`);
    }
    const url = `http://localhost:${CAPTCHA_PORT}/${saveCaptchaImage(img, address)}?t=${Date.now()}`;
    console.log(`${ctag} Buka link ini di browser HP: ${url}`);
    try { execFile('termux-open-url', [url], () => {}); } catch {}
    const code = await prompt(`${ctag} Kode (5 karakter, Enter = refresh): `);
    if (!code) continue;
    const vbody = { ...(id ? { [CAPTCHA_ID_FIELD]: id } : {}), [CAPTCHA_ANSWER_FIELD]: code, ...(scope ? { scope } : {}) };
    const base = r.path.split('?')[0].replace(/\/(quest|image|generate|new|challenge)$/, '');
    const verifyCandidates = CAPTCHA_VERIFY ? [CAPTCHA_VERIFY] : [
      `${base}/verify`, `${base}/solve`, `${base}/check`, '/api/captcha/verify', '/api/quests/captcha/verify',
      '/api/quests/verify-captcha', '/api/verification/verify', '/api/human-verification/verify',
    ];
    try {
      const v = await tryCaptchaPaths('POST', captchaVerifyPath ? [captchaVerifyPath] : [...new Set(verifyCandidates)], vbody, address, token);
      if (!captchaVerifyPath) { captchaVerifyPath = v.path; console.log(`${ctag} Endpoint verify ketemu: POST ${v.path}`); }
      if (v.data && (v.data.success === false || v.data.verified === false)) throw new Error(v.data.message || 'verify ditolak');
      captchaSolved.set(`${address}|${scope}`, Date.now());
      console.log(`${ctag} Lolos (pass berlaku ${v.data?.passExpiresIn || '?'} detik). Aksi berikutnya akun ini tidak ditanya lagi selama pass masih berlaku.`);
      return;
    } catch (e) {
      console.log(`${ctag} Salah / ditolak (${deployErrorText(e)}), ambil captcha baru...`);
    }
  }
}

async function api(method, path, body, address, token) {
  try {
    return await apiRaw(method, path, body, address, token);
  } catch (e) {
    if (!token || path.startsWith('/api/captcha') || !isCaptchaRequired(e)) throw e;
    const cscope = typeof e?.body === 'object' ? (e.body?.scope || '') : '';
    // Pass captcha habis dalam 900 detik: kalau server minta lagi dan lolos terakhir
    // sudah lebih dari 30 detik lalu, minta captcha baru. Kurang dari 30 detik berarti
    // verify barusan tidak berlaku untuk request ini, jangan diulang terus.
    const lastOk = captchaSolved.get(`${address}|${cscope}`);
    if (lastOk && Date.now() - lastOk < 30000) {
      console.log(`[${address.slice(0, 8)}...][Captcha] Server minta captcha lagi padahal baru lolos (${e.message}). Berarti verify barusan belum cukup untuk request ini.`);
      throw e;
    }
    console.log(`[${address.slice(0, 8)}...][Captcha] Dipicu oleh ${method} ${path}: ${deployErrorText(e)}`);
    await solveCaptcha(address, token, cscope);
    return apiRaw(method, path, body, address, token);
  }
}

// ─── LOGIN ────────────────────────────────────────────────────────────────────
async function login(privateKey) {
  const wallet = new Wallet(privateKey.trim());
  const address = wallet.address;
  const ban = await api('GET', `/api/user/check-ban/${address}`, null, address);
  if (ban.banned || ban.isBanned) throw new Error('BANNED');
  const { message } = await api('POST', '/api/auth/nonce', { walletAddress: address }, address);
  const signature = await wallet.signMessage(message);
  const { token, user } = await api('POST', '/api/auth/login', {
    walletAddress: address, message, signature, refCode: REF_CODE,
  }, address);
  return { address, token, user };
}

// ─── MINING ───────────────────────────────────────────────────────────────────
// Daftar kandidat terurut (reward terbesar dulu) untuk doMining.
// CATATAN PENTING: isLocked TIDAK dipakai sebagai alasan skip lagi.
// Bukti 2026-11-03: GET /api/mining/locations bilang Crystal Cavern
// locked:true, tapi POST manual { locationId: "crystal-cavern" } tetap
// 200 OK dan posisi aktif (durasi 1800). Jadi flag isLocked itu tidak
// ditegakkan oleh endpoint POST.
// UPDATE 2026-11-04: Ember Mine sekarang sudah unlock di UI user
// (kolam di atas Crystal Cavern), tapi skrip masih mentok di Crystal
// karena filter power lama (Ember butuh power 60). Karena unlock itu
// status resmi kolamnya, unlock (isLocked === false) sekarang
// mengalahkan syarat power di filter — Ember yang sudah unlock jadi
// ELIGIBLE walau powerRequired > power. Kolam yang masih locked
// (Frozen 120, Void 250) tetap ke-skip kalau power tidak cukup, dan
// kalau POST ke kandidat teratas ditolak server, doMining coba
// kandidat berikutnya, bukan langsung berhenti.
// Tier energy pilihan user: 'low' | 'medium' | 'high' (default high),
// nama aslinya Quick Dig / Standard / Deep Dive (koreksi user 2026-12-15).
// Tier satu kandidat ditentukan dari labelnya (name/label/tier/level/
// intensity, mis. "High" / "level 3"), kalau label tidak ada, dari urutan
// energyCost di lokasi yang sama (termurah = low, termahal = high, di
// tengah = medium). Lokasi tanpa pilihan tier-nya null dan tetap boleh
// jalan di pilihan apa pun.
function tierFromLabel(v, allowNumeric = false) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().toLowerCase();
  if (/quick[ _-]?dig/.test(s) || /(^|[^a-z])(low|rendah|small)([^a-z]|$)/.test(s) || /(level|tier|lv)\s*1\b/.test(s)) return 'low';
  if (/(standar[dt]|medium|med|mid|sedang)/.test(s) || /(level|tier|lv)\s*2\b/.test(s)) return 'medium';
  if (/deep[ _-]?dive/.test(s) || /(^|[^a-z])(high|tinggi|large)([^a-z]|$)/.test(s) || /(level|tier|lv)\s*3\b/.test(s)) return 'high';
  if (allowNumeric && s === '1') return 'low';
  if (allowNumeric && s === '2') return 'medium';
  if (allowNumeric && s === '3') return 'high';
  return null;
}
function tierDisplayName(tier) {
  return tier === 'low' ? 'Quick Dig' : tier === 'medium' ? 'Standard' : tier === 'high' ? 'Deep Dive' : String(tier || '-');
}
// Tier yang BENERAN ke-deploy menurut respons server. Penting: payload
// varian pertama yang diterima server belum tentu field-nya dikenali —
// server bisa ngabaikan field asing dan deploy default (Standard).
// Tanpa cek ini log bisa nulis Deep Dive padahal yang jalan Standard.
function findTierInResponse(data, depth = 0) {
  if (!data || typeof data !== 'object' || depth > 4) return null;
  for (const [k, v] of Object.entries(data)) {
    if (/^(digType|digMode|miningMode|mode|depth|tier|energyTier|energyLevel|intensity|name|label|title)$/i.test(k)) {
      const t = tierFromLabel(v, true);
      if (t) return t;
    }
  }
  for (const v of Object.values(data)) {
    if (v && typeof v === 'object') {
      const t = findTierInResponse(v, depth + 1);
      if (t) return t;
    }
  }
  return null;
}
function annotateTiers(locations) {
  const groups = new Map();
  for (const l of locations) {
    const key = l.locationId ?? l.id ?? l.name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }
  for (const group of groups.values()) {
    const costs = [...new Set(group.map(l => l.energyCost).filter(c => typeof c === 'number'))].sort((a, b) => a - b);
    for (const l of group) {
      l._tier = tierFromLabel(l._tierLabel, true) || tierFromLabel(l._choiceId);
      if (!l._tier && group.length > 1 && costs.length > 1 && typeof l.energyCost === 'number') {
        const rank = costs.indexOf(l.energyCost);
        l._tier = rank === 0 ? 'low' : rank === costs.length - 1 ? 'high' : 'medium';
      }
      if (group.length === 1 && l._choiceId === undefined) l._tier = null;
    }
  }
  return locations;
}
function pickLocations(locations, energy, miningPower, energyChoice = 'high') {
  annotateTiers(locations);
  const sorted = locations
    .filter(l => l.name && (l.durationSeconds === undefined || l.durationSeconds >= 600)
      && (l.energyCost || 0) <= energy
      && ((l.miningPowerRequired || 0) <= miningPower || l.isLocked === false))
    .sort((a, b) => {
      const g = (b.rewardRanges?.GEMS?.max || 0) - (a.rewardRanges?.GEMS?.max || 0);
      return g !== 0 ? g : b.durationSeconds - a.durationSeconds;
    });
  if (!sorted.some(l => l._tier)) return sorted;
  // Hormati pilihan user, tapi turun tier kalau tier pilihan tidak muat
  // energy sisa (high -> medium -> low, medium -> low) supaya sisa energy
  // tetap kepakai, seperti perilaku lama yang deploy sampai energy habis.
  // Tidak pernah naik di atas pilihan user (pilih low tidak akan deploy
  // medium/high).
  const prefs = energyChoice === 'low' ? ['low']
    : energyChoice === 'medium' ? ['medium', 'low']
    : ['high', 'medium', 'low'];
  for (const pref of prefs) {
    const list = sorted.filter(l => l._tier === pref || !l._tier);
    if (list.some(l => l._tier === pref)) return list;
  }
  return sorted.filter(l => !l._tier);
}


// ─── PILIHAN MINING (baru) ────────────────────────────────────────────────────
// Mining sekarang ada pilihannya: satu lokasi bisa punya beberapa pilihan
// (options/choices/tiers/variants, mis. durasi/reward beda), dan respons
// API bisa dibungkus object ({ locations: [...] }) bukan array polos.
// Bentuk lama tetap jalan persis seperti sebelumnya.
function asArray(data, keys) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const k of keys) if (Array.isArray(data[k])) return data[k];
    if (Array.isArray(data.data)) return data.data;
  }
  return [];
}
function unwrap(data, keys) {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const k of keys) if (data[k] && typeof data[k] === 'object') return data[k];
  }
  return data || {};
}
const CHOICE_FIELDS = { options: 'optionId', choices: 'choiceId', tiers: 'tierId', variants: 'variantId', modes: 'modeId', energyOptions: 'energyOptionId', energyChoices: 'energyChoiceId', energyTiers: 'energyTierId', intensities: 'intensityId', digOptions: 'digOptionId', miningOptions: 'miningOptionId', depths: 'depthId', digTypes: 'digType', miningModes: 'miningMode', digModes: 'digMode' };
function bestSpot(l) {
  const spots = l.spots || l.veins || l.spotList || [];
  if (!Array.isArray(spots) || !spots.length) return null;
  const rank = t => /motherlode/i.test(t||'') ? 4 : /rich/i.test(t||'') ? 3 : /standard/i.test(t||'') ? 2 : 1;
  return [...spots].sort((a,b)=> ((b.yieldMult||rank(b.type||b.kind||b.name)) - (a.yieldMult||rank(a.type||a.kind||a.name))))[0];
}
function expandLocations(rawLocations) {
  const out = [];
  for (const l of rawLocations) {
    let expanded = false;
    for (const [arrKey, idField] of Object.entries(CHOICE_FIELDS)) {
      const rawOpts = l[arrKey];
      // Pilihan bisa berupa array object, array string/angka
      // (['low','medium','high'] / [10,20,50]), atau object map
      // ({ low: {...}, medium: {...}, high: {...} }).
      let opts = null;
      if (Array.isArray(rawOpts) && rawOpts.length > 0) opts = rawOpts.map(o => [null, o]);
      else if (rawOpts && typeof rawOpts === 'object' && Object.keys(rawOpts).length > 0) opts = Object.entries(rawOpts);
      if (!opts) continue;
      for (const [mapKey, oRaw] of opts) {
        const o = (oRaw && typeof oRaw === 'object') ? oRaw : {};
        const primitive = (oRaw === null || typeof oRaw !== 'object') ? oRaw : undefined;
        const choiceId = o.id ?? o[idField] ?? o.choiceId ?? o.optionId ?? o.key ?? o.value ?? mapKey ?? primitive;
        const tierLabel = o.name ?? o.label ?? o.title ?? o.tier ?? o.level ?? o.intensity ?? o.energyTier ?? o.energyLevel ?? mapKey ?? (typeof primitive === 'string' ? primitive : undefined);
        out.push({
          ...l, ...o,
          id: l.id, locationId: l.id,
          name: o.name && o.name !== l.name ? `${l.name} - ${o.name}`
            : tierLabel !== undefined && String(tierLabel) !== String(l.name) ? `${l.name} (${tierLabel})` : l.name,
          durationSeconds: o.durationSeconds ?? o.duration ?? l.durationSeconds,
          energyCost: o.energyCost ?? o.energyAmount ?? o.energy ?? o.amount ?? o.cost ?? (typeof primitive === 'number' ? primitive : l.energyCost),
          miningPowerRequired: o.miningPowerRequired ?? o.powerRequired ?? l.miningPowerRequired,
          rewardRanges: o.rewardRanges ?? l.rewardRanges,
          isLocked: o.isLocked ?? l.isLocked,
          _choiceId: choiceId, _choiceField: idField, _tierLabel: tierLabel,
        });
        expanded = true;
      }
      if (expanded) break;
    }
    if (!expanded) { const sp = bestSpot(l); out.push(sp ? { ...l, _spotId: sp.id ?? sp.spotId, _spotType: sp.type ?? sp.kind ?? sp.name, _spots: (l.spots||l.veins||[]).length } : l); }
  }
  return out;
}
// Teks error lengkap (pesan + body server) buat log penolakan deploy.
function deployErrorText(e) {
  if (!e) return 'deploy gagal';
  let body = '';
  if (e.body !== undefined && e.body !== null && e.body !== '') {
    body = typeof e.body === 'string' ? e.body : JSON.stringify(e.body);
    if (body.length > 240) body = body.slice(0, 240) + '...';
  }
  const head = e.status ? `HTTP ${e.status}` : '';
  const parts = [head, e.message && e.message !== head ? e.message : '', body && body !== e.message ? body : ''].filter(Boolean);
  return parts.join(' | ') || 'deploy gagal';
}
// Penolakan karena lokasinya sendiri (locked / power / level / energy
// kurang), bukan karena nama field payload salah: varian payload lain
// tidak akan mengubah hasil, jadi langsung berhenti coba varian dan
// skip lokasi itu. Error validasi field (invalid/unknown/validation)
// tetap lanjut ke varian berikutnya.
function isLocationRejection(e) {
  const text = `${e?.message || ''} ${e?.body ? (typeof e.body === 'string' ? e.body : JSON.stringify(e.body)) : ''}`;
  if (/invalid|unrecognized|unknown field|validation|must be one of/i.test(text)
    && !/locked|insufficient|not enough/i.test(text)) return false;
  return /locked|unlock|insufficient|not enough|power required|requires? (level|power)|level required|mining power|location.*(closed|unavailable|not available)/i.test(text);
}
function deployPayloads(loc, energyChoice = 'high', preferred = null) {
  const base = { locationId: loc.id, ...(loc._spotId ? { spotId: loc._spotId } : {}) };
  const tier = loc._tier || energyChoice;
  const variants = [];
  // Bentuk payload yang sudah terbukti diterima server di run ini
  // (mis. Void Rift medium berhasil) dicoba paling dulu untuk kolam
  // berikutnya, supaya tidak mengulang varian field yang salah.
  if (preferred) {
    const p = { ...preferred, locationId: loc.id };
    for (const k of Object.keys(p)) {
      if (k === 'energyTier' || k === 'energyLevel' || k === 'intensity') p[k] = tier;
      else if (k === 'energyAmount' || k === 'energy') p[k] = loc.energyCost;
      else if (/Id$/.test(k) && k !== 'locationId' && loc._choiceId !== undefined) p[k] = loc._choiceId;
    }
    variants.push(p);
  }
  // Field dari respons locations sendiri paling bisa dipercaya, coba itu
  // dulu. Kalau locations tidak membawa data pilihan sama sekali (pilihan
  // cuma ada di UI), tetap kirim tier pilihan user dengan nama field yang
  // paling mungkin, baru turun ke payload lama { locationId } kalau semua
  // ditolak server.
  if (loc._choiceId !== undefined && loc._choiceId !== null) {
    variants.push({ ...base, [loc._choiceField]: loc._choiceId });
  }
  const tierName = tier === 'low' ? 'quick-dig' : tier === 'medium' ? 'standard' : 'deep-dive';
  const tierName2 = tier === 'low' ? 'quick_dig' : tier === 'medium' ? 'standard' : 'deep_dive';
  variants.push(
    { ...base, strategy: tier === 'low' ? 'quick' : tier === 'medium' ? 'standard' : 'deep' },
    { ...base, digType: tierName },
    { ...base, digMode: tierName },
    { ...base, miningMode: tierName },
    { ...base, mode: tierName },
    { ...base, depth: tierName },
    { ...base, tier: tierName },
    { ...base, digType: tierName2 },
    { ...base, energyTier: tier },
    { ...base, energyLevel: tier },
    { ...base, intensity: tier },
  );
  if (loc._choiceId !== undefined && loc._choiceId !== null) {
    variants.push(
      { ...base, optionId: loc._choiceId },
      { ...base, choiceId: loc._choiceId },
      { ...base, tierId: loc._choiceId },
    );
  }
  if (typeof loc.energyCost === 'number') {
    variants.push({ ...base, energyAmount: loc.energyCost }, { ...base, energy: loc.energyCost });
  }
  variants.push(base);
  const seen = new Set();
  return variants.filter(v => { const k = JSON.stringify(v); if (seen.has(k)) return false; seen.add(k); return true; });
}

async function doMining(session, tag, energyChoice = 'high') {
  // Auto saja (pickLocations, reward terbesar yang lolos): pilihan paksa
  // Crystal sempat ditambahkan lalu dibatalkan user 2026-11-03 karena
  // auto untuk akun utama memang sudah Crystal dulu, Greenstone hanya
  // untuk sisa energy / akun yang tidak lolos Crystal.
  const { address, token } = session;

  const positions = asArray(await api('GET', '/api/mining/positions', null, address, token), ['positions', 'items']);
  const active = positions.filter(p => p.status === 'active');
  if (active.length > 0) {
    const soonest = active.sort((a, b) => a.remainingSeconds - b.remainingSeconds)[0];
    console.log(`${tag} Active: ${active.length} position(s) | soonest done in ${soonest.remainingSeconds}s`);
  }

  const [locationsRaw, statsRaw] = await Promise.all([
    api('GET', '/api/mining/locations', null, address, token),
    api('GET', '/api/mining/stats', null, address, token),
  ]);
  const locations = expandLocations(asArray(locationsRaw, ['locations', 'items']));
  const stats = unwrap(statsRaw, ['stats']);
  if (locations.length === 0) {
    console.log(`${tag} [Lokasi] Respons locations kosong/tidak dikenal, keys: ${locationsRaw && typeof locationsRaw === 'object' ? Object.keys(locationsRaw).join(',') : typeof locationsRaw}`);
  }

  let energy = stats.energy;
  let started = 0;

  // DEBUG LOKASI: hanya tampilkan kolam yang ELIGIBLE, sesuai permintaan
  // user 2026-11-03 ("yang masih ke-lock buang aja"). Kolam yang ke-lock
  // / ke-skip (Ember, Frozen, Void, cave tanpa nama, dll) tidak ditampilkan
  // lagi, cuma dihitung di satu baris ringkas. locked di sini hanya info,
  // BUKAN alasan skip lagi (lihat komentar di pickLocations: POST manual
  // Crystal berhasil walau locations bilang locked:true, jadi Crystal
  // tetap tampil sebagai ELIGIBLE walau locked:true).
  {
    const statParts = [`energy: ${stats.energy}`, `miningPower: ${stats.miningPower}`, `pilihan energy: ${tierDisplayName(energyChoice)}`];
    if (stats.level !== undefined) statParts.push(`level: ${stats.level}`);
    console.log(`${tag} [Lokasi] Stats: ${statParts.join(' | ')}`);
    // Hanya kandidat tier pilihan yang ditampilkan (bukan semua tier),
    // supaya output tidak jadi 3x lebih panjang sejak ada low/medium/high.
    const display = pickLocations(locations, energy, stats.miningPower, energyChoice);
    display.forEach(l => {
      const rewardMax = l.rewardRanges?.GEMS?.max;
      // Locked / power belum cukup tapi tetap dicoba sekali (kasus
      // Crystal locked tapi POST jalan, Ember unlock tapi power kurang):
      // tandai "coba dulu" supaya tidak dikira pasti bisa. Kalau server
      // menolak, lokasi itu di-skip untuk sisa run akun ini (lihat
      // rejectedIds di bawah), tidak dicoba berulang tiap deploy.
      const cobaDulu = !!l.isLocked || (l.miningPowerRequired || 0) > (stats.miningPower || 0);
      console.log(`${tag} [Lokasi] ${l.name || '-'} (id: ${l.id}) | spot: ${l._spotType || '-'} (${l._spots || 0} kolam) | tier: ${l._tier || '-'} | locked: ${!!l.isLocked} | durasi: ${l.durationSeconds} | energyCost: ${l.energyCost} | powerRequired: ${l.miningPowerRequired} | rewardMax: ${rewardMax !== undefined ? rewardMax : '-'} | ELIGIBLE${cobaDulu ? ' (coba dulu)' : ''}`);
    });
    const skipped = locations.length - display.length;
    if (skipped > 0) console.log(`${tag} [Lokasi] ${skipped} lokasi/tier lain di-skip (tidak ditampilkan)`);
  }

  let warnedDefaultPayload = false;
  // Lokasi yang sudah ditolak server di run akun ini (mis. Molten Core
  // HTTP 400): jangan dicoba lagi di deploy berikutnya. Tanpa ini
  // kandidat teratas yang ditolak dicoba ulang terus tiap loop dan
  // log-nya spam "ditolak server" berulang-ulang.
  const rejectedIds = new Set();
  // Bentuk payload yang sudah terbukti diterima server di run ini.
  let preferredPayload = null;
  while (true) {
    const candidates = pickLocations(locations, energy, stats.miningPower, energyChoice)
      .filter(l => !rejectedIds.has(l.id ?? l.name));
    if (candidates.length === 0) {
      if (started === 0) console.log(`${tag} No location available (energy: ${energy})`);
      break;
    }
    // Deploy dengan retry khusus untuk error network ("fetch failed",
    // abort, timeout, dsb): error seperti itu di run user 2026-11-03
    // bikin mining berhenti setelah 1 posisi Crystal padahal energy
    // masih 80. Error dari server untuk satu kolam (mis. syarat power
    // ternyata tetap ditegakkan untuk Ember yang sudah unlock) TIDAK
    // langsung menghentikan mining lagi: coba kolam berikutnya di daftar
    // kandidat (turun ke Crystal, dst), baru berhenti kalau semua
    // kandidat ditolak server. Error network tetap menghentikan mining
    // karena itu masalah koneksi, bukan kolamnya.
    let deployedLoc = null;
    let deployedRes = null;
    let deployedPayload = null;
    let lastError = null;
    let networkFailed = false;
    for (const loc of candidates) {
      let deployed = false;
      // Payload pilihan: coba field pilihan yang paling mungkin dulu,
      // kalau server menolak (bukan network) coba varian field lain
      // sebelum pindah kolam. Payload terakhir selalu bentuk lama
      // { locationId } sebagai fallback.
      for (const payload of deployPayloads(loc, energyChoice, preferredPayload)) {
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            deployedRes = await api('POST', '/api/mining/positions', payload, address, token);
            deployedPayload = payload;
            deployed = true;
            break;
          } catch (e) {
            lastError = e;
            const isNetwork = /fetch failed|aborted|network|ECONN|ETIMEDOUT|socket hang up|timeout/i.test(e.message);
            if (!isNetwork) break;
            console.log(`${tag} Mining deploy gagal (percobaan ${attempt}/3): ${e.message} | retry dalam 5 detik...`);
            if (attempt < 3) await sleep(5000);
          }
        }
        if (deployed) break;
        if (lastError && /fetch failed|aborted|network|ECONN|ETIMEDOUT|socket hang up|timeout/i.test(lastError.message)) break;
        // Ditolak karena lokasinya (locked/power/level), bukan field
        // payload: varian lain percuma, langsung skip lokasi ini.
        if (lastError && isLocationRejection(lastError)) break;
      }
      if (deployed) {
        deployedLoc = loc;
        // Hanya payload pilihan yang terbukti diterima yang diingat;
        // payload polos { locationId } jangan jadi template, nanti
        // pilihan tier user hilang untuk kolam berikutnya.
        if (deployedPayload && Object.keys(deployedPayload).length > 1) preferredPayload = deployedPayload;
        break;
      }
      if (lastError && /fetch failed|aborted|network|ECONN|ETIMEDOUT|socket hang up|timeout/i.test(lastError.message)) {
        networkFailed = true;
        break;
      }
      // Semua varian payload (termasuk bentuk lama { locationId })
      // ditolak: lokasi ini di-skip untuk sisa run akun ini, alasannya
      // di-log lengkap dengan body server sekali saja.
      rejectedIds.add(loc.id ?? loc.name);
      console.log(`${tag} [Lokasi] ${loc.name} ditolak server: ${deployErrorText(lastError)} | skip lokasi ini, coba kolam berikutnya...`);
    }
    if (!deployedLoc) {
      console.log(`${tag} Mining stop: ${deployErrorText(lastError)}${networkFailed ? '' : ' (semua kandidat ditolak)'}`);
      break;
    }
    started++;
    // Kalau yang berhasil payload lama { locationId } saja, artinya server
    // menolak semua field pilihan: deploy jalan tapi tier-nya default
    // server, bukan pilihan user. Kasih tau sekali, jangan diam-diam.
    if (!warnedDefaultPayload && deployedPayload && Object.keys(deployedPayload).length === 1) {
      warnedDefaultPayload = true;
      console.log(`${tag} [Mining] Server menolak field pilihan energy, deploy pakai default server (bukan ${energyChoice})`);
    }
    const actualCost = deployedRes?.energyCost ?? deployedRes?.position?.energyCost ?? deployedRes?.data?.energyCost;
    if (typeof actualCost === 'number' && typeof deployedLoc.energyCost === 'number' && actualCost !== deployedLoc.energyCost) {
      console.log(`${tag} [Mining] energyCost server ${actualCost} beda dari locations ${deployedLoc.energyCost}, pakai angka server`);
    }
    const energyBefore = energy;
    energy -= (typeof actualCost === 'number' ? actualCost : (deployedLoc.energyCost || 0));
    // Kalau locations tidak membawa data pilihan, cost tier sebenarnya
    // tidak diketahui dari locations: ambil energy asli dari stats supaya
    // loop tidak salah hitung sisa. Sekalian buat bukti energy kepakai.
    if (deployedLoc._choiceId === undefined || typeof actualCost !== 'number') {
      try {
        const fresh = unwrap(await api('GET', '/api/mining/stats', null, address, token), ['stats']);
        if (typeof fresh.energy === 'number') energy = fresh.energy;
      } catch {}
    }
    if (energy < 0) energy = 0;
    const wantedTier = deployedLoc._tier || energyChoice;
    const serverTier = findTierInResponse(deployedRes);
    const payloadDesc = deployedPayload
      ? Object.entries(deployedPayload).filter(([k]) => k !== 'locationId').map(([k, v]) => `${k}=${v}`).join(', ') || 'locationId doang'
      : '-';
    console.log(`${tag} [⛏${started}] ${deployedLoc.name} | pilihan: ${tierDisplayName(wantedTier)} | payload: ${payloadDesc} | tier server: ${serverTier ? tierDisplayName(serverTier) : 'ga kebaca dari respons'} | energy kepakai: ${energyBefore - energy} | ${deployedLoc.durationSeconds}s | energy sisa: ${energy}`);
    // Terbukti server deploy tier lain (mis. pilih Deep Dive, yang jalan
    // Standard): berhenti di akun ini, jangan bakar sisa energy ke tier
    // yang salah berulang-ulang. Posisi yang barusan jalan ga bisa dibatalin.
    if (serverTier && serverTier !== wantedTier) {
      console.log(`${tag} [Mining] STOP akun ini: pilihan ${tierDisplayName(wantedTier)} tapi server deploy ${tierDisplayName(serverTier)}. Kabarin baris ini ke Muse biar field payload-nya dibenerin, jangan run semua akun dulu.`);
      break;
    }
    await randomDelay();
  }

  if (started > 0) console.log(`${tag} Total started: ${started} position(s)`);
}

// ─── TASK ─────────────────────────────────────────────────────────────────────
// questMode: 'daily' | 'weekly' | 'oneTime'
// One-time dicek dari GET /api/quests (field 'oneTime', bukan 'one_time'):
//  - tw_follow_bullshot : intent, follow @Bullshot911 di X, 300 / 150 XP
//                         (gerbangnya link X di Miner Center, sudah ditangani
//                         link-twitter di bawah; tidak ditemukan endpoint
//                         verify_follow di API publik, jadi polanya start+claim)
//  - tg_join_bullshot   : intent, join https://t.me/Bullshot9, 300 / 150 XP
//                         (TIDAK ada gerbang link Telegram di API publik:
//                         tidak ada field userTelegramLinked / tombol link
//                         Telegram, jadi TIDAK pakai sessions Telegram,
//                         polanya sama: start, tunggu delay, claim)
//  - dc_join_bullshot   : intent, join Discord, 300 / 150 XP (pola sama)
//  - tw_start_mining_tweet : verify_tweet, 450 / 225 XP
//                         (pakai tweetUrl seperti quest verify_tweet lainnya)
async function doTasks(session, tag, twitterHandle, questMode, twCreds, acctIdx) {
  const { address, token, user } = session;
  const refCode = user.refCode || REF_CODE;

  // Link twitter kalau belum
  if (twitterHandle && !user.twitterHandle) {
    try {
      const r = await api('POST', '/api/user/link-twitter', { twitterHandle }, address, token);
      console.log(`${tag} [Twitter] Linked: @${r.twitterHandle}`);
    } catch (e) {
      console.log(`${tag} [Twitter] Link failed: ${e.message}`);
    }
    await randomDelay();
  }

  // Get quests
  let raw;
  try {
    raw = await api('GET', '/api/quests', null, address, token);
  } catch (e) {
    console.log(`${tag} [Quest] GET failed: ${e.message}`);
    return;
  }

  const WHITELIST = {
    daily:  ['daily_miner_signin', 'tw_daily_engage'],
    weekly: ['weekly_miner_checkin'],
    oneTime: ['tw_follow_bullshot', 'tg_join_bullshot', 'dc_join_bullshot', 'tw_start_mining_tweet'],
  };

  const pool = raw[questMode] || [];

  const allowed = WHITELIST[questMode] || [];
  // Quest di luar whitelist (mis. Facebook/Instagram/TikTok yang baru
  // muncul 2026-12-15) TIDAK di-claim dan TIDAK di-link apa pun —
  // cuma di-log lengkap (id/title/status/actionType/reward) supaya
  // dari 1x run 1 akun ketahuan id aslinya, baru sesudah itu
  // diputuskan mau diotomatiskan gimana. Jangan hapus log ini
  // sebelum quest sosial itu masuk whitelist.
  pool.filter(q => !allowed.includes(q.id))
      .forEach(q => console.log(`${tag} [QuestBaru] ${q.id} | ${q.title || '-'} | status: ${q.status} | action: ${q.actionType || '-'} | reward: ${q.rewardGems ?? q.reward?.gems ?? '-'} GEMS / ${q.rewardXp ?? q.reward?.xp ?? '-'} XP`));
  // Field sosial di user object (kalau server ngirim): nunjukin
  // handle FB/IG/TikTok yang sudah ke-link di akun ini, atau kosong
  // kalau belum. Cuma dibaca, ga diubah.
  const socialFields = Object.entries(user || {})
    .filter(([k]) => /facebook|instagram|tiktok|social/i.test(k));
  if (socialFields.length) {
    console.log(`${tag} [Sosial] ${socialFields.map(([k, v]) => `${k}=${v ?? '-'}`).join(' | ')}`);
  }
  // Skip eksplisit: quest yang sudah selesai tidak dicoba lagi, cuma
  // ditulis Skip supaya jelas (bukan diam-diam hilang dari daftar).
  pool.filter(q => allowed.includes(q.id) && ['completed', 'claimed', 'done', 'finished'].includes(q.status))
      .forEach(q => console.log(`${tag} [Quest] Skip: ${q.title || q.id} sudah selesai (${q.status})`));
  const doable = pool.filter(q =>
    (allowed.includes(q.id) || (questMode === 'weekly' && q.actionType !== 'verify_tweet')) &&
    ['available', 'in_progress', 'started', 'ready', 'pending'].includes(q.status)
  );

  if (doable.length === 0) {
    const unknownCount = pool.filter(q => !allowed.includes(q.id)).length;
    console.log(`${tag} [Quest] Semua ${questMode} quest whitelist selesai${unknownCount ? ` (${unknownCount} quest baru di luar whitelist, lihat [QuestBaru] di atas, belum di-claim)` : ''}`);
    pool.filter(q => allowed.includes(q.id))
        .forEach(q => console.log(`${tag}   └ ${q.id}: ${q.status}`));
    return;
  }

  for (const quest of doable) {
    const qid = quest.id;
    // Retry khusus weekly: kalau satu quest gagal, coba ulang SAMPAI
    // BERHASIL sebelum pindah ke quest berikutnya (permintaan user
    // 2026-11-04: retry sekali tidak cukup). Mode lain tetap 1x
    // (retry network / 400 di dalam start/claim sudah ada). TweetUrl
    // dibuat di dalam percobaan, jadi retry weekly akan pakai URL baru —
    // itu tidak masalah karena claim 400 retry di dalam tetap pakai URL
    // yang sama untuk percobaan itu.
    // PERINGATAN: karena tidak ada batas percobaan untuk weekly, kalau
    // satu quest memang tidak mungkin berhasil (mis. syaratnya tidak
    // terpenuhi sama sekali), skrip akan terus mengulang quest itu dan
    // tidak pindah ke quest / akun berikutnya sampai user menghentikan
    // skrip (Ctrl+C).
    const unlimited = questMode === 'weekly';
    for (let attempt = 1; ; attempt++) {
    try {
      // Start hanya kalau masih available
      if (quest.status === 'available') {
        const started = await apiRetry('POST', '/api/quests/start', { questId: qid }, address, token, tag, `${quest.title} start`);
        const wait = (started.delaySeconds || started.secondsLeft || 10) + 2;
        console.log(`${tag} [Quest] Started: ${quest.title} | wait dilewati (server ${wait}s)`);
      } else {
        // Resume DULU langsung claim tanpa nunggu — itu penyebab 400 di
        // jalan pertama untuk quest tweet (dan kemungkinan quest lain):
        // server belum buka jendela claim-nya, claim ulang belakangan
        // dengan URL yang sama baru berhasil. Jadi Resume sekarang juga
        // nunggu dulu, sama seperti habis Start.
        const wait = (quest.delaySeconds || quest.secondsLeft || 10) + 2;
        console.log(`${tag} [Quest] Resume: ${quest.title} (${quest.status}) | wait dilewati (server ${wait}s)`);
      }

      // Handle verify_tweet quests (butuh tweet URL)
      let tweetUrl = '';
      if (quest.actionType === 'verify_tweet') {
        if (!session.username) {
          console.log(`${tag} [Quest] Skip ${quest.title} — no username`);
          break;
        }
        const randomId = Date.now().toString() + Math.floor(Math.random() * 9999).toString().padStart(4, '0');
        tweetUrl = `https://x.com/${session.username}/status/${randomId}`;
        console.log(`${tag} [Tweet] URL: ${tweetUrl}`);
      }

      // Claim, dengan satu retry khusus HTTP 400: kalau server menolak
      // karena jendela claim belum buka, tunggu 15 detik lalu coba lagi
      // dengan tweetUrl YANG SAMA (bukan URL acak baru — manual dengan
      // URL yang sama belakangan terbukti berhasil). Kalau retry kedua
      // juga 400, error-nya dilempar ke catch di bawah seperti dulu.
      // CD 12 detik antar claim: task pertama (mis. habis captcha) langsung claim,
      // task berikutnya nunggu sisa 12 detik sejak claim sebelumnya.
      if (session.lastClaimAt) {
        const sisa = 12000 - (Date.now() - session.lastClaimAt) + 500;
        if (sisa > 0) {
          console.log(`${tag} [Quest] CD claim, tunggu ${Math.ceil(sisa / 1000)}s sebelum claim ${quest.title}`);
          await sleep(sisa);
        }
      }
      let claimed;
      try {
        claimed = await apiRetry('POST', '/api/quests/claim', { questId: qid, tweetUrl }, address, token, tag, `${quest.title} claim`);
      } catch (e) {
        if (/400/.test(e.message)) {
          console.log(`${tag} [Quest] ${quest.title} claim 400, tunggu 15 detik lalu coba lagi dengan URL yang sama...`);
          await sleep(15000);
          claimed = await apiRetry('POST', '/api/quests/claim', { questId: qid, tweetUrl }, address, token, tag, `${quest.title} claim (retry 400)`);
        } else {
          throw e;
        }
      }
      session.lastClaimAt = Date.now();
      console.log(`${tag} [Quest] Claimed: ${quest.title} | +${claimed.reward?.gems || 0} GEMS +${claimed.reward?.xp || 0} XP`);
      break;
    } catch (e) {
      if (unlimited) {
        console.log(`${tag} [Quest] ${quest.title} gagal (percobaan ${attempt}): ${e.message} | retry quest ini sampai berhasil...`);
        await randomDelay();
      } else {
        console.log(`${tag} [Quest] ${quest.title} error (percobaan ${attempt}): ${e.message} | retry sampai berhasil...`);
        await sleep(12500); quest.status = 'in_progress';
      }
    }
    }
    await randomDelay();
  }
}

// ─── UPGRADE MINING ───────────────────────────────────────────────────────────
// Sumber terverifikasi: GET /api/upgrades (API publik, tanpa login).
// Daftar saat dicek (3 item, tier I saja):
//  - upg-power-1  : Mining Power I    | type miningPower    | +5  | biaya 250
//  - upg-energy-1 : Energy Capacity I | type energyCapacity | +20 | biaya 180
//                   (extra: baseCost 180, maxCapacity 320, currentCapacity 100)
//  - upg-speed-1  : Mining Speed I    | type miningSpeed    | +5  | biaya 350
// PENTING, jangan diasumsikan:
//  - API /api/upgrades TIDAK mengembalikan requiredLevel / unlockLevel /
//    minLevel / level maksimum, dan TIDAK melabeli mata uang cost.
//    Yang punya field levelRequired itu lokasi mining (mis. Crystal Cavern
//    level 4, Ember Mine level 8, Void Rift level 20), BUKAN upgrade.
//  - Endpoint beli TERVERIFIKASI dari Network tab user (bukan tebakan):
//    POST /api/upgrades/{id} TANPA body (Content-Length 0), dengan header
//    Authorization + X-Wallet-Address yang sama seperti api() di atas.
//    Contoh: POST /api/upgrades/upg-power-1 -> 200, success true,
//    "Successfully purchased Mining Power I!", user.miningPower +5.
//    PEMBELIAN BISA DIULANG dengan endpoint + id yang SAMA: pembelian
//    power ke-2 tetap POST /api/upgrades/upg-power-1, cost 250, +5 lagi
//    (power 7 -> 12, gems 3694.25 -> 3444.25 di test user). Jadi tidak ada
//    id tier II yang berubah — tiap klik beli = 1x increment.
//    PERHATIAN BIAYA: patokan biaya adalah cost dari GET /api/upgrades
//    per akun, BUKAN cost di respons beli. Contoh energy di test user:
//    GET cost 360 dan gems turun 360, padahal respons beli menulis cost
//    180. Karena itu log di bawah menampilkan GET cost + gems respons.
//  - Mode ini SEKARANG BENAR-BENAR MEMBELI: N x per upgrade terpilih per
//    akun, dengan N = pilihan "berapa kali" di menu mode 5 (default 1).
//    Pilih "Semua" = beli 3 upgrade (power, energy, speed) masing-
//    masing N x per akun. Jalankan dulu dengan scope 1 akun untuk test.
//    Total spend per akun = N x GET cost per upgrade terpilih.
//  - AKUN BEDA LEVEL: fungsi ini dipanggil per akun, dengan token akun itu
//    sendiri (lihat loop di main: satu akun gagal tidak menghentikan akun
//    lain). Jadi JANGAN hardcode satu ambang level global di menu / di sini.
//    Yang jadi patokan adalah daftar yang dikembalikan server untuk akun
//    itu: kalau satu tier belum muncul / belum eligible untuk akun itu,
//    akun itu di-skip untuk tier tersebut, akun lain yang sudah eligible
//    tetap jalan. Contoh perumpamaan level 5 -> tier B, level 8 -> tier A
//    BUKAN data terverifikasi, jadi tidak ditulis sebagai aturan di kode.
//  - BUKTI TEST LOGIN: Energy Capacity di satu akun tampil biaya 360 dan
//    maxCapacity 1980, padahal API publik 180 / 320. Artinya harga dan
//    kapasitas memang dinamis per akun — selalu pakai angka dari output
//    per akun, bukan angka menu / API publik.
async function doUpgrades(session, tag, upgradeType, repeatCount = 1) {
  // Jumlah pengulangan yang dipilih di menu; 1 = perilaku lama (1x).
  repeatCount = Math.max(1, parseInt(repeatCount) || 1);
  // Hasil per percobaan, dipakai ringkasan akhir di main(): { upgrade,
  // attempt, total, status: 'BERHASIL'|'GAGAL'|'SKIP', detail }.
  const results = [];
  const { address, token, user } = session;
  // Info level akun kalau server login mengembalikannya (kalau tidak ada,
  // baris ini tidak tampil — tidak diasumsikan).
  if (user) {
    const info = [];
    if (user.level !== undefined) info.push(`level: ${user.level}`);
    if (user.xp !== undefined) info.push(`xp: ${user.xp}`);
    if (user.gems !== undefined) info.push(`gems: ${user.gems}`);
    if (info.length > 0) console.log(`${tag} [Upgrade] Akun: ${info.join(' | ')}`);
  }

  let upgrades;
  try {
    upgrades = await api('GET', '/api/upgrades', null, address, token);
  } catch (e) {
    console.log(`${tag} [Upgrade] GET /api/upgrades failed: ${e.message}`);
    results.push({ upgrade: upgradeType, attempt: 0, total: repeatCount, status: 'GAGAL', detail: `GET /api/upgrades failed: ${e.message}` });
    return results;
  }
  if (!Array.isArray(upgrades)) upgrades = upgrades.upgrades || upgrades.items || [];
  // Simpan respons mentah saat login, supaya hasil test lewat skrip bisa
  // dicek: kalau respons login ternyata berisi field level / tier / beli
  // yang tidak ada di API publik, itu akan kelihatan di file ini.
  try { fs.appendFileSync('upgrades_debug.txt', `${address}|${JSON.stringify(upgrades)}\n`); } catch {}
  if (upgrades.length === 0) {
    console.log(`${tag} [Upgrade] Tidak ada upgrade dari /api/upgrades`);
    results.push({ upgrade: upgradeType, attempt: 0, total: repeatCount, status: 'SKIP', detail: 'Tidak ada upgrade dari /api/upgrades' });
    return results;
  }

  const LEVEL_FIELDS = ['requiredLevel', 'unlockLevel', 'minLevel', 'levelRequired', 'required_level', 'unlock_level'];
  const show = (u) => {
    const parts = [`${u.name || u.id} (${u.id})`, `type: ${u.type || '-'}`];
    if (u.increment !== undefined) parts.push(`+${u.increment}`);
    if (u.cost !== undefined) parts.push(`biaya: ${u.cost}`);
    for (const f of LEVEL_FIELDS) if (u[f] !== undefined) parts.push(`${f}: ${u[f]}`);
    if (u.level !== undefined) parts.push(`level: ${u.level}`);
    if (u.maxLevel !== undefined) parts.push(`maxLevel: ${u.maxLevel}`);
    if (u.maxCapacity !== undefined) parts.push(`maxCapacity: ${u.maxCapacity}`);
    if (u.currentCapacity !== undefined) parts.push(`currentCapacity: ${u.currentCapacity}`);
    if (u.isCapped !== undefined) parts.push(`isCapped: ${u.isCapped}`);
    console.log(`${tag} [Upgrade] ${parts.join(' | ')}`);
  };

  const list = upgradeType === 'all' ? upgrades : upgrades.filter(u => u.type === upgradeType);
  if (list.length === 0) {
    console.log(`${tag} [Upgrade] Skip akun ini: tidak ada upgrade type '${upgradeType}' di daftar akun ini (kemungkinan belum unlock untuk level akun ini). Akun lain tetap lanjut. Daftar lengkap akun ini:`);
    upgrades.forEach(show);
    results.push({ upgrade: upgradeType, attempt: 0, total: repeatCount, status: 'SKIP', detail: 'Tidak ada upgrade type ini di daftar akun ini (kemungkinan belum unlock)' });
    return results;
  }
  list.forEach(show);
  if (repeatCount > 1) {
    const est = list.map(u => `${u.name || u.id}: ${u.cost} x ${repeatCount} = ${u.cost !== undefined ? u.cost * repeatCount : '?'}`).join(', ');
    console.log(`${tag} [Upgrade] Jumlah beli: ${repeatCount}x per upgrade | Estimasi total: ${est}`);
  }

  // Beli: repeatCount x per upgrade terpilih, per akun. Gagal di satu
  // percobaan menghentikan pengulangan upgrade itu saja (mis. gems habis
  // / sudah capped, percobaan berikutnya pasti gagal juga), tapi tidak
  // menghentikan upgrade lain / akun lain (loop utama juga punya
  // try/catch per akun).
  for (const upg of list) {
    for (let n = 1; n <= repeatCount; n++) {
      try {
        const res = await api('POST', `/api/upgrades/${upg.id}`, null, address, token);
        const u = res.user || {};
        const stats = [];
        if (u.miningPower !== undefined) stats.push(`miningPower: ${u.miningPower}`);
        if (u.energyCapacity !== undefined) stats.push(`energyCapacity: ${u.energyCapacity}`);
        if (u.miningSpeed !== undefined) stats.push(`miningSpeed: ${u.miningSpeed}`);
        if (u.gems !== undefined) stats.push(`gems: ${u.gems}`);
        console.log(`${tag} [Upgrade] BOUGHT (${n}/${repeatCount}): ${upg.name || upg.id} | GET biaya: ${upg.cost} | ${res.message || 'success'}${stats.length ? ` | ${stats.join(' | ')}` : ''}`);
        results.push({ upgrade: upg.name || upg.id, attempt: n, total: repeatCount, status: 'BERHASIL', detail: stats.join(' | ') });
      } catch (e) {
        console.log(`${tag} [Upgrade] Buy failed (${n}/${repeatCount}): ${upg.name || upg.id} | ${e.message} | berhenti mengulang upgrade ini`);
        results.push({ upgrade: upg.name || upg.id, attempt: n, total: repeatCount, status: 'GAGAL', detail: e.message });
        break;
      }
      await randomDelay();
    }
  }
  return results;
}

// ─── SHOP / TRADE (MODE TERPISAH DARI UPGRADE) ───────────────────────────────
// Sistem BERBEDA dari /api/upgrades: ini beli alat (equipment) yang masuk
// inventory, bukan stat increment langsung.
// Endpoint TERVERIFIKASI dari Network tab user (bukan tebakan):
//   POST /api/shop/purchase  body: { itemId: "..." }  -> 200, success true
// Contoh terverifikasi: { itemId: "copper-turbo-drill" } -> Copper Turbo
// Drill (+15 Mining Power, 1000 GEMS), miningPower 12 -> 27,
// gems 3444.25 -> 2444.25.
// Daftar di bawah dari SS items user 2026-11-03; daftar ini MUNGKIN TIDAK
// LENGKAP dan harga/efek bisa berubah — yang jadi patokan beli adalah
// itemId yang dipilih di menu, dan respons server (gems/stat baru).
// Item yang masih terkunci untuk akun itu akan gagal di server (log
// Buy failed) dan tidak menghentikan akun lain. Item yang SUDAH DIMILIKI
// tidak perlu / tidak bisa dibeli ulang: tombolnya tidak bisa diklik dan
// bukan purchase lagi (info user 2026-11-03), jadi mode ini tetap 1x
// per item per jalan, tanpa pilihan pengulangan. TIDAK ADA pilihan "Semua"
// di mode ini, sengaja, supaya tidak belanja besar tanpa sengaja:
// total semua item di daftar ini > 50000 GEMS.
// Energy Pack itu consumable (+5 energy sekali pakai), bukan alat permanen.
const SHOP_ITEMS = [
  { id: 'rusty-pickaxe',     name: 'Rusty Pickaxe',     effect: '+0 Mining Power', price: 10 },
  { id: 'iron-pickaxe',      name: 'Iron Pickaxe',      effect: '+2 Mining Power', price: 100 },
  { id: 'energy-pack',       name: 'Energy Pack',       effect: '+5 energy (consumable)', price: 150 },
  { id: 'iron-drill',        name: 'Iron Drill',        effect: '+6 Mining Power', price: 350 },
  { id: 'copper-turbo-drill', name: 'Copper Turbo Drill', effect: '+15 Mining Power', price: 1000 },
  { id: 'ruby-laser',        name: 'Ruby Laser',        effect: '+35 Mining Power', price: 3500 },
  { id: 'cryo-plasma-drill', name: 'Cryo Plasma Drill', effect: '+80 Mining Power', price: 10000 },
  { id: 'void-annihilator',  name: 'Void Annihilator',  effect: '+200 Mining Power', price: 35000 },
];

async function doShop(session, tag, shopItem) {
  const { address, token, user } = session;
  if (!shopItem) { console.log(`${tag} [Shop] Tidak ada item terpilih`); return null; }

  // Cek saldo dari login dulu (kalau server login mengembalikannya).
  // Ini hanya pra-cek; keputusan akhir tetap di server saat POST.
  if (user && user.gems !== undefined && user.gems < shopItem.price) {
    console.log(`${tag} [Shop] Skip: gems ${user.gems} < harga ${shopItem.price} (${shopItem.name})`);
    return { item: shopItem.name, status: 'GAGAL', locked: false, detail: `gems ${user.gems} < harga ${shopItem.price}` };
  }

  // TIDAK ADA endpoint GET daftar shop yang terverifikasi, jadi status
  // lock hanya bisa ketahuan dari respons POST: kalau server menolak
  // karena terkunci, error-nya ditandai locked dan ditampilkan lengkap
  // di log + ringkasan akhir. Kalau sudah unlock dan berhasil, tidak
  // perlu detail tambahan di ringkasan.
  console.log(`${tag} [Shop] Beli: ${shopItem.name} (${shopItem.id}) | ${shopItem.effect} | harga: ${shopItem.price} GEMS`);
  try {
    const res = await api('POST', '/api/shop/purchase', { itemId: shopItem.id }, address, token);
    const u = res.user || {};
    const stats = [];
    if (u.miningPower !== undefined) stats.push(`miningPower: ${u.miningPower}`);
    if (u.energyCapacity !== undefined) stats.push(`energyCapacity: ${u.energyCapacity}`);
    if (u.miningSpeed !== undefined) stats.push(`miningSpeed: ${u.miningSpeed}`);
    if (u.energy !== undefined) stats.push(`energy: ${u.energy}`);
    if (u.gems !== undefined) stats.push(`gems: ${u.gems}`);
    console.log(`${tag} [Shop] BOUGHT: ${res.item?.name || shopItem.name} | ${stats.length ? stats.join(' | ') : (res.message || 'success')}`);
    return { item: res.item?.name || shopItem.name, status: 'BERHASIL', locked: false, detail: '' };
  } catch (e) {
    const locked = /lock|unlock|terkunci|belum terbuka|not unlocked|requires level|level required/i.test(e.message);
    if (locked) {
      console.log(`${tag} [Shop] TERKUNCI: ${shopItem.name} belum bisa dibeli akun ini | detail: ${e.message}`);
      return { item: shopItem.name, status: 'TERKUNCI', locked: true, detail: e.message };
    }
    console.log(`${tag} [Shop] Buy failed: ${shopItem.name} | ${e.message}`);
    return { item: shopItem.name, status: 'GAGAL', locked: false, detail: e.message };
  }
}

// ─── CLAIM MINING ─────────────────────────────────────────────────────────────
async function doClaim(session, tag) {
  const { address, token } = session;
  const positions = await api('GET', '/api/mining/positions', null, address, token);
  const claimable = positions.filter(p =>
    p.status === 'completed' || (p.remainingSeconds !== undefined && p.remainingSeconds <= 0)
  );

  if (claimable.length === 0) {
    const active = positions.filter(p => p.status === 'active');
    if (active.length > 0) {
      const s = active.sort((a, b) => a.remainingSeconds - b.remainingSeconds)[0];
      console.log(`${tag} Still mining: ${s.locationName} | ${s.remainingSeconds}s left`);
    } else {
      console.log(`${tag} Nothing to claim`);
    }
    return 0;
  }

  let totalGems = 0;
  for (const pos of claimable) {
    try {
      const res = await api('POST', `/api/mining/positions/${pos.id}/claim`, null, address, token);
      const gems = res.gemsEarned || 0;
      totalGems += gems;
      console.log(`${tag} Claimed: ${pos.locationName} | +${gems} GEMS | ${res.rewards?.join(', ')}`);
    } catch (e) {
      console.log(`${tag} Claim failed: ${e.message}`);
    }
    await sleep(500);
  }
  return totalGems;
}

// ─── STAT (MODE 7, hanya tampil, tidak mining / beli / claim) ─────────────
// Sumber: user dari login (gems, level, miningPower, energy,
// energyCapacity, miningSpeed) — field yang sama yang muncul di respons
// manual user. Kalau ada field yang kosong di login, dilengkapi dari
// GET /api/mining/stats; kalau itu juga gagal, tetap tampilkan yang ada
// dengan '-' untuk yang kosong, bukan berhenti.
async function doStat(session, tag) {
  const { address, token, user } = session;
  let u = { ...(user || {}) };
  try {
    const stats = await api('GET', '/api/mining/stats', null, address, token);
    if (stats) {
      for (const k of ['energy', 'energyCapacity', 'miningPower', 'miningSpeed', 'level', 'gems']) {
        if (u[k] === undefined && stats[k] !== undefined) u[k] = stats[k];
      }
    }
  } catch {}
  const show = (v) => (v === undefined || v === null ? '-' : v);
  const energy = u.energyCapacity !== undefined
    ? `${show(u.energy)} / ${show(u.energyCapacity)}`
    : `${show(u.energy)}`;
  console.log(`${tag} [Stat] ${address}`);
  console.log(`${tag} [Stat] Gems: ${show(u.gems)}`);
  console.log(`${tag} [Stat] Level: ${show(u.level)}`);
  console.log(`${tag} [Stat] Power: ${show(u.miningPower)}`);
  console.log(`${tag} [Stat] Energy: ${energy}`);
  console.log(`${tag} [Stat] Speed: ${show(u.miningSpeed)}`);
}

// ─── SPIN (MODE 8) ────────────────────────────────────────────────────────────
// Terverifikasi Network tab: GET /api/rewards/wheel -> { canSpin, spunToday,
// goal: { done, total }, resetSeconds, slices }, POST /api/rewards/wheel/spin
// body {} -> { sliceId, prize: { kind, amount } }. Spin sekali sehari dan
// dikunci oleh goal (task daily selesai). Spin ditolak 403 CAPTCHA_REQUIRED
// scope "wheel" -> ditangani api() (captcha manual, pass 180 detik).
// Kalau goal belum penuh / belum bisa spin, task daily dikerjakan dulu lewat
// doTasks('daily'), lalu status dicek lagi. Masih belum bisa -> spin ditunda.
const WHEEL_PATH = '/api/rewards/wheel';
const SPIN_PATH = '/api/rewards/wheel/spin';
async function doSpin(session, tag) {
  const { address, token } = session;
  const goalText = w => (w.goal ? `goal ${w.goal.done}/${w.goal.total}` : 'goal -');
  let wheel = await api('GET', WHEEL_PATH, null, address, token);
  if (wheel.spunToday) {
    console.log(`${tag} [Spin] Sudah spin hari ini | reset ${wheel.resetSeconds ?? '-'}s`);
    return;
  }
  const goalBelumPenuh = w => w.goal && w.goal.done < w.goal.total;
  if (!wheel.canSpin || goalBelumPenuh(wheel)) {
    console.log(`${tag} [Spin] Belum bisa spin (${goalText(wheel)}, canSpin: ${wheel.canSpin}), kerjakan task daily dulu...`);
    await doTasks(session, tag, session.username, 'daily', session.twCreds, session.acctIdx);
    await randomDelay();
    wheel = await api('GET', WHEEL_PATH, null, address, token);
    if (!wheel.canSpin || goalBelumPenuh(wheel)) {
      console.log(`${tag} [Spin] Masih belum bisa spin (${goalText(wheel)}, canSpin: ${wheel.canSpin}), spin ditunda`);
      return;
    }
  }
  console.log(`${tag} [Spin] SLICES: ${JSON.stringify(wheel.slices)}`);
  // Batas 5 sebagai pengaman; normalnya cuma 1 kali karena canSpin jadi false.
  for (let i = 1; i <= 5; i++) {
    try {
      const res = await api('POST', SPIN_PATH, {}, address, token);
      const prize = res?.prize ? `${res.prize.kind}${res.prize.amount !== undefined ? ' ' + res.prize.amount : ''}` : JSON.stringify(res).slice(0, 150);
      // Cocokkan sliceId dengan daftar slices dari GET wheel supaya kelihatan reward aslinya.
      const sl = (Array.isArray(wheel?.slices) ? wheel.slices : []).find(x => x && (x.id === res?.sliceId || x.sliceId === res?.sliceId));
      const slText = sl ? JSON.stringify(sl) : '-';
      console.log(`${tag} [Spin ${i}] ${res?.sliceId || '-'} | hadiah: ${prize} | slice: ${slText}`);
      console.log(`${tag} [Spin ${i}] RAW: ${JSON.stringify(res)}`);
    } catch (e) {
      console.log(`${tag} [Spin ${i}] berhenti: ${deployErrorText(e)}`);
      return;
    }
    await randomDelay();
    try {
      wheel = await api('GET', WHEEL_PATH, null, address, token);
      if (!wheel.canSpin) return;
    } catch { return; }
  }
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function prompt(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(res => rl.question(q, ans => { rl.close(); res(ans.trim()); }));
}

function selectKeys(keys, scope, from) {
  if (scope === '1') return [{ key: keys[from - 1], idx: from - 1 }];
  if (scope === '3') return keys.slice(from - 1).map((k, i) => ({ key: k, idx: from - 1 + i }));
  return keys.map((k, i) => ({ key: k, idx: i }));
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function main() {
  const keys = fs.readFileSync('wallet.txt', 'utf-8')
    .split('\n').map(l => l.trim()).filter(Boolean);

  const usernames = fs.existsSync('usn.txt')
    ? fs.readFileSync('usn.txt', 'utf-8').split('\n').map(l => l.trim().replace(/^@/, '')).filter(Boolean)
    : [];

  const akunList = parseAkun();

  console.log(`Wallets  : ${keys.length}`);
  console.log(`Usernames: ${usernames.length}`);
  console.log(`Akun tw  : ${akunList.length}`);

  // Pilih scope
  console.log(`\nAkun:`);
  console.log(`  1. 1 akun`);
  console.log(`  2. Semua`);
  console.log(`  3. From X to end`);
  const scope = await prompt('\nPilih (1/2/3): ');
  let from = 1;
  if (scope === '1') from = parseInt(await prompt(`Nomor akun (1-${keys.length}): `));
  else if (scope === '3') from = parseInt(await prompt(`Mulai dari nomor (1-${keys.length}): `));

  // Pilih mode
  console.log(`\nMode:`);
  console.log(`  1. Mining + Task`);
  console.log(`  2. Mining`);
  console.log(`  3. Claim`);
  console.log(`  4. Task`);
  console.log(`  5. Upgrade Mining`);
  console.log(`  6. Shop (Beli Alat Mining)`);
  console.log(`  7. Stat (Gems / Level / Power / Energy / Speed)`);
  console.log(`  8. Spin (task daily harus beres dulu)`);
  const mode = await prompt('\nPilih (1/2/3/4/5/6/7/8): ');
  if (!['1','2','3','4','5','6','7','8'].includes(mode)) { console.log('[!] Invalid'); return; }

  // Pilihan energy mining (mode 1/2 saja), vertikal. Enter = Deep Dive.
  let energyChoice = 'high';
  if (['1','2'].includes(mode)) {
    console.log(`\nEnergy mining:`);
    console.log(`  1. Quick Dig (paling kecil)`);
    console.log(`  2. Standard (tengah)`);
    console.log(`  3. Deep Dive (paling tinggi)`);
    const ec = await prompt('\nPilih (1/2/3, Enter = Deep Dive): ');
    energyChoice = ec === '1' ? 'low' : ec === '2' ? 'medium' : 'high';
  }

  // Pilih sub-mode task kalau mode 1 atau 4
  let questMode = null;
  if (['1','4'].includes(mode)) {
    console.log(`\nTask mode:`);
    console.log(`  1. Daily`);
    console.log(`  2. Weekly`);
    console.log(`  3. One-Time`);
    const tm = await prompt('\nPilih (1/2/3): ');
    questMode = tm === '2' ? 'weekly' : tm === '3' ? 'oneTime' : 'daily';
  }

  // Pilih sub-menu upgrade kalau mode 5 (satu jenis per pilihan, karena
  // tiap upgrade beda type dan efek — lihat doUpgrades).
  // Harga TIDAK ditulis di menu ini karena terbukti beda per akun saat
  // login (contoh test: Energy Capacity 360, bukan 180 di API publik).
  // Harga asli per akun selalu tampil di output mode 5.
  let upgradeType = null;
  let upgradeCount = 1;
  if (mode === '5') {
    console.log(`\nUpgrade mining:`);
    console.log(`  1. Mining Power`);
    console.log(`  2. Energy Capacity`);
    console.log(`  3. Mining Speed`);
    console.log(`  4. Semua (tampilkan semua upgrade)`);
    const um = await prompt('\nPilih (1/2/3/4): ');
    upgradeType = um === '2' ? 'energyCapacity' : um === '3' ? 'miningSpeed' : um === '4' ? 'all' : 'miningPower';
    // Berapa kali beli per upgrade terpilih, per akun. 1 = perilaku lama.
    // Beli ulang upgrade itu terverifikasi bisa (endpoint + id sama, +5
    // lagi per klik), jadi angka > 1 di sini memang sengaja mengulang.
    const uc = parseInt(await prompt('Berapa kali upgrade (1 = sekali, mis. 3 untuk +15 power): '));
    upgradeCount = Math.max(1, uc || 1);
  }

  // Pilih sub-menu shop kalau mode 6 (mode TERPISAH dari mode 5).
  // Satu item per pilihan, TANPA pilihan "Semua" — sengaja, supaya
  // tidak belanja puluhan ribu GEMS tanpa sengaja. Item yang masih
  // terkunci untuk akun itu akan gagal di server dan di-log, bukan
  // memaksa beli.
  let shopItem = null;
  if (mode === '6') {
    console.log(`\nShop (beli alat mining, 1 item per akun):`);
    SHOP_ITEMS.forEach((it, i) => console.log(`  ${i + 1}. ${it.name} (${it.effect}, ${it.price} GEMS)`));
    const sm = parseInt(await prompt(`\nPilih (1-${SHOP_ITEMS.length}): `));
    shopItem = SHOP_ITEMS[sm - 1] || null;
    if (!shopItem) { console.log('[!] Invalid shop item'); return; }
  }

  // Ambil selected
  const allSelected = selectKeys(keys, scope, from);

  const total = allSelected.length;
  let totalGems = 0;
  // Ringkasan akhir mode 5 / 6: { akun (nomor wallet.txt, 1-based),
  // address, ...hasil doUpgrades/doShop }.
  const upgradeSummary = [];
  const shopSummary = [];

  for (let i = 0; i < total; i++) {
    const { key, idx } = allSelected[i];
    const num = `[${i + 1}/${total}]`;

    // Login
    let s;
    try {
      s = await login(key);
      s.username = usernames[idx] || null;
      s.twCreds  = akunList[idx]  || null;
      s.acctIdx  = idx;
      console.log(`\n${num} ${s.address} | Energy: ${s.user.energy}/${s.user.energyCapacity} | Twitter: ${s.user.twitterHandle || '-'}`);
    } catch (e) {
      console.error(`${num} Login error: ${e.message}`);
      continue;
    }

    const tag = `${num}[${s.address.slice(0, 8)}...]`;

    // Action
    try {
      if (mode === '1') {
        await doMining(s, tag, energyChoice);
        await randomDelay();
        await doTasks(s, tag, s.username, questMode, s.twCreds, s.acctIdx);
      } else if (mode === '2') {
        await doMining(s, tag, energyChoice);
      } else if (mode === '3') {
        const gems = await doClaim(s, tag);
        totalGems += gems;
      } else if (mode === '4') {
        await doTasks(s, tag, s.username, questMode, s.twCreds, s.acctIdx);
      } else if (mode === '5') {
        const res5 = await doUpgrades(s, tag, upgradeType, upgradeCount) || [];
        res5.forEach(r => upgradeSummary.push({ akun: idx + 1, address: s.address, ...r }));
      } else if (mode === '6') {
        const res6 = await doShop(s, tag, shopItem);
        if (res6) shopSummary.push({ akun: idx + 1, address: s.address, ...res6 });
      } else if (mode === '7') {
        await doStat(s, tag);
      } else if (mode === '8') {
        await doSpin(s, tag);
      }
    } catch (e) {
      console.error(`${tag} Error: ${e.message}`);
    }

    if (i < total - 1) await accountDelay();
  }

  if (mode === '3') console.log(`\nTotal GEMS claimed: ${totalGems}`);

  // Ringkasan akhir upgrade: berhasil + gagal per akun + upgrade, supaya
  // langsung kelihatan akun mana yang gagal dan upgrade apa.
  if (upgradeSummary.length > 0) {
    const ok = upgradeSummary.filter(r => r.status === 'BERHASIL').length;
    const fail = upgradeSummary.filter(r => r.status !== 'BERHASIL').length;
    console.log(`\n=== RINGKASAN UPGRADE: ${ok} berhasil, ${fail} gagal/skip ===`);
    upgradeSummary.forEach(r => {
      const attempt = r.total > 1 || r.attempt > 0 ? ` (${r.attempt}/${r.total})` : '';
      console.log(`  Akun ${r.akun} (${r.address.slice(0, 8)}...): ${r.upgrade}${attempt} - ${r.status}${r.detail ? ` | ${r.detail}` : ''}`);
    });
  }

  // Ringkasan akhir shop: item yang masih terkunci ditampilkan lengkap
  // dengan detailnya, supaya jelas kenapa tidak bisa dibeli. Item yang
  // sudah unlock dan berhasil dibeli tidak perlu detail lagi.
  if (shopSummary.length > 0) {
    const ok = shopSummary.filter(r => r.status === 'BERHASIL').length;
    const locked = shopSummary.filter(r => r.status === 'TERKUNCI').length;
    console.log(`\n=== RINGKASAN SHOP: ${ok} berhasil, ${locked} terkunci ===`);
    shopSummary.forEach(r => {
      // Detail hanya untuk yang terkunci, sesuai permintaan: yang sudah
      // unlock / berhasil tidak perlu detail lagi di ringkasan.
      const detail = r.locked && r.detail ? ` | detail: ${r.detail}` : '';
      console.log(`  Akun ${r.akun} (${r.address.slice(0, 8)}...): ${r.item} - ${r.status}${detail}`);
    });
  }

  console.log(`\nDone.`);
}

main().catch(console.error);
