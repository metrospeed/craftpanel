// MCP (Model Context Protocol) server, so AI agents such as Claude Code, Codex
// or Cursor can manage servers. Streamable HTTP transport, stateless: every
// POST /mcp carries one JSON-RPC message (or a batch) and gets JSON back.
// Agents authenticate with a personal token (Authorization: Bearer cp_...)
// and act as that token's user, with the same permissions as in the panel.
const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');
const auth = require('./auth');
const servers = require('./servers');
const providers = require('./providers');
const content = require('./content');
const backups = require('./backups');
const network = require('./network');
const props = require('./util/properties');
const procstats = require('./util/procstats');
const { safeJoin } = require('./util/fsutil');

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_READ_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 5 * 1024 * 1024;

const INSTRUCTIONS = `CraftPanel runs Minecraft servers (Paper, Purpur, Folia, Fabric, Forge, NeoForge, Vanilla) and an optional Velocity proxy.
Start with list_servers; every other tool takes a server id (or its exact name) from there.
- Console: send_command runs a console command and returns the output it produced; get_console shows recent output.
- Plugins/mods come from Modrinth: search_content, then install_content with the project id. Restart the server to load them.
- Files are relative to the server folder (e.g. "server.properties", "plugins/Essentials/config.yml").
- Take a backup (create_backup) before risky changes such as deleting files or restoring.`;

const stripAnsi = (s) => String(s).replace(/\x1b\[[\d;]*m/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ToolError extends Error {}

// Helpers -------------------------------------------------------------------

/** Find a server the user may access, by id or (case-insensitive) name. */
function serverFor(user, ref) {
  const key = String(ref || '').trim();
  if (!key) throw new ToolError('Pass a server id. Use list_servers to see them.');
  const visible = servers.all().filter((s) => auth.canAccess(user, s.id));
  const s = visible.find((x) => x.id === key) || visible.find((x) => x.name.toLowerCase() === key.toLowerCase());
  if (!s) throw new ToolError(`No server "${key}" (or you don't have access to it). Use list_servers to see the ids.`);
  return s;
}

function summary(s) {
  const v = servers.view(s);
  return {
    id: v.id,
    name: v.name,
    type: v.isProxy ? 'velocity (network proxy)' : v.type,
    minecraftVersion: v.mcVersion,
    status: v.status,
    players: v.players,
    port: v.port,
    address: v.networkHost || null,
    memoryMb: v.memoryMb,
    restartNeeded: v.restartPending,
  };
}

function details(s) {
  const v = servers.view(s);
  const out = {
    ...summary(s),
    loaderVersion: v.loaderVersion || null,
    content: v.content || null,
    joinedNetwork: v.joinedNetwork,
    autostart: !!v.autostart,
    autoRestart: !!v.autoRestart,
    restartAt: v.restartAt || null,
    backupSchedule: v.backup || null,
    startedAt: v.startedAt,
    stats: v.stats,
    issue: v.issue,
    installState: v.installState || null,
    installError: v.installError || null,
  };
  return out;
}

function ensureAdmin(user) {
  if (!user.admin) throw new ToolError('Only CraftPanel administrators can do this.');
}

/** Collect console lines for a server while `fn` runs and for `ms` after. */
async function captureOutput(id, ms, fn) {
  const lines = [];
  const onLog = (sid, line) => sid === id && lines.push(stripAnsi(line));
  servers.on('log', onLog);
  try {
    await fn();
    await sleep(ms);
  } finally {
    servers.off('log', onLog);
  }
  return lines;
}

async function waitForStatus(id, statuses, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (statuses.includes(servers.view(servers.get(id)).status)) return true;
    await sleep(500);
  }
  return false;
}

const serverArg = { server: { type: 'string', description: 'Server id from list_servers (or its exact name)' } };
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

// Tools -----------------------------------------------------------------------
// write: changes something (hidden from read-only tokens)
// admin: only listed for administrators
// destructive: can lose data; agents should confirm with the user first

const TOOLS = [
  {
    name: 'list_servers',
    description: 'List the Minecraft servers you can manage, with status, version, player count and port.',
    inputSchema: obj(),
    run: (user) => servers.all().filter((s) => auth.canAccess(user, s.id)).map(summary),
  },
  {
    name: 'get_server',
    description: 'Full details of one server: status, CPU/RAM stats, players, settings, schedules and any startup problem.',
    inputSchema: obj(serverArg, ['server']),
    run: (user, a) => details(serverFor(user, a.server)),
  },
  {
    name: 'get_console',
    description: 'Recent console output of a server (newest last). Optionally only lines containing some text.',
    inputSchema: obj(
      {
        ...serverArg,
        lines: { type: 'integer', minimum: 1, maximum: 1500, description: 'How many lines (default 100)' },
        contains: { type: 'string', description: 'Only return lines containing this text (case-insensitive)' },
      },
      ['server'],
    ),
    run: (user, a) => {
      const s = serverFor(user, a.server);
      let logs = servers.rt(s.id).logs.map(stripAnsi);
      if (a.contains) logs = logs.filter((l) => l.toLowerCase().includes(String(a.contains).toLowerCase()));
      return logs.slice(-Math.min(1500, Math.max(1, Number(a.lines) || 100))).join('\n') || '(no console output yet)';
    },
  },
  {
    name: 'send_command',
    description:
      'Run a console command on a running server (e.g. "list", "say Hello", "op Steve", "gamerule keepInventory true") and return the console output it produced. No leading slash needed.',
    inputSchema: obj(
      {
        ...serverArg,
        command: { type: 'string', description: 'The command to run' },
        waitMs: { type: 'integer', minimum: 0, maximum: 15000, description: 'How long to collect output for (default 1500 ms)' },
      },
      ['server', 'command'],
    ),
    write: true,
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      if (!servers.isRunning(s.id)) throw new ToolError(`${s.name} is not running. Start it with start_server first.`);
      const wait = Math.min(15000, Math.max(0, a.waitMs ?? 1500));
      const lines = await captureOutput(s.id, wait, () => servers.command(s.id, a.command));
      return lines.join('\n') || '(the command produced no output)';
    },
  },
  {
    name: 'start_server',
    description: 'Start a server. Waits up to 2 minutes for it to finish starting and returns its status and the startup log tail.',
    inputSchema: obj(serverArg, ['server']),
    write: true,
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      if (servers.isRunning(s.id)) return `${s.name} is already ${servers.view(s).status}.`;
      await servers.start(s.id);
      const done = await waitForStatus(s.id, ['running', 'stopped', 'crashed'], 120 * 1000);
      const status = servers.view(s).status;
      const tail = servers.rt(s.id).logs.slice(-15).map(stripAnsi).join('\n');
      return `${s.name} is ${status}${done ? '' : ' (still starting; check again with get_server)'}.\n\nLast console lines:\n${tail}`;
    },
  },
  {
    name: 'stop_server',
    description: 'Stop a server cleanly (it saves the world first). Waits up to a minute.',
    inputSchema: obj(serverArg, ['server']),
    write: true,
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      if (!servers.isRunning(s.id)) return `${s.name} is not running.`;
      const stopped = await Promise.race([servers.stop(s.id).then(() => true), sleep(60 * 1000).then(() => false)]);
      return stopped ? `${s.name} stopped.` : `${s.name} is still stopping; it will be killed if it hasn't stopped within 90 seconds.`;
    },
  },
  {
    name: 'restart_server',
    description: 'Restart a server (clean stop, then start). Returns straight away; use get_server to follow it.',
    inputSchema: obj(serverArg, ['server']),
    write: true,
    run: (user, a) => {
      const s = serverFor(user, a.server);
      servers.restart(s.id).catch((e) => servers.log(s.id, `Restart failed: ${e.message}`));
      return `Restarting ${s.name}.`;
    },
  },
  {
    name: 'kill_server',
    description: 'Force-kill a server process that does not respond to stop_server. Unsaved world changes are lost.',
    inputSchema: obj(serverArg, ['server']),
    write: true,
    destructive: true,
    run: (user, a) => {
      const s = serverFor(user, a.server);
      if (!servers.isRunning(s.id)) return `${s.name} is not running.`;
      servers.kill(s.id);
      return `${s.name} was killed.`;
    },
  },
  {
    name: 'update_server_settings',
    description:
      'Change panel settings of a server. Anyone: autostart (start with the panel), autoRestart (on crash), restartAt ("HH:MM" daily restart, "" for none), backup ({enabled, intervalHours, keep}). Administrators also: name, memoryMb, port, network (join the Velocity network), jvmArgs, aikarFlags. Memory and JVM changes apply on the next start.',
    inputSchema: obj(
      {
        ...serverArg,
        settings: {
          type: 'object',
          description: 'Only the fields to change',
          properties: {
            autostart: { type: 'boolean' },
            autoRestart: { type: 'boolean' },
            restartAt: { type: 'string' },
            backup: { type: 'object' },
            name: { type: 'string' },
            memoryMb: { type: 'integer' },
            port: { type: 'integer' },
            network: { type: 'boolean' },
            jvmArgs: { type: 'string' },
            aikarFlags: { type: 'boolean' },
          },
        },
      },
      ['server', 'settings'],
    ),
    write: true,
    run: (user, a) => {
      const s = serverFor(user, a.server);
      const patch = { ...(a.settings || {}) };
      // Java path and jar can run arbitrary programs, so they stay in the panel UI.
      delete patch.javaPath;
      delete patch.jar;
      const denied = user.admin ? [] : Object.keys(patch).filter((k) => !servers.USER_FIELDS.includes(k));
      if (denied.length) throw new ToolError(`Only administrators can change: ${denied.join(', ')}`);
      return details(servers.update(s.id, patch));
    },
  },
  {
    name: 'get_properties',
    description: 'Read server.properties as key/value pairs (difficulty, gamemode, max-players, motd, pvp, view-distance, whitelist...).',
    inputSchema: obj(serverArg, ['server']),
    run: (user, a) => props.read(path.join(servers.dir(serverFor(user, a.server).id), 'server.properties')),
  },
  {
    name: 'set_properties',
    description:
      'Change server.properties entries, e.g. {"difficulty": "hard", "max-players": "50"}. Only the given keys change. Restart the server to apply. server-port (and the network-managed server-ip/online-mode) are controlled by the panel.',
    inputSchema: obj({ ...serverArg, properties: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } } }, ['server', 'properties']),
    write: true,
    run: (user, a) => {
      const s = serverFor(user, a.server);
      const changes = Object.fromEntries(Object.entries(a.properties || {}).map(([k, v]) => [k, String(v)]));
      const ignored = ['server-port', ...(s.networkManaged ? ['server-ip', 'online-mode'] : [])].filter((k) => k in changes);
      for (const k of ignored) delete changes[k];
      props.update(path.join(servers.dir(s.id), 'server.properties'), changes);
      const note = servers.isRunning(s.id) ? ' Restart the server to apply.' : '';
      return `Updated ${Object.keys(changes).join(', ') || 'nothing'}.${ignored.length ? ` Ignored (managed by the panel): ${ignored.join(', ')}.` : ''}${note}`;
    },
  },
  {
    name: 'list_files',
    description: 'List a folder inside the server directory ("" for the top level).',
    inputSchema: obj({ ...serverArg, path: { type: 'string', description: 'Folder relative to the server directory' } }, ['server']),
    run: (user, a) => {
      const base = servers.dir(serverFor(user, a.server).id);
      const dir = safeJoin(base, a.path || '');
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new ToolError('Folder not found');
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .map((e) => {
          let st = null;
          try {
            st = fs.statSync(path.join(dir, e.name));
          } catch {}
          const isDir = st ? st.isDirectory() : e.isDirectory();
          return { name: e.name + (isDir ? '/' : ''), size: isDir || !st ? null : st.size, modified: st ? st.mtime.toISOString() : null };
        })
        .sort((x, y) => Number(y.name.endsWith('/')) - Number(x.name.endsWith('/')) || x.name.localeCompare(y.name));
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file from the server directory (configs, logs/latest.log, whitelist.json...). Up to 512 KB; larger files return the end.',
    inputSchema: obj({ ...serverArg, path: { type: 'string' } }, ['server', 'path']),
    run: (user, a) => {
      const file = safeJoin(servers.dir(serverFor(user, a.server).id), a.path);
      if (!fs.existsSync(file)) throw new ToolError('File not found');
      const st = fs.statSync(file);
      if (st.isDirectory()) throw new ToolError('That is a folder; use list_files');
      const start = Math.max(0, st.size - MAX_READ_BYTES);
      const buf = Buffer.alloc(st.size - start);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, start);
      } finally {
        fs.closeSync(fd);
      }
      if (buf.includes(0)) throw new ToolError('This is a binary file and cannot be shown as text');
      return (start ? `(file is ${st.size} bytes; showing the last ${MAX_READ_BYTES})\n` : '') + buf.toString('utf8');
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file in the server directory (e.g. a plugin config). Folders are created as needed.',
    inputSchema: obj({ ...serverArg, path: { type: 'string' }, content: { type: 'string' } }, ['server', 'path', 'content']),
    write: true,
    destructive: true,
    run: (user, a) => {
      const base = servers.dir(serverFor(user, a.server).id);
      const file = safeJoin(base, a.path);
      if (file === base) throw new ToolError('Give a file path');
      const text = String(a.content ?? '');
      if (Buffer.byteLength(text) > MAX_WRITE_BYTES) throw new ToolError('Content is larger than 5 MB');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      return `Wrote ${Buffer.byteLength(text)} bytes to ${a.path}.`;
    },
  },
  {
    name: 'delete_file',
    description: 'Delete a file or folder (recursively) inside the server directory.',
    inputSchema: obj({ ...serverArg, path: { type: 'string' } }, ['server', 'path']),
    write: true,
    destructive: true,
    run: (user, a) => {
      const base = servers.dir(serverFor(user, a.server).id);
      const target = safeJoin(base, a.path);
      if (target === base) throw new ToolError('Cannot delete the server folder');
      if (!fs.existsSync(target)) throw new ToolError('File not found');
      fs.rmSync(target, { recursive: true, force: true });
      return `Deleted ${a.path}.`;
    },
  },
  {
    name: 'list_content',
    description: 'Installed plugins or mods (with Modrinth project, version and whether each is enabled).',
    inputSchema: obj(serverArg, ['server']),
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      return (await content.listFiles(s)).map(({ icon, sha1, ...f }) => f);
    },
  },
  {
    name: 'search_content',
    description: "Search Modrinth for plugins or mods that work with this server's loader and Minecraft version.",
    inputSchema: obj(
      {
        ...serverArg,
        query: { type: 'string' },
        sort: { type: 'string', enum: ['relevance', 'downloads', 'follows', 'newest', 'updated'] },
        offset: { type: 'integer', minimum: 0 },
      },
      ['server'],
    ),
    run: async (user, a) => {
      const r = await content.search(serverFor(user, a.server), { query: a.query || '', sort: a.sort, offset: a.offset });
      return { ...r, hits: r.hits.map(({ icon, ...h }) => h) };
    },
  },
  {
    name: 'install_content',
    description: 'Install a plugin or mod from Modrinth (by project id or slug from search_content), with its required dependencies. Restart the server to load it.',
    inputSchema: obj(
      { ...serverArg, projectId: { type: 'string' }, versionId: { type: 'string', description: 'A specific version (default: newest stable for this server)' } },
      ['server', 'projectId'],
    ),
    write: true,
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      const files = await content.install(s, a.projectId, { versionId: a.versionId, log: (l) => servers.log(s.id, l) });
      return { installed: files, restartNeeded: servers.isRunning(s.id) };
    },
  },
  {
    name: 'check_content_updates',
    description: 'Which installed plugins or mods have a newer stable version on Modrinth.',
    inputSchema: obj(serverArg, ['server']),
    run: async (user, a) => content.checkUpdates(serverFor(user, a.server)),
  },
  {
    name: 'update_content',
    description: 'Update one installed plugin/mod (by file name from list_content), or all of them when no file is given. Restart to apply.',
    inputSchema: obj({ ...serverArg, file: { type: 'string' } }, ['server']),
    write: true,
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      const updates = await content.checkUpdates(s);
      const targets = a.file ? [a.file] : Object.keys(updates);
      const files = (await content.listFiles(s)).filter((f) => targets.includes(f.file) && updates[f.file]);
      for (const f of files) await content.install(s, f.projectId, { versionId: updates[f.file].versionId, log: (l) => servers.log(s.id, l) });
      return { updated: files.map((f) => f.file), restartNeeded: files.length > 0 && servers.isRunning(s.id) };
    },
  },
  {
    name: 'toggle_content',
    description: 'Enable or disable an installed plugin/mod (renames it to/from .jar.disabled). Restart to apply.',
    inputSchema: obj({ ...serverArg, file: { type: 'string' } }, ['server', 'file']),
    write: true,
    run: (user, a) => ({ file: content.toggle(serverFor(user, a.server), a.file) }),
  },
  {
    name: 'remove_content',
    description: 'Delete an installed plugin/mod jar. Its config folder is kept.',
    inputSchema: obj({ ...serverArg, file: { type: 'string' } }, ['server', 'file']),
    write: true,
    destructive: true,
    run: (user, a) => {
      content.remove(serverFor(user, a.server), a.file);
      return `Removed ${a.file}.`;
    },
  },
  {
    name: 'list_backups',
    description: 'Backups of a server (newest first) and its backup schedule.',
    inputSchema: obj(serverArg, ['server']),
    run: (user, a) => {
      const s = serverFor(user, a.server);
      return { backups: backups.list(s.id), running: backups.isBusy(s.id), schedule: s.backup || null };
    },
  },
  {
    name: 'create_backup',
    description: 'Take a backup now (safe while the server runs). Large servers take a while: it runs in the background; check list_backups.',
    inputSchema: obj({ ...serverArg, label: { type: 'string', description: 'Optional note, e.g. "before 1.21 update"' } }, ['server']),
    write: true,
    run: (user, a) => {
      const s = serverFor(user, a.server);
      if (backups.isBusy(s.id)) throw new ToolError('A backup is already running for this server');
      backups.create(s.id, { label: a.label }).catch(() => {});
      return `Backup of ${s.name} started.`;
    },
  },
  {
    name: 'restore_backup',
    description: 'Restore a backup (name from list_backups). Stops the server and REPLACES all its current files with the backup.',
    inputSchema: obj({ ...serverArg, name: { type: 'string' } }, ['server', 'name']),
    write: true,
    destructive: true,
    run: async (user, a) => {
      const s = serverFor(user, a.server);
      await backups.restore(s.id, a.name);
      return `Restored ${a.name}. ${s.name} is stopped; start it with start_server.`;
    },
  },
  // Administrators ---------------------------------------------------------
  {
    name: 'list_server_types',
    description: 'Server types that can be created (paper, purpur, folia, fabric, forge, neoforge, vanilla...).',
    inputSchema: obj(),
    admin: true,
    run: () => providers.list(),
  },
  {
    name: 'list_versions',
    description: 'Minecraft versions available for a server type (newest first).',
    inputSchema: obj({ type: { type: 'string' }, snapshots: { type: 'boolean' } }, ['type']),
    admin: true,
    run: async (user, a) => (await providers.get(a.type).versions({ snapshots: !!a.snapshots })).slice(0, 60),
  },
  {
    name: 'create_server',
    description:
      'Create and install a new server. Requires the user to have agreed to the Minecraft EULA (https://aka.ms/MinecraftEULA): ask them before passing eula: true. Installation runs in the background; then use start_server.',
    inputSchema: obj(
      {
        name: { type: 'string' },
        type: { type: 'string', description: 'From list_server_types' },
        mcVersion: { type: 'string', description: 'From list_versions' },
        loaderVersion: { type: 'string', description: 'Fabric/Forge/NeoForge loader version (default: recommended)' },
        memoryMb: { type: 'integer', minimum: 512, description: 'Default 2048' },
        network: { type: 'boolean', description: 'Join the Velocity network (default true when it is enabled)' },
        autostart: { type: 'boolean' },
        eula: { type: 'boolean' },
      },
      ['name', 'type', 'mcVersion', 'eula'],
    ),
    write: true,
    admin: true,
    run: async (user, a) => {
      const { name, type, mcVersion, loaderVersion, memoryMb, network: joinNetwork, autostart, eula } = a;
      if (providers.get(type).proxy) throw new ToolError('The Velocity proxy is created by enabling the network in the panel');
      const s = await servers.create({ name, type, mcVersion, loaderVersion, memoryMb, network: joinNetwork, autostart, eula });
      return { ...summary(s), note: 'Installing in the background; get_server shows when it is ready.' };
    },
  },
  {
    name: 'network_status',
    description: 'The Velocity network: domain, proxy port, lobby, which servers joined, and the DNS records to create.',
    inputSchema: obj(),
    admin: true,
    run: () => {
      const { proxy, ...rest } = network.status();
      return { ...rest, proxy: proxy ? summary(proxy) : null };
    },
  },
  {
    name: 'system_info',
    description: 'Host machine: CPU cores, load, memory, uptime, disk use, and the CraftPanel version.',
    inputSchema: obj(),
    admin: true,
    run: () => ({ craftpanel: config.version, system: procstats.system(), dataDir: config.paths.data, settings: { ...store.db.settings } }),
  },
];

function toolsFor(user, token) {
  return TOOLS.filter((t) => (!t.admin || user.admin) && (!t.write || !token.readOnly));
}

function describe(t) {
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { readOnlyHint: !t.write, destructiveHint: !!t.destructive, openWorldHint: false },
  };
}

// JSON-RPC --------------------------------------------------------------------

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handle(msg, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg?.id, -32600, 'Invalid request');
  // Notifications (no id) and responses (we never send requests) need no reply.
  if (typeof msg.method !== 'string' || !('id' in msg)) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const p = msg.params || {};

  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'craftpanel', title: 'CraftPanel', version: config.version },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: toolsFor(ctx.user, ctx.token).map(describe) });
    case 'tools/call': {
      const tool = toolsFor(ctx.user, ctx.token).find((t) => t.name === p.name);
      if (!tool) {
        const exists = TOOLS.some((t) => t.name === p.name);
        return rpcError(msg.id, -32602, exists ? `Tool "${p.name}" is not available with this token` : `Unknown tool "${p.name}"`);
      }
      try {
        const result = await tool.run(ctx.user, p.arguments || {});
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
        return ok({ content: [{ type: 'text', text }] });
      } catch (err) {
        // Tool failures go back to the model as results so it can correct itself.
        if (!(err instanceof ToolError) && !err.status) console.error(`MCP tool ${p.name} failed:`, err);
        return ok({ content: [{ type: 'text', text: err.message || 'Tool failed' }], isError: true });
      }
    }
    case 'resources/list':
      return ok({ resources: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

// HTTP ------------------------------------------------------------------------

const router = express.Router();

router.use((req, res, next) => {
  const found = auth.fromBearer(req);
  if (!found) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="CraftPanel"');
    return res.status(401).json(rpcError(null, -32001, 'Missing or invalid token. Create one in CraftPanel under AI agents.'));
  }
  req.mcp = found;
  next();
});

router.post('/', async (req, res) => {
  const body = req.body;
  if (body === undefined || (typeof body === 'object' && !Object.keys(body).length && !Array.isArray(body))) {
    return res.status(400).json(rpcError(null, -32700, 'Expected a JSON-RPC message'));
  }
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const replies = (await Promise.all(messages.map((m) => handle(m, req.mcp)))).filter(Boolean);
  if (!replies.length) return res.status(202).end();
  res.json(batch ? replies : replies[0]);
});

// No server-initiated stream and no sessions in this stateless server.
router.all('/', (req, res) => {
  res.setHeader('Allow', 'POST');
  res.status(405).json(rpcError(null, -32000, 'Method not allowed; POST JSON-RPC messages to this URL'));
});

module.exports = { router, handle, TOOLS };
