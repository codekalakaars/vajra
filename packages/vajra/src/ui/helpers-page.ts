// The Helpers window of the dashboard: which agents may help `vajra claude` and `vajra opencode`, with which models, files and limits. Like the machine window it is a native dialog. Nothing polls it, so what a person is typing is never redrawn under them.

export const helpersCss = `
  #helpers-toggle { font-size: 12px; padding: 2px 9px; border-radius: 99px; border: 1px solid var(--line); background: transparent; color: var(--muted); }
  #helpers-dialog { box-sizing: border-box; width: min(640px, calc(100vw - 24px)); max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); padding: 0; border: 1px solid var(--line); border-radius: 10px; background: Canvas; color: CanvasText; }
  #helpers-dialog[open] { overflow-y: auto; }
  #helpers-dialog::backdrop { background: rgb(0 0 0 / 45%); }
  #helpers-body { padding: 14px 16px 16px; }
  #helpers-body fieldset { margin: 14px 0 0; padding: 0; border: 0; min-width: 0; }
  #helpers-body legend { padding: 0; margin: 0 0 6px; font-weight: 600; }
  #helpers-body label { display: flex; gap: 8px; align-items: center; padding: 3px 0; overflow-wrap: anywhere; }
  #helpers-body label.stack { display: block; }
  #helpers-body label.stack span { display: block; margin-bottom: 4px; }
  #helpers-body input[type="text"], #helpers-body input[type="number"], #helpers-body textarea { box-sizing: border-box; font: inherit; font-size: 13px; padding: 5px 8px; border: 1px solid var(--line-strong); border-radius: 6px; background: transparent; color: inherit; }
  #helpers-body input[type="text"], #helpers-body textarea { width: 100%; }
  #helpers-body input[type="number"] { width: 90px; }
  #helpers-body textarea { min-height: 58px; font-family: ui-monospace, monospace; }
  /* One row each: what it is, how it stands, and an arrow to the rest. */
  .helper-agent, .helper-part { display: grid; grid-template-columns: 1fr auto; column-gap: 12px; align-items: center; padding: 10px 0; border-top: 1px solid var(--line); }
  .helper-agent > strong, .helper-part > strong { font-weight: 500; cursor: pointer; }
  .helper-line { grid-column: 1; font-size: 13px; color: var(--muted); cursor: pointer; overflow-wrap: anywhere; }
  .helper-state { font-size: 13px; color: var(--muted); }
  .helper-line::before, .helper-state::before { content: ""; display: inline-block; width: 8px; height: 8px; margin-right: 8px; border-radius: 50%; background: var(--line-strong); }
  .helper-line.ok::before, .helper-state.ok::before { background: var(--ok); }
  .helper-line.warn, .helper-state.warn { color: var(--warn); }
  .helper-line.warn::before, .helper-state.warn::before { background: var(--warn); }
  .helper-part > .helper-line:not(.warn)::before { display: none; }
  #helpers-body button.helper-unfold { grid-column: 2; grid-row: 1 / span 2; width: 28px; height: 28px; padding: 0; border-color: transparent; background: none; }
  .helper-unfold::before { content: ""; display: block; width: 7px; height: 7px; margin: -3px auto 0; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(45deg); }
  .helper-unfold[aria-expanded="true"]::before { margin-top: 3px; transform: rotate(225deg); }
  .helper-more { grid-column: 1 / -1; margin-top: 10px; padding: 10px 14px; border-radius: 8px; background: var(--panel); min-width: 0; }
  .helper-more[hidden] { display: none; }
  #helpers-body .helper-more label.stack + label.stack { margin-top: 8px; }
  #helpers-body label.number { justify-content: space-between; }
  #helpers-body label.number span { display: block; }
  #helpers-body label.number span::first-letter { text-transform: uppercase; }
  .helper-scopes { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 14px; }
  .helper-foot { position: sticky; bottom: 0; margin-top: 18px; padding: 12px 0; border-top: 1px solid var(--line); background: Canvas; }
  .helper-foot .helper-actions, .helper-foot .helper-confirm { margin-top: 0; }
  #helpers-title:focus { outline: none; }
  .helper-models { max-height: 200px; overflow-y: auto; margin: 6px 0; padding: 4px 10px; border: 1px solid var(--line); border-radius: 6px; }
  .helper-confirm { white-space: pre-wrap; margin-top: 12px; padding: 8px 10px; border: 1px solid var(--warn); border-radius: 8px; overflow-wrap: anywhere; }
  .helper-agent .helper-actions { margin: 8px 0; }
  .helper-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 14px; }
  #helpers-message { margin-bottom: 10px; color: var(--ok); overflow-wrap: anywhere; }
  #helpers-message.error { color: var(--bad); }
  @media (max-width: 480px) { #helpers-body input, #helpers-body textarea { font-size: 16px; } }`

export const helpersHtml = `<button id="helpers-toggle" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="helpers-dialog">Helpers</button><dialog id="helpers-dialog" aria-labelledby="helpers-title"><div class="sys-dialog-head"><h2 id="helpers-title" tabindex="-1" autofocus>Helpers</h2><button id="helpers-close" class="secondary" type="button">Close</button></div><div id="helpers-body"></div></dialog>`

// Uses el(), api() and selectedId of the page. Everything from the server is set as text.
export const helpersScript = `
  var helpersDialog = document.getElementById('helpers-dialog');
  var helpersToggle = document.getElementById('helpers-toggle');
  var helpersClose = document.getElementById('helpers-close');
  var helpersBody = document.getElementById('helpers-body');
  var helpersData = null;
  var helpersMain = 'claude';
  // The session whose project the window is about, or null for every project.
  var helpersSession = null;
  var helpersForProject = false;
  var helpersDraft = null;
  var helpersConfirm = null;
  var helpersMessage = null;
  var helpersBusy = false;
  var helperModels = Object.create(null);
  // Which rows are unfolded, and what says how things stand as the form changes.
  var helpersUnfolded = Object.create(null);
  var helpersSigns = [];
  var helpersSaved = '';
  var WHOLE_PROJECT = './';
  var HELPER_NAMES = { claude: 'Claude Code', opencode: 'OpenCode', codex: 'Codex' };
  function helperName(agent) { return Object.prototype.hasOwnProperty.call(HELPER_NAMES, agent) ? HELPER_NAMES[agent] : agent; }
  // Goes up each time the window opens or a new answer is awaited: an answer to an earlier question is dropped.
  var helpersTurn = 0;

  function helperChoice() {
    if (!helpersData) return null;
    return helpersData.mains.filter(function (entry) { return entry.main === helpersMain; })[0] || null;
  }
  function savedHelpers() {
    var choice = helperChoice();
    return choice === null ? null : (helpersForProject ? choice.project : choice.everywhere);
  }
  function lines(list) { return (list || []).join('\\n'); }
  // What the form holds: a copy, so nothing counts before it is saved. A project with no choice of its own starts from the general one.
  function startHelpersDraft() {
    var choice = helperChoice();
    var from = savedHelpers() || (choice && choice.everywhere) || {};
    // A choice with limits is a full one, and what it leaves out it does not allow. The two ticks for the whole project are used only when they say exactly the same.
    var full = from.maxMinutes !== undefined;
    var read = from.read || [];
    var write = from.write || [];
    var whole = !full || (read.length === 1 && read[0] === WHOLE_PROJECT && (!write.length || (write.length === 1 && write[0] === WHOLE_PROJECT)));
    var models = Object.create(null);
    if (choice) choice.options.forEach(function (option) { models[option.agent] = ((from.helpers || {})[option.agent] || []).slice(); });
    helpersDraft = {
      enabled: from.enabled === true,
      saved: [].concat(read, write, from.hide || []),
      models: models,
      search: Object.create(null),
      typed: Object.create(null),
      whole: whole,
      read: whole ? '' : lines(read),
      write: whole ? '' : lines(write),
      changes: !full || write.length > 0,
      hide: lines(from.hide),
      hosts: lines(from.hosts),
      // A first choice starts with a few at once; one already made keeps what it said.
      maxAtOnce: String(from.maxAtOnce || (full ? 1 : 3)),
      maxMinutes: String(from.maxMinutes || 20),
      maxRuns: String(from.maxRuns || 10),
      maxRunsPerDay: from.maxRuns && !from.maxRunsPerDay ? '' : String(from.maxRunsPerDay || 50),
      maxMinutesPerDay: String(from.maxMinutesPerDay || '')
    };
    helpersConfirm = null;
    helpersSaved = JSON.stringify(helpersValue());
  }
  function helpersValue() {
    var draft = helpersDraft;
    // A saved name keeps its spaces; what is typed is trimmed.
    var known = helpersDraft.saved;
    var entries = function (text) { return text.split('\\n').map(function (item) { return known.indexOf(item) >= 0 ? item : item.trim(); }).filter(function (item) { return item !== ''; }); };
    var helpers = {};
    Object.keys(draft.models).forEach(function (agent) { if (draft.models[agent].length) helpers[agent] = draft.models[agent].slice(); });
    // Off with nothing chosen is only "off"; the rest would be refused as unfinished.
    if (!draft.enabled && !Object.keys(helpers).length) return { enabled: false };
    var value = {
      enabled: draft.enabled,
      helpers: helpers,
      read: draft.whole ? [WHOLE_PROJECT] : entries(draft.read),
      write: draft.whole ? (draft.changes ? [WHOLE_PROJECT] : []) : entries(draft.write),
      hide: entries(draft.hide),
      hosts: entries(draft.hosts),
      maxMinutes: Number(draft.maxMinutes),
      maxRuns: Number(draft.maxRuns)
    };
    if (draft.maxRunsPerDay.trim() !== '') value.maxRunsPerDay = Number(draft.maxRunsPerDay);
    if (draft.maxMinutesPerDay.trim() !== '') value.maxMinutesPerDay = Number(draft.maxMinutesPerDay);
    // One is what leaving it out means.
    if (draft.maxAtOnce.trim() !== '1') value.maxAtOnce = Number(draft.maxAtOnce);
    return value;
  }
  function helpersQuery() { return '/api/helpers' + (helpersSession ? '?session=' + encodeURIComponent(helpersSession) : ''); }
  function loadHelpers() {
    var turn = ++helpersTurn;
    return api(helpersQuery()).then(function (data) {
      if (turn !== helpersTurn) return;
      helpersData = data;
      if (!data.project) helpersForProject = false;
      startHelpersDraft();
      renderHelpers();
    }, function (error) {
      if (turn !== helpersTurn) return;
      helpersData = null;
      helpersMessage = { text: error.message, bad: true };
      renderHelpers();
    });
  }
  // A change after the question was asked needs the question again.
  function helpersEdited() {
    if (helpersConfirm === null) { sayHelperSigns(); return; }
    helpersConfirm = null;
    renderHelpers();
  }
  function saveHelperChoice(value, confirm) {
    helpersBusy = true;
    helpersMessage = null;
    renderHelpers();
    var body = { main: helpersMain, value: value };
    if (helpersForProject) body.session = helpersSession;
    if (confirm) body.confirm = confirm;
    var turn = ++helpersTurn;
    api('/api/helpers', body).then(function (answer) {
      if (turn !== helpersTurn) return;
      helpersBusy = false;
      if (!answer.ok) { helpersConfirm = { text: answer.confirm, value: value }; renderHelpers(); return; }
      helpersMessage = { text: 'Saved. It applies to sessions you start from now on, and to a running one at its next restart.', bad: false };
      return loadHelpers();
    }, function (error) {
      if (turn !== helpersTurn) return;
      helpersBusy = false;
      helpersConfirm = null;
      helpersMessage = { text: error.message, bad: true };
      renderHelpers();
    });
  }
  function sayHelperSigns() { helpersSigns.forEach(function (say) { say(); }); }
  // state() answers [text, 'ok' | 'warn' | '']: green stands well, yellow needs the person, grey is neither.
  function helperSign(node, cls, state) {
    var say = function () { var now = state(); node.textContent = now[0]; node.className = cls + (now[1] ? ' ' + now[1] : ''); };
    helpersSigns.push(say);
    say();
  }
  // What is unfolded stays in the page while folded, so nothing typed or scrolled to is lost.
  function helperRow(into, cls, title, state) {
    var box = el('div', cls);
    var name = el('strong', '', title);
    var line = el('div', 'helper-line');
    helperSign(line, 'helper-line', state);
    var arrow = el('button', 'secondary helper-unfold');
    arrow.type = 'button';
    arrow.setAttribute('aria-label', 'More about ' + title);
    var more = el('div', 'helper-more');
    var show = function () { more.hidden = !helpersUnfolded[title]; arrow.setAttribute('aria-expanded', more.hidden ? 'false' : 'true'); };
    name.onclick = line.onclick = arrow.onclick = function () { helpersUnfolded[title] = !helpersUnfolded[title]; show(); };
    show();
    [name, line, arrow, more].forEach(function (part) { box.appendChild(part); });
    into.appendChild(box);
    return more;
  }
  function filesState() {
    var draft = helpersDraft;
    var hides = draft.hide.trim() !== '' ? ', and hides what you list' : '';
    if (draft.whole) return ['The whole project except secrets, ' + (draft.changes ? 'and may propose changes' : 'to read only') + hides, ''];
    return draft.read.trim() === '' ? ['Nothing listed yet, so it sees no files', 'warn'] : ['Only what you list' + hides, ''];
  }
  function limitsState() {
    var draft = helpersDraft;
    var today = helpersData.today;
    var said = function (text) { return text.trim() !== '' && Number(text) > 0; };
    if (!said(draft.maxMinutes) || !said(draft.maxRuns) || !said(draft.maxAtOnce)) return ['Minutes for a task, tasks in a session and helpers at once each need a number', 'warn'];
    if ((said(draft.maxRunsPerDay) && today.runs >= Number(draft.maxRunsPerDay)) || (said(draft.maxMinutesPerDay) && today.minutes >= Number(draft.maxMinutesPerDay))) return ['Used up for today: more tasks wait for your answer', 'warn'];
    return [(draft.maxAtOnce.trim() === '1' ? 'One at a time' : draft.maxAtOnce + ' at once') + ', ' + draft.maxMinutes + ' minutes a task, ' + draft.maxRuns + ' tasks a session, ' + (said(draft.maxRunsPerDay) ? draft.maxRunsPerDay + ' a day' : 'no daily limit on tasks') + ' (' + today.runs + ' today)', ''];
  }
  function networkState() {
    var hosts = helpersDraft.hosts.split('\\n').filter(function (one) { return one.trim() !== ''; }).length;
    return [hosts === 0 ? 'Only its own model service' : 'Its own model service and ' + hosts + (hosts === 1 ? ' host' : ' hosts') + ' you list', ''];
  }
  function readyHelpers() {
    return helperChoice().options.filter(function (option) { return option.installed && helpersDraft.models[option.agent].length > 0; }).map(function (option) { return helperName(option.agent); });
  }
  function pressRow(into, label, options) {
    var row = el('div', 'scope');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label);
    options.forEach(function (option) {
      var button = el('button', 'secondary', option.text);
      button.type = 'button';
      button.disabled = helpersBusy;
      button.setAttribute('aria-pressed', option.on ? 'true' : 'false');
      button.onclick = option.pick;
      row.appendChild(button);
    });
    into.appendChild(row);
  }
  function checkRow(into, text, on, change, type, name) {
    var label = el('label');
    var box = el('input');
    box.type = type || 'checkbox';
    if (name) box.setAttribute('name', name);
    box.checked = on;
    box.disabled = helpersBusy;
    box.onchange = function () { change(box.checked); };
    label.appendChild(box);
    label.appendChild(el('span', '', text));
    into.appendChild(label);
  }
  function typeRow(into, text, key, tag, type) {
    var label = el('label', tag === 'textarea' ? 'stack' : 'number');
    var box = el(tag);
    if (type) box.type = type;
    if (type === 'number') box.setAttribute('min', '1');
    box.value = helpersDraft[key];
    box.disabled = helpersBusy;
    box.oninput = function () { helpersDraft[key] = box.value; helpersEdited(); };
    label.appendChild(el('span', '', text));
    label.appendChild(box);
    into.appendChild(label);
  }
  function askModels(agent) {
    helperModels[agent] = { state: 'loading', names: [] };
    renderHelpers();
    api('/api/helpers/models?agent=' + encodeURIComponent(agent)).then(function (data) {
      helperModels[agent] = { state: 'ready', names: data.models };
      renderHelpers();
    }, function (error) {
      helperModels[agent] = { state: 'failed', names: [], why: error.message };
      renderHelpers();
    });
  }
  function renderHelperAgent(into, option) {
    var agent = option.agent;
    var chosen = helpersDraft.models[agent];
    var known = helperModels[agent];
    var box = helperRow(into, 'helper-agent', helperName(agent), function () {
      var count = chosen.length + (chosen.length === 1 ? ' model chosen' : ' models chosen');
      if (!option.installed) return chosen.length ? ['Not installed on this machine, with ' + count, 'warn'] : ['Not installed on this machine', ''];
      return chosen.length ? [count, 'ok'] : ['No models chosen, so it cannot help', ''];
    });
    function toggle(name, on) {
      var at = chosen.indexOf(name);
      if (on && at < 0) chosen.push(name);
      if (!on && at >= 0) chosen.splice(at, 1);
      // Not redrawn, so a long list stays where it was scrolled to.
      helpersEdited();
    }
    var names = chosen.slice();
    if (known) known.names.forEach(function (name) { if (names.indexOf(name) < 0) names.push(name); });
    if (names.length) {
      var list = el('div', 'helper-models');
      var fill = function () {
        list.textContent = '';
        var wanted = (helpersDraft.search[agent] || '').trim().toLowerCase();
        names.filter(function (name) { return wanted === '' || name.toLowerCase().indexOf(wanted) >= 0; }).forEach(function (name) {
          checkRow(list, name, chosen.indexOf(name) >= 0, function (on) { toggle(name, on); });
        });
        if (!list.children.length) list.appendChild(el('div', 'muted', 'No model has that in its name.'));
      };
      if (names.length > 8) {
        var search = el('input');
        search.type = 'text';
        search.placeholder = 'Search ' + names.length + ' models';
        search.setAttribute('aria-label', 'Search the models of ' + agent);
        search.value = helpersDraft.search[agent] || '';
        search.oninput = function () { helpersDraft.search[agent] = search.value; fill(); };
        box.appendChild(search);
      }
      fill();
      box.appendChild(list);
    }
    if (option.installed && !(known && known.state === 'ready')) {
      var ask = el('button', 'secondary', known && known.state === 'loading' ? 'Asking ' + helperName(agent) + '...' : 'Show all models');
      ask.type = 'button';
      ask.disabled = helpersBusy || Boolean(known && known.state === 'loading');
      ask.onclick = function () { askModels(agent); };
      var askLine = el('div', 'helper-actions');
      askLine.appendChild(ask);
      box.appendChild(askLine);
    }
    if (agent === 'claude' && option.installed) box.appendChild(el('div', 'muted', 'Needs a token or key of its own: set CLAUDE_CODE_OAUTH_TOKEN (claude setup-token makes one) or ANTHROPIC_API_KEY where you start Vajra. Vajra does not read your saved Claude login.'));
    if (agent === 'codex' && option.installed && option.signIn !== undefined) box.appendChild(el('div', option.signIn ? 'muted' : 'helper-state warn', option.signIn ? 'All Codex helpers share one Codex with a sign-in of its own. Your own Codex sign-in is not used.' : 'With a ChatGPT account, Codex helpers need a sign-in of their own. Run vajra helper-login once in a terminal.'));
    if (agent === helpersMain && agent !== 'claude' && option.installed) box.appendChild(el('div', 'muted', agent === 'codex' ? 'A Codex helper of Codex gets none of your Codex settings, rules or skills, because the main Codex could change them.' : 'An OpenCode helper of OpenCode gets the API key of the model it uses and your settings, but no other sign-in, plugin or conversation.'));
    if (known && known.state === 'failed') box.appendChild(el('div', 'muted', known.why));
    var line = el('div', 'allow-line');
    var typed = el('input');
    typed.type = 'text';
    typed.placeholder = 'Or type an exact model name';
    typed.setAttribute('aria-label', 'Exact model name for ' + agent);
    typed.value = helpersDraft.typed[agent] || '';
    typed.oninput = function () { helpersDraft.typed[agent] = typed.value; };
    var add = el('button', 'secondary', 'Add');
    add.type = 'button';
    add.disabled = helpersBusy;
    add.setAttribute('aria-label', 'Add this model for ' + agent);
    add.onclick = function () {
      var name = typed.value.trim();
      if (name === '') return;
      helpersDraft.typed[agent] = '';
      toggle(name, true);
      renderHelpers();
    };
    line.appendChild(typed);
    line.appendChild(add);
    box.appendChild(line);
  }
  function group(title) {
    var set = el('fieldset');
    set.appendChild(el('legend', '', title));
    helpersBody.appendChild(set);
    return set;
  }
  function renderHelpers() {
    if (!helpersBody) return;
    var scrolled = helpersDialog.scrollTop;
    helpersBody.textContent = '';
    helpersSigns = [];
    var message = null;
    if (helpersMessage !== null) {
      message = el('div', helpersMessage.bad ? 'error' : '', helpersMessage.text);
      message.id = 'helpers-message';
      message.setAttribute('role', 'status');
    }
    if (helpersData && helpersDraft) {
      helpersBody.appendChild(el('div', 'muted', 'A helper is a second agent your main agent can hand a task to. It works in its own sandbox on a copy of your last commit, and you decide whether to apply what it changed.'));
      var scopes = el('div', 'helper-scopes');
      helpersBody.appendChild(scopes);
      pressRow(scopes, 'Main agent', helpersData.mains.map(function (entry) {
        return { text: helperName(entry.main), on: entry.main === helpersMain, pick: function () { helpersMain = entry.main; helpersMessage = null; startHelpersDraft(); renderHelpers(); } };
      }));
      if (helpersData.project) {
        pressRow(scopes, 'Where it applies', [[false, 'Every project'], [true, 'Only ' + helpersData.project]].map(function (pair) {
          return { text: pair[1], on: helpersForProject === pair[0], pick: function () { helpersForProject = pair[0]; helpersMessage = null; startHelpersDraft(); renderHelpers(); } };
        }));
        if (helpersForProject) helpersBody.appendChild(el('div', 'muted', savedHelpers() ? 'This project has its own choice, used instead of the general one.' : 'This project uses the general choice until you save one here.'));
      }
      var on = group('Use helpers');
      checkRow(on, 'Let ' + helperName(helpersMain) + ' hand tasks to the helpers below', helpersDraft.enabled, function (value) { helpersDraft.enabled = value; helpersEdited(); });
      var stands = el('div');
      helperSign(stands, 'helper-state', function () {
        var ready = readyHelpers();
        if (!helpersDraft.enabled) return ['Off', ''];
        return ready.length ? ['On: ' + ready.join(' and ') + ' can help', 'ok'] : ['On, but nobody can help yet: choose a model for an agent below', 'warn'];
      });
      on.appendChild(stands);
      var agents = group('Agents and models');
      helperChoice().options.forEach(function (option) { renderHelperAgent(agents, option); });
      agents.appendChild(el('div', 'muted', 'Vajra starts the helper with a model you chose and turns off its own sub-agents. It cannot stop a misled helper from calling its provider with your login in another way.'));
      var allowed = group('What helpers may do');
      var files = helperRow(allowed, 'helper-part', 'Files', filesState);
      checkRow(files, 'The whole project, except files that look like secrets', helpersDraft.whole, function () { helpersDraft.whole = true; helpersConfirm = null; renderHelpers(); }, 'radio', 'helper-files');
      checkRow(files, 'Only what I list', !helpersDraft.whole, function () { helpersDraft.whole = false; helpersConfirm = null; renderHelpers(); }, 'radio', 'helper-files');
      if (helpersDraft.whole) {
        checkRow(files, 'It may propose changes, which you apply yourself', helpersDraft.changes, function (value) { helpersDraft.changes = value; helpersEdited(); });
      } else {
        typeRow(files, 'May read (one a line, a folder ends in /)', 'read', 'textarea');
        typeRow(files, 'May propose changes in (folders it may also read)', 'write', 'textarea');
      }
      typeRow(files, 'Never show (one a line)', 'hide', 'textarea');
      var limits = helperRow(allowed, 'helper-part', 'Limits', limitsState);
      typeRow(limits, 'helpers at once (1 to 4)', 'maxAtOnce', 'input', 'number');
      typeRow(limits, 'minutes at most for each task', 'maxMinutes', 'input', 'number');
      typeRow(limits, 'tasks at most in one session', 'maxRuns', 'input', 'number');
      typeRow(limits, 'tasks at most a day (empty: no limit)', 'maxRunsPerDay', 'input', 'number');
      typeRow(limits, 'minutes at most a day (empty: no limit)', 'maxMinutesPerDay', 'input', 'number');
      var today = helpersData.today;
      limits.appendChild(el('div', 'muted', 'Today: ' + today.runs + (today.runs === 1 ? ' task' : ' tasks') + ', ' + today.minutes + ' minutes, in all your sessions. A task counts with all the minutes it asked for. The day ends at midnight UTC.'));
      today.models.forEach(function (row) { limits.appendChild(el('div', 'muted', helperName(row.agent) + ', ' + row.model + ': ' + row.runs)); });
      limits.appendChild(el('div', 'muted', 'Anything beyond this waits for your answer in the session.'));
      var network = helperRow(allowed, 'helper-part', 'Network', networkState);
      typeRow(network, 'Hosts besides its own model service (one a line, like registry.npmjs.org:443)', 'hosts', 'textarea');
      // Always in sight, however long the rows unfolded above it are.
      var foot = el('div', 'helper-foot');
      if (message !== null) foot.appendChild(message);
      helpersBody.appendChild(foot);
      if (helpersConfirm !== null) {
        var box = el('div', 'helper-confirm');
        box.setAttribute('role', 'alert');
        box.appendChild(el('div', '', helpersConfirm.text));
        var choices = el('div', 'helper-actions');
        var yes = el('button', '', 'Allow this');
        yes.type = 'button';
        yes.disabled = helpersBusy;
        yes.onclick = function () { saveHelperChoice(helpersConfirm.value, helpersConfirm.text); };
        var no = el('button', 'secondary', 'Cancel');
        no.type = 'button';
        no.onclick = function () { helpersConfirm = null; renderHelpers(); };
        choices.appendChild(yes);
        choices.appendChild(no);
        box.appendChild(choices);
        foot.appendChild(box);
      } else {
        var actions = el('div', 'helper-actions');
        var save = el('button', '', 'Save');
        save.type = 'button';
        save.disabled = helpersBusy;
        save.onclick = function () { saveHelperChoice(helpersValue()); };
        actions.appendChild(save);
        if (helpersForProject && savedHelpers()) {
          var clear = el('button', 'secondary', 'Use the general choice again');
          clear.type = 'button';
          clear.disabled = helpersBusy;
          clear.onclick = function () { saveHelperChoice(null); };
          actions.appendChild(clear);
        }
        var unsaved = el('span');
        helperSign(unsaved, 'helper-state', function () { return JSON.stringify(helpersValue()) === helpersSaved ? ['No unsaved changes', ''] : ['Unsaved changes', 'warn']; });
        actions.appendChild(unsaved);
        foot.appendChild(actions);
      }
    }
    else if (message !== null) helpersBody.appendChild(message);
    helpersDialog.scrollTop = scrolled;
  }
  function openHelpers() {
    helpersSession = selectedId;
    helpersForProject = false;
    helpersMessage = null;
    helpersData = null;
    helpersConfirm = null;
    helpersBusy = false;
    helpersUnfolded = Object.create(null);
    renderHelpers();
    if (typeof helpersDialog.showModal === 'function') { if (!helpersDialog.open) helpersDialog.showModal(); } else helpersDialog.setAttribute('open', '');
    helpersToggle.setAttribute('aria-expanded', 'true');
    loadHelpers();
  }
  if (helpersDialog && helpersToggle && helpersClose) {
    helpersToggle.onclick = openHelpers;
    helpersClose.onclick = function () { if (typeof helpersDialog.close === 'function') helpersDialog.close(); };
    helpersDialog.onclose = function () { helpersToggle.setAttribute('aria-expanded', 'false'); if (typeof helpersToggle.focus === 'function') helpersToggle.focus(); };
  }
`
