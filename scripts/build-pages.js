const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'pages-dist');
const RUNTIME_FILES = ['index.html', 'style.css', 'app.js', 'stations.json', 'tracklists.json', '_headers'];
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.svg']);
const FORBIDDEN_EXTENSIONS = new Set(['.webm', '.exe', '.txt', '.md', '.log']);

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST, 'covers'), { recursive: true });

for (const file of RUNTIME_FILES) {
  const source = path.join(ROOT, file);
  if (!fs.existsSync(source)) throw new Error('Missing runtime file: ' + file);
  fs.copyFileSync(source, path.join(DIST, file));
}

const coverDir = path.join(ROOT, 'covers');
const covers = fs
  .readdirSync(coverDir)
  .filter((file) => IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase()));
for (const file of covers) {
  fs.copyFileSync(path.join(coverDir, file), path.join(DIST, 'covers', file));
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(DIST);
const forbidden = files.filter((file) => {
  const rel = path.relative(DIST, file).split(path.sep).join('/');
  const ext = path.extname(rel).toLowerCase();
  return (
    rel.endsWith('.info.json') ||
    FORBIDDEN_EXTENSIONS.has(ext) ||
    rel.startsWith('audio/') ||
    rel.startsWith('.commandcode/') ||
    rel.startsWith('scripts/')
  );
});
if (forbidden.length) {
  throw new Error('Forbidden files in Pages artifact:\n' + forbidden.join('\n'));
}

const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
const largest = files
  .map((file) => [path.relative(DIST, file).split(path.sep).join('/'), fs.statSync(file).size])
  .sort((a, b) => b[1] - a[1])[0];

console.log(
  'Pages artifact ready: ' + files.length + ' files, ' + bytes + ' bytes (' +
    (bytes / 1024 / 1024).toFixed(2) + ' MiB); largest ' + largest[0] + ' = ' +
    (largest[1] / 1024 / 1024).toFixed(2) + ' MiB'
);
console.log('Output: ' + DIST);
