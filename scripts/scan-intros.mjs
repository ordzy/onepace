// node scripts/scan-intros.mjs                         Audit intros, outros and runtimes.
// node scripts/scan-intros.mjs --write                 Save all three in data.json.
// node scripts/scan-intros.mjs --durations-only --write  Leave intro and outro markers alone.
// node scripts/scan-intros.mjs --outros-only --write   Scan all episodes for outros only.
// Reference cuts start with the opening. Add a reference for each new song/edit.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const references = { TB01: 150, SA01: 150, ID02: 150, TASH01: 98, MF01: 145, PW01: 150, PW07: 150 };
// Reviewed start, end, and optional tolerance in seconds.
const reviewed = {
  ID01: [63.5, 212], MF02: [78.2, 222], MF06: [107, 251], MF10: [170, 315],
  PW06: [265, 415],
  PW08: [0, 150, 1.5] // 1.37 seconds of leading silence before the PW07 opening.
};
// Frame-verified outros (including episodes without an explicit caption marker).
const reviewedOutros = {
  FI01: 1775.7, FI02: 1641.45, FI03: 1566.2, FI15: 1624.5,
  WA95: 1183, // Auto-transcribed lyrics have no ending marker tag; frame-verified cut.
  EG01: 1403.277, EG02: 1348.597, EG03: 1740.072, EG04: 1823.155,
  EG05: 1956.329, EG06: 1174.882, EG07: 1914.913, EG08: 2013.762,
  EG09: 2087.794, EG10: 2077.909, EG11: 1807.931, EG12: 1629.795,
  EG13: 863.905, EG14: 2266.848, EG15: 1817.983, EG16: 1399.481,
  EG17: 1131.005, EG18: 1986.026, EG19: 1768.85, EG20: 1735.275,
  EG21: 1634.424, EG22: 1946.236, EG23: 1985.775
};

const OUTRO_MARKER = /[\[(]\s*(?:ending(?:\s+(?:theme|song))?|outro|end\s+credits?)\b[^\])]*[\])]/i;

export function detectOutro(vtt, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  let earliest = null;
  for (const block of vtt.split(/\r?\n\s*\r?\n/)) {
    const cue = block.match(/^(?:(\d+):)?(\d+):(\d+\.\d+) --> [^\n]*\n([\s\S]+)/m);
    if (!cue) continue;
    const text = cue[4].replace(/<[^>]*>/g, '');
    if (!OUTRO_MARKER.test(text)) continue;
    const start = Number(cue[1] || 0) * 3600 + Number(cue[2]) * 60 + Number(cue[3]);
    const tail = duration - start;
    if (start > 0 && tail >= 60 && tail <= 150 && (earliest === null || start < earliest)) {
      earliest = Math.round(start * 1000) / 1000;
    }
  }
  return earliest;
}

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

// Read just the MP4 box headers. Never accept a full movie when a server
// ignores Range. Jump past mdat when the index is at the end of the file.
async function readHeader(url, start) {
  const response = await fetch(url, {
    headers: { Range: `bytes=${start}-${start + 511}` }, signal: AbortSignal.timeout(15000)
  });
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range'));
  if (response.status !== 206 || !range || +range[1] !== start || +range[2] > start + 511) {
    await response.body?.cancel();
    if (!start && [403, 404].includes(response.status)) return null;
    throw new Error('Invalid video range (HTTP ' + response.status + ')');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== +range[2] - start + 1) throw new Error('Incomplete video range');
  return { start, bytes, size: Number(range[3]) };
}

function readTicks(data, offset) {
  const version = data[0];
  if (version !== 0 && version !== 1) throw new Error('Invalid MP4 timing header');
  const ticks = version ? Number(data.readBigUInt64BE(offset + 8)) : data.readUInt32BE(offset);
  if (!ticks || !Number.isSafeInteger(ticks) || (!version && ticks === 0xffffffff)) {
    throw new Error('Missing MP4 duration');
  }
  return ticks;
}

export async function videoDuration(url) {
  let chunk = await readHeader(url, 0);
  if (!chunk) return null;
  let requests = 1;
  async function* children({ start, end }) {
    for (let pos = start; pos + 8 <= end;) {
      // A 64-bit box header plus the first 36 bytes of timing data.
      if (pos < chunk.start || Math.min(pos + 52, end) > chunk.start + chunk.bytes.length) {
        if (++requests > 24) throw new Error('Too many MP4 header requests');
        chunk = await readHeader(url, pos);
      }
      const bytes = chunk.bytes.subarray(pos - chunk.start);
      let size = bytes.readUInt32BE(0);
      const header = size === 1 ? 16 : 8;
      if (size === 1) size = Number(bytes.readBigUInt64BE(8));
      else if (size === 0) size = end - pos;
      if (size < header || !Number.isSafeInteger(size) || pos + size > end) throw new Error('Invalid MP4 box');
      yield { type: bytes.toString('ascii', 4, 8), start: pos + header, end: pos + size, data: bytes.subarray(header, size) };
      pos += size;
    }
  }
  async function child(parent, type) {
    for await (const box of children(parent)) if (box.type === type) return box;
    throw new Error('Missing MP4 box: ' + type);
  }

  // A chapter track can outlast the picture (PW06), and some episodes put
  // audio first. Only use the video track, including any presentation edits.
  const movie = await child({ start: 0, end: chunk.size }, 'moov');
  const mvhd = (await child(movie, 'mvhd')).data;
  const timescale = mvhd.readUInt32BE(mvhd[0] === 1 ? 20 : 12);
  for await (const track of children(movie)) {
    if (track.type !== 'trak') continue;
    const media = await child(track, 'mdia');
    const handler = await child(media, 'hdlr');
    if (handler.data.toString('ascii', 8, 12) !== 'vide') continue;
    const mdhd = (await child(media, 'mdhd')).data;
    const tkhd = (await child(track, 'tkhd')).data;
    const scale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
    if (!timescale || !scale) throw new Error('Invalid video timescale');
    const mediaSeconds = readTicks(mdhd, 16) / scale;
    const presented = readTicks(tkhd, 20) / timescale;
    // Prefer frame precision when the only difference is rounding to movie ticks.
    const seconds = Math.abs(presented - mediaSeconds) < 1 / timescale ? mediaSeconds : presented;
    return Math.round(seconds * 1e6) / 1e6;
  }
  throw new Error('Missing video track');
}

// Replace only the changed fields, preserving indentation, escaped text, BOM
// and line endings. Reordered episodes are identified by their actual URLs.
export function formatCatalog(raw, catalog) {
  const episodes = new Map(catalog.arcs.flatMap(a => a.episodes).filter(ep => ep.url).map(ep => [ep.url, ep]));
  const updated = raw.replace(/^([ \t]*)\{(\r?\n)([ \t]+)"ep":[\s\S]*?^\1\}/gm,
    (block, _, newline, indent) => {
      const previous = JSON.parse(block);
      const ep = episodes.get(previous.url);
      if (!ep) return block;
      for (const key of ['outroStart', 'intro', 'duration']) {
        if (ep[key] === undefined || isDeepStrictEqual(previous[key], ep[key])) continue;
        const value = JSON.stringify(ep[key]);
        if (key in previous) {
          // An existing intro can be null, inline, or a multi-line {start, end}.
          const pattern = new RegExp(`^(${indent}"${key}": +)(?:\\{[^{}]*\\}|[^,\\r\\n]+)`, 'm');
          block = block.replace(pattern, (_, prefix) => prefix + value);
        } else {
          const candidates = key === 'duration'
            ? ['intro', 'outroStart', 'url']
            : key === 'intro' ? ['outroStart', 'url'] : ['embeddedCaptions', 'dualAudio', 'url'];
          const before = candidates.find(name => block.includes(indent + '"' + name + '":')) || 'url';
          const line = indent + '"' + key + '":' + (key === 'duration' ? '  ' : ' ') + value + ',';
          block = block.replace(indent + '"' + before + '":', match => line + newline + match);
        }
      }
      return block;
    });
  if (!isDeepStrictEqual(JSON.parse(updated.replace(/^\uFEFF/, '')), catalog)) throw new Error('Unexpected catalog format');
  return updated;
}

export async function scan({ file = new URL('../data.json', import.meta.url), write = false, durationsOnly = false, outrosOnly = false } = {}) {
  const raw = await readFile(file, 'utf8');
  const catalog = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const tracks = new Map();
  const id = ep => new URL(ep.url).pathname.split('/').pop().replace(/\.mp4$/i, '');
  // Preserve chapter and frame timings measured directly from the RS, FI, PH, DR, ZO, WC, RE, WA and EG videos (RE01, WA01, WA31, WA32, WA87, EG01 and EG02 have no skip).
  const measured = ep => /^(?:RE01|WA01|WA31|WA32|WA87|EG01|EG02)$/.test(id(ep)) || (ep.intro && /^(?:RS|FI|PH|ZO|WC|RE|WA|EG)\d{2}$|^DR\d{2,3}$/.test(id(ep)));
  const episodes = catalog.arcs.flatMap(a => a.episodes).filter(e => e.url);
  let available = 0, unavailable = 0, changed = 0;
  const failures = [];
  for (let i = 0; i < episodes.length; i += 6) {
    await Promise.all(episodes.slice(i, i + 6).map(async ep => {
      let duration;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          duration = await videoDuration(ep.url);
          break;
        } catch (error) {
          if (attempt === 2) {
            failures.push(id(ep));
            console.warn(id(ep), error.message, '— keeping existing duration');
            return;
          }
          await delay(300 * 2 ** attempt);
        }
      }
      if (duration === null) {
        unavailable++;
        console.warn(id(ep), 'Video unavailable, keeping existing timings');
        return;
      }
      available++;
      if (ep.duration !== duration) {
        ep.duration = duration;
        changed++;
      }
      console.log(id(ep), 'Duration', ep.duration + 's');
      if (durationsOnly || (!outrosOnly && measured(ep))) return;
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
  if (!outrosOnly) {
    const themes = Object.entries(references)
      .filter(([name]) => tracks.has(name))
      .map(([name, duration]) => ({ name, duration, sample: phrases(tracks.get(name), duration - 5) }));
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
    }
  }
  if (!durationsOnly) {
    for (const ep of episodes) {
      const name = id(ep);
      if (!tracks.has(name)) continue;
      const known = reviewedOutros[name];
      const detected = detectOutro(tracks.get(name), ep.duration);
      const outro = known ?? detected;
      if (outro !== null && outro > 0 && outro < ep.duration) {
        console.log(name, `Outro ${outro}s (${known !== undefined ? 'reviewed' : 'caption marker'})`);
        ep.outroStart = outro;
      } else if (ep.outroStart !== undefined) {
        console.warn(name, `No outro marker found — keeping existing outroStart ${ep.outroStart}s`);
      }
    }
  }
  console.log(`Durations: ${available} measured, ${changed} changed, ${unavailable} unavailable, ${failures.length} failed.`);
  if (write) {
    const updated = formatCatalog(raw, catalog);
    if (updated !== raw) {
      if (await readFile(file, 'utf8') !== raw) throw new Error('Catalog changed during scan. Rerun before writing.');
      await writeFile(file, updated);
    }
  }
  if (failures.length) throw new Error('Could not read video metadata for ' + failures.join(', '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await scan({
    write: process.argv.includes('--write'),
    durationsOnly: process.argv.includes('--durations-only'),
    outrosOnly: process.argv.includes('--outros-only')
  });
}
