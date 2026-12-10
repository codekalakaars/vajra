/**
 * The control page. File names come from inside the shell, so they are untrusted: everything
 * is put on the page with textContent and never as HTML, and the page's policy allows only its
 * own inline script (by nonce) and requests back to this server.
 */
export function renderPage(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vajra</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; --accent: #2b6cb0; --bad: #c53030; --ok: #2f855a; }
  body { font: 14px/1.4 system-ui, sans-serif; margin: 0; }
  header { padding: 14px 20px; border-bottom: 1px solid var(--line); display: flex; gap: 12px; align-items: baseline; }
  h1 { font-size: 18px; margin: 0; }
  #project { color: var(--muted); font-family: ui-monospace, monospace; }
  #banner { margin: 14px 20px; padding: 12px 14px; border: 1px solid var(--accent); border-radius: 8px; display: flex; gap: 12px; align-items: center; justify-content: space-between; }
  #banner.error { border-color: var(--bad); }
  #banner[hidden] { display: none; }
  button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  #git-control, #network-control { margin: 14px 0; padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
  #git-mode { font: inherit; margin-left: 8px; }
  #network-mode { margin: 6px 0; }
  #network-applied, #network-pending { margin: 6px 0 10px; }
  #network-control button { margin-top: 6px; }
  #network-add-host { font: inherit; margin-top: 8px; padding: 5px 8px; width: 260px; }
  .denial { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 3px 0; }
  .denial.failed { color: var(--muted); }
  .denial .name { font-family: ui-monospace, monospace; }
  main { padding: 6px 20px 40px; }
  .head, .row { display: grid; grid-template-columns: 1fr 64px 64px 64px 64px 110px; align-items: center; gap: 6px; padding: 3px 0; }
  .head { color: var(--muted); font-size: 12px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
  .head span:not(:first-child), .row .cell { text-align: center; }
  .name { font-family: ui-monospace, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .caret { display: inline-block; width: 18px; cursor: pointer; user-select: none; color: var(--muted); }
  .kids { margin-left: 18px; border-left: 1px solid var(--line); padding-left: 8px; }
  .tag { font-size: 11px; color: var(--muted); text-align: center; }
  .hidden-tag { color: var(--bad); font-weight: 600; }
  .locked { opacity: .55; }
  input[type=checkbox] { width: 16px; height: 16px; }
</style></head>
<body>
<header><h1>Vajra</h1><span id="project"></span></header>
<div id="banner" hidden><span id="message"></span><button id="apply" hidden>Apply and restart shell</button></div>
<main>
  <section id="git-control"><label for="git-mode"><strong>Git access</strong></label>
    <select id="git-mode"><option value="read-only">Read only</option><option value="commit">Allow commits</option></select>
    <div class="tag">Commit mode keeps Git configuration, hooks and external-worktree metadata read-only. Configuration-changing Git commands must be run outside the shell.</div>
  </section>
  <section id="network-control"><strong>Network</strong>
    <div id="network-mode">Loading...</div>
    <div class="tag">Changing this list does not affect the running shell. It takes effect after "Apply and restart shell".</div>
    <div id="network-applied"></div>
    <div id="network-pending"></div>
    <button id="network-mode-toggle" type="button"></button>
    <div id="network-denials"></div>
    <div><input id="network-add-host" type="text" placeholder="host.example:443" spellcheck="false" autocomplete="off"> <button id="network-add" type="button">Add host</button></div>
    <div class="tag">The add box takes one exact lowercase host:443 entry. A denied host from the list has its own Allow button.</div>
  </section>
  <div class="head"><span>Path</span><span>Read</span><span>Write</span><span>Delete</span><span>Create</span><span>Source</span></div>
  <div id="tree"></div>
</main>
<script nonce="${nonce}">
(function () {
  var token = new URLSearchParams(location.hash.slice(1)).get('token');
  history.replaceState(null, '', location.pathname);
  var expanded = { '': true };
  var banner = document.getElementById('banner');
  var message = document.getElementById('message');
  var apply = document.getElementById('apply');
  var gitMode = document.getElementById('git-mode');
  var networkMode = document.getElementById('network-mode');
  var networkApplied = document.getElementById('network-applied');
  var networkPending = document.getElementById('network-pending');
  var networkDenials = document.getElementById('network-denials');
  var networkToggle = document.getElementById('network-mode-toggle');
  var networkAdd = document.getElementById('network-add');
  var networkAddHost = document.getElementById('network-add-host');
  var networkConfirm = { open: '', restricted: '' };
  var diskMode = 'open';

  function api(path, body) {
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) throw new Error(data.error || res.statusText); return data; });
    });
  }
  function show(text, isError) { banner.hidden = false; banner.className = isError ? 'error' : ''; message.textContent = text; apply.hidden = true; }

  // Every value here (a host from a CONNECT request, a policy entry) is written with textContent.
  function line(into, text) {
    var node = document.createElement('div'); node.className = 'tag'; node.textContent = text; into.appendChild(node); return node;
  }

  function renderNetworkList(into, title, network) {
    into.replaceChildren();
    line(into, title);
    if (!network) { line(into, 'No shell is running yet.'); return; }
    line(into, 'Mode: ' + network.mode);
    if (network.mode !== 'restricted') return;
    line(into, 'Presets: ' + (network.presets && network.presets.length ? network.presets.join(', ') : 'none'));
    line(into, 'Explicit entries: ' + (network.allow && network.allow.length ? network.allow.join(', ') : 'none'));
    line(into, 'Effective list: ' + (network.effective && network.effective.length ? network.effective.join(', ') : 'no hosts'));
  }

  function denialRow(denial) {
    var row = document.createElement('div'); row.className = denial.kind === 'failed' ? 'denial failed' : 'denial';
    var target = document.createElement('span'); target.className = 'name'; target.textContent = denial.target; row.appendChild(target);
    var reason = document.createElement('span'); reason.className = 'tag'; reason.textContent = denial.reason; row.appendChild(reason);
    var count = document.createElement('span'); count.className = 'tag'; count.textContent = denial.count + ' times'; row.appendChild(count);
    var seen = document.createElement('span'); seen.className = 'tag'; seen.textContent = denial.lastSeen ? new Date(denial.lastSeen).toLocaleTimeString() : 'unknown time'; row.appendChild(seen);
    return row;
  }

  function renderDenials(denials) {
    networkDenials.replaceChildren();
    // A failure is an already-allowed host that could not be reached, so it gets its own
    // muted group with no Allow button: allowlisting it again would change nothing.
    var denied = denials.filter(function (denial) { return denial.kind !== 'failed'; });
    var failed = denials.filter(function (denial) { return denial.kind === 'failed'; });
    line(networkDenials, 'Recent denials from the running shell');
    if (!denied.length) line(networkDenials, 'None.');
    denied.forEach(function (denial) {
      var row = denialRow(denial);
      if (denial.offerable) {
        var allow = document.createElement('button'); allow.type = 'button'; allow.textContent = 'Allow ' + denial.target;
        allow.onclick = function () {
          allow.disabled = true;
          api('/api/network/allow-denied', { host: denial.target }).then(pollNetwork, function (error) { show(error.message, true); }).then(function () { allow.disabled = false; });
        };
        row.appendChild(allow);
      } else {
        var why = document.createElement('span'); why.className = 'tag';
        why.textContent = 'not a valid host:443 denial, so it cannot be allowed here';
        row.appendChild(why);
      }
      networkDenials.appendChild(row);
    });
    if (failed.length) {
      line(networkDenials, 'Allowed hosts that failed to connect');
      failed.forEach(function (denial) {
        networkDenials.appendChild(denialRow(denial));
      });
    }
  }

  function renderNetwork(data) {
    if (data.confirm) networkConfirm = data.confirm;
    var applied = data.applied, pending = data.pending;
    var modeText = applied ? 'Applied: ' + applied.mode : 'No shell is running yet';
    if (pending && (!applied || pending.mode !== applied.mode)) modeText += ' \\u00b7 on disk: ' + pending.mode;
    networkMode.textContent = modeText;
    renderNetworkList(networkApplied, 'Applied to the running shell', applied);
    renderNetworkList(networkPending, 'On disk (takes effect after Apply and restart shell)', pending);
    if (data.problem) line(networkPending, 'The rules cannot be used: ' + data.problem);
    renderDenials(data.denials || []);
    diskMode = pending ? pending.mode : applied ? applied.mode : 'open';
    networkToggle.textContent = diskMode === 'restricted' ? 'Switch to open networking' : 'Switch to restricted networking';
    networkAdd.disabled = diskMode !== 'restricted';
    networkAddHost.disabled = diskMode !== 'restricted';
  }

  function pollNetwork() {
    return api('/api/network').then(renderNetwork, function (error) { show(error.message, true); });
  }

  function checkbox(entry, right) {
    var cell = document.createElement('span'); cell.className = 'cell';
    var box = document.createElement('input'); box.type = 'checkbox'; box.checked = entry.rights[right];
    box.disabled = !!entry.locked || (right === 'create' && !!entry.createLocked) || ((right === 'delete' || right === 'create') && !entry.isDir) || (entry.root && right !== 'create');
    box.title = right === 'create' ? entry.createLocked || entry.locked || '' : entry.locked || '';
    cell.appendChild(box);
    return { cell: cell, box: box };
  }

  function row(entry, kids) {
    var wrap = document.createElement('div');
    var line = document.createElement('div'); line.className = 'row' + (entry.locked ? ' locked' : '');
    var name = document.createElement('span'); name.className = 'name'; name.title = entry.locked || entry.path;
    var caret = document.createElement('span'); caret.className = 'caret'; caret.textContent = entry.expandable && !entry.root ? (expanded[entry.path] ? '\\u25be' : '\\u25b8') : '';
    name.appendChild(caret); name.appendChild(document.createTextNode(entry.root ? '(project root)' : entry.name + (entry.isDir ? '/' : '')));
    if (entry.expandable && !entry.root) caret.onclick = name.onclick = function () { expanded[entry.path] = !expanded[entry.path]; refresh(); };
    var r = checkbox(entry, 'read'), w = checkbox(entry, 'write'), d = checkbox(entry, 'delete'), c = checkbox(entry, 'create');
    // Write already includes create, so the two are not both asked for.
    function sync() { c.box.disabled = !!entry.locked || !!entry.createLocked || !entry.isDir || w.box.checked; if (w.box.checked) c.box.checked = false; }
    sync();
    var tag = document.createElement('span'); tag.className = 'tag';
    tag.textContent = entry.root ? 'root' : entry.rights.read ? entry.source : 'hidden';
    if (!entry.rights.read) tag.className += ' hidden-tag';
    [r, w, d, c].forEach(function (item) {
      item.box.onchange = function () {
        // Rights depend on each other: a hidden path cannot be written, and a delete or a write needs the one before it.
        if (!r.box.checked) { w.box.checked = false; d.box.checked = false; c.box.checked = false; }
        if (d.box.checked) { w.box.checked = true; r.box.checked = true; }
        if (w.box.checked) r.box.checked = true;
        if (c.box.checked) r.box.checked = true;
        sync();
        api('/api/rights', { path: entry.path, isDir: entry.isDir, read: r.box.checked, write: w.box.checked, delete: d.box.checked, create: c.box.checked })
          .then(poll, function (error) { show(error.message, true); })
          .then(refresh);
      };
    });
    [name, r.cell, w.cell, d.cell, c.cell, tag].forEach(function (node) { line.appendChild(node); });
    wrap.appendChild(line);
    if (kids) wrap.appendChild(kids);
    return wrap;
  }

  function folder(path, into) {
    return api('/api/list?path=' + encodeURIComponent(path)).then(function (data) {
      if (path === '') {
        // The project root: only create can be given here, so new files can be made directly in the project.
        into.appendChild(row({ name: '', path: '', isDir: true, root: true, source: 'default', locked: null, rights: { read: data.read, write: false, delete: false, create: data.create } }, null));
      }
      var pending = data.entries.map(function (entry) {
        if (!entry.isDir || !entry.expandable || !expanded[entry.path]) return Promise.resolve(row(entry, null));
        var kids = document.createElement('div'); kids.className = 'kids';
        return folder(entry.path, kids).then(function () { return row(entry, kids); });
      });
      return Promise.all(pending).then(function (rows) { rows.forEach(function (node) { into.appendChild(node); }); });
    });
  }

  function refresh() {
    var next = document.createElement('div');
    return folder('', next).then(function () { document.getElementById('tree').replaceChildren.apply(document.getElementById('tree'), [next]); }, function (error) { show(error.message, true); });
  }

  function poll() {
    return api('/api/status').then(function (status) {
      document.getElementById('project').textContent = status.project;
      gitMode.value = status.git;
      if (status.problem) { show('The rules cannot be used: ' + status.problem, true); return; }
      if (!status.pending) { banner.hidden = true; return; }
      banner.hidden = false; banner.className = '';
      message.textContent = 'Rules changed. The shell is still using the old ones.' + (status.agent ? ' ' + status.agent + ' will be resumed.' : '');
      apply.hidden = false; apply.disabled = false;
    }, function () { show('Vajra has ended, or this page lost its session. Close it and use the new address vajra prints.', true); });
  }

  gitMode.onchange = function () {
    gitMode.disabled = true;
    api('/api/git', { git: gitMode.value }).then(poll, function (error) { show(error.message, true); }).then(function () { gitMode.disabled = false; });
  };

  networkToggle.onclick = function () {
    var next = diskMode === 'restricted' ? 'open' : 'restricted';
    var text = networkConfirm[next];
    // The server compares the same text, so the consequence has to be on screen and approved.
    if (!text || !window.confirm(text)) return;
    networkToggle.disabled = true;
    api('/api/network/mode', { mode: next, confirm: text }).then(pollNetwork, function (error) { show(error.message, true); }).then(function () { networkToggle.disabled = false; });
  };

  networkAdd.onclick = function () {
    var host = networkAddHost.value.trim();
    if (!host) return;
    networkAdd.disabled = true;
    api('/api/network/allow', { host: host }).then(function () {
      networkAddHost.value = '';
      return pollNetwork();
    }, function (error) { show(error.message, true); }).then(function () { networkAdd.disabled = false; });
  };

  apply.onclick = function () {
    apply.disabled = true; message.textContent = 'Restarting the shell...';
    api('/api/apply', {}).then(function () { setTimeout(function () { poll(); pollNetwork(); }, 1500); }, function (error) { show(error.message, true); });
  };

  refresh(); poll(); pollNetwork(); setInterval(function () { poll(); pollNetwork(); }, 2000);
})();
</script></body></html>`
}
