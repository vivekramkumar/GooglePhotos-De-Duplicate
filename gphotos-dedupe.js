/*
 * gphotos-dedupe.js — find & remove duplicate photos/videos in Google Photos,
 * running entirely in your browser console. Personal utility, no server, no OAuth.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * WHY THIS APPROACH
 *   Google's official Photos Library API has NO delete endpoint, so the only way
 *   to actually delete is to drive the Photos *web* interface. This script uses
 *   GPTK (Google Photos Toolkit) — which exposes a global `gptkApi` over Photos'
 *   undocumented web API — for listing and trashing.
 *
 * DETECTION IS CONTENT-BASED (missing/wrong filenames, dates, EXIF don't matter):
 *   Pass A — exact duplicates:          group by Google's `dedupKey`.
 *   Pass B — re-encoded/resized copies: perceptual hash (dHash) of the pixels.
 *   Videos — duration-aware:            poster-frame hash + matching duration + aspect.
 *   Near-dup — visually-similar:        dHash within `CONFIG.hammingDistance`
 *                                       (default 0 = exact visual match).
 *
 * Thumbnails are fetched with `credentials:'include'` as blobs (the only way Google
 * serves the real pixels cross-origin without tainting the canvas).
 * ───────────────────────────────────────────────────────────────────────────
 *
 * SETUP
 *   1. BACK UP FIRST (Google Takeout). Deletions go to Trash, recoverable 60 days.
 *   2. Get GPTK loaded on the page. Either:
 *        a) install Tampermonkey + GPTK (https://github.com/xob0t/Google-Photos-Toolkit), OR
 *        b) inject it once for this session — see injectGPTK() at the bottom.
 *   3. Open https://photos.google.com (logged in) → DevTools console → paste this file.
 *   4. Confirm `gptkApi` exists.
 *
 * USAGE (run in order; REVIEW before trashing)
 *   const items   = await gatherAllItems();
 *   const records = await perceptualHashAll(items);     // hashes every thumbnail
 *
 *   const exact   = findExactDuplicates(items);          // Pass A
 *   const photoG  = groupPhotos(records, items);         // Pass B + near-dup (CONFIG.hammingDistance)
 *   const videoG  = groupVideos(records, items);         // duration-aware video dupes
 *
 *   await renderReview(photoG.groups);                   // visual review panel (or videoG.groups)
 *   const plan    = buildPlan([exact, photoG, videoG]);  // merge + de-dupe + keeper
 *   await trash(plan);                                   // moves to Trash
 */

/* eslint-disable no-console */

const CONFIG = {
  // Near-duplicate threshold in dHash Hamming distance.
  //   0  = identical visual fingerprint (safest; the recommended default)
  //   1  = catches light edits/crops/re-compressions, but also burst/photoshoot frames
  //   2-4 = looser still; high false-positive risk — review every group
  hammingDistance: 0,

  thumbHeight: 100,          // px height of the thumbnail we hash
  fetchConcurrency: 40,      // parallel thumbnail fetches
  trashBatchSize: 200,       // items per moveItemsToTrash call
  pageDelayMs: 150,          // politeness delay between library pages

  keep: 'highest-res',       // which copy to keep per group: 'highest-res' | 'oldest'
  aspectTolerance: 0.02,     // max |w/h difference| to consider same shape
  videoDurationToleranceMs: 500, // videos must match within this to be a dup

  // For near-dup (hammingDistance > 0) only delete copies SMALLER than the keeper.
  // Same-resolution near matches are usually distinct burst/photoshoot frames.
  nearDupOnlyDeleteSmaller: true,
};

// ── helpers ────────────────────────────────────────────────────────────────
function assertGptk() {
  if (typeof gptkApi === 'undefined' || !window.gptkApi) {
    throw new Error('gptkApi not found. Install/inject GPTK first (see injectGPTK).');
  }
  if (window.gptkCore) window.gptkCore.isProcessRunning = true; // GPTK guards on this flag
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mapLimit(arr, limit, fn, onProgress) {
  const out = new Array(arr.length);
  let i = 0, done = 0;
  const workers = Array.from({ length: Math.min(limit, arr.length) }, async () => {
    while (i < arr.length) {
      const idx = i++;
      out[idx] = await fn(arr[idx], idx);
      if (onProgress && (++done % 250 === 0)) onProgress(done, arr.length);
    }
  });
  await Promise.all(workers);
  return out;
}

function popcountBig(x) { let d = 0; while (x) { d += Number(x & 1n); x >>= 1n; } return d; }
const hamming = (a, b) => popcountBig(a ^ b);
const aspect = (it) => (it.resHeight ? it.resWidth / it.resHeight : 0);
function pickKeeper(group) {
  const arr = [...group];
  if (CONFIG.keep === 'oldest') return arr.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))[0];
  return arr.sort((a, b) => (b.resWidth * b.resHeight - a.resWidth * a.resHeight) || ((a.timestamp || 0) - (b.timestamp || 0)))[0];
}

// ── step 1: gather the whole library ─────────────────────────────────────────
// Paginates by both timestamp and pageId, exactly like GPTK's own library loop.
async function gatherAllItems(onProgress) {
  assertGptk();
  const items = [];
  let nextPageId = null, nextTs = null, done = false;
  do {
    const page = await gptkApi.getItemsByTakenDate(nextTs, null, nextPageId);
    nextPageId = page?.nextPageId ?? null;
    const got = page?.items?.length || 0;
    if (got) items.push(...page.items);
    nextTs = (page && page.lastItemTimestamp != null) ? page.lastItemTimestamp - 1 : null;
    if (!nextPageId && !got) done = true;
    if (!nextPageId && !nextTs) done = true;
    if (onProgress) onProgress(items.length);
    await sleep(CONFIG.pageDelayMs);
  } while (!done);
  console.log(`[gather] ${items.length} items. Sanity-check this against your library size.`);
  return items;
}

// ── Pass A: exact duplicates via dedupKey ────────────────────────────────────
function findExactDuplicates(items) {
  const byKey = new Map();
  for (const it of items) {
    if (!it.dedupKey) continue;
    (byKey.get(it.dedupKey) || byKey.set(it.dedupKey, []).get(it.dedupKey)).push(it);
  }
  const groups = [...byKey.values()].filter((g) => g.length > 1)
    .map((g) => { const keep = pickKeeper(g); return { keep, drop: g.filter((x) => x.mediaKey !== keep.mediaKey) }; });
  console.log(`[passA] ${groups.length} exact-duplicate groups.`);
  return { kind: 'exact', groups };
}

// ── perceptual hashing (dHash 8x8) of every thumbnail ────────────────────────
async function dHash(thumbBase) {
  const r = await fetch(thumbBase + `=h${CONFIG.thumbHeight}`, { cache: 'force-cache', credentials: 'include', signal: AbortSignal.timeout(12000) });
  if (!r.ok) return null;
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = url; });
  const HS = 8, c = document.createElement('canvas'); c.width = HS + 1; c.height = HS;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, HS + 1, HS);
  URL.revokeObjectURL(url);
  const p = x.getImageData(0, 0, HS + 1, HS).data;
  let hash = 0n;
  for (let y = 0; y < HS; y++) for (let xx = 0; xx < HS; xx++) {
    const a = (y * (HS + 1) + xx) * 4, b = (y * (HS + 1) + xx + 1) * 4;
    const g1 = 0.299 * p[a] + 0.587 * p[a + 1] + 0.114 * p[a + 2];
    const g2 = 0.299 * p[b] + 0.587 * p[b + 1] + 0.114 * p[b + 2];
    if (g1 > g2) hash |= 1n << BigInt(y * HS + xx);
  }
  return hash;
}

// Returns Map<mediaKey, { item, hash }> for every hashable item.
async function perceptualHashAll(items) {
  const hashable = items.filter((it) => it.thumb);
  console.log(`[hash] hashing ${hashable.length} thumbnails @ concurrency ${CONFIG.fetchConcurrency}...`);
  const recs = new Map();
  let errors = 0;
  await mapLimit(hashable, CONFIG.fetchConcurrency, async (it) => {
    try { const h = await dHash(it.thumb); if (h !== null) recs.set(it.mediaKey, { item: it, hash: h }); else errors++; }
    catch { errors++; }
  }, (d, t) => console.log(`[hash] ${d}/${t}`));
  console.log(`[hash] done — ${recs.size} hashed, ${errors} errors.`);
  return recs;
}

// ── Pass B + near-dup: group PHOTOS by dHash within CONFIG.hammingDistance ────
function groupPhotos(records, items) {
  const photos = items.filter((it) => (it.duration || 0) === 0 && records.has(it.mediaKey))
    .map((it) => ({ ...it, hash: records.get(it.mediaKey).hash }))
    .filter((p) => p.hash !== 0n); // drop blank-hash images

  // bucket by aspect ratio so coincidental hash collisions across shapes don't merge
  const buckets = new Map();
  for (const p of photos) { const k = aspect(p).toFixed(2); (buckets.get(k) || buckets.set(k, []).get(k)).push(p); }

  const groups = [];
  const D = CONFIG.hammingDistance;
  for (const arr of buckets.values()) {
    if (D === 0) {
      // exact-hash fast path
      const byHash = new Map();
      for (const p of arr) { const k = p.hash.toString(); (byHash.get(k) || byHash.set(k, []).get(k)).push(p); }
      for (const g of byHash.values()) if (g.length > 1) groups.push(g);
    } else {
      // greedy clustering within distance D
      const used = new Array(arr.length).fill(false);
      for (let i = 0; i < arr.length; i++) {
        if (used[i]) continue;
        const g = [arr[i]]; used[i] = true;
        for (let j = i + 1; j < arr.length; j++) {
          if (!used[j] && hamming(arr[i].hash, arr[j].hash) <= D) { g.push(arr[j]); used[j] = true; }
        }
        if (g.length > 1) groups.push(g);
      }
    }
  }
  const review = groups.map((g) => { const keep = pickKeeper(g); return { keep, drop: g.filter((x) => x.mediaKey !== keep.mediaKey) }; });
  console.log(`[photos] ${review.length} groups at distance ${D}.`);
  return { kind: 'photo', groups: review };
}

// ── Videos: duration-aware grouping of poster frames ─────────────────────────
function groupVideos(records, items) {
  const vids = items.filter((it) => (it.duration || 0) > 0 && records.has(it.mediaKey))
    .map((it) => ({ ...it, hash: records.get(it.mediaKey).hash }));
  // bucket by duration (rounded to nearest second) to limit comparisons
  const buckets = new Map();
  for (const v of vids) { const k = Math.round(v.duration / 1000); (buckets.get(k) || buckets.set(k, []).get(k)).push(v); }
  const groups = [];
  const D = Math.max(CONFIG.hammingDistance, 6); // videos tolerate looser poster match because duration anchors it
  for (const arr of buckets.values()) {
    const used = new Array(arr.length).fill(false);
    for (let i = 0; i < arr.length; i++) {
      if (used[i]) continue;
      const g = [arr[i]]; used[i] = true;
      for (let j = i + 1; j < arr.length; j++) {
        if (used[j]) continue;
        if (Math.abs(arr[i].duration - arr[j].duration) <= CONFIG.videoDurationToleranceMs &&
            Math.abs(aspect(arr[i]) - aspect(arr[j])) < CONFIG.aspectTolerance &&
            hamming(arr[i].hash, arr[j].hash) <= D) { g.push(arr[j]); used[j] = true; }
      }
      if (g.length > 1) groups.push(g);
    }
  }
  const review = groups.map((g) => { const keep = pickKeeper(g); return { keep, drop: g.filter((x) => x.mediaKey !== keep.mediaKey) }; });
  console.log(`[videos] ${review.length} video-duplicate groups.`);
  return { kind: 'video', groups: review };
}

// ── visual review panel (renders thumbnails in the page) ─────────────────────
async function renderReview(groups, show = 24) {
  const sample = [...groups].sort((a, b) => b.drop.length - a.drop.length).slice(0, show);
  document.getElementById('__gpd_review')?.remove();
  const host = document.createElement('div'); host.id = '__gpd_review';
  Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: 2147483647, overflow: 'auto', background: '#111', color: '#eee', font: '12px system-ui', padding: '12px' });
  host.innerHTML = `<div style="font:600 14px system-ui;margin-bottom:8px">Review — biggest ${sample.length} of ${groups.length} groups · GREEN=keep · RED=delete</div>`;
  document.body.appendChild(host);
  const thumb = async (base) => { try { const r = await fetch(base + '=h95', { cache: 'force-cache', credentials: 'include' }); return URL.createObjectURL(await r.blob()); } catch { return ''; } };
  for (const g of sample) {
    const row = document.createElement('div');
    Object.assign(row.style, { display: 'flex', gap: '6px', alignItems: 'center', padding: '4px 0', borderBottom: '1px solid #333' });
    for (const { o, keep } of [{ o: g.keep, keep: true }, ...g.drop.map((o) => ({ o, keep: false }))]) {
      const cell = document.createElement('div'); cell.style.textAlign = 'center';
      const im = document.createElement('img'); im.src = await thumb(o.thumb);
      Object.assign(im.style, { height: '95px', border: '3px solid ' + (keep ? '#2ecc71' : '#e74c3c'), borderRadius: '4px' });
      const cap = document.createElement('div'); cap.style.fontSize = '9px';
      cap.textContent = `${o.resWidth}×${o.resHeight}` + (o.duration ? ` · ${Math.round(o.duration / 1000)}s` : '');
      cell.appendChild(im); cell.appendChild(cap); row.appendChild(cell);
    }
    host.appendChild(row);
  }
  return { rendered: sample.length, totalGroups: groups.length };
}
function closeReview() { document.getElementById('__gpd_review')?.remove(); }

// ── build a de-duplicated delete plan across passes ──────────────────────────
function buildPlan(passes) {
  const del = new Map(); // mediaKey -> item
  for (const pass of passes) {
    for (const grp of pass.groups) {
      const keep = grp.keep;
      for (const d of grp.drop) {
        if (pass.kind === 'photo' && CONFIG.hammingDistance > 0 && CONFIG.nearDupOnlyDeleteSmaller) {
          if (d.resWidth * d.resHeight >= keep.resWidth * keep.resHeight) continue; // keep same/larger res near-matches
        }
        if (d.dedupKey) del.set(d.mediaKey, d);
      }
    }
  }
  const items = [...del.values()];
  console.log(`[plan] ${items.length} unique items to trash.`);
  return { items };
}

// ── delete (move to Trash), batched ──────────────────────────────────────────
async function trash(plan, onProgress) {
  assertGptk();
  const keys = plan.items.map((it) => it.dedupKey);
  for (let i = 0; i < keys.length; i += CONFIG.trashBatchSize) {
    await gptkApi.moveItemsToTrash(keys.slice(i, i + CONFIG.trashBatchSize));
    if (onProgress) onProgress(Math.min(i + CONFIG.trashBatchSize, keys.length), keys.length);
    await sleep(300);
  }
  console.log(`[trash] ${keys.length} moved to Trash. Verify in Photos > Trash, then empty it to reclaim storage.`);
}

// ── optional: inject GPTK for this session (no Tampermonkey install) ──────────
// Paste the GPTK release source (google_photos_toolkit.user.js) as `gptkSource`.
function injectGPTK(gptkSource) {
  window.unsafeWindow = window;
  if (typeof window.GM_registerMenuCommand !== 'function') window.GM_registerMenuCommand = function () {};
  (0, eval)(gptkSource); // defines window.gptkApi / gptkCore / gptkApiUtils
  return { gptkApi: typeof window.gptkApi };
}

Object.assign(globalThis, {
  GPHOTOS_DEDUPE_CONFIG: CONFIG,
  gatherAllItems, findExactDuplicates, perceptualHashAll,
  groupPhotos, groupVideos, renderReview, closeReview, buildPlan, trash, injectGPTK,
});
console.log(`gphotos-dedupe loaded (hammingDistance=${CONFIG.hammingDistance}). Start: const items = await gatherAllItems();`);
