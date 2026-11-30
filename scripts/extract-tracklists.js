const fs = require('fs');
const path = require('path');

// Optional utility: build tracklists.json from yt-dlp-style .info.json files.
// Usage: node scripts/extract-tracklists.js [audioDir] [stations.json] [tracklists.json]
// The utility only reads metadata; it never modifies audio files.

const ROOT = path.resolve(__dirname, '..');
const AUDIO_DIR = path.resolve(ROOT, process.argv[2] || 'audio');
const STATIONS_PATH = path.resolve(ROOT, process.argv[3] || 'stations.json');
const OUTPUT_PATH = path.resolve(ROOT, process.argv[4] || 'tracklists.json');
const TIMESTAMP_LINE = /^\s*(\d{1,3}):(\d{2})(?::(\d{2}))?\s+(.+?)\s*$/;

function parseDescription(description) {
  if (typeof description !== 'string') return [];
  const tracks = [];
  for (const line of description.split(/\r?\n/)) {
    const match = line.match(TIMESTAMP_LINE);
    if (!match) continue;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] === undefined ? null : Number(match[3]);
    let start;
    if (third === null) {
      if (second >= 60) continue;
      start = first * 60 + second;
    } else {
      if (second >= 60 || third >= 60) continue;
      start = first * 3600 + second * 60 + third;
    }
    const title = match[4].trim();
    if (title) tracks.push({ start: start, title: title });
  }
  return tracks.sort((a, b) => a.start - b.start);
}

function extractChapters(data) {
  const chapters = Array.isArray(data.chapters) ? data.chapters : [];
  return chapters
    .map((chapter) => ({
      start: Number(chapter && chapter.start_time),
      title: chapter && typeof chapter.title === 'string' ? chapter.title : '',
    }))
    .filter((track) => Number.isFinite(track.start) && track.start >= 0 && track.title)
    .sort((a, b) => a.start - b.start);
}

function findInfoFile(station, infoFiles) {
  const basename = String(station.audio || '').split('/').pop().split('?')[0].split('#')[0];
  const stem = basename.replace(/\.(webm|mp3|m4a|ogg|opus)$/i, '');
  const exact = stem + '.info.json';
  if (infoFiles.includes(exact)) return exact;
  const prefix = String(station.id).padStart(2, '0') + ' - ';
  return infoFiles.find((file) => file.startsWith(prefix)) || null;
}

function main() {
  if (!fs.existsSync(AUDIO_DIR)) {
    console.log('No audio directory found at ' + AUDIO_DIR + '; leaving tracklists.json unchanged.');
    return;
  }
  const infoFiles = fs
    .readdirSync(AUDIO_DIR)
    .filter((file) => file.toLowerCase().endsWith('.info.json'));
  if (!infoFiles.length) {
    console.log('No .info.json files found in ' + AUDIO_DIR + '; leaving tracklists.json unchanged.');
    return;
  }
  const stations = JSON.parse(fs.readFileSync(STATIONS_PATH, 'utf8'));
  if (!Array.isArray(stations)) throw new Error('stations.json must contain an array');

  const output = {};
  let matched = 0;
  let total = 0;
  for (const station of stations) {
    const infoFile = findInfoFile(station, infoFiles);
    let tracks = [];
    if (infoFile) {
      matched += 1;
      const data = JSON.parse(fs.readFileSync(path.join(AUDIO_DIR, infoFile), 'utf8'));
      tracks = extractChapters(data);
      if (!tracks.length) tracks = parseDescription(data.description);
    }
    output[String(station.id)] = tracks;
    total += tracks.length;
  }

  if (!matched) {
    console.log('No station matched a metadata file; leaving tracklists.json unchanged.');
    return;
  }
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log('Wrote ' + OUTPUT_PATH + ': ' + matched + ' matched stations, ' + total + ' tracks.');
}

main();
