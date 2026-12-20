// DC-072: check or publish the template catalog.
//   npm run templates:check   validates every manifest and the lock; writes nothing (CI runs it)
//   npm run templates:lock    publishes new versions: appends their content hashes to catalog.lock.json.
//                             It never changes or removes a published hash; a changed version is refused.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildCatalog, CatalogError, contentHash, DEFAULT_CATALOG_DIR, LOCK_FORMAT, lockKey, readLock, readManifests } from '../../apps/api/src/modules/templates/catalog.ts';

const dir = DEFAULT_CATALOG_DIR;
const mode = process.argv[2];
const fail = (problems) => { for (const problem of problems) console.error(`  ${problem}`); process.exit(1); };

const { manifests, problems } = readManifests(dir);
if (problems.length) { console.error('Template manifests are invalid:'); fail(problems); }
const lock = readLock(dir);

if (mode === '--lock') {
  const added = [];
  const changed = [];
  for (const manifest of manifests) {
    const key = lockKey(manifest.slug, manifest.version);
    const hash = contentHash(manifest);
    if (!lock.versions[key]) { lock.versions[key] = hash; added.push(key); }
    else if (lock.versions[key] !== hash) changed.push(`${key}: published content changed; publish a new version instead`);
  }
  if (changed.length) { console.error('Refused:'); fail(changed); }
  const sorted = Object.fromEntries(Object.entries(lock.versions).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(path.join(dir, 'catalog.lock.json'), `${JSON.stringify({ format: LOCK_FORMAT, versions: sorted }, null, 2)}\n`);
  console.log(added.length ? `Published ${added.join(', ')}.` : 'Nothing new to publish.');
} else {
  try {
    const catalog = buildCatalog(manifests, lock);
    console.log(`Template catalog OK: ${catalog.packs.length} packs, ${manifests.length} published versions.`);
  } catch (error) {
    if (!(error instanceof CatalogError)) throw error;
    console.error('Template catalog is invalid:');
    fail(error.problems);
  }
}
