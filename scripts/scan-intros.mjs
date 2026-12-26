// Run "node scripts/scan-intros.mjs" to audit, add --write to update data.json.
// Reference cuts start with the opening. Add a reference for each new song/edit.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const references = { TB01: 150, SA01: 150, ID02: 150, TASH01: 98, MF01: 145, PW01: 150, PW07: 150 };
// Reviewed start, end, and optional tolerance in seconds.
const reviewed = {
  ID01: [63.5, 212], MF02: [78.2, 222], MF06: [107, 251], MF10: [170, 315],
  PW06: [265, 415],
  PW08: [0, 150, 1.5] // 1.37 seconds of leading silence before the PW07 opening.
};

export function phrases(vtt, limit = Infinity) {
  const words = [];
  for (const block of vtt.split(/\r?\n\s*\r?\n/)) {
    const cue = block.match(/^(?:(\d+):)?(\d+):(\d+\.\d+) --> [^\n]*\n([\s\S]+)/m);
    if (!cue) continue;
    const time = Number(cue[1] || 0) * 3600 + Number(cue[2]) * 60 + Number(cue[3]);
    if (time >= limit) break;
    // The Post-War song has Japanese lyrics with inconsistent word spacing.
    for (const word of cue[4].replace(/<[^>]*>/g, '').toLowerCase().match(/[a-z]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []) {
      words.push({ time, word });
    }
  }
  const result = new Map();
  for (let i = 0; i + 3 < words.length; i++) {
    const key = words.slice(i, i + 4).map(w => w.word).join(' ');
    if (!result.has(key)) result.set(key, words[i].time);
  }
  return result;
}

export function detect(track, themes) {
  let best = null;
  for (const { name, duration, sample } of themes) {
    const matches = [];
    for (const [key, time] of sample) {
      if (track.has(key)) matches.push({ time, delta: track.get(key) - time });
    }
    // Require a consistent offset across the song, not just a shared chorus.
    matches.sort((a, b) => a.delta - b.delta);
    if (matches.length < 20) continue;
    const center = matches[Math.floor(matches.length / 2)].delta;
    const aligned = matches.filter(m => Math.abs(m.delta - center) <= 3);
    if (aligned.length < Math.max(20, sample.size * 0.25) || aligned.length <= (best?.score || 0)) continue;
    const times = aligned.map(m => m.time);
    if (Math.max(...times) - Math.min(...times) < duration * 0.55) continue;
    const offset = aligned[Math.floor(aligned.length / 2)].delta;
    if (offset < -1) continue;
    const start = offset < 0.5 ? 0 : Math.round(offset * 10) / 10;
    best = { name, start, end: start + duration, score: aligned.length };
  }
  return best;
}

// The two playback files share one timeline and one set of intro markers.
export function introCaptions(src) {
  const url = new URL(src);
  const original = url.pathname.replace(/^\/japanese\//, '/');
  url.pathname = '/subtitles' + original.replace(/\.mp4$/i, '.en.vtt');
  url.search = '';
  return url;
}

async function scan() {
  const file = new URL('../data.json', import.meta.url);
  const raw = await readFile(file, 'utf8');
  const catalog = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const tracks = new Map();
  const id = ep => new URL(ep.url).pathname.split('/').pop().replace(/\.mp4$/i, '');
  // Preserve chapter and frame timings measured directly from the RS, FI, PH, DR, ZO, WC, RE and WA videos (RE01, WA01, WA31, WA32 and WA87 have no skip).
  const measured = ep => /^(?:RE01|WA01|WA31|WA32|WA87)$/.test(id(ep)) || (ep.intro && /^(?:RS|FI|PH|ZO|WC|RE|WA)\d{2}$|^DR0\d{1,2}$/.test(id(ep)));
  const episodes = catalog.arcs.flatMap(a => a.episodes).filter(e => e.url && !measured(e));
  for (let i = 0; i < episodes.length; i += 6) {
    await Promise.all(episodes.slice(i, i + 6).map(async ep => {
      const url = introCaptions(ep.url);
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      // S3 can return 403 for a missing object when the viewer cannot list the bucket.
      if (response.status === 403 || response.status === 404) {
        console.warn(id(ep), 'Captions unavailable (' + response.status + '), keeping existing timing');
        return;
      }
      if (!response.ok) throw new Error(url + ' returned ' + response.status);
      const text = await response.text();
      if (!text.startsWith('WEBVTT') || phrases(text).size < 20) throw new Error('Invalid captions for ' + id(ep));
      tracks.set(id(ep), text);
    }));
  }
  const themes = Object.entries(references)
    .filter(([name]) => tracks.has(name))
    .map(([name, duration]) => ({ name, duration, sample: phrases(tracks.get(name), duration - 5) }));
  const results = new Map();
  for (const ep of episodes) {
    const name = id(ep);
    if (!tracks.has(name)) continue;
    const hit = detect(phrases(tracks.get(name)), themes);
    if (!hit && themes.length < Object.keys(references).length) {
      console.warn(name, 'Incomplete reference set, keeping existing timing');
      continue;
    }
    const cut = reviewed[name];
    let intro = null;
    if (hit) {
      const [start, end] = cut && Math.abs(cut[0] - hit.start) <= (cut[2] ?? 1) ? cut : [hit.start, hit.end];
      intro = { start, end };
    }
    console.log(name, intro ? `${intro.start}–${intro.end}s (${hit.name}, ${hit.score} matches)` : 'No known intro — review, skip disabled');
    ep.intro = intro;
    results.set(ep.url, intro);
  }
  if (!process.argv.includes('--write')) return;
  // Keep existing formatting, including BOM and CRLF. Verify before replacing the catalog.
  const updated = raw.replace(/^( *)(?:"intro": [^\r\n]+,\r?\n *)?("url": +"(https:[^"]+)")(\r?\n)/gm,
    (line, spaces, url, key, newline) => results.has(key)
      ? spaces + '"intro": ' + JSON.stringify(results.get(key)) + ',' + newline + spaces + url + newline
      : line);
  const parsed = JSON.parse(updated.replace(/^\uFEFF/, ''));
  const { isDeepStrictEqual } = await import('node:util');
  if (!isDeepStrictEqual(parsed, catalog)) throw new Error('Unexpected catalog format');
  await writeFile(file, updated);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await scan();
