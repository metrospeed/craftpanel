const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftpanel-mcp-'));
process.env.CP_DATA_DIR = dataDir;
after(() => {
  require('../src/store').saveNow(); // flush the debounced write before deleting the folder
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const express = require('express');
const store = require('../src/store');
const auth = require('../src/auth');
const mcp = require('../src/mcp');

store.load();
const admin = auth.createUser({ username: 'admin', password: 'password1', admin: true });
const player = auth.createUser({ username: 'player', password: 'password1', servers: ['survival'] });
const server = (id, name) => ({ id, name, type: 'paper', mcVersion: '1.21.4', memoryMb: 2048, port: 25566, backup: {}, installState: 'installed' });
store.db.servers.push(server('survival', 'Survival'), server('creative', 'Creative'));
fs.mkdirSync(path.join(dataDir, 'servers', 'survival'), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'servers', 'survival', 'server.properties'), 'difficulty=easy\nmax-players=20\n');

const call = (ctx, method, params, id = 1) => mcp.handle({ jsonrpc: '2.0', id, method, params }, ctx);
const ctxFor = (user, opts) => {
  const { token } = auth.createToken(user, opts);
  return { ...auth.fromBearer({ headers: { authorization: `Bearer ${token}` } }), raw: token };
};
const text = (reply) => reply.result.content[0].text;

test('initialize negotiates the protocol version', async () => {
  const ctx = ctxFor(admin);
  assert.equal((await call(ctx, 'initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion, '2025-03-26');
  const r = await call(ctx, 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(r.result.protocolVersion, '2025-11-25');
  assert.ok(r.result.capabilities.tools);
  assert.equal(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx), null);
});

test('tools follow the user and the token access', async () => {
  const names = async (ctx) => (await call(ctx, 'tools/list')).result.tools.map((t) => t.name);
  const full = await names(ctxFor(admin));
  assert.ok(full.includes('create_server') && full.includes('send_command'));

  const user = await names(ctxFor(player));
  assert.ok(user.includes('send_command') && !user.includes('create_server'));

  const readOnly = ctxFor(admin, { readOnly: true });
  const ro = await names(readOnly);
  assert.ok(ro.includes('list_servers') && ro.includes('system_info'));
  assert.ok(!ro.includes('send_command') && !ro.includes('write_file'));
  const denied = await call(readOnly, 'tools/call', { name: 'write_file', arguments: { server: 'survival', path: 'x', content: '' } });
  assert.equal(denied.error.code, -32602);
});

test('users only see and touch their own servers', async () => {
  const ctx = ctxFor(player);
  const list = JSON.parse(text(await call(ctx, 'tools/call', { name: 'list_servers', arguments: {} })));
  assert.deepEqual(list.map((s) => s.id), ['survival']);

  const other = await call(ctx, 'tools/call', { name: 'get_properties', arguments: { server: 'creative' } });
  assert.equal(other.result.isError, true);

  const props = JSON.parse(text(await call(ctx, 'tools/call', { name: 'get_properties', arguments: { server: 'survival' } })));
  assert.equal(props.difficulty, 'easy');

  const escape = await call(ctx, 'tools/call', { name: 'read_file', arguments: { server: 'survival', path: '../creative/x' } });
  assert.equal(escape.result.isError, true);

  const memory = await call(ctx, 'tools/call', { name: 'update_server_settings', arguments: { server: 'survival', settings: { memoryMb: 9000 } } });
  assert.match(text(memory), /Only administrators/);
});

test('servers can be found by name and properties edited', async () => {
  const ctx = ctxFor(admin);
  const r = await call(ctx, 'tools/call', {
    name: 'set_properties',
    arguments: { server: 'SURVIVAL', properties: { difficulty: 'hard', 'server-port': 1 } },
  });
  assert.match(text(r), /Updated difficulty.*Ignored.*server-port/);
  const file = fs.readFileSync(path.join(dataDir, 'servers', 'survival', 'server.properties'), 'utf8');
  assert.match(file, /difficulty=hard/);
  assert.doesNotMatch(file, /server-port=1\b/);
});

test('the HTTP endpoint needs a valid token', async (t) => {
  const app = express();
  app.use(express.json());
  app.use('/mcp', mcp.router);
  const srv = app.listen(0);
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/mcp`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

  const anon = await fetch(url, { method: 'POST', headers, body });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get('www-authenticate'), /Bearer/);

  const { raw } = ctxFor(admin);
  const ok = await fetch(url, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${raw}` }, body });
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).result.tools.length > 10);

  const note = await fetch(url, {
    method: 'POST',
    headers: { ...headers, Authorization: `Bearer ${raw}` },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(note.status, 202);

  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${raw}` } })).status, 405);
});

test('revoked tokens stop working', () => {
  const { token, record } = auth.createToken(admin, { name: 'temp' });
  const req = { headers: { authorization: `Bearer ${token}` } };
  assert.ok(auth.fromBearer(req));
  auth.revokeToken(admin.id, record.id);
  assert.equal(auth.fromBearer(req), null);
});
