/**
 * The dashboard page: one list of every session and one detail view.
 * Everything it shows comes from inside a confined shell, so every
 * recorded string is put on the page with `textContent` and never as
 * HTML, and the page's policy allows only its own inline script (by
 * nonce) and requests back to this server — the control page's rules.
 */
export function renderUiPage(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vajra sessions</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #666; --accent: #2b6cb0; --bad: #c53030; --ok: #2f855a; --warn: #b7791f; --panel: #f6f6f6; --sel: #2b6cb022; }
  @media (prefers-color-scheme: dark) {
    :root { --muted: #aaa; --panel: #1a1a1a; --accent: #63b3ed; --bad: #fc8181; --ok: #68d391; --warn: #ecc94b; --sel: #63b3ed33; }
  }
  body { font: 14px/1.4 system-ui, sans-serif; margin: 0; }
  header { padding: 12px 16px; border-bottom: 1px solid var(--line); display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  h1 { font-size: 18px; margin: 0; }
  #status { color: var(--muted); }
  #layout { display: flex; align-items: stretch; min-height: calc(100vh - 53px); }
  #list-pane { width: 320px; flex: none; border-right: 1px solid var(--line); display: flex; flex-direction: column; }
  #search { font: inherit; margin: 10px; padding: 7px 9px; border: 1px solid var(--line); border-radius: 6px; background: transparent; }
  #session-list { overflow-y: auto; flex: 1; padding: 0 6px 10px; }
  .session { padding: 8px 10px; border-radius: 8px; cursor: pointer; margin-bottom: 4px; }
  .session:hover { background: var(--panel); }
  .session.selected { background: var(--sel); }
  .session .top { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .session .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session .sub, .muted { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge { font-size: 11px; padding: 1px 7px; border-radius: 99px; border: 1px solid var(--line); color: var(--muted); }
  .badge.running { color: var(--ok); border-color: var(--ok); }
  .badge.stale { color: var(--warn); border-color: var(--warn); }
  .badge.ended { color: var(--muted); }
  .badge.changed { color: var(--warn); border-color: var(--warn); }
  #detail-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  #detail { overflow-y: auto; padding: 14px 18px 40px; flex: 1; }
  #detail-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
  #detail-title { font-size: 16px; font-weight: 600; margin: 0; overflow-wrap: anywhere; }
  #tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); margin: 10px 0 14px; flex-wrap: wrap; }
  .tab { padding: 6px 12px; border: 1px solid transparent; border-bottom: none; border-radius: 6px 6px 0 0; background: transparent; color: var(--muted); cursor: pointer; font: inherit; }
  .tab.active { color: inherit; border-color: var(--line); background: var(--panel); }
  button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  button.secondary { background: transparent; color: var(--accent); }
  button.danger { background: var(--bad); border-color: var(--bad); }
  .rowline { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; padding: 3px 0; }
  .mono { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
  .field { display: grid; grid-template-columns: 150px 1fr; gap: 4px 12px; padding: 2px 0; }
  .field dt { color: var(--muted); }
  .field dd { margin: 0; overflow-wrap: anywhere; }
  .allow-line { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .allow-line input { font: 12px ui-monospace, monospace; padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; flex: 1; min-width: 220px; }
  #stop-box { border: 1px solid var(--bad); border-radius: 8px; padding: 10px 12px; margin: 10px 0; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  #banner { margin: 10px 16px 0; padding: 10px 12px; border: 1px solid var(--accent); border-radius: 8px; }
  #banner[hidden] { display: none; }
  #banner.error { border-color: var(--bad); }
  .empty { padding: 24px 16px; color: var(--muted); }
  @media (max-width: 700px) {
    #layout { flex-direction: column; }
    #list-pane { width: auto; border-right: none; border-bottom: 1px solid var(--line); }
    #session-list { max-height: 38vh; }
    .field { grid-template-columns: 110px 1fr; }
  }
</style></head>
<body>
<header><h1>Vajra sessions</h1><span id="status">Loading…</span></header>
<div id="banner" hidden><span id="banner-text"></span></div>
<div id="layout">
  <aside id="list-pane">
    <input id="search" type="search" placeholder="Filter by project, agent or name" aria-label="Filter sessions by project, agent or name" spellcheck="false" autocomplete="off">
    <div id="session-list"></div>
  </aside>
  <section id="detail-pane">
    <div id="detail"><div class="empty">Select a session.</div></div>
  </section>
</div>
<script nonce="${nonce}">
(function () {
  var hash = location.hash.slice(1);
  var token = hash.indexOf('=') >= 0 ? new URLSearchParams(hash).get('token') : hash;
  history.replaceState(null, '', location.pathname);
  var listEl = document.getElementById('session-list');
  var detailEl = document.getElementById('detail');
  // What the selected session's own control socket says (its pending change, what it was refused), or null when it has none.
  var control = null;
  var searchEl = document.getElementById('search');
  var statusEl = document.getElementById('status');
  var banner = document.getElementById('banner');
  var bannerText = document.getElementById('banner-text');
  var sessions = [];
  var selectedId = null;
  var activeTab = 'overview';
  var tabChosen = false;
  var confirmStopFor = null;
  // Timeline filter state lives here, not in the rebuilt DOM, so the 2-second
  // poll (and toggling a chip) keeps what the user picked while the page is open.
  var timelineKinds = { cmd: true, net: true, file: true, note: true };
  var timelineFilter = '';
  var timelineFilterActive = false;
  // Null prototype: a program really can be named __proto__ or constructor.
  var expandedPrograms = Object.create(null);
  var lastDetail = null;

  function api(path, body) {
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) throw new Error(data.error || res.statusText); return data; });
    });
  }
  function show(text, isError) {
    banner.hidden = false; banner.className = isError ? 'error' : ''; bannerText.textContent = text;
  }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function line(into, text, cls) { return into.appendChild(el('div', cls || '', text)); }

  function matches(session, needle) {
    if (!needle) return true;
    var hay = [session.project || '', session.agent || '', session.name || '', session.id || ''];
    return hay.join('\\n').toLowerCase().indexOf(needle) >= 0;
  }

  function renderList() {
    var listScroll = listEl.scrollTop;
    var needle = searchEl.value.trim().toLowerCase();
    listEl.replaceChildren();
    var visible = sessions.filter(function (session) { return matches(session, needle); });
    if (sessions.length === 0) {
      line(listEl, 'No sessions yet. Start one with vajra, vajra run, or an agent command, then it appears here.', 'empty');
    } else if (visible.length === 0) {
      line(listEl, 'No sessions match that filter.', 'empty');
    }
    visible.forEach(function (session) {
      var row = el('div', 'session' + (session.id === selectedId ? ' selected' : ''));
      var top = el('div', 'top');
      var title = session.name || (session.project ? session.project.split('/').pop() : session.id);
      top.appendChild(el('span', 'title', title));
      top.appendChild(el('span', 'badge ' + session.state, session.state));
      if (session.agent) top.appendChild(el('span', 'badge', session.agent));
      if (session.rulesChanged) top.appendChild(el('span', 'badge changed', 'rules changed'));
      if (session.overload) top.appendChild(el('span', 'badge changed', 'overload: ' + session.overload.level));
      row.appendChild(top);
      var sub = session.project || session.id;
      var subEl = el('div', 'sub', sub);
      subEl.title = sub;
      row.appendChild(subEl);
      var meta = session.age + ' old · ' + (session.network || 'network unknown') + (session.headless ? ' · headless' : '');
      row.appendChild(el('div', 'sub', meta));
      row.appendChild(el('div', 'sub mono', session.id));
      row.onclick = function () { selectedId = session.id; confirmStopFor = null; renderList(); pollDetail(); };
      listEl.appendChild(row);
    });
    listEl.scrollTop = listScroll;
    var running = sessions.filter(function (session) { return session.state === 'running'; }).length;
    statusEl.textContent = sessions.length + ' session' + (sessions.length === 1 ? '' : 's') + (running ? ', ' + running + ' running' : '');
  }

  function fieldList(into, pairs) {
    var dl = el('dl', 'field');
    pairs.forEach(function (pair) {
      dl.appendChild(el('dt', '', pair[0]));
      dl.appendChild(el('dd', '', pair[1] === null || pair[1] === undefined || pair[1] === '' ? '—' : String(pair[1])));
    });
    into.appendChild(dl);
  }

  function yesNo(value) { return value === null || value === undefined ? 'unknown' : value ? 'yes' : 'no'; }

  // Restart a running session from here: the same verified signal as vajra restart. It reads the rules on disk again
  // and resumes the agent. A headless session has no restart loop, so it gets no button.
  function renderRestartBox(into, session) {
    if (!session || session.state !== 'running' || session.headless) return;
    var wrap = el('div'); wrap.id = 'restart-box';
    var button = el('button', 'secondary', session.rulesChanged ? 'Restart to apply the new rules' : 'Restart session');
    button.type = 'button';
    button.onclick = function () {
      button.disabled = true;
      api('/api/sessions/' + encodeURIComponent(session.id) + '/restart', {}).then(function (data) {
        show(data.message || 'Restart requested.', false);
        pollSessions();
      }, function (error) { show(error.message, true); pollDetail(); });
    };
    wrap.appendChild(button);
    wrap.appendChild(el('span', 'muted', session.rulesChanged ? 'The rules on disk differ from the ones this session started with. The agent is resumed.' : 'Reads the rules on disk again and resumes the agent.'));
    into.appendChild(wrap);
    // What the session itself says the change needs, and what the restart would end (text only: process names come from the shell).
    if (control && control.change && control.change.kind === 'restart') {
      var parts = [];
      if (control.change.reasons && control.change.reasons.length) parts.push('Why a restart: ' + control.change.reasons.join('; ') + '.');
      var preview = control.preview;
      if (preview && preview.agent) parts.push('Restart resumes ' + preview.agent + (preview.resume ? ' with: ' + preview.resume : '') + '.');
      if (preview && preview.others && preview.others.length) parts.push('These will end and are not resumed: ' + preview.others.join(', ') + '.');
      line(into, parts.join(' '), 'muted');
    }
    if (control && control.change && control.change.kind === 'live') {
      var applyNow = el('button', '', 'Apply the network change now');
      applyNow.type = 'button';
      applyNow.onclick = function () {
        applyNow.disabled = true;
        api('/api/sessions/' + encodeURIComponent(session.id) + '/control/apply', {}).then(function () { show('Applied now, with no restart.', false); pollDetail(); }, function (error) { show(error.message, true); pollDetail(); });
      };
      into.appendChild(applyNow);
    }
  }

  function renderStopBox(into, session) {
    if (!session || session.state === 'ended') return;
    var wrap = el('div'); wrap.id = 'stop-box';
    if (confirmStopFor !== session.id) {
      var button = el('button', 'danger', 'Stop session');
      button.type = 'button';
      button.onclick = function () { confirmStopFor = session.id; pollDetail(); };
      wrap.appendChild(button);
      wrap.appendChild(el('span', 'muted', session.state === 'stale' ? 'This session is stale; stopping it reports that its process is already gone.' : 'Sends SIGTERM to the session, after checking the process is still that session.'));
    } else {
      wrap.appendChild(el('span', '', 'Stop session ' + session.id + '?'));
      var yes = el('button', 'danger', 'Yes, stop it');
      yes.type = 'button';
      yes.onclick = function () {
        yes.disabled = true;
        api('/api/sessions/' + encodeURIComponent(session.id) + '/stop', {}).then(function (data) {
          confirmStopFor = null;
          show(data.message || 'Stopped.', false);
          pollSessions();
        }, function (error) {
          confirmStopFor = null;
          show(error.message, true);
          pollDetail();
        });
      };
      var no = el('button', 'secondary', 'Cancel');
      no.type = 'button';
      no.onclick = function () { confirmStopFor = null; pollDetail(); };
      wrap.appendChild(yes); wrap.appendChild(no);
    }
    into.appendChild(wrap);
  }

  function renderOverview(into, detail) {
    var session = detail.session;
    if (session.overload) line(into, 'Overload ' + session.overload.level + ': ' + session.overload.why, 'muted');
    fieldList(into, [
      ['Session', session.id],
      ['State', session.state],
      ['Agent', session.agent],
      ['Name', session.name],
      ['Project', session.project],
      ['Started', session.startedAt ? session.startedAt + ' (' + session.age + ' ago)' : null],
      ['Ended', session.endedAt],
      ['Duration', Math.round((session.durationMs || 0) / 1000) + 's'],
      ['Exit code', session.exitCode === null || session.exitCode === undefined ? null : String(session.exitCode)],
      ['Network', (session.network || 'unknown') + (session.allowlistSize === null || session.allowlistSize === undefined ? '' : ' · allowlist ' + session.allowlistSize)],
      ['PID', session.pid],
      ['Headless', yesNo(session.headless)],
      ['Command', session.command && session.command.length ? session.command.join(' ') : null],
      ['Policy', session.policy],
      ['Recorded', 'hosts ' + yesNo(session.sources.net) + ', commands ' + yesNo(session.sources.exec) + ', file operations ' + yesNo(session.sources.files) + ', project changes ' + yesNo(session.sources.changes)],
    ]);
    var count = detail.changes.created.length + detail.changes.modified.length + detail.changes.deleted.length;
    line(into, 'Files changed so far: ' + count + ' (' + detail.changes.created.length + ' created, ' + detail.changes.modified.length + ' modified, ' + detail.changes.deleted.length + ' deleted)' + (session.liveChanges ? ' — computed now, the session has not ended' : '') + '. See the Files tab.', 'muted');
    if (detail.truncated) line(into, 'Some of this session is not shown because the list is long; run vajra activity show for the full record.', 'muted');
  }

  var TIMELINE_KINDS = ['cmd', 'net', 'file', 'note'];

  function renderTimeline(into, detail) {
    var chips = el('div', 'rowline');
    TIMELINE_KINDS.forEach(function (kind) {
      var chip = el('button', timelineKinds[kind] ? '' : 'secondary', kind);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', timelineKinds[kind] ? 'true' : 'false');
      chip.onclick = function () {
        timelineKinds[kind] = !timelineKinds[kind];
        timelineFilterActive = false;
        if (lastDetail) renderDetail(lastDetail); else pollDetail();
      };
      chips.appendChild(chip);
    });
    into.appendChild(chips);
    var boxRow = el('div', 'rowline');
    var box = document.createElement('input');
    box.type = 'search';
    box.value = timelineFilter;
    box.placeholder = 'Search this timeline';
    box.setAttribute('aria-label', 'Search the timeline text');
    boxRow.appendChild(box);
    into.appendChild(boxRow);
    box.oninput = function () {
      timelineFilter = box.value;
      timelineFilterActive = true;
      if (lastDetail) renderDetail(lastDetail); else pollDetail();
    };
    if (timelineFilterActive) {
      // The poll rebuilt the box under the user's hands: put the caret back
      // where it was once this render is attached, then stop claiming focus.
      Promise.resolve().then(function () {
        box.focus();
        if (box.setSelectionRange) box.setSelectionRange(box.value.length, box.value.length);
        timelineFilterActive = false;
      });
    }
    if (!detail.commands) {
      line(into, 'Commands were not recorded for this session \\u2014 it predates exec recording by default, so this timeline has no command rows.', 'muted');
    }
    var needle = timelineFilter.trim().toLowerCase();
    var rows = (detail.timeline || []).filter(function (row) {
      return timelineKinds[row.kind] && (!needle || row.text.toLowerCase().indexOf(needle) >= 0);
    });
    if (!rows.length) {
      line(into, detail.timeline && detail.timeline.length ? 'Nothing matches those filters.' : 'Nothing recorded yet.');
    }
    var fileHeadingShown = false;
    rows.forEach(function (row) {
      if (row.kind === 'file' && !fileHeadingShown) {
        fileHeadingShown = true;
        line(into, 'Files changed so far');
      }
      var rowLine = el('div', 'rowline');
      rowLine.appendChild(el('span', 'muted mono', row.ago));
      rowLine.appendChild(el('span', 'badge', row.kind));
      rowLine.appendChild(el('span', row.kind === 'cmd' ? 'mono' : '', row.text));
      into.appendChild(rowLine);
    });
    if (detail.timelineTruncated) {
      line(into, 'Timeline cut: showing the newest ' + (detail.timeline || []).length + ' rows; run vajra activity show for the full record.', 'muted');
    }
  }

  function renderCommands(into, detail) {
    if (!detail.commands) { line(into, 'Commands were not recorded for this session \\u2014 it was recorded before exec was on by default, so there are no command rows to group.'); return; }
    line(into, detail.commands.total + ' commands run (' + detail.commands.programs.length + ' programs)');
    if (!detail.commands.programs.length) { line(into, 'None recorded yet.'); return; }
    detail.commands.programs.forEach(function (program) {
      var head = el('div', 'rowline');
      var toggle = el('button', 'secondary', (expandedPrograms[program.name] ? '\\u25be ' : '\\u25b8 ') + program.name + ' \\u00d7' + program.count);
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', expandedPrograms[program.name] ? 'true' : 'false');
      toggle.onclick = function () {
        expandedPrograms[program.name] = !expandedPrograms[program.name];
        timelineFilterActive = false;
        if (lastDetail) renderDetail(lastDetail); else pollDetail();
      };
      head.appendChild(toggle);
      if (program.lastSeenAgo) head.appendChild(el('span', 'muted', 'last seen ' + program.lastSeenAgo));
      // A parent is shown only when the exec events carried a ppid; the data
      // layer sends null parents otherwise, so nothing is invented here.
      if (program.parents) {
        head.appendChild(el('span', 'muted', 'under ' + program.parents.join(', ') + (program.omittedParents ? ' +' + program.omittedParents + ' more' : '')));
      }
      into.appendChild(head);
      if (expandedPrograms[program.name]) {
        if (!program.lines.length) line(into, 'None recorded yet.', 'muted');
        program.lines.forEach(function (commandLine) { line(into, '$ ' + commandLine, 'mono'); });
        if (program.omittedLines) line(into, '+' + program.omittedLines + ' more distinct command lines not shown', 'muted');
      }
    });
  }

  function renderNetwork(into, detail) {
    if (!detail.hosts.length) { line(into, 'No hosts recorded yet.'); return; }
    detail.hosts.forEach(function (host) {
      var row = el('div', 'rowline');
      row.appendChild(el('span', 'mono', host.target));
      var bits = [];
      if (host.allowed) bits.push('allowed ' + host.allowed + ' times');
      if (host.denied) bits.push('refused ' + host.denied + ' times');
      if (host.failed) bits.push('failed ' + host.failed + ' times');
      row.appendChild(el('span', 'muted', bits.join(' · ')));
      if (host.reason && (host.denied || host.failed)) row.appendChild(el('span', 'muted', host.reason));
      into.appendChild(row);
      if (host.denied > 0) {
        var agent = detail.session.agent || 'default';
        var command = 'vajra config set ' + agent + ' network.allow ' + host.target;
        var allowRow = el('div', 'allow-line');
        var input = document.createElement('input');
        input.type = 'text'; input.readOnly = true; input.value = command;
        input.setAttribute('aria-label', 'Command to allow ' + host.target);
        var copy = el('button', 'secondary', 'Copy');
        copy.type = 'button';
        copy.onclick = function () {
          input.focus(); input.select();
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(command).then(function () { copy.textContent = 'Copied'; }, function () { copy.textContent = 'Selected'; });
          } else { copy.textContent = 'Selected'; }
        };
        allowRow.appendChild(input); allowRow.appendChild(copy);
        // The session's own control socket can allow it for this project at once, with no restart.
        if (host.offerable && control && control.available && detail.session.state === 'running') {
          var now = el('button', '', 'Allow now');
          now.type = 'button';
          now.onclick = function () {
            now.disabled = true;
            api('/api/sessions/' + encodeURIComponent(detail.session.id) + '/control/allow', { host: host.target }).then(function (data) {
              show(data.live ? 'Allowed ' + host.target + ' now, with no restart. Ask the agent to try again.' : 'Saved ' + host.target + '; it waits for the restart the session already needs.', false);
              pollDetail();
            }, function (error) { show(error.message, true); pollDetail(); });
          };
          allowRow.appendChild(now);
        }
        into.appendChild(allowRow);
        var noteText = host.offerable
          ? 'Refused host. Allow now adds it to this project\\u2019s .vajra.json and takes effect at once; the command adds it to this agent\\u2019s default list in every project. Check with vajra why first.'
          : 'Refused, but not a valid host:443 name, so vajra config set would refuse it; check with vajra why first.';
        line(into, noteText, 'muted');
      }
    });
  }

  function renderFiles(into, detail) {
    function group(title, prefix, paths) {
      line(into, title + ': ' + paths.length);
      paths.forEach(function (path) { line(into, prefix + ' ' + path, 'mono'); });
    }
    group('Created', '+', detail.changes.created);
    group('Modified', '~', detail.changes.modified);
    group('Deleted', '-', detail.changes.deleted);
    if (detail.fileOperations) {
      line(into, 'File operations attempted (traced)');
      detail.fileOperations.forEach(function (attempt) {
        var parts = Object.keys(attempt.byOp).map(function (op) { return op + ' ' + attempt.byOp[op].length; }).join(', ');
        line(into, attempt.zone + ': ' + parts + (attempt.notInView.length ? ' (' + attempt.notInView.length + ' not in the view)' : ''), 'mono');
        Object.keys(attempt.byOp).forEach(function (op) {
          attempt.byOp[op].forEach(function (path) { line(into, '  ' + op + ' ' + path, 'mono'); });
        });
        attempt.notInView.forEach(function (path) { line(into, '  not in view: ' + path, 'mono'); });
        (attempt.denied || []).forEach(function (denied) {
          line(into, '  denied by policy evaluation: ' + denied.op + ' ' + denied.path + ' (' + denied.kind + (denied.count > 1 ? ', ×' + denied.count : '') + ') — ' + denied.rule, 'mono');
          line(into, '    fix: ' + denied.fix, 'muted');
        });
      });
    }
  }

  function renderNotes(into, detail) {
    if (!detail.notes.length) { line(into, 'No notes recorded.'); return; }
    detail.notes.forEach(function (note) { line(into, note); });
  }

  var TABS = [
    ['timeline', 'Timeline', renderTimeline],
    ['overview', 'Overview', renderOverview],
    ['commands', 'Commands', renderCommands],
    ['network', 'Network', renderNetwork],
    ['files', 'Files', renderFiles],
    ['notes', 'Notes', renderNotes],
  ];

  function renderDetail(detail) {
    lastDetail = detail;
    var detailScroll = detailEl.scrollTop;
    detailEl.replaceChildren();
    if (!detail) {
      detailEl.appendChild(el('div', 'empty', sessions.length ? 'Select a session.' : 'No sessions yet. Start one with vajra, then it appears here.'));
      return;
    }
    var session = detail.session;
    // Until the user picks a tab, a running session opens on what it is doing.
    if (!tabChosen) activeTab = session.state === 'running' ? 'timeline' : 'overview';
    var head = el('div'); head.id = 'detail-head';
    head.appendChild(el('h2', '', ''));
    head.children[0].id = 'detail-title';
    head.children[0].textContent = session.name || session.project || session.id;
    head.appendChild(el('span', 'badge ' + session.state, session.state));
    if (session.agent) head.appendChild(el('span', 'badge', session.agent));
    if (session.rulesChanged) head.appendChild(el('span', 'badge changed', 'rules changed'));
    if (session.overload) { head.appendChild(el('span', 'badge changed', 'overload: ' + session.overload.level)); }
    detailEl.appendChild(head);
    line(detailEl, session.id + (session.project ? ' · ' + session.project : ''), 'muted mono');
    renderRestartBox(detailEl, session);
    renderStopBox(detailEl, session);
    var tabs = el('div'); tabs.id = 'tabs';
    TABS.forEach(function (tab) {
      var button = el('button', 'tab' + (tab[0] === activeTab ? ' active' : ''), tab[1]);
      button.type = 'button';
      button.onclick = function () { activeTab = tab[0]; tabChosen = true; timelineFilterActive = false; pollDetail(); };
      tabs.appendChild(button);
    });
    detailEl.appendChild(tabs);
    var body = el('div');
    var renderer = TABS.filter(function (tab) { return tab[0] === activeTab; })[0][2];
    renderer(body, detail);
    detailEl.appendChild(body);
    if (detail.truncated) line(detailEl, 'Some lists were cut to fit; run vajra activity show for the full record.', 'muted');
    detailEl.scrollTop = detailScroll;
  }

  function pollDetail() {
    if (!selectedId) { renderDetail(null); return; }
    var id = selectedId;
    var running = sessions.some(function (session) { return session.id === id && session.state === 'running' && !session.headless; });
    // A session with no control socket (headless, an older build) is simply not controllable: not an error.
    var controlView = running ? api('/api/sessions/' + encodeURIComponent(id) + '/control').then(function (data) { return data; }, function () { return null; }) : Promise.resolve(null);
    return Promise.all([api('/api/sessions/' + encodeURIComponent(id)), controlView]).then(function (both) {
      control = both[1];
      renderDetail(both[0]);
    }, function (error) {
      show(error.message, true);
    });
  }

  function pollSessions() {
    return api('/api/sessions').then(function (data) {
      sessions = data.sessions || [];
      var stillThere = sessions.some(function (session) { return session.id === selectedId; });
      if (!stillThere) {
        var first = sessions.filter(function (session) { return session.state === 'running'; })[0] || sessions[0];
        selectedId = first ? first.id : null;
        if (!first) confirmStopFor = null;
      }
      renderList();
      return pollDetail();
    }, function (error) { show(error.message, true); });
  }

  searchEl.oninput = renderList;
  pollSessions();
  setInterval(pollSessions, 2000);
})();
</script></body></html>`
}
