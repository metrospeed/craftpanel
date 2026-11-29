// Modrinth modpacks (.mrpack): search, pick a version or upload a pack, then
// install the loader it needs, download its server-side files and apply its
// overrides. Spec: https://support.modrinth.com/en/articles/8802351-modrinth-modpack-format-mrpack
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('./util/http');
const unzip = require('./util/unzip');
const { safeJoin } = require('./util/fsutil');
const { paths } = require('./config');

const API = 'https://api.modrinth.com/v2';
const q = (v) => encodeURIComponent(JSON.stringify(v));

// Loaders CraftPanel can run, keyed by the mrpack dependency name.
const LOADER_DEPS = { neoforge: 'neoforge', forge: 'forge', 'fabric-loader': 'fabric' };
const MODRINTH_LOADERS = ['neoforge', 'forge', 'fabric'];
// The spec only allows downloads from these hosts; anything else is refused.
const ALLOWED_HOSTS = ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com'];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function search({ query = '', offset = 0, sort = 'relevance' } = {}) {
  const facets = [['project_type:modpack'], MODRINTH_LOADERS.map((l) => `categories:${l}`), ['server_side!=unsupported']];
  const index = ['relevance', 'downloads', 'follows', 'newest', 'updated'].includes(sort) ? sort : 'relevance';
  const url = `${API}/search?query=${encodeURIComponent(query)}&facets=${q(facets)}&index=${index}&offset=${Number(offset) || 0}&limit=20`;
  const data = await http.getJson(url);
  return {
    total: data.total_hits,
    offset: data.offset,
    hits: data.hits.map((h) => ({
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      description: h.description,
      icon: h.icon_url,
      author: h.author,
      downloads: h.downloads,
      categories: h.display_categories || h.categories,
    })),
  };
}

async function versions(projectId) {
  const list = await http.getJson(`${API}/project/${encodeURIComponent(projectId)}/version?loaders=${q(MODRINTH_LOADERS)}`);
  return list.slice(0, 50).map((v) => ({
    id: v.id,
    name: v.name,
    number: v.version_number,
    type: v.version_type,
    date: v.date_published,
    gameVersions: v.game_versions,
    loaders: v.loaders.filter((l) => MODRINTH_LOADERS.includes(l)),
  }));
}

/** Metadata for a Modrinth pack version, enough to create the server before the pack is downloaded. */
async function describeVersion(versionId) {
  const v = await http.getJson(`${API}/version/${encodeURIComponent(versionId)}`);
  const type = MODRINTH_LOADERS.find((l) => v.loaders.includes(l));
  if (!type) throw httpError(400, `This modpack uses ${v.loaders.join(', ') || 'an unknown loader'}, which CraftPanel can't run`);
  const file = v.files.find((f) => f.primary && f.filename.endsWith('.mrpack')) || v.files.find((f) => f.filename.endsWith('.mrpack'));
  if (!file) throw httpError(400, 'This version has no .mrpack file');
  const project = await http.getJson(`${API}/project/${encodeURIComponent(v.project_id)}`).catch(() => ({}));
  return {
    type,
    mcVersion: v.game_versions[0],
    info: {
      source: 'modrinth',
      projectId: v.project_id,
      versionId: v.id,
      slug: project.slug || null,
      name: project.title || v.name,
      version: v.version_number,
      icon: project.icon_url || null,
    },
  };
}

function readIndex(file) {
  let raw;
  try {
    raw = unzip.readEntry(file, 'modrinth.index.json');
  } catch {
    throw httpError(400, 'Not a valid .mrpack file');
  }
  if (!raw) throw httpError(400, 'Not a Modrinth modpack (modrinth.index.json is missing)');
  let index;
  try {
    index = JSON.parse(raw.toString('utf8'));
  } catch {
    throw httpError(400, 'The modpack index is not valid JSON');
  }
  if (index.game !== 'minecraft' || !Array.isArray(index.files) || !index.dependencies?.minecraft) {
    throw httpError(400, 'The modpack index is not a Minecraft pack');
  }
  return index;
}

/** Which server type, Minecraft and loader version a pack needs. */
function loaderOf(index) {
  const deps = index.dependencies || {};
  const name = Object.keys(LOADER_DEPS).find((d) => deps[d]);
  if (!name) {
    if (deps['quilt-loader']) throw httpError(400, 'Quilt modpacks are not supported; pick a Fabric, Forge or NeoForge pack');
    throw httpError(400, 'Vanilla modpacks without a mod loader are not supported');
  }
  return { type: LOADER_DEPS[name], mcVersion: deps.minecraft, loader: deps[name] };
}

/** CraftPanel's loader id for a pack's loader version (Forge ids include the Minecraft version). */
async function loaderVersionId(type, mcVersion, loader) {
  if (type !== 'forge') return loader;
  const { forge } = require('./providers/forge');
  const list = await forge.loaderVersions(mcVersion).catch(() => []);
  const match = list.find((l) => l.id === `${mcVersion}-${loader}` || l.id.startsWith(`${mcVersion}-${loader}-`));
  return match ? match.id : `${mcVersion}-${loader}`;
}

/** Files from the index that belong on a server, with validated targets and download URLs. */
function serverFiles(index) {
  const out = [];
  for (const f of index.files) {
    if (f.env?.server === 'unsupported') continue;
    if (!f.path || !f.hashes?.sha1) throw httpError(400, `Modpack file ${f.path || '(unnamed)'} has no SHA-1 hash`);
    const url = (f.downloads || []).find((u) => {
      try {
        const parsed = new URL(u);
        return parsed.protocol === 'https:' && ALLOWED_HOSTS.includes(parsed.hostname);
      } catch {
        return false;
      }
    });
    if (!url) throw httpError(400, `Modpack file ${f.path} has no download from an allowed host`);
    out.push({ path: f.path, url, sha1: f.hashes.sha1, size: f.fileSize || 0 });
  }
  return out;
}

/** Keep an uploaded .mrpack until the install has used it. */
function adoptUpload(tmpFile) {
  const index = readIndex(tmpFile);
  const { type, mcVersion } = loaderOf(index);
  const file = path.join(paths.tmp, `modpack-${crypto.randomBytes(8).toString('hex')}.mrpack`);
  fs.renameSync(tmpFile, file);
  return {
    type,
    mcVersion,
    file,
    info: { source: 'file', name: index.name || 'Uploaded modpack', version: index.versionId || null },
  };
}

function discard(pack) {
  if (pack?.file) fs.rmSync(pack.file, { force: true });
}

/** Download the pack if needed and read its index. The returned file is temporary either way. */
async function fetchPack(pack, log) {
  if (pack.file) return { file: pack.file, index: readIndex(pack.file) };
  const v = await http.getJson(`${API}/version/${encodeURIComponent(pack.info.versionId)}`);
  const f = v.files.find((x) => x.primary && x.filename.endsWith('.mrpack')) || v.files.find((x) => x.filename.endsWith('.mrpack'));
  if (!f) throw new Error('This version has no .mrpack file');
  const file = path.join(paths.tmp, `modpack-${crypto.randomBytes(8).toString('hex')}.mrpack`);
  log(`Downloading modpack ${f.filename}...`);
  await http.download(f.url, file, { sha1: f.hashes?.sha1 });
  return { file, index: readIndex(file) };
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

/** Download the pack's server files into `dir` and apply overrides, then server-overrides. */
async function apply({ file, index }, dir, log) {
  // Resolve every target first so a pack with a path outside the server folder fails before downloading anything.
  const files = serverFiles(index).map((f) => ({ ...f, target: safeJoin(dir, f.path) }));
  const total = files.reduce((n, f) => n + f.size, 0);
  log(`Downloading ${files.length} modpack file(s)${total ? ` (${http.formatBytes(total)})` : ''}...`);
  let done = 0;
  await mapLimit(files, 6, async (f) => {
    await http.download(f.url, f.target, { sha1: f.sha1 });
    done++;
    if (done % 25 === 0 || done === files.length) log(`  ${done} / ${files.length} files`);
  });
  for (const prefix of ['overrides/', 'server-overrides/']) {
    const n = unzip.extract(file, dir, { prefix });
    if (n) log(`Applied ${n} file(s) from ${prefix.slice(0, -1)}.`);
  }
}

module.exports = {
  search,
  versions,
  describeVersion,
  readIndex,
  loaderOf,
  loaderVersionId,
  serverFiles,
  adoptUpload,
  discard,
  fetchPack,
  apply,
};
