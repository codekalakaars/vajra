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
  #overload-banner { margin: 14px 20px; padding: 12px 14px; border: 1px solid var(--bad); border-radius: 8px; }
  #overload-banner[hidden] { display: none; }
  button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  #git-control, #network-control, #activity-control { margin: 14px 0; padding: 12px; border: 1px solid var(--line); border-radius: 8px; }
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
<div id="banner" hidden><span id="message"></span><div id="detail" class="tag"></div><button id="apply" hidden>Apply and restart shell</button></div>
<div id="overload-banner" hidden><span id="overload-message"></span></div>
<main>
  <section id="git-control"><label for="git-mode"><strong>Git access</strong></label>
    <select id="git-mode"><option value="read-only">Read only</option><option value="commit">Allow commits</option></select>
    <div class="tag">Commit mode keeps Git configuration, hooks and external-worktree metadata read-only. Configuration-changing Git commands must be run outside the shell.</div>
  </section>
  <section id="network-control"><strong>Network</strong>
    <div id="network-mode">Loading...</div>
    <div class="tag">A host you allow here works on the agent's next attempt: no restart. Removing a host or switching the mode takes effect after "Apply and restart shell".</div>
    <div id="network-applied"></div>
    <div id="network-pending"></div>
    <button id="network-mode-toggle" type="button"></button>
    <div id="network-denials"></div>
    <div><input id="network-add-host" type="text" placeholder="host.example:443" spellcheck="false" autocomplete="off"> <button id="network-add" type="button">Add host</button></div>
    <div class="tag">The add box takes one exact lowercase host:443 entry. A denied host from the list has its own Allow button.</div>
  </section>
  <section id="activity-control"><strong>Session activity</strong>
    <div id="activity">Loading...</div>
    <div class="tag">What the running session has done so far, refreshed every few seconds. Allow adds a refused host to the on-disk allowlist through the Network section; it takes effect after "Apply and restart shell".</div>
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
  var overloadBanner = document.getElementById('overload-banner');
  var overloadMessage = document.getElementById('overload-message');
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
  var activityBody = document.getElementById('activity');

  function api(path, body) {
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) throw new Error(data.error || res.statusText); return data; });
    });
  }
  var detail = document.getElementById('detail');
  var liveNote = '', liveUntil = 0;
  function show(text, isError) { banner.hidden = false; banner.className = isError ? 'error' : ''; message.textContent = text; detail.textContent = ''; apply.hidden = true; }

  // The overload banner is separate from the rules banner above: it is the running session telling the
  // developer it is in trouble (and, when critical, when Vajra will act if it does not clear). The reason
  // is a string from the activity record, so it is written with textContent only, like everything else here.
  function renderOverload(overload) {
    if (!overload || (overload.level !== 'warning' && overload.level !== 'critical')) { overloadBanner.hidden = true; overloadMessage.textContent = ''; return; }
    var text = 'Overload ' + overload.level + ': ' + overload.why;
    if (overload.level === 'critical' && typeof overload.actsInMs === 'number' && overload.actsInMs > 0) {
      text += ' Vajra will act in about ' + Math.ceil(overload.actsInMs / 1000) + 's if this does not clear.';
    }
    overloadBanner.hidden = false;
    overloadMessage.textContent = text;
  }
  // What an Allow did, in the banner for a few seconds: "live" means the running shell can use it now, with no restart.
  function allowed(host, result) {
    if (result && result.live) { liveNote = 'Allowed ' + host + ' now, with no restart. Ask the agent to try again.'; liveUntil = Date.now() + 8000; poll(); }
    else if (result) { liveNote = ''; poll(); }
  }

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
          api('/api/network/allow-denied', { host: denial.target }).then(function (result) { allowed(denial.target, result); return pollNetwork(); }, function (error) { show(error.message, true); }).then(function () { allow.disabled = false; });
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

  // Activity names (hosts, file paths, command lines) come from inside the shell and are
  // untrusted, so every one is written with textContent below and never as HTML.
  function renderActivity(data) {
    activityBody.replaceChildren();
    if (!data || !data.running) { line(activityBody, 'No activity record is running for this session.'); return; }
    line(activityBody, 'Session ' + data.sessionId + (data.agent ? ' \\u00b7 ' + data.agent : '') + ' \\u00b7 network ' + data.network);
    line(activityBody, 'Hosts reached and refused');
    var hosts = data.hosts || [];
    if (!hosts.length) line(activityBody, 'No hosts recorded yet.');
    hosts.forEach(function (host) {
      var row = document.createElement('div'); row.className = 'denial';
      var target = document.createElement('span'); target.className = 'name'; target.textContent = host.target; row.appendChild(target);
      var bits = [];
      if (host.allowed) bits.push('allowed ' + host.allowed + ' times');
      if (host.denied) bits.push('refused ' + host.denied + ' times');
      if (host.failed) bits.push('failed ' + host.failed + ' times');
      var counts = document.createElement('span'); counts.className = 'tag'; counts.textContent = bits.join(' \\u00b7 '); row.appendChild(counts);
      if (host.reason && (host.denied || host.failed)) {
        var why = document.createElement('span'); why.className = 'tag'; why.textContent = host.reason; row.appendChild(why);
      }
      if (host.denied > 0 && host.offerable) {
        var allow = document.createElement('button'); allow.type = 'button'; allow.textContent = 'Allow ' + host.target;
        allow.onclick = function () {
          allow.disabled = true;
          api('/api/network/allow-denied', { host: host.target }).then(function (result) { allowed(host.target, result); return pollNetwork().then(pollActivity); }, function (error) { show(error.message, true); }).then(function () { allow.disabled = false; });
        };
        row.appendChild(allow);
      } else if (host.denied > 0) {
        var whyNot = document.createElement('span'); whyNot.className = 'tag';
        whyNot.textContent = 'refused, but not a valid host:443 name, so it cannot be allowed here';
        row.appendChild(whyNot);
      }
      activityBody.appendChild(row);
    });
    line(activityBody, 'Project files changed so far');
    var changes = data.changes || { created: [], modified: [], deleted: [] };
    function changeLines(title, prefix, list) {
      var paths = list || [];
      line(activityBody, title + ': ' + paths.length);
      paths.forEach(function (path) { line(activityBody, prefix + ' ' + path); });
    }
    changeLines('Created', '+', changes.created);
    changeLines('Modified', '~', changes.modified);
    changeLines('Deleted', '-', changes.deleted);
    if (data.traced) {
      line(activityBody, 'Commands run (' + (data.commands ? data.commands.total : 0) + ')');
      var commandLines = (data.commands && data.commands.lines) || [];
      if (!commandLines.length) line(activityBody, 'None recorded yet.');
      commandLines.forEach(function (commandLine) { line(activityBody, '$ ' + commandLine); });
    } else {
      line(activityBody, 'Commands were not recorded for this session: it ran headless or with --no-trace, or the tracer could not start here.');
    }
    if (data.notes && data.notes.length) {
      line(activityBody, 'Notes');
      data.notes.forEach(function (note) { line(activityBody, note); });
    }
    if (data.truncated) line(activityBody, 'Some activity is not shown because the list is long; run vajra activity show last for the full record.');
  }

  function pollActivity() {
    return api('/api/activity').then(renderActivity, function (error) { show(error.message, true); });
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
      renderOverload(status.overload);
      document.getElementById('project').textContent = status.project;
      gitMode.value = status.git;
      if (status.problem) { show('The rules cannot be used: ' + status.problem, true); return; }
      var change = status.change || { kind: status.pending ? 'restart' : 'none', reasons: [], added: [] };
      if (change.kind === 'none') {
        if (liveNote && Date.now() < liveUntil) { banner.hidden = false; banner.className = ''; message.textContent = liveNote; detail.textContent = ''; apply.hidden = true; return; }
        banner.hidden = true; return;
      }
      banner.hidden = false; banner.className = '';
      detail.textContent = '';
      if (change.kind === 'live') {
        message.textContent = 'A network change has not reached the running shell yet. It does not need a restart.';
        apply.textContent = 'Apply now'; apply.hidden = false; apply.disabled = false;
        return;
      }
      message.textContent = 'Rules changed. The shell is still using the old ones.';
      // Everything below is text from the server and from process names: written with textContent only.
      var parts = [];
      if (change.reasons && change.reasons.length) parts.push('Why a restart: ' + change.reasons.join('; ') + '.');
      var preview = status.preview;
      if (preview && preview.agent) parts.push('Restart resumes ' + preview.agent + (preview.resume ? ' with: ' + preview.resume : '') + '.');
      if (preview && preview.dropped && preview.dropped.length) parts.push('Not carried over: ' + preview.dropped.join(', ') + '.');
      if (preview && preview.others && preview.others.length) parts.push('These will end and are not resumed: ' + preview.others.join(', ') + '.');
      else if (preview) parts.push('Nothing else is running in the shell.');
      detail.textContent = parts.join(' ');
      apply.textContent = 'Apply and restart shell'; apply.hidden = false; apply.disabled = false;
    }, function () { renderOverload(null); show('Vajra has ended, or this page lost its session. Close it and use the new address vajra prints.', true); });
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
    api('/api/network/allow', { host: host }).then(function (result) {
      networkAddHost.value = '';
      allowed(host, result);
      return pollNetwork();
    }, function (error) { show(error.message, true); }).then(function () { networkAdd.disabled = false; });
  };

  apply.onclick = function () {
    apply.disabled = true;
    api('/api/apply', {}).then(function (result) {
      if (result && result.restarted === false) { if (result.live) { liveNote = 'Applied now, with no restart.'; liveUntil = Date.now() + 8000; } poll(); pollNetwork(); return; }
      message.textContent = 'Restarting the shell...'; detail.textContent = '';
      setTimeout(function () { poll(); pollNetwork(); pollActivity(); }, 1500);
    }, function (error) { show(error.message, true); });
  };

  refresh(); poll(); pollNetwork(); pollActivity();
  setInterval(function () { poll(); pollNetwork(); }, 2000);
  // Activity is recomputed against a project baseline on the server, so it
  // refreshes on its own slower cadence instead of with the status poll.
  setInterval(pollActivity, 4000);
})();
</script></body></html>`
}
