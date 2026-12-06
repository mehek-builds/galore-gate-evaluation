import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const banned = [
  [/as any\b/, 'as any'],
  [/@ts-ignore\b/, '@ts-ignore'],
  [/@ts-expect-error\b/, '@ts-expect-error'],
  [/as unknown\b/, 'as unknown'],
];

function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

const hits = [];
for (const path of files('src')) {
  if (path === 'src/units.ts' || path.endsWith('src/wasm-core.ts')) continue;
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    for (const [pattern, label] of banned) {
      if (pattern.test(line)) hits.push(`${path}:${index + 1} ${label}`);
    }
  });
}
if (hits.length) {
  console.error(hits.join('\n'));
  process.exit(1);
}
console.log('no unchecked casts in src');
