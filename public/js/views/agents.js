import { api } from '../api.js';
import { html, mount, icon, ago, $, $$, toast, toastError, confirmDialog, modal, copyText } from '../ui.js';
import { state } from '../state.js';

// AI agents page: create MCP tokens and hand out ready-to-paste setup instructions.

const mcpUrl = () => `${location.origin}/mcp`;

function insecure() {
  return location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

/** Instructions an agent can follow on its own: paste them into its chat. */
function agentPrompt(url, token, readOnly) {
  return `Please connect yourself to my CraftPanel MCP server so you can ${readOnly ? 'look at' : 'manage'} my Minecraft servers.

Server details:
- Name: craftpanel
- Transport: Streamable HTTP (remote MCP server)
- URL: ${url}
- Required header: Authorization: Bearer ${token}

How to add it, depending on which agent you are:

- Claude Code: run
  claude mcp add --transport http --scope user craftpanel ${url} --header "Authorization: Bearer ${token}"

- Codex CLI: add to ~/.codex/config.toml
  [mcp_servers.craftpanel]
  url = "${url}"
  http_headers = { "Authorization" = "Bearer ${token}" }

- Gemini CLI: add to "mcpServers" in ~/.gemini/settings.json
  "craftpanel": { "httpUrl": "${url}", "headers": { "Authorization": "Bearer ${token}" } }

- Cursor (~/.cursor/mcp.json), Windsurf, or another client with remote MCP support: add to "mcpServers"
  "craftpanel": { "url": "${url}", "headers": { "Authorization": "Bearer ${token}" } }
  (VS Code uses "servers" in .vscode/mcp.json with "type": "http".)

- Claude Desktop or a client that only runs local (stdio) servers: bridge with mcp-remote
  "craftpanel": { "command": "npx", "args": ["-y", "mcp-remote", "${url}", "--header", "Authorization:\${CRAFTPANEL_AUTH}"], "env": { "CRAFTPANEL_AUTH": "Bearer ${token}" } }

Merge it into any existing config instead of replacing it. Then tell me if I need to restart or reload you, and once the server is connected, call its list_servers tool to check it works.

The token is a password for my panel: keep it in your MCP config only, don't repeat it back to me and don't commit it to a repository.`;
}

const claudeCommand = (url, token) => `claude mcp add --transport http --scope user craftpanel ${url} --header "Authorization: Bearer ${token}"`;

const jsonConfig = (url, token) =>
  JSON.stringify({ mcpServers: { craftpanel: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);

function codeBlock(id, text, rows) {
  return html`<div class="mcp-block">
    <textarea class="mono" id="${id}" readonly spellcheck="false" rows="${rows}">${text}</textarea>
    <button class="btn sm" type="button" data-copy="${id}">${icon('copy')}Copy</button>
  </div>`;
}

function showSetup({ token, record }) {
  const url = mcpUrl();
  modal({
    title: `Connect "${record.name}"`,
    wide: true,
    body: (el) => {
      mount(
        el,
        html`<div class="stack">
          <div class="callout ok">
            <b>Paste this into your AI agent</b> (Claude Code, Codex, Cursor, Gemini CLI…). It contains everything the agent needs to add
            CraftPanel to its own MCP settings.
          </div>
          ${codeBlock('mcp-prompt', agentPrompt(url, token, record.readOnly), 12)}
          <details>
            <summary class="muted small">Or set it up yourself</summary>
            <div class="stack" style="margin-top:10px">
              <div class="small"><b>Claude Code</b> (run in a terminal)</div>
              ${codeBlock('mcp-claude', claudeCommand(url, token), 3)}
              <div class="small"><b>JSON config</b> (Cursor, Windsurf and most other clients)</div>
              ${codeBlock('mcp-json', jsonConfig(url, token), 11)}
              <div class="small muted">URL <span class="mono">${url}</span> · header <span class="mono">Authorization: Bearer &lt;token&gt;</span></div>
            </div>
          </details>
          <div class="callout warn">
            This is the only time the token is shown. It works like your password${record.readOnly ? ' (read-only)' : ''}: revoke it below if it leaks.
          </div>
          ${insecure()
            ? html`<div class="callout warn">The panel is open over plain HTTP, so the token is sent unencrypted. That's fine on your home network; put the panel behind HTTPS before an agent connects over the internet.</div>`
            : ''}
        </div>`,
      );
      $$('[data-copy]', el).forEach((b) => (b.onclick = () => copyText($(`#${b.dataset.copy}`, el).value)));
    },
    actions: [{ label: 'Done', cls: 'primary' }],
  });
}

export default async function agents(page) {
  let tokens = [];

  async function load() {
    try {
      tokens = await api.get('/api/agent-tokens');
    } catch (err) {
      return toastError(err);
    }
    render();
  }

  function render() {
    mount(
      page,
      html`
        <div class="page-head">
          <div class="grow">
            <h1>AI agents</h1>
            <div class="sub">Let Claude Code, Codex, Cursor or any other MCP client manage your servers</div>
          </div>
        </div>
        <div class="grid cols-2" style="align-items:start">
          <form class="card card-body stack" id="new-token">
            <h3>Connect an agent</h3>
            <div class="muted small">
              CraftPanel includes an <a href="https://modelcontextprotocol.io" target="_blank" rel="noopener">MCP server</a>. Create a token, then
              paste the instructions you get into your agent's chat and it sets itself up.
            </div>
            <label class="field"><span>Name</span><input type="text" name="label" maxlength="64" placeholder="Claude Code on my laptop" required /></label>
            <label class="field">
              <span>Access</span>
              <select name="access">
                <option value="full">Full: start/stop servers, run commands, edit files, install plugins</option>
                <option value="read">Read only: status, console, files, settings</option>
              </select>
              <span class="hint">
                The agent acts as you (${state.user.username}${state.user.admin ? ', administrator' : ''}) and can never do more than you can in the panel.
              </span>
            </label>
            <div><button class="btn primary" type="submit">${icon('plus')}Create setup instructions</button></div>
          </form>

          <div class="card card-body stack">
            <h3>What agents can do</h3>
            <ul class="small" style="margin:0;padding-left:18px;line-height:1.8">
              <li>See servers, status, players, CPU and RAM</li>
              <li>Start, stop and restart servers, and run console commands</li>
              <li>Read and edit <span class="mono">server.properties</span> and other files</li>
              <li>Search, install, update and remove plugins and mods from Modrinth</li>
              <li>Take and restore backups</li>
              ${state.user.admin ? html`<li>Create servers and check the network and host</li>` : ''}
            </ul>
            <div class="muted small">MCP endpoint: <span class="mono" style="user-select:all">${mcpUrl()}</span></div>
          </div>
        </div>

        <div class="card" style="margin-top:16px">
          <div class="card-head"><h3>Your agent tokens</h3></div>
          <table>
            <thead><tr><th>Name</th><th>Access</th><th>Created</th><th>Last used</th><th></th></tr></thead>
            <tbody>
              ${tokens.map(
                (t) => html`<tr>
                  <td><b>${t.name}</b><div class="faint small mono">cp_…${t.hint}</div></td>
                  <td>${t.readOnly ? html`<span class="badge">Read only</span>` : html`<span class="badge running">Full</span>`}</td>
                  <td class="small">${ago(t.createdAt)}</td>
                  <td class="small">${t.lastUsedAt ? ago(t.lastUsedAt) : html`<span class="faint">never</span>`}</td>
                  <td class="actions"><button class="btn ghost icon" data-revoke="${t.id}" title="Revoke">${icon('trash')}</button></td>
                </tr>`,
              )}
              ${!tokens.length ? html`<tr><td colspan="5" class="faint" style="padding:20px">No agents connected yet.</td></tr>` : ''}
            </tbody>
          </table>
        </div>
      `,
    );

    $('#new-token', page).onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const created = await api.post('/api/agent-tokens', { name: f.label.value, readOnly: f.access.value === 'read' });
        f.reset();
        await load();
        showSetup(created);
      } catch (err) {
        toastError(err);
      }
    };
    $$('[data-revoke]', page).forEach((b) => {
      b.onclick = async () => {
        const t = tokens.find((x) => x.id === b.dataset.revoke);
        const ok = await confirmDialog({
          title: `Revoke "${t?.name}"?`,
          message: 'Agents using this token lose access straight away.',
          confirm: 'Revoke',
          danger: true,
        });
        if (!ok) return;
        try {
          await api.del(`/api/agent-tokens/${b.dataset.revoke}`);
          toast('Token revoked');
        } catch (err) {
          toastError(err);
        }
        load();
      };
    });
  }

  await load();
}
