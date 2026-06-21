# GooglePhotos-De-Duplicate

Find and remove duplicate **photos and videos** in Google Photos — runs entirely in
your browser console. No server, no OAuth, no Google Cloud project.

## Why a browser script (and not an API tool)

Google's official Photos Library API has **no delete endpoint**, so the only way to
actually delete is to drive the Photos **web** interface. This tool uses
[GPTK (Google Photos Toolkit)](https://github.com/xob0t/Google-Photos-Toolkit), which
exposes a global `gptkApi` over Photos' undocumented web API, for listing and trashing.

## How detection works (content-based — filenames/dates/EXIF are ignored)

| Pass | Targets | Signal |
|---|---|---|
| **A — exact** | byte-identical copies | Google's `dedupKey` |
| **B — re-encoded** | resized / re-compressed / screenshot copies | perceptual hash (dHash 8×8) of the pixels |
| **Videos** | duplicate clips | poster-frame hash **+ matching duration + aspect** |
| **Near-dup** | visually-similar | dHash within `CONFIG.hammingDistance` |

`CONFIG.hammingDistance` controls the near-duplicate threshold and **defaults to `0`**
(identical visual fingerprint — safest). Raising it to `1` catches light edits/crops but
also starts flagging burst/photoshoot frames, so values > 0 also enable a guard that only
deletes **smaller-resolution** copies (`nearDupOnlyDeleteSmaller`).

Thumbnails are fetched with `credentials:'include'` as blobs — the only way Google serves
real pixels cross-origin without tainting the canvas.

## Setup

1. **Back up first** via Google Takeout. Deletions go to **Trash, recoverable 60 days**.
2. Load GPTK on the page — either install Tampermonkey + GPTK, or inject it for the
   session (download the GPTK release `.user.js`, then `injectGPTK(<source>)`).
3. Open <https://photos.google.com> (logged in) → DevTools console → paste
   `gphotos-dedupe.js`. Confirm `gptkApi` exists.

## Run (in order — review before trashing)

```js
const items   = await gatherAllItems();          // page through the whole library
const records = await perceptualHashAll(items);  // hash every thumbnail (slow for big libraries)

const exact   = findExactDuplicates(items);      // Pass A
const photoG  = groupPhotos(records, items);     // Pass B + near-dup (uses CONFIG.hammingDistance)
const videoG  = groupVideos(records, items);     // duration-aware video dupes

await renderReview(photoG.groups);               // visual panel — GREEN=keep, RED=delete
// ...inspect, then:
const plan    = buildPlan([exact, photoG, videoG]);
await trash(plan, (d,t)=>console.log(`trashed ${d}/${t}`));
```

Then verify in **Photos → Trash** that only intended duplicates are there and one copy of
each group survived — then empty Trash yourself to reclaim storage.

## Configuration (`GPHOTOS_DEDUPE_CONFIG`)

| Key | Default | Meaning |
|---|---|---|
| `hammingDistance` | `0` | near-dup threshold (0 = exact visual; 1–4 = looser, more false positives) |
| `keep` | `highest-res` | which copy to keep per group (`highest-res` or `oldest`) |
| `thumbHeight` | `100` | thumbnail height used for hashing |
| `fetchConcurrency` | `40` | parallel thumbnail fetches |
| `trashBatchSize` | `200` | items per delete call |
| `videoDurationToleranceMs` | `500` | how close two videos' durations must be |
| `nearDupOnlyDeleteSmaller` | `true` | at distance > 0, only delete smaller-res copies |

## Caveats

- GPTK drives Google's **undocumented** web API; method/field names may change over time.
  If a call errors, check current GPTK docs and adjust names in `gphotos-dedupe.js`.
- Nothing is permanently deleted — items go to Trash. Emptying Trash is left to you.
- This is an unofficial personal tool; use on your own account at your own risk.
```
