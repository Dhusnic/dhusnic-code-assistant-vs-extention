#!/usr/bin/env bash
# Changes ONLY the extension's version: the version lines of package.json and package-lock.json, byte for byte
# otherwise (no reformatting). Nothing is built, signed or published.
#   ./set-version.sh 0.38.3        set an exact version
#   ./set-version.sh patch         bump patch (also: minor, major)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
[ $# -eq 1 ] || die "usage: set-version.sh <x.y.z | patch | minor | major>"
cd "$REPO"
node - "$1" <<'JS'
const fs = require('fs');
const arg = process.argv[2];
const cur = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
let next = arg;
if (/^(patch|minor|major)$/.test(arg)) {
  const [a, b, c] = cur.split(/[.-]/).map(Number);
  next = arg === 'major' ? `${a + 1}.0.0` : arg === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`;
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(next)) { console.error(`error: not a version: ${next}`); process.exit(1); }
// package.json: the first top-level "version" line. package-lock.json: the root entry and packages[""] entry.
const swap = (file, re, count) => {
  if (!fs.existsSync(file)) { return; }
  let n = 0;
  const out = fs.readFileSync(file, 'utf8').replace(re, (m, pre) => (n++ < count ? `${pre}"${next}"` : m));
  fs.writeFileSync(file, out);
};
swap('package.json', /^(\s{4}"version": )"[^"]*"/m, 1);
swap('package-lock.json', /^(\s{2,6}"version": )"[^"]*"/gm, 2);
console.log(`extension version: ${cur} -> ${next}`);
JS
