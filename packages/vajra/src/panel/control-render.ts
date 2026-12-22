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
  // Friendly names for the presets the guard knows; an unknown preset still gets a readable label.
  var CTL_PRESET_LABELS = { anthropic: 'Anthropic', 'opencode-go': 'OpenCode Go', openai: 'OpenAI', chatgpt: 'ChatGPT', npm: 'npm', pypi: 'PyPI', go: 'Go', crates: 'Crates.io', maven: 'Maven', gradle: 'Gradle', nuget: 'NuGet', packagist: 'Packagist', rubygems: 'RubyGems', jsr: 'JSR', pub: 'pub.dev', hex: 'Hex', hackage: 'Hackage' };
  function ctlPresetLabel(name) {
    if (Object.prototype.hasOwnProperty.call(CTL_PRESET_LABELS, name)) return CTL_PRESET_LABELS[name];
    return String(name).replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
  }
  function ctlEffectiveNetwork(data) {
    return (data && data.pending) || (data && data.applied) || null;
  }
  // Hosts taken off the pending rules that the running shell can still reach.
  function ctlRemovedHosts(applied, pending) {
    if (!applied || !pending || applied.mode !== 'restricted' || pending.mode !== 'restricted') return [];
    var kept = pending.effective || [];
    return (applied.effective || []).filter(function (host) { return kept.indexOf(host) < 0; });
  }
  // One plain status line instead of a field list: who can the agent reach right now?
  function ctlNetworkStatusText(network) {
    if (!network) return 'No network rules yet';
    if (network.mode === 'open') return 'Open \u2014 the agent shares your network';
    var count = (network.effective || []).length;
    return 'Restricted \u2014 the agent can reach ' + count + ' host' + (count === 1 ? '' : 's');
  }
  // The host list directly, grouped under the preset that allows each host; hosts the developer added themselves are marked.
  function ctlRenderNetworkHosts(into, network, removal) {
    if (!network) return;
    if (network.mode === 'open') { ctlLine(into, 'Network restrictions are off in open mode.', 'muted'); return; }
    var presets = network.presets || [];
    var allow = network.allow || [];
    var effective = network.effective || [];
    var presetOf = Object.create(null);
    presets.forEach(function (preset) {
      ((CTL_PRESET_HOSTS && CTL_PRESET_HOSTS[preset]) || []).forEach(function (host) {
        if (!presetOf[host]) presetOf[host] = preset;
      });
    });
    var groups = [];
    var byPreset = Object.create(null);
    presets.forEach(function (preset) {
      if (byPreset[preset]) return;
      byPreset[preset] = { label: ctlPresetLabel(preset), hosts: [] };
      groups.push(byPreset[preset]);
    });
    var other = null;
    function addedGroup() {
      if (!other) { other = { label: 'Added by you', hosts: [] }; groups.push(other); }
      return other;
    }
    function addHost(host) {
      var preset = presetOf[host];
      var group = preset && byPreset[preset] ? byPreset[preset] : addedGroup();
      if (group.hosts.indexOf(host) < 0) group.hosts.push(host);
    }
    effective.forEach(addHost);
    allow.forEach(function (host) { if (effective.indexOf(host) < 0) addHost(host); });
    var shown = groups.filter(function (group) { return group.hosts.length > 0; });
    if (!shown.length) { ctlLine(into, 'No hosts allowed yet.', 'muted'); return; }
    shown.forEach(function (group) {
      var box = ctlEl('div', 'host-group');
      box.appendChild(ctlEl('div', 'host-group-title', group.label));
      group.hosts.slice().sort().forEach(function (host) {
        var row = ctlEl('div', 'host-row');
        row.appendChild(ctlEl('span', 'mono', host));
        if (allow.indexOf(host) >= 0) row.appendChild(ctlEl('span', 'badge host-added', 'added by you'));
        if (removal) removal(row, host);
        box.appendChild(row);
      });
      into.appendChild(box);
    });
  }
  // Only when the running shell and this session's pending rules differ: say exactly what waits for a restart.
  function ctlRenderNetworkDiff(into, applied, pending) {
    if (!applied || !pending || ctlSameNetwork(applied, pending)) return;
    var box = ctlEl('div', 'network-diff');
    box.id = 'network-diff';
    box.appendChild(ctlEl('div', 'network-diff-title', 'Waiting for restart'));
    var lines = [];
    if (applied.mode !== pending.mode) lines.push('Mode: ' + applied.mode + ' \u2192 ' + pending.mode);
    var appliedPresets = applied.presets || [], pendingPresets = pending.presets || [];
    var appliedAllow = applied.allow || [], pendingAllow = pending.allow || [];
    var presetsAdded = pendingPresets.filter(function (p) { return appliedPresets.indexOf(p) < 0; });
    var presetsRemoved = appliedPresets.filter(function (p) { return pendingPresets.indexOf(p) < 0; });
    var allowAdded = pendingAllow.filter(function (h) { return appliedAllow.indexOf(h) < 0; });
    var allowRemoved = appliedAllow.filter(function (h) { return pendingAllow.indexOf(h) < 0; });
    if (presetsAdded.length) lines.push('Presets added: ' + presetsAdded.map(function (p) { return ctlPresetLabel(p); }).join(', '));
    if (presetsRemoved.length) lines.push('Presets removed: ' + presetsRemoved.map(function (p) { return ctlPresetLabel(p); }).join(', '));
    if (allowAdded.length) lines.push('Hosts added: ' + allowAdded.join(', '));
    if (allowRemoved.length) lines.push('Hosts removed: ' + allowRemoved.join(', '));
    var removed = ctlRemovedHosts(applied, pending);
    var unnamed = removed.filter(function (h) { return allowRemoved.indexOf(h) < 0; });
    if (unnamed.length) lines.push('Hosts removed: ' + unnamed.join(', '));
    if (removed.length) lines.push(removed.join(', ') + ' can still be reached until the restart.');
    if (!lines.length) {
      var effApplied = applied.effective || [], effPending = pending.effective || [];
      var effAdded = effPending.filter(function (h) { return effApplied.indexOf(h) < 0; });
      var effRemoved = effApplied.filter(function (h) { return effPending.indexOf(h) < 0; });
      if (effAdded.length) lines.push('Hosts added: ' + effAdded.join(', '));
      if (effRemoved.length) lines.push('Hosts removed: ' + effRemoved.join(', '));
    }
    if (!lines.length) lines.push('The pending rules differ from the running shell.');
    lines.forEach(function (text) { ctlLine(box, text, 'network-diff-line'); });
    into.appendChild(box);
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
    if (key === 'edit') return isDir ? 'Edit: the agent can read, change existing files and add new ones here, but cannot delete or replace anything. Many edit tools save by replacing the file and need Edit and delete.' : 'Edit: the agent can read and change this file, but cannot delete it.';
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
  function ctlParentPath(path) {
    var cut = path.lastIndexOf('/');
    return cut < 0 ? '' : path.slice(0, cut);
  }
  function ctlParentLabel(path) {
    return path === '' ? 'the project root' : path + '/';
  }
  function ctlHasPending(opts, path) {
    return !!(opts && opts.pending && Object.prototype.hasOwnProperty.call(opts.pending, path));
  }
  // The rights a row actually has in the tree: a staged/in-flight choice wins over the saved
  // listing, an explicit rule keeps its resolved rights, and an inherited row follows its
  // parent's effective (possibly staged) rights without inheriting create.
  function ctlEffectiveRights(entry, opts, parentRights) {
    if (entry.root) {
      var root = ctlHasPending(opts, '') ? opts.pending[''] : entry.rights;
      return { read: !!(root && root.read), write: false, delete: false, create: !!(root && root.create) };
    }
    if (ctlHasPending(opts, entry.path)) {
      var staged = opts.pending[entry.path];
      return { read: !!(staged && staged.read), write: !!(staged && staged.write), delete: !!(staged && staged.delete), create: !!(staged && staged.create) };
    }
    if (entry.source === 'rule') {
      var own = entry.rights || {};
      return { read: !!own.read, write: !!own.write, delete: !!own.delete, create: !!own.create };
    }
    return ctlInheritedFrom(parentRights);
  }
  // Only levels the policy loader and the view planner will accept inside this parent. The
  // loader refuses a child that loses write or delete from its parent, a file with delete, and
  // create without read; the view refuses Hidden at a direct child of a folder that allows
  // create (or inside a folder that is Hidden). Nothing here invents a rule the shell could
  // not start from.
  function ctlLevelAccepted(key, entry, parentRights, ancestors) {
    if (entry.root) {
      if (key === 'read') return true;
      // A folder where names can be created is shared with the real project, so it shows every
      // name in it; the view planner refuses root create while a top-level name is hidden.
      return key === 'add' && !(ancestors && ancestors.topHidden);
    }
    if (!parentRights) return true;
    var desired = ctlRightsForLevel(key, entry);
    var hiddenAbove = !parentRights.read || !!(ancestors && ancestors.hidden);
    // Inside a hidden folder only read is allowed: Hidden inside Hidden has no effect, and the
    // view refuses writing or creating under a path it removes from the shell.
    if (hiddenAbove) return desired.read && !desired.write && !desired.delete && !desired.create;
    // A hidden path under any folder that is hidden or writable is refused by the view planner,
    // and a direct child of a create folder cannot be hidden because that folder shares names.
    if (!desired.read && ancestors && ancestors.writable) return false;
    if (!entry.isDir && (desired.delete || desired.create)) return false;
    if (desired.create && !desired.read) return false;
    if (parentRights.write && !desired.write) return false;
    if (parentRights.delete && !desired.delete) return false;
    if (!entry.isDir && desired.delete && !parentRights.delete) return false;
    if (!desired.read && parentRights.create) return false;
    return true;
  }
  function ctlAllowedLevels(entry, parentRights, ancestors) {
    return ctlLevelsFor(entry).filter(function (key) { return ctlLevelAccepted(key, entry, parentRights, ancestors); });
  }
  function ctlAllowsText(parentRights) {
    if (parentRights.write && parentRights.delete) return 'allows editing and deleting';
    if (parentRights.write) return 'allows editing';
    if (parentRights.delete) return 'allows deleting';
    if (parentRights.create) return 'allows adding new files';
    return parentRights.read ? 'allows reading' : 'is hidden';
  }
  // Reasons have a short visible form for the row and the full sentence in the element's title.
  function ctlFixedReason(entry, allowed, parentRights, ancestors, level) {
    var parent = ctlParentLabel(ctlParentPath(entry.path));
    if (entry.root) {
      if (ancestors && ancestors.topHidden) {
        var topFull = ancestors.topHidden + ' is hidden at the top level, so the root cannot allow adding new files; show every top-level name or hide it below a folder';
        return { short: ancestors.topHidden + ' is hidden at the top level; show every top-level name or hide it below a folder', full: topFull };
      }
      var rootFull = 'applies to the whole project; Add new files lets the agent create names at the top level';
      return { short: 'applies to the whole project; Add new files creates top-level names', full: rootFull };
    }
    var label = ctlLevelLabel(level);
    if (!parentRights || !parentRights.read) {
      var hiddenFull = 'inside ' + parent + ', which is hidden';
      return { short: 'inside hidden ' + parent, full: hiddenFull };
    }
    if (ancestors && ancestors.hidden) {
      var ancestorFull = 'inside ' + parent + ', which is inside a hidden folder';
      return { short: 'inside ' + parent + ', inside a hidden folder', full: ancestorFull };
    }
    var allows = ctlAllowsText(parentRights);
    if (!entry.isDir && parentRights.delete) {
      var deleteFull = 'inside ' + parent + ', which ' + allows + '; a file cannot have delete on its own';
      return { short: 'inherits ' + label + ' from ' + parent + '; a file cannot have delete on its own', full: deleteFull };
    }
    if (!allowed.length) {
      var noneFull = 'inside ' + parent + ', which ' + allows + '; no editable level is allowed here';
      return { short: 'inherits ' + label + ' from ' + parent + '; no editable level is allowed here', full: noneFull };
    }
    if (parentRights.write || parentRights.delete) {
      var lessFull = 'inside ' + parent + ', which ' + allows + '; a ' + (entry.isDir ? 'folder' : 'file') + ' inside cannot have less';
      return { short: 'inherits ' + label + ' from ' + parent + '; a ' + (entry.isDir ? 'folder' : 'file') + ' cannot have less', full: lessFull };
    }
    if (parentRights.create) {
      var createFull = 'inside ' + parent + ', which allows adding new files; Hidden is not allowed there';
      return { short: 'inherits ' + label + ' from ' + parent + '; Hidden is not allowed there', full: createFull };
    }
    if (ancestors && ancestors.writable) {
      var writableFull = 'inside ' + parent + ', which is inside a folder that allows changes; Hidden is not allowed there';
      return { short: 'inherits ' + label + ' from ' + parent + '; Hidden is not allowed under a folder that allows changes', full: writableFull };
    }
    var baseFull = 'inside ' + parent + ', which ' + allows;
    return { short: 'inherits ' + label + ' from ' + parent, full: baseFull };
  }
  function ctlInvalidReason(entry, level, allowed, parentRights, ancestors) {
    if (entry.root) {
      if (ancestors && ancestors.topHidden) {
        var topFull = 'Saved level ' + ctlLevelLabel(level) + ' is not allowed while ' + ancestors.topHidden + ' is hidden at the top level; choose Read only';
        return { short: topFull, full: topFull };
      }
      var rootFull = 'Saved level ' + ctlLevelLabel(level) + ' is not allowed on the project root';
      return { short: rootFull, full: rootFull };
    }
    var parent = ctlParentLabel(ctlParentPath(entry.path));
    var canReset = entry.source === 'rule' && !entry.root && !(!entry.isDir && ctlInheritedFrom(parentRights).delete);
    var label = ctlLevelLabel(level);
    if (!parentRights || !parentRights.read) {
      var hiddenFull = 'Saved level ' + label + ' is inside ' + parent + ', which is hidden, so its own rule has no effect' + (canReset ? '; Reset removes this rule' : '');
      return { short: 'Saved ' + label + ' has no effect inside hidden ' + parent + (canReset ? '; Reset removes this rule' : ''), full: hiddenFull };
    }
    if (ancestors && ancestors.hidden) {
      var ancestorFull = 'Saved level ' + label + ' is inside ' + parent + ', which is inside a hidden folder, so only Read only has an effect' + (canReset ? '; Reset removes this rule' : '');
      return { short: 'Saved ' + label + ' inside ' + parent + ' is under a hidden folder; only Read only has an effect' + (canReset ? '; Reset removes this rule' : ''), full: ancestorFull };
    }
    var allows = ctlAllowsText(parentRights);
    if (!allowed.length) {
      if (!entry.isDir && parentRights.delete) {
        var deleteFull = 'Saved level ' + label + ' is not allowed inside ' + parent + ', which now ' + allows + '; a file cannot have delete on its own, so change the folder above';
        return { short: 'Saved ' + label + ' is not allowed inside ' + parent + ' (' + allows + '); a file cannot have delete on its own, so change the folder above', full: deleteFull };
      }
      var noneFull = 'Saved level ' + label + ' is not allowed inside ' + parent + ', which now ' + allows + (canReset ? '; Reset removes this rule' : '');
      return { short: 'Saved ' + label + ' is not allowed inside ' + parent + ' (' + allows + ')' + (canReset ? '; Reset removes this rule' : ''), full: noneFull };
    }
    var choose = allowed.length === 1 ? ctlLevelLabel(allowed[0]) : 'an allowed level';
    var chooseFull = 'Saved level ' + label + ' is not allowed inside ' + parent + ', which now ' + allows + '; choose ' + choose + (canReset ? ' or Reset' : '');
    return { short: 'Saved ' + label + ' is not allowed inside ' + parent + ' (' + allows + '); choose ' + choose + (canReset ? ' or Reset' : ''), full: chooseFull };
  }
  // Roll denials whose exact path is not a rendered row up to the nearest rendered ancestor
  // (a collapsed folder, or the project root) so they are never lost; rendered paths keep their own.
  function ctlDeniedMarkers(opts, rootData) {
    var markers = Object.create(null);
    if (!opts.denied) return markers;
    var rendered = Object.create(null);
    rendered[''] = true;
    function collect(entries) {
      (entries || []).forEach(function (entry) {
        if (!entry || typeof entry.path !== 'string') return;
        rendered[entry.path] = true;
        if (entry.isDir && entry.expandable && opts.expanded[entry.path]) {
          var childData = opts.getFolder(entry.path);
          if (childData) collect(childData.entries || []);
        }
      });
    }
    collect(rootData.entries || []);
    Object.keys(opts.denied).forEach(function (path) {
      var count = opts.denied[path];
      if (!(count > 0)) return;
      var target = path;
      var inside = false;
      while (!Object.prototype.hasOwnProperty.call(rendered, target)) {
        if (target === '') return;
        target = ctlParentPath(target);
        inside = true;
      }
      var marker = markers[target];
      if (!marker) { marker = { count: 0, inside: false }; markers[target] = marker; }
      marker.count += count;
      if (inside) marker.inside = true;
    });
    return markers;
  }
  function ctlAppendHint(access, cls, short, full) {
    var node = document.createElement('span');
    node.className = cls;
    node.textContent = short;
    node.title = full || short;
    access.appendChild(node);
    return node;
  }
  function ctlDeniedBadge(entry, marker) {
    var badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'denied-badge';
    var label = entry.root ? 'the project root' : entry.path;
    badge.textContent = marker.count + (marker.inside ? ' denied inside' : ' denied');
    badge.title = marker.inside ? 'Show the denied file attempts inside this folder in Changes below' : 'Show the denied file attempts in Changes below';
    badge.setAttribute('aria-label', 'Show ' + marker.count + ' denied file attempt' + (marker.count === 1 ? '' : 's') + (marker.inside ? ' inside ' : ' for ') + label);
    badge.onclick = function () {
      var target = document.getElementById('files-denied');
      if (!target) return;
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
      target.focus();
    };
    return badge;
  }
  function ctlAppendReset(access, entry, opts, inherited, inFlight) {
    var reset = document.createElement('button'); reset.type = 'button'; reset.className = 'reset secondary'; reset.textContent = 'Reset';
    reset.title = 'Stage the inherited rights (' + ctlLevelLabel(ctlLevelOf(entry.isDir, inherited)) + '), which removes this path\'s own rule.';
    reset.setAttribute('aria-label', 'Reset ' + entry.path + ' to inherited rights');
    reset.disabled = inFlight;
    reset.onclick = function () { opts.onToggle(entry, inherited); };
    access.appendChild(reset);
  }
  function ctlRightsRow(entry, opts, kids, parentRights, parentHasRule, ancestors, deniedMarkers) {
    var wrap = document.createElement('div');
    // Depth sets only the name column's indent (class d1..d9), so access controls line up in one column.
    var depth = entry.root || !entry.path ? 0 : Math.min(entry.path.split('/').length - 1, 9);
    var line = document.createElement('div'); line.className = 'row' + (depth ? ' d' + depth : '') + (entry.locked ? ' locked' : '') + (entry.root ? ' root-row' : '') + (opts.search && opts.search.matches[entry.path] ? ' match' : '');
    // The row can be focused when the summary sends the user to it, without joining the tab order.
    line.setAttribute('tabindex', '-1');
    line.setAttribute('data-path', entry.path);
    // Hovering shows the whole path, since a deep or long name is cut to fit its column; the lock
    // reason is already written on the row itself.
    var name = document.createElement('span'); name.className = 'name'; name.title = entry.root ? 'Project root (new files at top level)' : entry.path + (entry.isDir ? '/' : '');
    // The expander is a real button, so it is focusable and Enter/Space operable like every other control here.
    var caret;
    if (entry.expandable && !entry.root) {
      var isOpen = ctlIsOpen(opts, entry.path);
      caret = document.createElement('button'); caret.type = 'button'; caret.className = 'caret';
      caret.textContent = isOpen ? '▾' : '▸';
      caret.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      caret.setAttribute('aria-label', (isOpen ? 'Collapse ' : 'Expand ') + entry.path);
      caret.onclick = function () { opts.onExpand(entry.path); };
    } else {
      caret = document.createElement('span'); caret.className = 'caret'; caret.setAttribute('aria-hidden', 'true');
    }
    name.appendChild(caret); name.appendChild(document.createTextNode(entry.root ? 'Project root (new files at top level)' : entry.name + (entry.isDir ? '/' : '')));
    var access = document.createElement('div'); access.className = 'access';
    // While an edit is still being sent, what the user picked is what the row shows, so a poll
    // that re-renders from the last fetched list does not flip it back under their hands.
    var shown = ctlEffectiveRights(entry, opts, parentRights);
    var inFlight = !!(opts.inFlight && opts.inFlight[entry.path]);
    var level = ctlLevelOf(entry.isDir, shown, entry.root);
    if (entry.locked) {
      // A locked path cannot be edited here; show the level as plain text with the lock marker
      // and the reason on screen, not hidden in a tooltip.
      var lockedText = document.createElement('span'); lockedText.className = 'level-locked';
      lockedText.textContent = '\u{1F512} ' + ctlLevelLabel(level);
      access.appendChild(lockedText);
      ctlAppendHint(access, 'hint muted', entry.locked, entry.locked);
    } else {
      var allowed = ctlAllowedLevels(entry, parentRights, ancestors);
      // A saved or staged explicit rule that its parent has outgrown is now invalid and must be
      // called out; an inherited row (even one with no editable level, such as a file under a
      // folder that allows delete or a hidden child of a hidden folder) only shows what it
      // inherits with the reason, never a false warning.
      var invalid = (entry.source === 'rule' || ctlHasPending(opts, entry.path)) && allowed.indexOf(level) < 0;
      var inherited = entry.root ? null : ctlInheritedFrom(parentRights);
      var resetAllowed = !!inherited && entry.source === 'rule' && !entry.root && !(!entry.isDir && inherited.delete);
      if (allowed.length >= 2) {
        var select = document.createElement('select');
        select.className = 'level ' + (entry.source === 'rule' && !entry.root ? 'level-rule' : 'level-inherited');
        select.setAttribute('aria-label', 'Agent access for ' + (entry.root ? 'project root' : entry.path));
        select.title = ctlLevelHelp(invalid ? allowed[0] : level, entry.isDir);
        allowed.forEach(function (key) {
          var option = document.createElement('option');
          option.value = key;
          option.textContent = ctlLevelLabel(key);
          option.title = ctlLevelHelp(key, entry.isDir);
          select.appendChild(option);
        });
        // A current level no longer accepted is left unselected (the warning says why) rather
        // than shown as a legal choice; choosing any listed level stages a valid change.
        select.value = invalid ? '' : level;
        select.disabled = inFlight;
        select.onchange = function () { if (select.value) opts.onToggle(entry, ctlRightsForLevel(select.value, entry)); };
        access.appendChild(select);
        if (opts.pending && opts.pending[entry.path]) {
          var changed = document.createElement('span'); changed.className = 'badge changed'; changed.textContent = 'changed';
          access.appendChild(changed);
        }
        if (resetAllowed) ctlAppendReset(access, entry, opts, inherited, inFlight);
      } else {
        var fixed = document.createElement('span'); fixed.className = 'level-fixed' + (invalid ? ' level-warning' : '');
        // With one legal level (or none) there is no choice to offer: the row shows its level as
        // plain text with the short reason, and Reset where an explicit rule can be removed. A
        // root whose saved create the hidden top-level rule forbids shows the legal level.
        var fixedLevel = entry.root && allowed.length === 1 && allowed.indexOf(level) < 0 ? allowed[0] : level;
        fixed.textContent = ctlLevelLabel(fixedLevel);
        access.appendChild(fixed);
        if (opts.pending && opts.pending[entry.path]) {
          var fixedChanged = document.createElement('span'); fixedChanged.className = 'badge changed'; fixedChanged.textContent = 'changed';
          access.appendChild(fixedChanged);
        }
        if (resetAllowed) ctlAppendReset(access, entry, opts, inherited, inFlight);
      }
      if (invalid) {
        var invalidText = ctlInvalidReason(entry, level, allowed, parentRights, ancestors);
        ctlAppendHint(access, 'hint warning', invalidText.short, invalidText.full);
      } else if (allowed.length <= 1) {
        var fixedText = ctlFixedReason(entry, allowed, parentRights, ancestors, level);
        ctlAppendHint(access, 'hint muted', fixedText.short, fixedText.full);
      }
      var hintShort = [];
      var hintFull = [];
      if (entry.root) {
        if (allowed.indexOf('add') >= 0) {
          hintShort.push('applies to the whole project; Add new files creates top-level names');
          hintFull.push('applies to the whole project; Add new files lets the agent create names at the top level');
        }
      } else if (entry.source === 'rule') {
        if (inherited && resetAllowed) {
          var resetLabel = ctlLevelLabel(ctlLevelOf(entry.isDir, inherited));
          hintShort.push('own rule \u00b7 Reset \u2192 ' + resetLabel);
          hintFull.push('own rule; Reset returns to ' + resetLabel + ' (' + ctlInheritedHint(entry) + ')');
        } else {
          hintShort.push('own rule');
          hintFull.push('own rule');
        }
      } else if (parentHasRule) {
        var parentPath = ctlParentPath(entry.path);
        hintShort.push('from ' + parentPath + '/');
        hintFull.push('inherits from ' + parentPath + '/');
      }
      if (entry.createLocked) {
        hintShort.push('use Edit, not Add new files, here');
        hintFull.push(entry.createLocked);
      }
      if (hintShort.length) ctlAppendHint(access, 'hint muted', hintShort.join(' \u00b7 '), hintFull.join('; '));
    }
    if (deniedMarkers && deniedMarkers[entry.path]) access.appendChild(ctlDeniedBadge(entry, deniedMarkers[entry.path]));
    line.appendChild(name); line.appendChild(access);
    wrap.appendChild(line);
    if (kids) wrap.appendChild(kids);
    return wrap;
  }
  // While a search is shown, a folder on the way to a match is open whatever the user's own
  // expansion says, so every match is visible without opening folders by hand.
  function ctlIsOpen(opts, path) {
    return !!opts.expanded[path] || !!(opts.search && opts.search.open[path]);
  }
  // filtered: only matches and the folders leading to them are drawn. Inside a match that the user
  // opens, everything is drawn again, so a found folder can be browsed like any other.
  function ctlAppendEntries(into, entries, opts, parentRights, parentHasRule, ancestors, deniedMarkers, filtered) {
    entries.forEach(function (entry) {
      if (filtered && !opts.search.matches[entry.path] && !opts.search.open[entry.path]) return;
      var effective = ctlEffectiveRights(entry, opts, parentRights);
      var kids = null;
      if (entry.isDir && entry.expandable && ctlIsOpen(opts, entry.path)) {
        var childData = opts.getFolder(entry.path);
        if (childData) {
          kids = document.createElement('div'); kids.className = 'kids';
          var childParentHasRule = entry.source === 'rule' || ctlHasPending(opts, entry.path);
          var childAncestors = {
            hidden: !!(ancestors && ancestors.hidden) || !effective.read,
            writable: !!(ancestors && ancestors.writable) || effective.write || effective.delete,
          };
          var childFiltered = filtered && !opts.search.matches[entry.path];
          ctlAppendEntries(kids, childData.entries || [], opts, effective, childParentHasRule, childAncestors, deniedMarkers, childFiltered);
        }
      }
      into.appendChild(ctlRightsRow(entry, opts, kids, parentRights, parentHasRule, ancestors, deniedMarkers));
    });
  }
  // opts: { expanded, pending, inFlight, denied, search, getFolder(path), onExpand(path), onToggle(entry, desired) }.
  // search, when set: { matches: {path: true}, open: {folder path: true} } from the session's find answer.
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
    var rootEntry = { name: '', path: '', isDir: true, root: true, source: 'default', locked: null, createLocked: null, expandable: false, rights: { read: !!rootData.read, write: false, delete: false, create: !!rootData.create } };
    // Entries directly in the root follow the root's effective rights (including a staged root
    // create, which blocks Hidden directly under it); create itself is never inherited.
    var rootRights = ctlEffectiveRights(rootEntry, opts, null);
    var topEntries = rootData.entries || [];
    var topHidden = null;
    for (var i = 0; i < topEntries.length && topHidden === null; i += 1) {
      var topEntry = topEntries[i];
      if (!topEntry || !topEntry.path) continue;
      if (!ctlEffectiveRights(topEntry, opts, rootRights).read) topHidden = topEntry.path;
    }
    var deniedMarkers = ctlDeniedMarkers(opts, rootData);
    tree.appendChild(ctlRightsRow(rootEntry, opts, null, null, false, { hidden: false, writable: false, topHidden: topHidden }, deniedMarkers));
    ctlAppendEntries(tree, topEntries, opts, rootRights, false, { hidden: !rootRights.read, writable: rootRights.write || rootRights.delete }, deniedMarkers, !!opts.search);
  }
`
