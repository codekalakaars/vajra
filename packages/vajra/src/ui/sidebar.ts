// The dashboard's sidebar: the session list (Sessions/Commands switch, search, status filter,
// session rows and Remove all) and its collapse/expand behaviour. SIDEBAR_JS is a script source
// string with no backticks of its own, dropped into the dashboard page's inline IIFE (same pattern
// as panel/control-render.ts). Every name it shows comes from inside the confined shell, so it
// writes with textContent only.
//
// Page globals SIDEBAR_JS relies on (defined in page.ts, same IIFE scope):
//   helpers: el, line, sessionTitle, isCommandSession, viewSessions, runningCount,
//            updateRunningPill, pollAfterRemoval, api, show, pollDetail
//   state:   sessions, selectedId, listView, confirmStopFor, confirmRemoveFor, actionMenuOpen,
//            confirmRemoveAllIds, removing
// Page globals it provides (same IIFE scope, used by page.ts):
//   functions: renderList(), switchView(view, focusSwitch)
//   state:     listEl, searchEl, statusFilterEl, viewSessionsEl, viewCommandsEl,
//              viewSessionsCountEl, viewCommandsCountEl, sessionStatus, confirmRemoveAllFiltered
export const SIDEBAR_CSS: string = String.raw`
  #list-pane { width: 296px; flex: none; border-right: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; }
  .sidebar-head { display: flex; align-items: center; gap: 6px; padding: 8px 8px 0; }
  #sidebar-toggle { display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 12px; padding: 2px 8px; border-color: var(--line); background: transparent; color: var(--muted); }
  #sidebar-toggle:hover { color: var(--text); }
  #sidebar-toggle-icon { font-size: 14px; line-height: 1; }
  .sidebar-narrow-label { display: none; }
  .sidebar-rail { display: none; align-items: center; justify-content: center; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
  #sidebar-body { display: flex; flex-direction: column; min-height: 0; flex: 1; }
  #sidebar-body[hidden] { display: none; }
  #list-pane.collapsed { width: 44px; }
  #list-pane.collapsed .sidebar-head { flex-direction: column; align-items: center; padding: 8px 4px; }
  #list-pane.collapsed .sidebar-rail { display: inline-flex; }
  /* The view switch is never rebuilt by a poll, so a focused button keeps focus while the list under it refreshes. */
  .view-switch { display: flex; gap: 2px; margin: 12px 12px 8px; padding: 2px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
  .view-switch button { flex: 1; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 12px; padding: 4px 8px; border-radius: 6px; border-color: transparent; background: transparent; color: var(--muted); }
  .view-switch button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
  /* A running session in the hidden view is marked on its switch button, the one place always in sight. */
  .view-switch button.has-running { border-color: var(--warn); color: var(--warn); font-weight: 600; }
  .view-switch .count { font-size: 11px; font-weight: 400; opacity: .75; }
  .list-controls { padding: 4px 12px 8px; display: flex; gap: 6px; }
  /* The controls name themselves; the labels stay for screen readers. */
  .list-controls label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  #search { width: 100%; }
  .list-controls > div:first-child { flex: 1; min-width: 0; }
  #status-filter { max-width: 96px; }
  #session-list { overflow-y: auto; flex: 1; padding: 0 8px 12px; }
  .group { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); padding: 12px 8px 4px; display: flex; align-items: center; gap: 8px; }
  .group button { text-transform: none; letter-spacing: normal; font-size: 11px; padding: 1px 8px; margin-left: auto; }
  .group .quiet { font-size: 11px; padding: 1px 6px; border: 1px solid transparent; background: transparent; color: var(--muted); }
  .group .quiet:hover { color: var(--text); text-decoration: underline; }
  /* A session row is a real button, so it is reachable and operable by keyboard in list order. */
  .session { display: block; width: 100%; box-sizing: border-box; text-align: left; font: inherit; color: inherit; background: transparent; border: none; padding: 8px; border-radius: var(--radius); cursor: pointer; }
  .session:hover { background: var(--panel); }
  .session.selected { background: var(--sel); }
  .session .top { display: flex; gap: 8px; align-items: center; }
  .dot { width: 8px; height: 8px; flex: none; border-radius: 50%; border: 1px solid var(--muted); }
  .dot.running { background: var(--ok); border-color: var(--ok); }
  .dot.stale { background: var(--warn); border-color: var(--warn); }
  .session .title { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session .sub { display: block; padding-left: 16px; font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session .flags { display: flex; gap: 4px; flex-wrap: wrap; padding-left: 16px; margin-top: 3px; align-items: center; }
  .session .flags .stopped { font-size: 11px; }
  /* The row button and its Remove control are siblings: a button inside a button would be invalid HTML. */
  .session-entry { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 4px; }
  .session-entry > .session { flex: 1 1 auto; min-width: 0; width: auto; }
  .session-entry > .remove { flex: none; font-size: 12px; padding: 2px 8px; margin-top: 6px; }
  @media (max-width: 760px) {
    #list-pane { width: auto; border-right: none; border-bottom: 1px solid var(--line); }
    #list-pane.collapsed { width: auto; }
    #list-pane .sidebar-head { padding: 4px 8px; }
    #list-pane.collapsed .sidebar-head { flex-direction: row; align-items: center; padding: 4px 8px; }
    #sidebar-toggle { padding: 4px 8px; }
    #sidebar-toggle-icon { display: none; }
    .sidebar-narrow-label { display: inline; }
    #sidebar-rail, #list-pane.collapsed .sidebar-rail { display: none; }
    #session-list { max-height: 34vh; }
  }
`

export const SIDEBAR_HTML: string = `<aside id="list-pane">
    <div class="sidebar-head">
      <button id="sidebar-toggle" type="button" aria-label="Collapse session list" aria-expanded="true" aria-controls="list-pane" title="Collapse the session list ([)"><span id="sidebar-toggle-icon" aria-hidden="true">◧</span><span id="sidebar-narrow-label" class="sidebar-narrow-label">Sessions (0) ▸</span></button>
      <span id="sidebar-rail" class="sidebar-rail" hidden aria-label="0 running sessions"><span class="dot running" aria-hidden="true"></span><span id="sidebar-running-count">0</span></span>
    </div>
    <div id="sidebar-body">
      <div class="view-switch" role="group" aria-label="Session type">
        <button id="view-sessions" type="button" aria-pressed="true" aria-label="Show sessions">Sessions <span class="count" id="view-sessions-count">0</span></button>
        <button id="view-commands" type="button" class="secondary" aria-pressed="false" aria-label="Show command sessions">Commands <span class="count" id="view-commands-count">0</span></button>
      </div>
      <div class="list-controls">
        <div><label for="search">Search sessions</label><input id="search" type="search" placeholder="Search" aria-label="Filter sessions by project, agent, name or command" spellcheck="false" autocomplete="off"></div>
        <div><label for="status-filter">Status</label><select id="status-filter" aria-label="Filter sessions by status"><option value="all">All</option><option value="running">Running</option><option value="ended">Ended</option><option value="stale">Stale</option><option value="failed">Failed</option></select></div>
      </div>
      <div id="session-list"></div>
    </div>
  </aside>`

export const SIDEBAR_JS: string = String.raw`
  var listEl = document.getElementById('session-list');
  var searchEl = document.getElementById('search');
  var statusFilterEl = document.getElementById('status-filter');
  var viewSessionsEl = document.getElementById('view-sessions');
  var viewCommandsEl = document.getElementById('view-commands');
  var viewSessionsCountEl = document.getElementById('view-sessions-count');
  var viewCommandsCountEl = document.getElementById('view-commands-count');
  var listPaneEl = document.getElementById('list-pane');
  var sidebarBodyEl = document.getElementById('sidebar-body');
  var sidebarToggleEl = document.getElementById('sidebar-toggle');
  var sidebarRailEl = document.getElementById('sidebar-rail');
  var sidebarRunningCountEl = document.getElementById('sidebar-running-count');
  var sidebarNarrowLabelEl = document.getElementById('sidebar-narrow-label');
  // Session-list filter state, beside the controls that hold it in the
  // (never rebuilt) list pane: status is all/running/ended/stale/failed,
  // where failed means ended with a recorded non-zero exit code.
  var sessionStatus = 'all';
  var confirmRemoveAllFiltered = false;
  // The collapse choice is remembered per dashboard port, storing only "collapsed" or "expanded".
  // This preference holds no credential: the login secret stays in sessionStorage, never here.
  var SIDEBAR_KEY = location.port ? 'vajra-ui-sidebar:' + location.port : 'vajra-ui-sidebar';
  var sidebarCollapsed = false;

  function readSidebarChoice() {
    try {
      var value = window.localStorage ? window.localStorage.getItem(SIDEBAR_KEY) : null;
      return value === 'collapsed';
    } catch (e) { return false; }
  }
  function saveSidebarChoice(collapsed) {
    try { if (window.localStorage) window.localStorage.setItem(SIDEBAR_KEY, collapsed ? 'collapsed' : 'expanded'); } catch (e) {}
  }
  function sidebarIsNarrow() {
    try {
      if (typeof window.matchMedia === 'function') return window.matchMedia('(max-width: 760px)').matches;
      if (typeof window.innerWidth === 'number') return window.innerWidth <= 760;
    } catch (e) {}
    return false;
  }
  function updateSidebarSummary() {
    var running = runningCount(sessions);
    if (sidebarRunningCountEl) sidebarRunningCountEl.textContent = String(running);
    if (sidebarRailEl) sidebarRailEl.setAttribute('aria-label', running + ' running session' + (running === 1 ? '' : 's'));
    if (sidebarNarrowLabelEl) {
      var inView = viewSessions().length;
      sidebarNarrowLabelEl.textContent = (listView === 'commands' ? 'Commands' : 'Sessions') + ' (' + inView + ') ' + (sidebarCollapsed ? '\u25b8' : '\u25be');
    }
  }
  function applySidebarState() {
    if (listPaneEl) listPaneEl.className = sidebarCollapsed ? 'collapsed' : '';
    if (sidebarBodyEl) {
      // hidden removes the list from layout and the accessibility tree; inert also keeps its controls out of keyboard focus.
      sidebarBodyEl.hidden = sidebarCollapsed;
      if (sidebarCollapsed) sidebarBodyEl.setAttribute('inert', ''); else sidebarBodyEl.removeAttribute('inert');
    }
    if (sidebarRailEl) sidebarRailEl.hidden = !sidebarCollapsed;
    if (sidebarToggleEl) {
      sidebarToggleEl.setAttribute('aria-expanded', sidebarCollapsed ? 'false' : 'true');
      sidebarToggleEl.setAttribute('aria-label', sidebarCollapsed ? 'Expand session list' : 'Collapse session list');
      sidebarToggleEl.title = sidebarCollapsed ? 'Expand the session list ([)' : 'Collapse the session list ([)';
    }
    updateSidebarSummary();
  }
  function setSidebarCollapsed(collapsed) {
    sidebarCollapsed = !!collapsed;
    applySidebarState();
    saveSidebarChoice(sidebarCollapsed);
  }
  function toggleSidebar() { setSidebarCollapsed(!sidebarCollapsed); }
  function sidebarKeydown(event) {
    if (!event || event.key !== '[' || event.ctrlKey || event.metaKey || event.altKey) return;
    var target = event.target || document.activeElement;
    var tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (event.preventDefault) event.preventDefault();
    toggleSidebar();
  }

  function shortCommand(session) {
    var text = commandText(session);
    if (!text) return '';
    // Shortened here, not only by CSS, so the row tells one-off runs apart at a glance in any rendering; the full line stays in the row's title and the detail pane.
    return text.length > 48 ? text.slice(0, 47) + '…' : text;
  }

  function rowTitle(session) {
    // Both agents and plain shells carry a useful session name (by default <agent-or-shell>@<project folder>).
    if (listView === 'sessions') return sessionTitle(session);
    return shortCommand(session) || sessionTitle(session);
  }

  // The switch buttons live outside the rebuilt list, so their counts and pressed state are updated in place and a focused button keeps focus across polls.
  function updateViewSwitch() {
    if (!viewSessionsEl || !viewCommandsEl) return;
    var sessionRecords = sessions.filter(function (session) { return !isCommandSession(session); });
    var commands = sessions.filter(isCommandSession);
    var sessionsRunning = runningCount(sessionRecords);
    var commandsRunning = runningCount(commands);
    if (viewSessionsCountEl) viewSessionsCountEl.textContent = String(sessionRecords.length);
    if (viewCommandsCountEl) viewCommandsCountEl.textContent = String(commands.length);
    viewSessionsEl.setAttribute('aria-pressed', listView === 'sessions' ? 'true' : 'false');
    viewCommandsEl.setAttribute('aria-pressed', listView === 'commands' ? 'true' : 'false');
    viewSessionsEl.setAttribute('aria-label', 'Show sessions: ' + sessionRecords.length + ' session' + (sessionRecords.length === 1 ? '' : 's') + (sessionsRunning ? ', ' + sessionsRunning + ' running' : ''));
    viewCommandsEl.setAttribute('aria-label', 'Show command sessions: ' + commands.length + ' session' + (commands.length === 1 ? '' : 's') + (commandsRunning ? ', ' + commandsRunning + ' running' : ''));
    // The segmented control keeps one selected look; the running count lives only in the header pill.
    viewSessionsEl.className = listView === 'sessions' ? '' : 'secondary';
    viewCommandsEl.className = listView === 'commands' ? '' : 'secondary';
  }

  function switchView(view, focusSwitch) {
    if (listView !== view) {
      listView = view;
      // Changing the shown kind ends a Remove-all confirmation: it was for the sessions of the view that was shown when it was asked.
      confirmRemoveAllIds = null;
      ensureSelectionInView();
    }
    renderList();
    pollDetail();
    if (focusSwitch) {
      var button = view === 'sessions' ? viewSessionsEl : viewCommandsEl;
      if (button) button.focus();
    }
  }

  function matches(session, needle) {
    if (!needle) return true;
    var hay = [session.project || '', session.agent || '', session.name || '', session.id || '', commandText(session)];
    return hay.join('\n').toLowerCase().indexOf(needle) >= 0;
  }

  function statusMatches(session) {
    if (sessionStatus === 'all') return true;
    // Failed is not a stored state: it is an ended session whose recorded
    // exit code is present and non-zero. An ended session with no recorded
    // exit code is ended, never guessed at as failed.
    if (sessionStatus === 'failed') return session.state === 'ended' && session.exitCode !== null && session.exitCode !== undefined && session.exitCode !== 0;
    return session.state === sessionStatus;
  }

  function removeMany(ids) {
    if (removing) return;
    removing = true;
    var removed = 0;
    var failure = null;
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () {
        return api('/api/sessions/' + encodeURIComponent(id) + '/remove', {}).then(function () { removed++; }, function (error) { if (!failure) failure = error; });
      });
    });
    chain.then(function () {
      removing = false;
      confirmRemoveAllIds = null;
      confirmRemoveFor = null;
      if (failure) {
        show(failure.message + (removed ? ' ' + removed + ' session' + (removed === 1 ? '' : 's') + ' removed.' : ''), true);
      } else {
        show('Removed ' + removed + ' session' + (removed === 1 ? '' : 's') + '.', false);
      }
      pollAfterRemoval();
    });
  }

  function removeAllConfirmBox() {
    var ids = (confirmRemoveAllIds || []).slice();
    var box = el('div', 'remove-confirm remove-all-confirm');
    var text = 'Remove all ' + ids.length + ' earlier session' + (ids.length === 1 ? '' : 's') + (confirmRemoveAllFiltered ? ' currently shown' : '') + '? Their records will be deleted and cannot be undone.';
    box.appendChild(el('span', '', text));
    var yes = el('button', 'confirm', 'Yes, remove them');
    yes.type = 'button';
    yes.setAttribute('aria-label', 'Confirm removing all ' + ids.length + ' earlier sessions');
    yes.onclick = function () { yes.disabled = true; removeMany(ids); };
    var no = el('button', 'secondary', 'Cancel');
    no.type = 'button';
    no.setAttribute('aria-label', 'Cancel removing all earlier sessions');
    no.onclick = function () { confirmRemoveAllIds = null; renderList(); };
    box.appendChild(yes);
    box.appendChild(no);
    return box;
  }

  function sessionRow(session) {
    var row = el('button', 'session' + (session.id === selectedId ? ' selected' : ''));
    row.type = 'button';
    row.title = (session.project ? session.project + ' · ' : '') + session.id;
    // In the Commands view the tooltip carries the full command line, since the visible title is shortened.
    var fullCommand = commandText(session);
    if (listView !== 'sessions' && fullCommand) row.title = fullCommand + ' · ' + row.title;
    var top = el('div', 'top');
    var dot = el('span', 'dot ' + session.state);
    dot.setAttribute('aria-hidden', 'true');
    top.appendChild(dot);
    var title = rowTitle(session);
    top.appendChild(el('span', 'title', title));
    // The dot is colour alone, so the state is also there as words.
    top.appendChild(el('span', 'sr', session.state));
    row.appendChild(top);
    var sub = [];
    var project = baseName(session.project);
    if (project) sub.push(project);
    var started = humanStartTime(session.startedAt);
    if (started) sub.push(started);
    else if (session.age) sub.push(session.age);
    row.appendChild(el('div', 'sub', sub.join(' · ')));
    // Only what needs a look gets a badge. Exit 130/143 means the person stopped it (Ctrl-C/terminate),
    // so it reads as plain muted words; every other non-zero exit is a warning badge.
    var flags = [];
    var stopped = session.state === 'ended' && (session.exitCode === 130 || session.exitCode === 143);
    if (session.state === 'stale') flags.push(['stale', 'stale']);
    if (session.state === 'ended' && session.exitCode !== null && session.exitCode !== undefined && session.exitCode !== 0 && !stopped) flags.push(['exit ' + session.exitCode, 'changed']);
    if (session.rulesChanged) flags.push(['rules changed', 'changed']);
    if (session.helperWaiting) flags.push(['helper waiting for your answer', 'changed']);
    if (session.overload) flags.push(['overload: ' + session.overload.level, 'changed']);
    if (stopped || flags.length) {
      var box = el('div', 'flags');
      flags.forEach(function (flag) { box.appendChild(el('span', 'badge ' + flag[1], flag[0])); });
      if (stopped) box.appendChild(el('span', 'muted stopped', 'stopped'));
      row.appendChild(box);
    }
    row.onclick = function () {
      selectedId = session.id; confirmStopFor = null; confirmRemoveFor = null; confirmRemoveAllIds = null; actionMenuOpen = false;
      // On a narrow screen the list stacks above the detail, so selecting a session folds it away to show the detail at once.
      if (sidebarIsNarrow() && !sidebarCollapsed) setSidebarCollapsed(true);
      renderList(); pollDetail();
    };
    return row;
  }

  function renderList() {
    var listScroll = listEl.scrollTop;
    var needle = searchEl.value.trim().toLowerCase();
    listEl.replaceChildren();
    updateViewSwitch();
    var inView = viewSessions();
    // Search and the status filter narrow only the shown view, never the other one.
    var visible = inView.filter(function (session) { return matches(session, needle) && statusMatches(session); });
    var viewNoun = listView === 'sessions' ? 'sessions' : 'command sessions';
    if (sessions.length === 0) {
      line(listEl, 'No sessions yet. Run vajra in a project folder, vajra run -- <command>, or an agent command such as vajra claude; then it appears here.', 'empty');
    } else if (inView.length === 0) {
      // The shown view is empty but the other is not: say so here, where the reader is looking, and offer the switch itself.
      var empty = el('div', 'empty');
      var otherCount = sessions.length - inView.length;
      empty.appendChild(el('div', '', listView === 'sessions'
        ? 'No sessions. You have ' + otherCount + ' command session' + (otherCount === 1 ? '' : 's') + ' instead.'
        : 'No command sessions. You have ' + otherCount + ' session' + (otherCount === 1 ? '' : 's') + ' instead.'));
      var showOther = el('button', 'secondary', listView === 'sessions' ? 'Show commands' : 'Show sessions');
      showOther.type = 'button';
      showOther.setAttribute('aria-label', listView === 'sessions' ? 'Show command sessions' : 'Show sessions');
      showOther.onclick = function () { switchView(listView === 'sessions' ? 'commands' : 'sessions', true); };
      empty.appendChild(showOther);
      listEl.appendChild(empty);
    } else if (visible.length === 0) {
      line(listEl, 'No ' + viewNoun + ' match that filter. Clear the search or the status filter to see all ' + inView.length + ' ' + viewNoun + '.', 'empty');
    }
    var live = visible.filter(function (session) { return session.state === 'running'; });
    var past = visible.filter(function (session) { return session.state !== 'running'; });
    [['Running', live], ['Earlier', past]].forEach(function (group) {
      if (!group[1].length) return;
      var heading = el('div', 'group');
      heading.appendChild(el('span', '', group[0]));
      if (group[0] === 'Earlier' && confirmRemoveAllIds === null) {
        var allButton = el('button', 'quiet', 'Remove all');
        allButton.type = 'button';
        allButton.setAttribute('aria-label', 'Remove all ' + group[1].length + ' earlier sessions shown');
        allButton.title = 'Delete the records of the earlier sessions shown.';
        allButton.onclick = function () {
          confirmRemoveFor = null;
          // Snapshot the shown ids now: the confirmation acts on exactly these, even if the list polls again. The other view counts as a filter here, because its sessions are not shown either.
          confirmRemoveAllFiltered = !!(needle || sessionStatus !== 'all' || viewSessions().length !== sessions.length);
          confirmRemoveAllIds = group[1].map(function (session) { return session.id; });
          renderList();
        };
        heading.appendChild(allButton);
      }
      listEl.appendChild(heading);
      if (group[0] === 'Earlier' && confirmRemoveAllIds !== null) listEl.appendChild(removeAllConfirmBox());
      group[1].forEach(function (session) { listEl.appendChild(sessionRow(session)); });
    });
    listEl.scrollTop = listScroll;
    // The header carries one quiet running pill across both views; the switch below carries only plain counts.
    updateRunningPill();
    updateSidebarSummary();
  }

  if (viewSessionsEl) viewSessionsEl.onclick = function () { switchView('sessions', false); };
  if (viewCommandsEl) viewCommandsEl.onclick = function () { switchView('commands', false); };
  // Changing what is shown ends a Remove-all confirmation: it was for the set that was shown when it was asked.
  if (searchEl) searchEl.oninput = function () { confirmRemoveAllIds = null; renderList(); };
  if (statusFilterEl) {
    statusFilterEl.value = sessionStatus;
    statusFilterEl.onchange = function () { sessionStatus = statusFilterEl.value; confirmRemoveAllIds = null; renderList(); };
  }
  if (sidebarToggleEl) sidebarToggleEl.onclick = function () { toggleSidebar(); };
  document.addEventListener('keydown', sidebarKeydown);
  sidebarCollapsed = readSidebarChoice();
  applySidebarState();
`
