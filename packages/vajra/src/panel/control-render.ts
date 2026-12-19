// The rendering the dashboard uses for one session's rules: the network lists and denials, the
// file-rights tree and the restart explanation. It is a script in a template literal, so this is a
// source string with no backticks of its own, dropped into the dashboard page and called with the
// session's control-socket routes as callbacks. Everything here writes with
// textContent only, because every name it shows comes from inside the confined shell.
export const CONTROL_RENDER_JS: string = String.raw`
  function ctlEl(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function ctlLine(into, text, cls) {
    var node = ctlEl('div', cls || '', text);
    into.appendChild(node);
    return node;
  }
  function ctlSameList(a, b) {
    var left = a || [], right = b || [];
    if (left.length !== right.length) return false;
    for (var i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
    return true;
  }
  function ctlSameNetwork(a, b) {
    return !!a && !!b && a.mode === b.mode && ctlSameList(a.presets, b.presets) && ctlSameList(a.allow, b.allow) && ctlSameList(a.effective, b.effective);
  }
  function ctlListText(list, fallback) {
    return list && list.length ? list.join(', ') : fallback;
  }
  function ctlFieldRow(into, label, value) {
    var row = ctlEl('div', 'kv');
    row.appendChild(ctlEl('span', 'k', label));
    row.appendChild(ctlEl('span', 'v mono', String(value)));
    into.appendChild(row);
  }
  function ctlEffectiveList(into, state, key, list) {
    var hosts = list || [];
    var box = document.createElement('details');
    box.open = !!state[key];
    box.ontoggle = function () { state[key] = box.open; };
    box.appendChild(ctlEl('summary', '', 'Effective list (' + hosts.length + ')'));
    if (!hosts.length) ctlLine(box, 'No hosts.', 'muted');
    hosts.forEach(function (host) { ctlLine(box, host, 'mono'); });
    into.appendChild(box);
  }
  // One network list, compactly: mode, presets and explicit entries on one line each, and the full
  // effective list behind a details box. With an "against" list (the on-disk view), only the fields
  // that differ are shown, because the applied list above already shows the shared ones in full.
  function ctlRenderNetworkList(into, title, network, key, against, state) {
    into.replaceChildren();
    into.appendChild(ctlEl('h3', 'subhead', title));
    if (!network) { ctlLine(into, key === 'pending' ? 'No network rules on disk could be read.' : 'No shell is running yet.', 'muted'); return; }
    if (!against || network.mode !== against.mode) ctlFieldRow(into, 'Mode: ', network.mode);
    if (!against || !ctlSameList(network.presets, against.presets)) ctlFieldRow(into, 'Presets: ', ctlListText(network.presets, 'none'));
    if (!against || !ctlSameList(network.allow, against.allow)) ctlFieldRow(into, 'Explicit entries: ', ctlListText(network.allow, 'none'));
    if (!against || !ctlSameList(network.effective, against.effective)) ctlEffectiveList(into, state, key, network.effective);
  }
  // Every value here (a host from a CONNECT request, a policy entry) is written with textContent.
  function ctlDenialRow(denial) {
    var row = document.createElement('div'); row.className = denial.kind === 'failed' ? 'denial failed' : 'denial';
    var target = document.createElement('span'); target.className = 'name'; target.textContent = denial.target; row.appendChild(target);
    var reason = document.createElement('span'); reason.className = 'muted'; reason.textContent = denial.reason; row.appendChild(reason);
    var count = document.createElement('span'); count.className = 'muted'; count.textContent = denial.count + ' times'; row.appendChild(count);
    var seen = document.createElement('span'); seen.className = 'muted'; seen.textContent = denial.lastSeen ? new Date(denial.lastSeen).toLocaleTimeString() : 'unknown time'; row.appendChild(seen);
    return row;
  }
  function ctlOverloadText(overload) {
    if (!overload || (overload.level !== 'warning' && overload.level !== 'critical')) return null;
    var text = 'Overload ' + overload.level + ': ' + overload.why;
    if (overload.level === 'critical' && typeof overload.actsInMs === 'number' && overload.actsInMs > 0) {
      text += ' Vajra will act in about ' + Math.ceil(overload.actsInMs / 1000) + 's if this does not clear.';
    }
    return text;
  }
  // What a restart would do, as one text sentence per fact. Everything below is text from the server and
  // from process names, so it is written with textContent only by the caller.
  function ctlChangeDetail(change, preview) {
    var parts = [];
    if (change && change.reasons && change.reasons.length) parts.push('Why a restart: ' + change.reasons.join('; ') + '.');
    if (preview && preview.agent) parts.push('Restart resumes ' + preview.agent + (preview.resume ? ' with: ' + preview.resume : '') + '.');
    if (preview && preview.dropped && preview.dropped.length) parts.push('Not carried over: ' + preview.dropped.join(', ') + '.');
    if (preview && preview.others && preview.others.length) parts.push('These will end and are not resumed: ' + preview.others.join(', ') + '.');
    else if (preview) parts.push('Nothing else is running in the shell.');
    return parts.join(' ');
  }
  // The rights form a ladder: every valid combination is one plain access level, so a person
  // picks a level instead of guessing which boxes imply which. Folders can go from Hidden up
  // through Read only, Add new files, Edit and Edit and delete; files stop at Edit because
  // delete and create belong to a folder. The same words are used by the tree, the project
  // summary and the review of unsaved changes.
  var CTL_LEVEL_ORDER = ['full', 'edit', 'add', 'read', 'hidden'];
  var CTL_LEVEL_LABELS = { hidden: 'Hidden', read: 'Read only', add: 'Add new files', edit: 'Edit', full: 'Edit and delete' };
  function ctlLevelLabel(key) { return CTL_LEVEL_LABELS[key] || CTL_LEVEL_LABELS.hidden; }
  function ctlLevelHelp(key, isDir) {
    if (key === 'hidden') return 'Hidden: the agent cannot see or read this path at all.';
    if (key === 'read') return isDir ? 'Read only: the agent can read this folder and its contents but cannot change, add or remove anything here.' : 'Read only: the agent can read this file but cannot change or remove it.';
    if (key === 'add') return 'Add new files: the agent can create files and folders here but cannot change or remove existing ones.';
    if (key === 'edit') return isDir ? 'Edit: the agent can read, change existing files and add new ones here, but cannot delete anything.' : 'Edit: the agent can read and change this file, but cannot delete it.';
    return 'Edit and delete: the agent can read, change, add and delete files and folders here.';
  }
  function ctlLevelOf(isDir, rights, isRoot) {
    if (isRoot) return rights && rights.create ? 'add' : 'read';
    if (!rights || !rights.read) return 'hidden';
    if (isDir && rights.write && rights.delete) return 'full';
    if (rights.write) return 'edit';
    if (isDir && rights.create) return 'add';
    return 'read';
  }
  function ctlLevelsFor(entry) {
    if (entry.root) return ['read', 'add'];
    if (!entry.isDir) return ['hidden', 'read', 'edit'];
    if (entry.createLocked) return ['hidden', 'read', 'edit', 'full'];
    return ['hidden', 'read', 'add', 'edit', 'full'];
  }
  // The exact payload the old checkbox grid sent for each level: create is false whenever write
  // is true (write already includes create), and the root keeps the read right it already has
  // while only create turns on or off.
  function ctlRightsForLevel(key, entry) {
    if (entry.root) {
      var rootRead = !!(entry.rights && entry.rights.read);
      return key === 'add'
        ? { read: rootRead, write: false, delete: false, create: true }
        : { read: rootRead, write: false, delete: false, create: false };
    }
    if (key === 'read') return { read: true, write: false, delete: false, create: false };
    if (key === 'add') return { read: true, write: false, delete: false, create: true };
    if (key === 'edit') return { read: true, write: true, delete: false, create: false };
    if (key === 'full') return { read: true, write: true, delete: true, create: false };
    return { read: false, write: false, delete: false, create: false };
  }
  // What a child inherits from its parent folder: the parent's resolved rights except create,
  // because create is never inherited (only a rule for the child itself can grant it).
  function ctlInheritedFrom(parentRights) {
    return { read: !!(parentRights && parentRights.read), write: !!(parentRights && parentRights.write), delete: !!(parentRights && parentRights.delete), create: false };
  }
  function ctlInheritedHint(entry) {
    var cut = entry.path.lastIndexOf('/');
    return cut < 0 ? 'project default' : 'from ' + entry.path.slice(0, cut) + '/';
  }
  function ctlDeniedBadge(entry, opts) {
    var badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'denied-badge';
    badge.textContent = opts.denied[entry.path] + ' denied';
    badge.title = 'Show the denied file attempts in Changes below';
    badge.setAttribute('aria-label', 'Show ' + opts.denied[entry.path] + ' denied file attempts for ' + entry.path);
    badge.onclick = function () {
      var target = document.getElementById('files-denied');
      if (!target) return;
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
      target.focus();
    };
    return badge;
  }
  function ctlRightsRow(entry, opts, kids, inherited) {
    var wrap = document.createElement('div');
    var line = document.createElement('div'); line.className = 'row' + (entry.locked ? ' locked' : '') + (entry.root ? ' root-row' : '');
    // The row can be focused when the summary sends the user to it, without joining the tab order.
    line.setAttribute('tabindex', '-1');
    line.setAttribute('data-path', entry.path);
    var name = document.createElement('span'); name.className = 'name'; name.title = entry.locked || (entry.root ? 'Project root (new files at top level)' : entry.path);
    // The expander is a real button, so it is focusable and Enter/Space operable like every other control here.
    var caret;
    if (entry.expandable && !entry.root) {
      caret = document.createElement('button'); caret.type = 'button'; caret.className = 'caret';
      caret.textContent = opts.expanded[entry.path] ? '▾' : '▸';
      caret.setAttribute('aria-expanded', opts.expanded[entry.path] ? 'true' : 'false');
      caret.setAttribute('aria-label', (opts.expanded[entry.path] ? 'Collapse ' : 'Expand ') + entry.path);
      caret.onclick = function () { opts.onExpand(entry.path); };
    } else {
      caret = document.createElement('span'); caret.className = 'caret'; caret.setAttribute('aria-hidden', 'true');
    }
    name.appendChild(caret); name.appendChild(document.createTextNode(entry.root ? 'Project root (new files at top level)' : entry.name + (entry.isDir ? '/' : '')));
    var access = document.createElement('div'); access.className = 'access';
    // While an edit is still being sent, what the user picked is what the row shows, so a poll
    // that re-renders from the last fetched list does not flip it back under their hands.
    var shown = (opts.pending && opts.pending[entry.path]) || entry.rights;
    var inFlight = !!(opts.inFlight && opts.inFlight[entry.path]);
    var level = ctlLevelOf(entry.isDir, shown, entry.root);
    if (entry.locked) {
      // A locked path cannot be edited here; show the level as plain text with the lock marker
      // and the reason on screen, not hidden in a tooltip.
      var lockedText = document.createElement('span'); lockedText.className = 'level-locked';
      lockedText.textContent = '\u{1F512} ' + ctlLevelLabel(level);
      access.appendChild(lockedText);
      var reason = document.createElement('span'); reason.className = 'hint muted'; reason.textContent = entry.locked;
      access.appendChild(reason);
    } else {
      var select = document.createElement('select');
      select.className = 'level ' + (entry.source === 'rule' && !entry.root ? 'level-rule' : 'level-inherited');
      select.setAttribute('aria-label', 'Agent access for ' + (entry.root ? 'project root' : entry.path));
      select.title = ctlLevelHelp(level, entry.isDir);
      ctlLevelsFor(entry).forEach(function (key) {
        var option = document.createElement('option');
        option.value = key;
        option.textContent = ctlLevelLabel(key);
        option.title = ctlLevelHelp(key, entry.isDir);
        select.appendChild(option);
      });
      select.value = level;
      select.disabled = inFlight;
      select.onchange = function () { opts.onToggle(entry, ctlRightsForLevel(select.value, entry)); };
      access.appendChild(select);
      if (opts.pending && opts.pending[entry.path]) {
        var changed = document.createElement('span'); changed.className = 'badge changed'; changed.textContent = 'changed';
        access.appendChild(changed);
      }
      // A path with its own explicit rule gets a Reset button that stages the inherited rights;
      // the session removes the rule itself when the desired rights equal what it inherits.
      if (entry.source === 'rule' && !entry.root && inherited) {
        var reset = document.createElement('button'); reset.type = 'button'; reset.className = 'reset secondary'; reset.textContent = 'Reset';
        reset.title = 'Stage the inherited rights (' + ctlLevelLabel(ctlLevelOf(entry.isDir, inherited)) + '), which removes this path\'s own rule.';
        reset.setAttribute('aria-label', 'Reset ' + entry.path + ' to inherited rights');
        reset.disabled = inFlight;
        reset.onclick = function () { opts.onToggle(entry, inherited); };
        access.appendChild(reset);
      }
      var hint = document.createElement('span'); hint.className = 'hint muted';
      if (entry.root) hint.textContent = 'applies to the whole project; Add new files lets the agent create names at the top level';
      else if (entry.source === 'rule') hint.textContent = 'own rule' + (inherited ? '; Reset returns to ' + ctlLevelLabel(ctlLevelOf(entry.isDir, inherited)) + ' (' + ctlInheritedHint(entry) + ')' : '');
      else hint.textContent = ctlInheritedHint(entry);
      if (entry.createLocked) hint.textContent += ' \u00b7 ' + entry.createLocked;
      access.appendChild(hint);
    }
    if (opts.denied && opts.denied[entry.path] > 0) access.appendChild(ctlDeniedBadge(entry, opts));
    line.appendChild(name); line.appendChild(access);
    wrap.appendChild(line);
    if (kids) wrap.appendChild(kids);
    return wrap;
  }
  function ctlAppendEntries(into, entries, opts, inherited) {
    entries.forEach(function (entry) {
      var kids = null;
      if (entry.isDir && entry.expandable && opts.expanded[entry.path]) {
        var childData = opts.getFolder(entry.path);
        if (childData) {
          kids = document.createElement('div'); kids.className = 'kids';
          ctlAppendEntries(kids, childData.entries || [], opts, ctlInheritedFrom(entry.rights));
        }
      }
      into.appendChild(ctlRightsRow(entry, opts, kids, inherited));
    });
  }
  // opts: { expanded, pending, inFlight, denied, getFolder(path), onExpand(path), onToggle(entry, desired) }.
  // getFolder returns one folder's { entries, create, read } or null when it has not arrived yet.
  function ctlRenderTree(container, opts) {
    container.replaceChildren();
    var head = document.createElement('div'); head.className = 'head';
    ['Path', 'Agent access'].forEach(function (label) {
      head.appendChild(ctlEl('span', '', label));
    });
    container.appendChild(head);
    var tree = document.createElement('div');
    container.appendChild(tree);
    var rootData = opts.getFolder('');
    if (!rootData) { ctlLine(tree, 'Loading file permissions\u2026', 'muted'); return; }
    // The project root: only create can be given here, so the two choices are Read only and Add new files.
    var rootRights = { read: rootData.read, write: false, delete: false, create: rootData.create };
    tree.appendChild(ctlRightsRow({ name: '', path: '', isDir: true, root: true, source: 'default', locked: null, createLocked: null, expandable: false, rights: rootRights }, opts, null, null));
    // Entries directly in the root inherit the project default (write and delete are always false
    // in a policy default, and create is never inherited); the root row itself only shows create.
    var inheritedDefaults = opts.defaultRights
      ? { read: !!opts.defaultRights.read, write: !!opts.defaultRights.write, delete: !!opts.defaultRights.delete, create: false }
      : ctlInheritedFrom(rootRights);
    ctlAppendEntries(tree, rootData.entries || [], opts, inheritedDefaults);
  }
`
