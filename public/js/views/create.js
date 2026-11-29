import { api } from '../api.js';
import { html, mount, icon, typeIcon, bytes, compact, $, $$, toastError, toast } from '../ui.js';
import { state, loadTypes, refreshServers } from '../state.js';

const GROUPS = [
  ['Plugin servers', ['paper', 'purpur', 'folia']],
  ['Modded servers', ['fabric', 'neoforge', 'forge', 'modpack']],
  ['Other', ['vanilla', 'custom']],
];

// Not a server type of its own: the pack decides whether it's Fabric, Forge or NeoForge.
const MODPACK = {
  id: 'modpack',
  name: 'Modpack',
  description: 'A Fabric, Forge or NeoForge modpack from Modrinth, or your own .mrpack file.',
  content: 'mods',
  network: true,
};
const LOADER_NAMES = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge' };

const MEMORY_PRESETS = [1024, 2048, 4096, 6144, 8192, 12288];

export default async function create(page) {
  if (!state.user.admin) {
    mount(page, html`<div class="empty"><h3>Only administrators can create servers</h3></div>`);
    return;
  }
  const types = await loadTypes();
  const net = await api.get('/api/network').catch(() => ({ enabled: false }));
  const form = {
    type: null,
    name: '',
    mcVersion: '',
    loaderVersion: '',
    memoryMb: 2048,
    network: true,
    autostart: false,
    eula: false,
    port: '',
    unstable: false,
    world: null, // { files, label, size } of an uploaded archive or folder
  };
  let versions = [];
  let loaders = [];
  let loading = false;
  // Modpack picker: browse Modrinth or upload a .mrpack.
  const mp = { mode: 'browse', query: '', results: null, total: 0, searching: false, project: null, versions: null, versionId: '', file: null };

  const typeInfo = () => (form.type === 'modpack' ? MODPACK : types.find((t) => t.id === form.type));
  const mpVersion = () => mp.versions?.find((v) => v.id === mp.versionId);
  const mpReady = () => (mp.mode === 'upload' ? !!mp.file : !!mpVersion());

  async function searchPacks(append = false) {
    mp.searching = true;
    if (!append) mp.results = null;
    render();
    try {
      const offset = append ? mp.results?.length || 0 : 0;
      const sort = mp.query ? 'relevance' : 'downloads';
      const r = await api.get(`/api/modpacks/search?query=${encodeURIComponent(mp.query)}&sort=${sort}&offset=${offset}`);
      mp.results = append ? [...(mp.results || []), ...r.hits] : r.hits;
      mp.total = r.total;
    } catch (err) {
      toastError(err);
      mp.results = mp.results || [];
    }
    mp.searching = false;
    render();
  }

  async function pickPack(project) {
    mp.project = project;
    mp.versions = null;
    mp.versionId = '';
    if (!form.name) form.name = project.title.slice(0, 40);
    render();
    try {
      mp.versions = await api.get(`/api/modpacks/${encodeURIComponent(project.id)}/versions`);
      mp.versionId = (mp.versions.find((v) => v.type === 'release') || mp.versions[0])?.id || '';
    } catch (err) {
      toastError(err);
      mp.versions = [];
    }
    render();
  }

  function packRow(p, action) {
    return html`<div class="project">
      ${p.icon ? html`<img src="${p.icon}" alt="" loading="lazy" />` : html`<div class="noicon"></div>`}
      <div class="info">
        <h4><a href="https://modrinth.com/modpack/${p.slug}" target="_blank" rel="noopener">${p.title}</a><span class="faint small" style="font-weight:400">by ${p.author}</span></h4>
        <p>${p.description}</p>
        <div class="tags"><span>${compact(p.downloads)} downloads</span>${(p.categories || []).slice(0, 4).map((c) => html`<span>${c}</span>`)}</div>
      </div>
      ${action}
    </div>`;
  }

  function modpackUpload() {
    return html`
      ${mp.file
        ? html`<div class="callout ok row">
            ${icon('box')}<b class="grow">${mp.file.name}</b>
            <span class="faint small">${bytes(mp.file.size)}</span>
            <button type="button" class="btn sm ghost" id="mp-file-clear">${icon('x')}Remove</button>
          </div>`
        : html`<div class="row"><button type="button" class="btn" id="mp-file">${icon('upload')}Choose .mrpack file</button></div>`}
      <input type="file" id="mp-file-input" accept=".mrpack" class="hidden" />
      <span class="hint">
        A Modrinth modpack file, as exported by the Modrinth app, Prism Launcher or packwiz. The loader and Minecraft version are
        read from the pack. CurseForge zips are not supported.
      </span>
    `;
  }

  function modpackChosen() {
    const v = mpVersion();
    return html`
      <div class="card">${packRow(mp.project, html`<button type="button" class="btn sm" id="mp-change">Change</button>`)}</div>
      <label class="field">
        <span>Modpack version ${mp.versions ? '' : html`<span class="spinner"></span>`}</span>
        <select name="mpVersion" ${mp.versions ? '' : 'disabled'}>
          ${(mp.versions || []).map(
            (x) => html`<option value="${x.id}" ${x.id === mp.versionId ? 'selected' : ''}>${x.number}${x.type === 'release' ? '' : ` (${x.type})`} · Minecraft ${x.gameVersions.join(', ')}</option>`,
          )}
        </select>
        ${v ? html`<span class="hint">Runs on ${v.loaders.map((l) => LOADER_NAMES[l] || l).join(' / ')} for Minecraft ${v.gameVersions[0]}. Client-only mods are left out.</span>` : ''}
        ${mp.versions && !mp.versions.length ? html`<span class="hint">This modpack has no Fabric, Forge or NeoForge versions.</span>` : ''}
      </label>
    `;
  }

  function modpackSearch() {
    const more = mp.results && mp.results.length < mp.total;
    return html`
      <form class="row" id="mp-search">
        <input type="search" placeholder="Search Modrinth modpacks…" value="${mp.query}" class="grow" />
        <button class="btn primary" type="submit">${icon('search')}Search</button>
      </form>
      <div class="card" style="max-height:480px;overflow:auto">
        ${!mp.results
          ? html`<div class="empty"><span class="spinner"></span></div>`
          : mp.results.length
            ? mp.results.map((p) => packRow(p, html`<button type="button" class="btn sm primary" data-pack="${p.id}">Select</button>`))
            : html`<div class="empty">No modpacks found.</div>`}
        ${more
          ? html`<div class="row" style="justify-content:center;padding:12px">
              ${mp.searching ? html`<span class="spinner"></span>` : html`<button type="button" class="btn" id="mp-more">Load more</button>`}
            </div>`
          : ''}
      </div>
    `;
  }

  function modpackStep() {
    return html`
      <div class="card card-body stack" style="margin-bottom:18px">
        <div class="row between wrap">
          <h2>2. Modpack</h2>
          <div class="seg">
            <button type="button" data-mpmode="browse" class="${mp.mode === 'browse' ? 'active' : ''}">Browse Modrinth</button>
            <button type="button" data-mpmode="upload" class="${mp.mode === 'upload' ? 'active' : ''}">Upload .mrpack</button>
          </div>
        </div>
        ${mp.mode === 'upload' ? modpackUpload() : mp.project ? modpackChosen() : modpackSearch()}
      </div>
    `;
  }

  function bindModpack() {
    $$('[data-mpmode]', page).forEach((b) => {
      b.onclick = () => {
        mp.mode = b.dataset.mpmode;
        render();
        if (mp.mode === 'browse' && !mp.results && !mp.project) searchPacks();
      };
    });
    const sf = $('#mp-search', page);
    if (sf) {
      sf.onsubmit = (e) => {
        e.preventDefault();
        mp.query = $('input', sf).value.trim();
        searchPacks();
      };
    }
    const more = $('#mp-more', page);
    if (more) more.onclick = () => searchPacks(true);
    $$('[data-pack]', page).forEach((b) => {
      b.onclick = () => pickPack(mp.results.find((p) => p.id === b.dataset.pack));
    });
    const change = $('#mp-change', page);
    if (change) {
      change.onclick = () => {
        mp.project = null;
        mp.versions = null;
        mp.versionId = '';
        render();
        if (!mp.results) searchPacks();
      };
    }
    const sel = $('[name=mpVersion]', page);
    if (sel) {
      sel.onchange = () => {
        mp.versionId = sel.value;
        render();
      };
    }
    const input = $('#mp-file-input', page);
    if (input) {
      input.onchange = () => {
        mp.file = input.files[0] || null;
        if (mp.file && !form.name) form.name = mp.file.name.replace(/\.mrpack$/i, '').slice(0, 40);
        render();
      };
      const choose = $('#mp-file', page);
      if (choose) choose.onclick = () => input.click();
    }
    const clear = $('#mp-file-clear', page);
    if (clear) {
      clear.onclick = () => {
        mp.file = null;
        render();
      };
    }
  }

  async function loadVersions() {
    loading = true;
    render();
    try {
      versions = await api.get(`/api/types/${form.type}/versions${form.unstable ? '?snapshots=1' : ''}`);
      const visible = versions.filter((v) => v.stable || form.unstable);
      if (!visible.find((v) => v.id === form.mcVersion)) form.mcVersion = visible[0]?.id || '';
      await loadLoaders();
    } catch (err) {
      toastError(err);
      versions = [];
    }
    loading = false;
    render();
  }

  async function loadLoaders() {
    loaders = [];
    form.loaderVersion = '';
    if (!typeInfo()?.hasLoader || !form.mcVersion) return;
    loaders = await api.get(`/api/types/${form.type}/loaders/${encodeURIComponent(form.mcVersion)}`);
    form.loaderVersion = (loaders.find((l) => l.stable) || loaders[0])?.id || '';
  }

  function render() {
    const t = typeInfo();
    const visible = versions.filter((v) => v.stable || form.unstable);
    mount(
      page,
      html`
        <div class="page-head">
          <div class="grow">
            <h1>New server</h1>
            <div class="sub">Pick a server type, choose a version and CraftPanel downloads and configures everything.</div>
          </div>
        </div>

        <div class="card card-body" style="margin-bottom:18px">
          <h2>1. Server type</h2>
          ${GROUPS.map(
            ([label, ids]) => html`
              <div class="group-label">${label}</div>
              <div class="type-grid">
                ${ids
                  .map((id) => (id === 'modpack' ? MODPACK : types.find((x) => x.id === id)))
                  .filter(Boolean)
                  .map(
                    (x) => html`<button type="button" class="type-card ${form.type === x.id ? 'selected' : ''}" data-type="${x.id}">
                      ${x.id === 'modpack' ? html`<span class="type-icon modpack-icon" style="width:40px;height:40px">${icon('box')}</span>` : typeIcon(x.id, 40)}
                      <div><h4>${x.name}</h4><p>${x.description}</p></div>
                    </button>`,
                  )}
              </div>
            `,
          )}
        </div>

        ${t?.id === 'modpack' ? modpackStep() : ''}
        ${t
          ? html`
              <form class="card card-body stack" id="create-form">
                <h2>${t.id === 'modpack' ? '3' : '2'}. Details</h2>
                <div class="form-grid">
                  <label class="field full">
                    <span>Server name</span>
                    <input type="text" name="name" value="${form.name}" placeholder="Survival" required maxlength="40" />
                  </label>
                  ${t.id !== 'custom' && t.id !== 'modpack'
                    ? html`
                        <label class="field ${t.hasLoader ? '' : 'full'}">
                          <span>Minecraft version ${loading ? html`<span class="spinner"></span>` : ''}</span>
                          <select name="mcVersion" ${loading ? 'disabled' : ''}>
                            ${visible.map((v) => html`<option value="${v.id}" ${v.id === form.mcVersion ? 'selected' : ''}>${v.id}${v.stable ? '' : ' (unstable)'}</option>`)}
                          </select>
                          <label class="check small" style="margin-top:4px">
                            <input type="checkbox" name="unstable" ${form.unstable ? 'checked' : ''} />
                            <small>Show snapshots and pre-releases</small>
                          </label>
                        </label>
                        ${t.hasLoader
                          ? html`<label class="field">
                              <span>${t.name} version</span>
                              <select name="loaderVersion" ${loading ? 'disabled' : ''}>
                                ${loaders.map((l) => html`<option value="${l.id}" ${l.id === form.loaderVersion ? 'selected' : ''}>${l.label}${l.stable ? '' : ' (beta)'}</option>`)}
                              </select>
                              ${!loaders.length && !loading ? html`<span class="hint">No ${t.name} builds for this Minecraft version.</span>` : ''}
                            </label>`
                          : ''}
                      `
                    : ''}
                  <div class="field full">
                    <span style="font-size:12.5px;font-weight:600;color:var(--text-2)">Java heap limit: <b style="color:var(--text)" id="mem-label">${(form.memoryMb / 1024).toFixed(1)} GB</b></span>
                    <input type="range" name="memoryMb" min="512" max="32768" step="512" value="${form.memoryMb}" />
                    <div class="mem-presets">
                      ${MEMORY_PRESETS.map((m) => html`<button type="button" class="btn sm ${m === form.memoryMb ? 'primary' : ''}" data-mem="${m}">${m / 1024} GB</button>`)}
                    </div>
                    <span class="hint">
                      ${t.id === 'modpack'
                        ? 'Modpacks usually need 6–10 GB; the pack page often says how much.'
                        : t.content === 'mods'
                          ? 'Modded servers usually need 4–8 GB.'
                          : 'Small plugin servers run well on 2–4 GB.'}
                    </span>
                    <span class="hint">Leave additional host memory for JVM overhead, the proxy and the operating system.</span>
                  </div>
                  ${t.network
                    ? html`<label class="check full">
                        <input type="checkbox" name="network" ${form.network ? 'checked' : ''} />
                        <div>
                          <b>Join the Velocity network</b>
                          <small>
                            ${net.enabled
                              ? html`Players reach this server through ${net.domain || 'the proxy'}; forwarding is configured automatically.`
                              : html`The network is not enabled yet. You can turn it on later from the <a href="#/network">Network</a> page.`}
                          </small>
                        </div>
                      </label>`
                    : html`<div class="callout full">${t.name} servers cannot sit behind the Velocity proxy, so this one gets its own public port.</div>`}
                  <div class="field full">
                    <span style="font-size:12.5px;font-weight:600;color:var(--text-2)">World</span>
                    ${form.world
                      ? html`<div class="callout ok row">
                          ${icon('globe')}<b class="grow">${form.world.label}</b>
                          <span class="faint small">${bytes(form.world.size)}</span>
                          <button type="button" class="btn sm ghost" id="world-clear">${icon('x')}Remove</button>
                        </div>`
                      : html`<div class="row wrap">
                          <button type="button" class="btn sm" id="world-archive">${icon('upload')}Upload .zip / .tar.gz</button>
                          <button type="button" class="btn sm" id="world-folder">${icon('folder')}Choose world folder</button>
                        </div>`}
                    <input type="file" id="world-archive-input" accept=".zip,.tar.gz,.tgz,.tar" class="hidden" />
                    <input type="file" id="world-folder-input" webkitdirectory class="hidden" />
                    <span class="hint">
                      Optional. Leave empty to generate a new world, or upload one from your singleplayer saves or another server
                      (the folder with <code>level.dat</code> in it, or a zip of it).
                    </span>
                  </div>
                  <label class="field">
                    <span>Port</span>
                    <input type="number" name="port" value="${form.port}" placeholder="Automatic" min="1024" max="65535" />
                    <span class="hint">Leave blank to pick the next free port.</span>
                  </label>
                  <label class="check" style="align-self:center">
                    <input type="checkbox" name="autostart" ${form.autostart ? 'checked' : ''} />
                    <div><b>Start automatically</b><small>Start this server when the panel boots.</small></div>
                  </label>
                  <label class="check full">
                    <input type="checkbox" name="eula" ${form.eula ? 'checked' : ''} required />
                    <div>
                      <b>I agree to the Minecraft EULA</b>
                      <small>Required by Mojang to run a server. <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noopener">Read the EULA</a></small>
                    </div>
                  </label>
                </div>
                <div class="row" style="justify-content:flex-end">
                  <a class="btn ghost" href="#/">Cancel</a>
                  <button class="btn primary" type="submit" ${loading || (t.id === 'modpack' ? !mpReady() : t.id !== 'custom' && !form.mcVersion) ? 'disabled' : ''}>
                    ${icon('plus')}Create server
                  </button>
                </div>
              </form>
            `
          : ''}
      `,
    );
    bind();
  }

  function bind() {
    if (form.type === 'modpack') bindModpack();
    $$('[data-type]', page).forEach((b) => {
      b.onclick = () => {
        if (form.type === b.dataset.type) return;
        form.type = b.dataset.type;
        if (!form.name) form.name = '';
        form.memoryMb = form.type === 'modpack' ? 6144 : typeInfo().content === 'mods' ? 4096 : 2048;
        versions = [];
        loaders = [];
        form.mcVersion = '';
        if (form.type === 'custom') {
          form.mcVersion = 'custom';
          render();
        } else if (form.type === 'modpack') {
          render();
          if (mp.mode === 'browse' && !mp.results && !mp.project) searchPacks();
        } else {
          loadVersions();
        }
        setTimeout(() => $('#create-form', page)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
      };
    });
    const f = $('#create-form', page);
    if (!f) return;
    f.name.oninput = () => (form.name = f.name.value);
    if (f.mcVersion) {
      f.mcVersion.onchange = async () => {
        form.mcVersion = f.mcVersion.value;
        loading = true;
        render();
        try {
          await loadLoaders();
        } catch (err) {
          toastError(err);
        }
        loading = false;
        render();
      };
      f.unstable.onchange = () => {
        form.unstable = f.unstable.checked;
        loadVersions();
      };
    }
    if (f.loaderVersion) f.loaderVersion.onchange = () => (form.loaderVersion = f.loaderVersion.value);
    f.memoryMb.oninput = () => {
      form.memoryMb = Number(f.memoryMb.value);
      $('#mem-label', page).textContent = `${(form.memoryMb / 1024).toFixed(1)} GB`;
      $$('[data-mem]', page).forEach((b) => b.classList.toggle('primary', Number(b.dataset.mem) === form.memoryMb));
    };
    $$('[data-mem]', page).forEach((b) => {
      b.onclick = () => {
        form.memoryMb = Number(b.dataset.mem);
        f.memoryMb.value = form.memoryMb;
        f.memoryMb.oninput();
      };
    });
    if (f.network) f.network.onchange = () => (form.network = f.network.checked);
    f.autostart.onchange = () => (form.autostart = f.autostart.checked);
    f.eula.onchange = () => (form.eula = f.eula.checked);
    f.port.oninput = () => (form.port = f.port.value);
    const pickWorld = (files, label) => {
      if (!files.length) return;
      form.world = { files, label, size: files.reduce((n, x) => n + x.size, 0) };
      render();
    };
    const archiveInput = $('#world-archive-input', f);
    const folderInput = $('#world-folder-input', f);
    archiveInput.onchange = () => pickWorld([...archiveInput.files], archiveInput.files[0]?.name);
    folderInput.onchange = () => pickWorld([...folderInput.files], folderInput.files[0]?.webkitRelativePath.split('/')[0]);
    if ($('#world-archive', f)) $('#world-archive', f).onclick = () => archiveInput.click();
    if ($('#world-folder', f)) $('#world-folder', f).onclick = () => folderInput.click();
    if ($('#world-clear', f)) {
      $('#world-clear', f).onclick = () => {
        form.world = null;
        render();
      };
    }
    f.onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('button[type=submit]', f);
      const label = btn.innerHTML;
      btn.disabled = true;
      const isPack = form.type === 'modpack';
      const packFile = isPack && mp.mode === 'upload' ? mp.file : null;
      const body = {
        name: form.name,
        type: isPack ? null : form.type,
        mcVersion: isPack ? null : form.mcVersion,
        loaderVersion: isPack ? null : form.loaderVersion || null,
        modpack: isPack && !packFile ? { versionId: mp.versionId } : undefined,
        memoryMb: form.memoryMb,
        port: form.port ? Number(form.port) : undefined,
        network: typeInfo().network ? form.network : false,
        autostart: form.autostart,
        eula: form.eula,
      };
      try {
        const what = packFile && !form.world ? 'modpack' : form.world && !packFile ? 'world' : 'files';
        const server =
          form.world || packFile
            ? await api.upload(
                '/api/servers',
                form.world?.files || [],
                (p) => (btn.textContent = p < 1 ? `Uploading ${what}… ${Math.round(p * 100)}%` : `Importing ${what}…`),
                { data: JSON.stringify(body), ...(packFile ? { modpack: packFile } : {}) },
              )
            : await api.post('/api/servers', body);
        toast(`${server.name} created, installing now`);
        await refreshServers();
        location.hash = `#/server/${server.id}/console`;
      } catch (err) {
        toastError(err);
        btn.innerHTML = label;
        btn.disabled = false;
      }
    };
  }

  render();
}
