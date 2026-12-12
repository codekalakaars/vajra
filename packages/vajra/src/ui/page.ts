// Everything it shows comes from inside a confined shell, so every recorded string is put on the page with textContent, never as HTML, under a nonce-only inline-script CSP.
export function renderUiPage(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vajra sessions</title>
<style>
  :root { color-scheme: light dark; --line: #8883; --muted: #5f6368; --accent: #2b6cb0; --accent-text: #fff; --bad: #b02a2a; --ok: #276749; --warn: #8a5a00; --panel: #f4f5f7; --sel: #2b6cb01a; }
  @media (prefers-color-scheme: dark) {
    :root { --muted: #a0a4ab; --panel: #1b1d20; --accent: #63b3ed; --accent-text: #0b1520; --bad: #fc8181; --ok: #68d391; --warn: #ecc94b; --sel: #63b3ed26; }
  }
  /* Every control keeps a visible focus ring, by keyboard and pointer alike. */
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; }
  header { padding: 10px 20px; border-bottom: 1px solid var(--line); display: flex; gap: 14px; align-items: baseline; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0; }
  #status { color: var(--muted); font-size: 13px; }
  #layout { display: flex; align-items: stretch; min-height: calc(100vh - 46px); }
  #list-pane { width: 270px; flex: none; border-right: 1px solid var(--line); display: flex; flex-direction: column; }
  .list-controls { padding: 12px 12px 4px; display: flex; gap: 6px; }
  /* The controls name themselves; the labels stay for screen readers. */
  .list-controls label, .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  /* 16px in the list controls (and search-style inputs) stops phone browsers zooming on focus. */
  #search, select, input[type="search"] { font: inherit; font-size: 16px; box-sizing: border-box; padding: 6px 9px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  #search { width: 100%; }
  .list-controls > div:first-child { flex: 1; min-width: 0; }
  #status-filter { max-width: 96px; }
  #session-list { overflow-y: auto; flex: 1; padding: 0 6px 12px; }
  .group { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); padding: 12px 8px 4px; }
  /* A session row is a real button, so it is reachable and operable by keyboard in list order. */
  .session { display: block; width: 100%; box-sizing: border-box; text-align: left; font: inherit; color: inherit; background: transparent; border: none; padding: 7px 8px; border-radius: 8px; cursor: pointer; }
  .session:hover { background: var(--panel); }
  .session.selected { background: var(--sel); }
  .session .top { display: flex; gap: 8px; align-items: center; }
  .dot { width: 8px; height: 8px; flex: none; border-radius: 50%; border: 1px solid var(--muted); }
  .dot.running { background: var(--ok); border-color: var(--ok); }
  .dot.stale { background: var(--warn); border-color: var(--warn); }
  .session .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session .sub, .session .flags { padding-left: 16px; }
  .session .sub, .muted { color: var(--muted); font-size: 12px; }
  .session .sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session .flags { display: flex; gap: 4px; flex-wrap: wrap; }
  .badge { font-size: 11px; padding: 0 7px; border-radius: 99px; border: 1px solid var(--line); color: var(--muted); }
  .badge.running { color: var(--ok); border-color: var(--ok); }
  .badge.stale, .badge.changed { color: var(--warn); border-color: var(--warn); }
  #detail-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  #detail { overflow-y: auto; padding: 16px 24px 40px; flex: 1; max-width: 900px; }
  #detail-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  #detail-title { font-size: 18px; font-weight: 600; margin: 0; overflow-wrap: anywhere; }
  .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
  .attention { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .attention button { font-size: 12px; padding: 2px 10px; border-radius: 99px; background: transparent; color: var(--warn); border-color: var(--warn); }
  #tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--line); margin: 16px 0 12px; flex-wrap: wrap; }
  .tab { padding: 6px 12px; border: none; border-bottom: 2px solid transparent; border-radius: 0; background: transparent; color: var(--muted); cursor: pointer; }
  .tab.active { color: inherit; border-bottom-color: var(--accent); }
  button, .button { font: inherit; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-text); cursor: pointer; text-decoration: none; }
  button:disabled { opacity: .5; cursor: default; }
  button.secondary { background: transparent; color: var(--accent); border-color: var(--line); }
  button.danger { background: transparent; color: var(--bad); border-color: var(--line); }
  button.tab { background: transparent; color: var(--muted); border: none; border-bottom: 2px solid transparent; border-radius: 0; }
  button.tab.active { color: inherit; border-bottom-color: var(--accent); }
  .export { margin-top: 28px; padding-top: 10px; border-top: 1px solid var(--line); }
  .export button { font-size: 12px; padding: 2px 10px; }
  .rowline { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; padding: 3px 0; }
  .mono { font-family: ui-monospace, monospace; font-size: 13px; overflow-wrap: anywhere; }
  .field { display: grid; grid-template-columns: 150px 1fr; gap: 4px 12px; margin: 0 0 8px; }
  .field dt { color: var(--muted); }
  .field dd { margin: 0; overflow-wrap: anywhere; }
  summary { cursor: pointer; color: var(--muted); margin: 8px 0; }
  h3 { font-size: 13px; margin: 18px 0 6px; }
  .allow-line { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .allow-line input { font: 12px ui-monospace, monospace; padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; flex: 1; min-width: 220px; }
  #stop-box { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-left: auto; }
  #stop-box .confirm { background: var(--bad); border-color: var(--bad); color: var(--accent-text); }
  #banner { margin: 10px 20px 0; padding: 8px 12px; border: 1px solid var(--accent); border-radius: 8px; }
  #banner[hidden] { display: none; }
  #banner.error { border-color: var(--bad); }
  .empty { padding: 24px 8px; color: var(--muted); }
  @media (max-width: 700px) {
    #layout { flex-direction: column; }
    #list-pane { width: auto; border-right: none; border-bottom: 1px solid var(--line); }
    #session-list { max-height: 38vh; }
    .field { grid-template-columns: 110px 1fr; }
  }
  /* Phones around 360px wide: nothing needs a horizontal scroll, and the
     allow-host line wraps instead of pushing its input off screen. */
  @media (max-width: 480px) {
    header { padding: 10px 12px; }
    #banner { margin: 10px 12px 0; }
    #detail { padding: 12px 12px 32px; }
    .field { grid-template-columns: 96px 1fr; }
    .allow-line input { min-width: 150px; }
  }
</style></head>
<body>
<header><h1>Vajra</h1><span id="status">Loading…</span></header>
<div id="banner" hidden><span id="banner-text"></span></div>
<div id="layout">
  <aside id="list-pane">
    <div class="list-controls">
      <div><label for="search">Search sessions</label><input id="search" type="search" placeholder="Search" aria-label="Filter sessions by project, agent or name" spellcheck="false" autocomplete="off"></div>
      <div><label for="status-filter">Status</label><select id="status-filter" aria-label="Filter sessions by status"><option value="all">All</option><option value="running">Running</option><option value="ended">Ended</option><option value="stale">Stale</option><option value="failed">Failed</option></select></div>
    </div>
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
  // Session-list filter state, beside the controls that hold it in the
  // (never rebuilt) list pane: status is all/running/ended/stale/failed,
  // where failed means ended with a recorded non-zero exit code.
  var sessionStatus = 'all';
  var statusFilterEl = document.getElementById('status-filter');
  // The selected session's control page, as /panel answered, and whether Overview's extra fields are unfolded.
  var panel = null;
  var moreOpen = false;
  // Inside-session tab filters, likewise kept across the 2-second poll.
  var commandsFilter = '';
  var hostsFilter = '';
  var hostsDeniedOnly = false;
  var filesFilter = '';
  var filesDeniedOnly = false;
  // Which rebuilt detail filter box should take focus back after a poll
  // re-render (the timeline box has its own flag, timelineFilterActive).
  var detailFocusKind = null;
  // Connection-loss backoff, counted in 2-second poll ticks so it is
  // deterministic: failures skip 1, 3, 7, then at most 15 ticks between
  // tries (2s, 4s, 8s, 16s, 30s). serverUp says whether the last sessions
  // poll answered, so a detail failure while the server is known down does
  // not wipe the last good detail for a transient error state.
  var bannerKind = null;
  var connFailures = 0;
  var skipTicks = 0;
  var serverUp = false;

  function api(path, body) {
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) throw new Error(data.error || res.statusText); return data; });
    });
  }
  function show(text, isError, kind) {
    banner.hidden = false; banner.className = isError ? 'error' : ''; bannerText.textContent = text;
    bannerKind = kind || 'message';
  }
  function hideConnectionBanner() {
    if (bannerKind === 'connection') { banner.hidden = true; bannerKind = null; }
  }
  function connectionText(error) {
    return 'Lost the connection to the dashboard server (' + error.message + '). Retrying automatically; the wait between tries grows up to about 30 seconds. If the dashboard ended, start it again with vajra ui.';
  }
  // After a poll rebuild puts a filter box back under the user's hands,
  // return focus and caret to it once, then stop claiming focus.
  function restoreFilterFocus(box, kind) {
    if (detailFocusKind !== kind) return;
    Promise.resolve().then(function () {
      box.focus();
      if (box.setSelectionRange) box.setSelectionRange(box.value.length, box.value.length);
      detailFocusKind = null;
    });
  }
  function filterBox(placeholder, label, value, kind, onValue) {
    var box = document.createElement('input');
    box.type = 'search';
    box.value = value;
    box.placeholder = placeholder;
    box.setAttribute('aria-label', label);
    box.oninput = function () {
      onValue(box.value);
      detailFocusKind = kind;
      if (lastDetail) renderDetail(lastDetail); else pollDetail();
    };
    restoreFilterFocus(box, kind);
    return box;
  }
  function toggleChip(label, on, onToggle) {
    var chip = el('button', on ? '' : 'secondary', label);
    chip.type = 'button';
    chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    chip.onclick = function () {
      onToggle(!on);
      detailFocusKind = null;
      if (lastDetail) renderDetail(lastDetail); else pollDetail();
    };
    return chip;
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

  function statusMatches(session) {
    if (sessionStatus === 'all') return true;
    // Failed is not a stored state: it is an ended session whose recorded
    // exit code is present and non-zero. An ended session with no recorded
    // exit code is ended, never guessed at as failed.
    if (sessionStatus === 'failed') return session.state === 'ended' && session.exitCode !== null && session.exitCode !== undefined && session.exitCode !== 0;
    return session.state === sessionStatus;
  }

  function sessionTitle(session) {
    return session.name || (session.project ? session.project.split('/').pop() : session.id);
  }

  function baseName(path) { return path ? path.split('/').pop() : ''; }

  function sessionRow(session) {
    var row = el('button', 'session' + (session.id === selectedId ? ' selected' : ''));
    row.type = 'button';
    row.title = (session.project ? session.project + ' · ' : '') + session.id;
    var top = el('div', 'top');
    var dot = el('span', 'dot ' + session.state);
    dot.setAttribute('aria-hidden', 'true');
    top.appendChild(dot);
    var title = sessionTitle(session);
    top.appendChild(el('span', 'title', title));
    // The dot is colour alone, so the state is also there as words.
    top.appendChild(el('span', 'sr', session.state));
    row.appendChild(top);
    var project = baseName(session.project);
    var sub = [session.agent, project !== title ? project : '', session.age].filter(function (part) { return !!part; });
    row.appendChild(el('div', 'sub', sub.join(' · ')));
    // Only what needs a look gets a badge.
    var flags = [];
    if (session.state === 'stale') flags.push(['stale', 'stale']);
    if (session.state === 'ended' && session.exitCode) flags.push(['exit ' + session.exitCode, 'changed']);
    if (session.rulesChanged) flags.push(['rules changed', 'changed']);
    if (session.overload) flags.push(['overload: ' + session.overload.level, 'changed']);
    if (flags.length) {
      var box = el('div', 'flags');
      flags.forEach(function (flag) { box.appendChild(el('span', 'badge ' + flag[1], flag[0])); });
      row.appendChild(box);
    }
    row.onclick = function () { selectedId = session.id; confirmStopFor = null; panel = null; renderList(); pollDetail(); };
    return row;
  }

  function renderList() {
    var listScroll = listEl.scrollTop;
    var needle = searchEl.value.trim().toLowerCase();
    listEl.replaceChildren();
    var visible = sessions.filter(function (session) { return matches(session, needle) && statusMatches(session); });
    if (sessions.length === 0) {
      line(listEl, 'No sessions yet. Start one with vajra, vajra run -- <command>, or an agent command such as vajra claude; then it appears here.', 'empty');
    } else if (visible.length === 0) {
      line(listEl, 'No sessions match that filter. Clear the search or the status filter to see all ' + sessions.length + ' sessions.', 'empty');
    }
    var live = visible.filter(function (session) { return session.state === 'running'; });
    var past = visible.filter(function (session) { return session.state !== 'running'; });
    [['Running', live], ['Earlier', past]].forEach(function (group) {
      if (!group[1].length) return;
      line(listEl, group[0], 'group');
      group[1].forEach(function (session) { listEl.appendChild(sessionRow(session)); });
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

  // The kernel-limits line exactly as vajra status words it, from the
  // record's cgroup field; null (shown as a dash) for an older record.
  function kernelLimitsText(cgroup) {
    if (!cgroup) return null;
    if (cgroup.active) return 'active (' + cgroup.mode + (cgroup.maxProcesses ? ', pids.max ' + cgroup.maxProcesses : '') + ')' + (cgroup.path ? ' at ' + cgroup.path : '');
    return 'not active (' + (cgroup.mode === 'off' ? 'off (--no-cgroup)' : (cgroup.reason || 'unavailable')) + ')';
  }

  // The download name the page falls back to when the response carries no
  // usable Content-Disposition: the server's allowlist rule (safe
  // characters from the session id only), so recorded text never reaches
  // a filename the browser is asked to save.
  function exportFilenameFor(session, format) {
    var cleaned = String((session && session.id) || 'session')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/\\.{2,}/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '')
      .slice(0, 80);
    return 'vajra-session-' + (cleaned === '' || cleaned === '.' ? 'session' : cleaned) + '.' + format;
  }

  function downloadExport(session, format, button) {
    button.disabled = true;
    fetch('/api/sessions/' + encodeURIComponent(session.id) + '/export?format=' + format, {
      headers: { Authorization: 'Bearer ' + token },
    }).then(function (res) {
      var name = exportFilenameFor(session, format);
      var headerName = null;
      try {
        var disposition = res.headers && res.headers.get ? res.headers.get('content-disposition') : null;
        var found = disposition ? /filename="([^"]+)"/.exec(disposition) : null;
        if (found && /^[A-Za-z0-9._\\-]+$/.test(found[1])) headerName = found[1];
      } catch (ignored) { headerName = null; }
      if (headerName) name = headerName;
      if (!res.ok) {
        return res.json().then(function (data) { throw new Error((data && data.error) || res.statusText || 'export failed'); });
      }
      return res.text().then(function (text) {
        return { name: name, text: text, type: format === 'json' ? 'application/json' : 'text/markdown' };
      });
    }).then(function (file) {
      var blob = new Blob([file.text], { type: file.type });
      var url = URL.createObjectURL(blob);
      var anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      if (URL.revokeObjectURL) URL.revokeObjectURL(url);
      show('Downloaded ' + file.name + '.', false);
    }, function (error) {
      show(error.message, true);
    }).then(function () { button.disabled = false; });
  }

  function renderExportBox(into, session) {
    var wrap = el('div', 'rowline export');
    wrap.id = 'export-box';
    [['md', 'Export Markdown'], ['json', 'Export JSON']].forEach(function (pair) {
      var button = el('button', 'secondary', pair[1]);
      button.type = 'button';
      button.setAttribute('aria-label', 'Download the ' + pair[1].toLowerCase() + ' export of session ' + session.id);
      button.onclick = function () { downloadExport(session, pair[0], button); };
      wrap.appendChild(button);
    });
    into.appendChild(wrap);
  }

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
    button.title = 'Reads the rules on disk again and resumes the agent.';
    wrap.appendChild(button);
    into.appendChild(wrap);
    if (session.rulesChanged) into.appendChild(el('span', 'muted', 'The rules on disk differ from the ones this session started with.'));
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
      button.title = session.state === 'stale' ? 'This session is stale; stopping it reports that its process is already gone.' : 'Ends the session, after checking the process is still that session.';
      button.onclick = function () { confirmStopFor = session.id; pollDetail(); };
      wrap.appendChild(button);
    } else {
      wrap.appendChild(el('span', '', 'Stop session ' + session.id + '?'));
      var yes = el('button', 'confirm', 'Yes, stop it');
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
    if (session.state === 'stale') line(into, 'This session is stale: its recorded process is gone. What follows is the record as it was left.', 'muted');
    if (session.state === 'running') line(into, 'Still running: this record is partial and grows as the agent works.', 'muted');
    fieldList(into, [
      ['State', session.state],
      ['Started', session.startedAt ? session.startedAt + ' (' + session.age + ' ago)' : null],
      ['Command', session.command && session.command.length ? session.command.join(' ') : null],
      ['Network', (session.network || 'unknown') + (session.allowlistSize === null || session.allowlistSize === undefined ? '' : ' · allowlist ' + session.allowlistSize)],
      ['Denied file attempts', session.deniedFileAttempts === null || session.deniedFileAttempts === undefined ? null : session.deniedFileAttempts === 0 ? '0' : session.deniedFileAttempts + ' (policy evaluation; the kernel verdict is not observed)'],
    ]);
    var more = el('details');
    more.appendChild(el('summary', '', 'More details'));
    more.open = moreOpen;
    more.ontoggle = function () { moreOpen = more.open; };
    fieldList(more, [
      ['Session', session.id],
      ['Name', session.name],
      ['Agent', session.agent],
      ['Project', session.project],
      ['Ended', session.endedAt],
      ['Duration', Math.round((session.durationMs || 0) / 1000) + 's'],
      ['Exit code', session.exitCode === null || session.exitCode === undefined ? null : String(session.exitCode)],
      ['PID', session.pid],
      ['Headless', yesNo(session.headless)],
      ['Kernel limits', kernelLimitsText(session.cgroup)],
      ['Policy', session.policy],
      ['Recorded', 'hosts ' + yesNo(session.sources.net) + ', commands ' + yesNo(session.sources.exec) + ', file operations ' + yesNo(session.sources.files) + ', project changes ' + yesNo(session.sources.changes)],
    ]);
    into.appendChild(more);
    var count = detail.changes.created.length + detail.changes.modified.length + detail.changes.deleted.length;
    line(into, 'Files changed so far: ' + count + ' (' + detail.changes.created.length + ' created, ' + detail.changes.modified.length + ' modified, ' + detail.changes.deleted.length + ' deleted)' + (session.liveChanges ? ' — computed now, the session has not ended' : '') + '. See the Files tab.', 'muted');
    into.appendChild(el('h3', '', 'Notes'));
    renderNotes(into, detail);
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
    var boxRow = el('div', 'rowline');
    boxRow.appendChild(filterBox('Filter commands', 'Filter commands by program name or command line', commandsFilter, 'commands', function (value) { commandsFilter = value; }));
    into.appendChild(boxRow);
    line(into, detail.commands.total + ' commands run (' + detail.commands.programs.length + ' programs)');
    if (!detail.commands.programs.length) { line(into, 'None recorded yet.'); return; }
    var needle = commandsFilter.trim().toLowerCase();
    var programs = detail.commands.programs.filter(function (program) {
      if (!needle) return true;
      if (program.name.toLowerCase().indexOf(needle) >= 0) return true;
      return program.lines.some(function (commandLine) { return commandLine.toLowerCase().indexOf(needle) >= 0; });
    });
    if (needle) line(into, programs.length + ' of ' + detail.commands.programs.length + ' programs match.', 'muted');
    if (!programs.length) { line(into, 'No commands match that filter.'); return; }
    programs.forEach(function (program) {
      var head = el('div', 'rowline');
      var toggle = el('button', 'secondary', (expandedPrograms[program.name] ? '\\u25be ' : '\\u25b8 ') + program.name + ' \\u00d7' + program.count);
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', expandedPrograms[program.name] ? 'true' : 'false');
      toggle.onclick = function () {
        expandedPrograms[program.name] = !expandedPrograms[program.name];
        timelineFilterActive = false;
        detailFocusKind = null;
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
        // A name match shows every kept line; a line-only match shows just
        // the lines that match, so a search for one line is not buried.
        var nameMatches = !needle || program.name.toLowerCase().indexOf(needle) >= 0;
        var shownLines = nameMatches ? program.lines : program.lines.filter(function (commandLine) { return commandLine.toLowerCase().indexOf(needle) >= 0; });
        if (!shownLines.length) line(into, 'None recorded yet.', 'muted');
        shownLines.forEach(function (commandLine) { line(into, '$ ' + commandLine, 'mono'); });
        if (program.omittedLines && nameMatches) line(into, '+' + program.omittedLines + ' more distinct command lines not shown', 'muted');
      }
    });
  }

  function renderNetwork(into, detail) {
    if (!detail.hosts.length) { line(into, 'No hosts recorded yet.'); return; }
    var controls = el('div', 'rowline');
    controls.appendChild(filterBox('Filter hosts', 'Filter hosts by name, port or refusal reason', hostsFilter, 'hosts', function (value) { hostsFilter = value; }));
    controls.appendChild(toggleChip('Denied only', hostsDeniedOnly, function (on) { hostsDeniedOnly = on; }));
    into.appendChild(controls);
    var needle = hostsFilter.trim().toLowerCase();
    var hosts = detail.hosts.filter(function (host) {
      if (hostsDeniedOnly && !(host.denied > 0)) return false;
      if (!needle) return true;
      return (host.target + ' ' + (host.reason || '')).toLowerCase().indexOf(needle) >= 0;
    });
    if (needle || hostsDeniedOnly) line(into, 'Showing ' + hosts.length + ' of ' + detail.hosts.length + ' hosts.', 'muted');
    if (!hosts.length) { line(into, 'No hosts match those filters.'); return; }
    hosts.forEach(function (host) {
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
    var controls = el('div', 'rowline');
    controls.appendChild(filterBox('Filter files', 'Filter files by path, operation or denied rule', filesFilter, 'files', function (value) { filesFilter = value; }));
    controls.appendChild(toggleChip('Denied only', filesDeniedOnly, function (on) { filesDeniedOnly = on; }));
    into.appendChild(controls);
    var needle = filesFilter.trim().toLowerCase();
    function matchesText(text) { return !needle || String(text).toLowerCase().indexOf(needle) >= 0; }
    var shownAny = false;
    function group(title, prefix, paths) {
      var kept = needle ? paths.filter(matchesText) : paths;
      if (needle && !kept.length) return;
      shownAny = true;
      line(into, title + ': ' + kept.length);
      kept.forEach(function (path) { line(into, prefix + ' ' + path, 'mono'); });
    }
    if (!filesDeniedOnly) {
      group('Created', '+', detail.changes.created);
      group('Modified', '~', detail.changes.modified);
      group('Deleted', '-', detail.changes.deleted);
    }
    if (detail.fileOperations) {
      var deniedTotal = detail.session.deniedFileAttempts;
      if (deniedTotal === null || deniedTotal === undefined) {
        deniedTotal = detail.fileOperations.reduce(function (sum, attempt) {
          return sum + (attempt.denied || []).reduce(function (inner, entry) { return inner + (entry.count || 0); }, 0);
        }, 0);
      }
      line(into, 'Policy evaluation denied ' + deniedTotal + ' file attempt' + (deniedTotal === 1 ? '' : 's') + ' (the kernel verdict is not observed).', 'muted');
      if (!filesDeniedOnly) line(into, 'File operations attempted (traced)');
      detail.fileOperations.forEach(function (attempt) {
        var deniedEntries = (attempt.denied || []).filter(function (entry) {
          return matchesText(entry.path + ' ' + entry.op + ' ' + entry.kind + ' ' + entry.rule + ' ' + entry.fix);
        });
        function deniedLine(entry) {
          shownAny = true;
          line(into, '  denied by policy evaluation: ' + entry.op + ' ' + entry.path + ' (' + entry.kind + (entry.count > 1 ? ', ×' + entry.count : '') + ') — ' + entry.rule, 'mono');
          line(into, '    fix: ' + entry.fix, 'muted');
        }
        if (filesDeniedOnly) {
          deniedEntries.forEach(deniedLine);
          return;
        }
        var filteredByOp = {};
        Object.keys(attempt.byOp).forEach(function (op) {
          filteredByOp[op] = needle ? attempt.byOp[op].filter(matchesText) : attempt.byOp[op];
        });
        var filteredNotInView = needle ? attempt.notInView.filter(matchesText) : attempt.notInView;
        var zoneHasRows = deniedEntries.length > 0 || filteredNotInView.length > 0
          || Object.keys(filteredByOp).some(function (op) { return filteredByOp[op].length > 0; });
        if (needle && !zoneHasRows) return;
        shownAny = true;
        var parts = Object.keys(filteredByOp).map(function (op) { return op + ' ' + filteredByOp[op].length; }).join(', ');
        line(into, attempt.zone + ': ' + parts + (filteredNotInView.length ? ' (' + filteredNotInView.length + ' not in the view)' : ''), 'mono');
        Object.keys(filteredByOp).forEach(function (op) {
          filteredByOp[op].forEach(function (path) { line(into, '  ' + op + ' ' + path, 'mono'); });
        });
        filteredNotInView.forEach(function (path) { line(into, '  not in view: ' + path, 'mono'); });
        deniedEntries.forEach(deniedLine);
      });
    }
    if ((needle || filesDeniedOnly) && !shownAny) {
      line(into, filesDeniedOnly && !detail.fileOperations
        ? 'File operations were not traced for this session, so there are no denied attempts to show.'
        : filesDeniedOnly ? 'No denied file attempts match those filters.' : 'No files match that filter.');
    }
  }

  function renderNotes(into, detail) {
    if (!detail.notes.length) { line(into, 'No notes recorded.'); return; }
    detail.notes.forEach(function (note) { line(into, note); });
  }

  var TABS = [
    ['timeline', 'Timeline', renderTimeline],
    ['overview', 'Overview', renderOverview],
    ['network', 'Network', renderNetwork],
    ['files', 'Files', renderFiles],
    ['commands', 'Commands', renderCommands],
  ];

  // The detail pane's own error state: the session is listed, but its
  // record would not answer. The banner carries the server's message too;
  // this says what to do about the record itself.
  function renderDetailUnreadable(message) {
    lastDetail = null;
    detailEl.replaceChildren();
    var wrap = el('div', 'empty');
    wrap.appendChild(el('div', '', 'This session record could not be read.'));
    wrap.appendChild(el('div', '', message));
    wrap.appendChild(el('div', '', 'It may have ended, been pruned, or its record may be damaged. Check the record itself with: vajra activity show ' + selectedId));
    detailEl.appendChild(wrap);
  }

  function openTab(name) { activeTab = name; tabChosen = true; timelineFilterActive = false; detailFocusKind = null; pollDetail(); }

  // Each alert is also the way to the tab that explains it.
  function renderAttention(into, detail) {
    var session = detail.session;
    var alerts = [];
    var refused = detail.hosts.filter(function (host) { return host.denied > 0; }).length;
    if (refused) alerts.push([refused + (refused === 1 ? ' host refused' : ' hosts refused'), 'network']);
    if (session.deniedFileAttempts > 0) alerts.push(['denied files: ' + session.deniedFileAttempts, 'files']);
    if (session.overload) alerts.push(['overload: ' + session.overload.level, 'overview']);
    if (!alerts.length) return;
    var box = el('div', 'attention');
    alerts.forEach(function (alert) {
      var button = el('button', '', alert[0]);
      button.type = 'button';
      button.onclick = function () { openTab(alert[1]); };
      box.appendChild(button);
    });
    into.appendChild(box);
  }

  // The address is used only when it is exactly a loopback URL with a token fragment, so a broken or hostile answer cannot send the browser anywhere else.
  var PANEL_URL = /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/#token=[A-Za-z0-9_-]+$/;
  function renderConfigure(into, session) {
    if (session.state !== 'running') return;
    if (session.headless) { into.appendChild(el('span', 'muted', 'Headless sessions have no control page.')); return; }
    if (panel && panel.available === true && typeof panel.url === 'string' && PANEL_URL.test(panel.url)) {
      var link = el('a', 'button', 'Configure ↗');
      link.href = panel.url;
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      into.appendChild(link);
    } else if (panel && typeof panel.reason === 'string') {
      into.appendChild(el('span', 'muted', panel.reason));
    }
  }

  function renderDetail(detail) {
    lastDetail = detail;
    var detailScroll = detailEl.scrollTop;
    detailEl.replaceChildren();
    if (!detail) {
      detailEl.appendChild(el('div', 'empty', sessions.length ? 'Select a session.' : 'No sessions yet. Start one with vajra (a confined shell), vajra run -- <command>, or vajra claude; then it appears here.'));
      return;
    }
    var session = detail.session;
    // Until the user picks a tab, a running session opens on what it is doing.
    if (!tabChosen) activeTab = session.state === 'running' ? 'timeline' : 'overview';
    var head = el('div'); head.id = 'detail-head';
    head.appendChild(el('h2', '', ''));
    head.children[0].id = 'detail-title';
    head.children[0].textContent = session.name || baseName(session.project) || session.id;
    head.appendChild(el('span', 'badge ' + session.state, session.state));
    detailEl.appendChild(head);
    var context = [session.agent, session.project, session.age ? session.age + ' old' : '', session.network ? session.network + ' network' : ''];
    line(detailEl, context.filter(function (part) { return !!part; }).join(' · '), 'muted');
    var actions = el('div', 'actions');
    renderConfigure(actions, session);
    renderRestartBox(actions, session);
    renderStopBox(actions, session);
    detailEl.appendChild(actions);
    renderAttention(detailEl, detail);
    var tabs = el('div'); tabs.id = 'tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Session views');
    TABS.forEach(function (tab) {
      var button = el('button', 'tab' + (tab[0] === activeTab ? ' active' : ''), tab[1]);
      button.type = 'button';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', tab[0] === activeTab ? 'true' : 'false');
      button.onclick = function () { openTab(tab[0]); };
      tabs.appendChild(button);
    });
    detailEl.appendChild(tabs);
    var body = el('div');
    var renderer = TABS.filter(function (tab) { return tab[0] === activeTab; })[0][2];
    renderer(body, detail);
    detailEl.appendChild(body);
    renderExportBox(detailEl, session);
    if (detail.truncated) line(detailEl, 'Some lists were cut to fit; run vajra activity show for the full record.', 'muted');
    detailEl.scrollTop = detailScroll;
  }

  function pollDetail() {
    if (!selectedId) { renderDetail(null); return; }
    var id = selectedId;
    var running = sessions.some(function (session) { return session.id === id && session.state === 'running' && !session.headless; });
    // A session with no control socket (headless, an older build) is simply not controllable: not an error.
    var controlView = running ? api('/api/sessions/' + encodeURIComponent(id) + '/control').then(function (data) { return data; }, function () { return null; }) : Promise.resolve(null);
    var panelView = running ? api('/api/sessions/' + encodeURIComponent(id) + '/panel').then(function (data) { return data; }, function () { return null; }) : Promise.resolve(null);
    return Promise.all([api('/api/sessions/' + encodeURIComponent(id)), controlView, panelView]).then(function (both) {
      control = both[1];
      panel = both[2];
      if (bannerKind === 'detail') { banner.hidden = true; bannerKind = null; }
      renderDetail(both[0]);
    }, function (error) {
      if (serverUp) {
        // The server answered moments ago, so this is the record, not the
        // connection: say so in the pane, not only in the banner.
        show(error.message, true, 'detail');
        renderDetailUnreadable(error.message);
      } else {
        show(connectionText(error), true, 'connection');
      }
    });
  }

  function pollSessions() {
    // A skipped tick is one step of the backoff: no request, no banner
    // change, and nothing written to the console.
    if (skipTicks > 0) { skipTicks--; return Promise.resolve(); }
    return api('/api/sessions').then(function (data) {
      connFailures = 0;
      skipTicks = 0;
      serverUp = true;
      hideConnectionBanner();
      sessions = data.sessions || [];
      var stillThere = sessions.some(function (session) { return session.id === selectedId; });
      if (!stillThere) {
        var first = sessions.filter(function (session) { return session.state === 'running'; })[0] || sessions[0];
        selectedId = first ? first.id : null;
        if (!first) confirmStopFor = null;
      }
      renderList();
      return pollDetail();
    }, function (error) {
      connFailures += 1;
      serverUp = false;
      skipTicks = Math.min(Math.pow(2, connFailures) - 1, 15);
      show(connectionText(error), true, 'connection');
      statusEl.textContent = 'Connection lost \\u2014 retrying\\u2026';
    });
  }

  searchEl.oninput = renderList;
  if (statusFilterEl) {
    statusFilterEl.value = sessionStatus;
    statusFilterEl.onchange = function () { sessionStatus = statusFilterEl.value; renderList(); };
  }
  pollSessions();
  setInterval(pollSessions, 2000);
})();
</script></body></html>`
}
