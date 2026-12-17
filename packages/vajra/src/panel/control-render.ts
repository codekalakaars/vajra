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
  function ctlCheckbox(entry, right, rights) {
    var cell = document.createElement('span'); cell.className = 'cell';
    var box = document.createElement('input'); box.type = 'checkbox'; box.checked = !!rights[right];
    box.disabled = !!entry.locked || (right === 'create' && !!entry.createLocked) || ((right === 'delete' || right === 'create') && !entry.isDir) || (entry.root && right !== 'create');
    box.title = right === 'create' ? entry.createLocked || entry.locked || '' : entry.locked || '';
    // The box names its path, so a screen reader (or a keyboard user tabbing the grid) hears which right this is.
    box.setAttribute('aria-label', right + ' for ' + (entry.root ? 'project root' : entry.path));
    cell.appendChild(box);
    return { cell: cell, box: box };
  }
  function ctlRightsRow(entry, opts, kids) {
    var wrap = document.createElement('div');
    var line = document.createElement('div'); line.className = 'row' + (entry.locked ? ' locked' : '');
    var name = document.createElement('span'); name.className = 'name'; name.title = entry.locked || entry.path;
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
    name.appendChild(caret); name.appendChild(document.createTextNode(entry.root ? '(project root)' : entry.name + (entry.isDir ? '/' : '')));
    // While an edit is still being sent, what the user ticked is what the row shows, so a poll that
    // re-renders from the last fetched list does not untick it under their hands.
    var shown = (opts.pending && opts.pending[entry.path]) || entry.rights;
    var r = ctlCheckbox(entry, 'read', shown), w = ctlCheckbox(entry, 'write', shown), d = ctlCheckbox(entry, 'delete', shown), c = ctlCheckbox(entry, 'create', shown);
    // Write already includes create, so on a folder with write the box shows ticked and locked; an empty
    // one reads as "cannot create here". It is never sent along with write.
    function sync() {
      c.box.disabled = !!entry.locked || !!entry.createLocked || !entry.isDir || w.box.checked;
      if (entry.isDir && w.box.checked) { c.box.checked = true; c.box.title = entry.locked || 'Write already includes Create'; }
    }
    sync();
    if (opts.inFlight && opts.inFlight[entry.path]) {
      [r, w, d, c].forEach(function (item) { item.box.disabled = true; });
    }
    var tag = document.createElement('span'); tag.className = 'source';
    tag.textContent = entry.root ? 'root' : entry.rights.read ? entry.source : 'hidden';
    if (!entry.rights.read) tag.className += ' hidden-tag';
    [r, w, d, c].forEach(function (item) {
      item.box.onchange = function () {
        // Rights depend on each other: a hidden path cannot be written, and a delete or a write needs the one before it.
        if (!r.box.checked) { w.box.checked = false; d.box.checked = false; c.box.checked = false; }
        // Unticking write takes delete with it, or delete would tick write straight back.
        if (item === w && !w.box.checked) { d.box.checked = false; c.box.checked = false; }
        if (d.box.checked) { w.box.checked = true; r.box.checked = true; }
        if (w.box.checked) r.box.checked = true;
        if (c.box.checked) r.box.checked = true;
        sync();
        opts.onToggle(entry, { read: r.box.checked, write: w.box.checked, delete: d.box.checked, create: c.box.checked && !w.box.checked });
      };
    });
    [name, r.cell, w.cell, d.cell, c.cell, tag].forEach(function (node) { line.appendChild(node); });
    wrap.appendChild(line);
    if (kids) wrap.appendChild(kids);
    return wrap;
  }
  function ctlAppendEntries(into, entries, opts) {
    entries.forEach(function (entry) {
      var kids = null;
      if (entry.isDir && entry.expandable && opts.expanded[entry.path]) {
        var childData = opts.getFolder(entry.path);
        if (childData) {
          kids = document.createElement('div'); kids.className = 'kids';
          ctlAppendEntries(kids, childData.entries || [], opts);
        }
      }
      into.appendChild(ctlRightsRow(entry, opts, kids));
    });
  }
  // opts: { expanded, pending, getFolder(path), onExpand(path), onToggle(entry, desired) }.
  // getFolder returns one folder's { entries, create, read } or null when it has not arrived yet.
  function ctlRenderTree(container, opts) {
    container.replaceChildren();
    var head = document.createElement('div'); head.className = 'head';
    ['Path', 'Read', 'Write', 'Delete', 'Create', 'Source'].forEach(function (label) {
      head.appendChild(ctlEl('span', '', label));
    });
    container.appendChild(head);
    var tree = document.createElement('div');
    container.appendChild(tree);
    var rootData = opts.getFolder('');
    if (!rootData) { ctlLine(tree, 'Loading file permissions\u2026', 'muted'); return; }
    // The project root: only create can be given here, so new files can be made directly in the project.
    tree.appendChild(ctlRightsRow({ name: '', path: '', isDir: true, root: true, source: 'default', locked: null, createLocked: null, expandable: false, rights: { read: rootData.read, write: false, delete: false, create: rootData.create } }, opts, null));
    ctlAppendEntries(tree, rootData.entries || [], opts);
  }
`
