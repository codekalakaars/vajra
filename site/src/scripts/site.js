/* Vajra site: progressive enhancement only, bundled by Astro into an external
   script on the docs, download and 404 pages. The pages are fully readable
   without JavaScript. There is no theme toggle: the site is dark only. */
(function () {
  'use strict';

  /* Download placeholders and the config-filled links (npm, release files,
     changelog) come from site-config.js, generated from
     src/config/site-config.mjs. A pill carries data-placeholder="key1,key2":
     it stays visible while any listed value is empty, and is hidden
     automatically once every listed value is filled in, so a release only
     edits that one config module, never HTML. A pill with no
     data-placeholder is left alone. */
  var config = window.VAJRA_SITE_CONFIG || {};
  document.querySelectorAll('[data-config]').forEach(function (el) {
    var v = config[el.getAttribute('data-config')];
    if (typeof v === 'string' && v.trim() !== '') el.textContent = v;
  });
  document.querySelectorAll('[data-config-href]').forEach(function (el) {
    var v = config[el.getAttribute('data-config-href')];
    if (typeof v === 'string' && v.trim() !== '') el.setAttribute('href', v);
  });
  document.querySelectorAll('[data-placeholder]').forEach(function (el) {
    var keys = el.getAttribute('data-placeholder').split(',').map(function (k) { return k.trim(); }).filter(Boolean);
    var filled = keys.length > 0 && keys.every(function (k) {
      return typeof config[k] === 'string' && config[k].trim() !== '';
    });
    if (filled) el.hidden = true;
  });

  /* Copy buttons are created here, so code stays readable and copyable only as an enhancement. */
  document.querySelectorAll('.codeblock').forEach(function (wrap) {
    var code = wrap.querySelector('pre code');
    if (!code || wrap.querySelector('.copy-btn')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = 'Copy';
    btn.setAttribute('aria-label', 'Copy code to clipboard');
    btn.addEventListener('click', function () {
      var text = code.textContent;
      function done() {
        btn.textContent = 'Copied';
        window.setTimeout(function () { btn.textContent = 'Copy'; }, 2000);
      }
      function fallback() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'absolute';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        if (ok) done(); else btn.textContent = 'Select code to copy';
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, fallback);
      } else {
        fallback();
      }
    });
    wrap.appendChild(btn);
  });

  /* On narrow screens the documentation menu starts collapsed but remains usable without JavaScript. */
  var menu = document.querySelector('.docs-menu');
  if (menu && window.matchMedia('(max-width: 59.99rem)').matches) menu.removeAttribute('open');

  // Each docs page is a new document: keep the sidebar where the reader left
  // it, so choosing a link far down the list does not jump back to the top.
  var sidebar = document.querySelector('.docs-sidebar');
  if (sidebar) {
    try {
      sidebar.scrollTop = Number(sessionStorage.getItem('docs-sidebar-scroll')) || 0;
      window.addEventListener('pagehide', function () {
        sessionStorage.setItem('docs-sidebar-scroll', String(sidebar.scrollTop));
      });
    } catch (error) {
      // Storage can be blocked; the sidebar then starts at the top.
    }
  }

  /* Documentation search over titles, headings and page keywords from
     search-index.js (generated at build time by src/pages/assets/search-index.js.ts). No network requests.
     An exact phrase scores highest; a page whose keywords contain the phrase
     or all its words is a weaker hit, so queries like "exit code" or
     "VAJRA_BWRAP" (a flag or variable named in a table, not a heading) still
     find the page that covers them. */
  var form = document.getElementById('docs-search');
  var input = document.getElementById('docs-search-input');
  var results = document.getElementById('docs-search-results');
  var index = window.VAJRA_SEARCH_INDEX;
  if (form && input && results && index) {
    form.hidden = false;
    function score(text, q, terms) {
      var t = text.toLowerCase();
      if (t.indexOf(q) !== -1) return 3;
      var all = terms.every(function (word) { return t.indexOf(word) !== -1; });
      return all ? 1 : 0;
    }
    function render(q) {
      results.textContent = '';
      q = q.trim().toLowerCase();
      if (q.length < 2) return;
      var terms = q.split(/\s+/);
      var found = [];
      var seen = {};
      index.forEach(function (entry, entryIndex) {
        var perPage = 0;
        function push(s, href, label) {
          var key = href + '|' + label;
          if (s > 0 && perPage < 3 && !seen[key]) { seen[key] = true; found.push({ s: s, order: entryIndex, href: href, label: label }); perPage++; }
        }
        push(score(entry.title, q, terms) * 3, entry.url, entry.title);
        (entry.headings || []).forEach(function (heading) {
          push(score(heading.text, q, terms) * 2, entry.url + '#' + heading.id, entry.title + ' — ' + heading.text);
        });
        if (entry.keywords) push(score(entry.keywords, q, terms), entry.url, entry.title);
      });
      found.sort(function (a, b) { return (b.s - a.s) || (a.order - b.order); });
      found = found.slice(0, 12);
      if (found.length === 0) {
        var li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'No matching titles or headings.';
        results.appendChild(li);
        return;
      }
      found.forEach(function (hit) {
        var li = document.createElement('li');
        var a = document.createElement('a');
        a.href = hit.href;
        a.textContent = hit.label;
        li.appendChild(a);
        results.appendChild(li);
      });
    }
    input.addEventListener('input', function () { render(input.value); });
    form.addEventListener('submit', function (ev) { ev.preventDefault(); render(input.value); });
  }
})();
