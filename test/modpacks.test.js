const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const modpacks = require('../src/modpacks');
const http = require('../src/util/http');

/** Minimal stored (uncompressed) zip writer; the panel's reader doesn't check CRCs. */
function writeZip(file, entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, cdBuf, eocd]));
}

const mod = (p, extra = {}) => ({
  path: p,
  hashes: { sha1: 'a'.repeat(40) },
  downloads: [`https://cdn.modrinth.com/data/x/${path.basename(p)}`],
  fileSize: 10,
  ...extra,
});

test('loaderOf maps mrpack dependencies to server types', () => {
  assert.deepEqual(modpacks.loaderOf({ dependencies: { minecraft: '1.20.1', 'fabric-loader': '0.15.11' } }), {
    type: 'fabric',
    mcVersion: '1.20.1',
    loader: '0.15.11',
  });
  assert.equal(modpacks.loaderOf({ dependencies: { minecraft: '1.21.1', neoforge: '21.1.77' } }).type, 'neoforge');
  assert.equal(modpacks.loaderOf({ dependencies: { minecraft: '1.20.1', forge: '47.3.0' } }).type, 'forge');
  assert.throws(() => modpacks.loaderOf({ dependencies: { minecraft: '1.20.1', 'quilt-loader': '0.26.0' } }), /Quilt/);
  assert.throws(() => modpacks.loaderOf({ dependencies: { minecraft: '1.20.1' } }), /without a mod loader/);
});

test('serverFiles skips client-only files and refuses other hosts', () => {
  const files = modpacks.serverFiles({
    files: [mod('mods/both.jar'), mod('mods/client.jar', { env: { client: 'required', server: 'unsupported' } }), mod('mods/opt.jar', { env: { server: 'optional' } })],
  });
  assert.deepEqual(files.map((f) => f.path), ['mods/both.jar', 'mods/opt.jar']);
  assert.throws(() => modpacks.serverFiles({ files: [mod('mods/x.jar', { downloads: ['https://evil.example/x.jar'] })] }), /allowed host/);
  assert.throws(() => modpacks.serverFiles({ files: [mod('mods/x.jar', { downloads: ['http://cdn.modrinth.com/x.jar'] })] }), /allowed host/);
});

test('apply downloads server files and layers overrides then server-overrides', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'craftpanel-modpack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'server');
  fs.mkdirSync(dir);
  const index = {
    formatVersion: 1,
    game: 'minecraft',
    name: 'Test Pack',
    dependencies: { minecraft: '1.20.1', 'fabric-loader': '0.15.11' },
    files: [mod('mods/server.jar'), mod('mods/client.jar', { env: { client: 'required', server: 'unsupported' } })],
  };
  const pack = path.join(root, 'pack.mrpack');
  writeZip(pack, {
    'modrinth.index.json': JSON.stringify(index),
    'overrides/config/a.toml': 'from-overrides',
    'overrides/config/b.toml': 'common',
    'server-overrides/config/a.toml': 'from-server-overrides',
    'client-overrides/options.txt': 'client',
  });
  const fetched = [];
  t.mock.method(http, 'download', async (url, dest) => {
    fetched.push(url);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'jar');
    return dest;
  });

  assert.equal(modpacks.readIndex(pack).name, 'Test Pack');
  await modpacks.apply({ file: pack, index: modpacks.readIndex(pack) }, dir, () => {});

  assert.deepEqual(fetched, ['https://cdn.modrinth.com/data/x/server.jar']);
  assert.ok(fs.existsSync(path.join(dir, 'mods/server.jar')));
  assert.ok(!fs.existsSync(path.join(dir, 'mods/client.jar')));
  assert.equal(fs.readFileSync(path.join(dir, 'config/a.toml'), 'utf8'), 'from-server-overrides');
  assert.equal(fs.readFileSync(path.join(dir, 'config/b.toml'), 'utf8'), 'common');
  assert.ok(!fs.existsSync(path.join(dir, 'options.txt')));
  assert.ok(!fs.existsSync(path.join(dir, 'modrinth.index.json')));
});

test('apply refuses files outside the server folder before downloading', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftpanel-modpack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const download = t.mock.method(http, 'download', async () => {});
  const index = { files: [mod('mods/ok.jar'), mod('../escape.jar')] };
  await assert.rejects(modpacks.apply({ file: null, index }, dir, () => {}), /outside the server directory/);
  assert.equal(download.mock.callCount(), 0);
});

test('readIndex rejects archives that are not Modrinth packs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftpanel-modpack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const zip = path.join(dir, 'curseforge.zip');
  writeZip(zip, { 'manifest.json': '{}' });
  assert.throws(() => modpacks.readIndex(zip), /modrinth\.index\.json is missing/);
  const notZip = path.join(dir, 'x.mrpack');
  fs.writeFileSync(notZip, 'hello');
  assert.throws(() => modpacks.readIndex(notZip), /Not a valid \.mrpack/);
});
