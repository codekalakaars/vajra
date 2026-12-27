// Everything it shows comes from inside a confined shell, so every recorded string is put on the page with textContent, never as HTML, under a nonce-only inline-script CSP.
// A selected running session's rules are changed here too, through its verified control socket: the
// rights tree, network lists and restart explanation are rendered by the shared control renderers in
// control-render.ts, so the dashboard shows a rule exactly as the session itself validates it.
import { CONTROL_RENDER_JS } from '../panel/control-render.js'
import { NETWORK_PRESETS } from '../guard/network-policy.js'
import { systemCss, systemHtml, systemScript } from './system.js'
import { helpersCss, helpersHtml, helpersScript } from './helpers-page.js'
import { SIDEBAR_CSS, SIDEBAR_HTML, SIDEBAR_JS } from './sidebar.js'

export function renderUiPage(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vajra sessions</title>
<style>
  :root { color-scheme: light dark; --line: #d8dce2; --line-strong: #b8bec8; --muted: #5f6368; --text: #1f2328; --bg: #ffffff; --card: #ffffff; --accent: #2b6cb0; --accent-text: #fff; --bad: #b02a2a; --ok: #276749; --warn: #8a5a00; --panel: #f4f5f7; --sel: #2b6cb014; --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-5: 24px; --radius: 8px; }
  @media (prefers-color-scheme: dark) {
    :root { --line: #2e3238; --line-strong: #444a52; --muted: #a0a4ab; --text: #e6e8eb; --bg: #101214; --card: #17191c; --panel: #1b1d20; --accent: #63b3ed; --accent-text: #0b1520; --bad: #fc8181; --ok: #68d391; --warn: #ecc94b; --sel: #63b3ed1f; }
  }
  /* Every control keeps a visible focus ring, by keyboard and pointer alike. */
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; background: var(--bg); color: var(--text); }
  header { padding: 10px 20px; border-bottom: 1px solid var(--line); display: flex; gap: 14px; align-items: baseline; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0; }
  #status { color: var(--muted); font-size: 13px; }
  #dashboard-stop-box { margin-left: auto; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  #dashboard-stop-box .confirm { background: var(--bad); border-color: var(--bad); color: var(--accent-text); }
  /* After the Stop dashboard button: one centred card, so the message does not sit in the page corner. */
  body.stopped { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
  #dashboard-stopped { max-width: 420px; padding: 24px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
  #dashboard-stopped h1 { margin: 0 0 12px; }
  #dashboard-stopped p { margin: 0 0 10px; color: var(--muted); }
  #dashboard-stopped .copy-row { display: flex; gap: 8px; align-items: center; }
  #dashboard-stopped code { font: 13px ui-monospace, monospace; padding: 4px 8px; border: 1px solid var(--line); border-radius: 4px; user-select: all; }
${systemCss}
${helpersCss}
  #layout { display: flex; align-items: stretch; min-height: calc(100vh - 46px); }
  /* The controls name themselves; the labels stay for screen readers. */
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  /* 16px in the list controls (and search-style inputs) stops phone browsers zooming on focus. */
  #search, select, input[type="search"] { font: inherit; font-size: 16px; box-sizing: border-box; padding: 6px 9px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  /* The browser draws the open list itself: with a transparent background it can paint white under light text. */
  select, option { background: Canvas; color: CanvasText; }
  .muted { color: var(--muted); font-size: 12px; }
  .remove-confirm { flex: 1 1 100%; box-sizing: border-box; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-size: 12px; padding: 2px 8px 6px 24px; }
  .remove-all-confirm { padding-left: 8px; }
  .remove-confirm button { font-size: 12px; padding: 2px 10px; }
  .remove-confirm .confirm { background: var(--bad); border-color: var(--bad); color: var(--accent-text); }
  .badge { font-size: 11px; padding: 0 7px; border-radius: 99px; border: 1px solid var(--line); color: var(--muted); }
  .badge.running { color: var(--ok); border-color: var(--ok); }
  .badge.stale, .badge.changed { color: var(--warn); border-color: var(--warn); }
  #detail-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  /* Centred, so folding the session list widens the margins evenly instead of leaving one empty side. */
  #detail { overflow-y: auto; padding: 16px 24px 40px; flex: 1 1 auto; width: 100%; max-width: 1040px; margin: 0 auto; box-sizing: border-box; }
  #detail-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  #detail-title { font-size: 18px; font-weight: 600; margin: 0; overflow-wrap: anywhere; }
  .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
  .attention { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .attention button { font-size: 12px; padding: 2px 10px; border-radius: 99px; background: transparent; color: var(--warn); border-color: var(--warn); }
  #tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--line); margin: 16px 0 12px; flex-wrap: wrap; }
  .tab { padding: 6px 12px; border: none; border-bottom: 2px solid transparent; border-radius: 0; background: transparent; color: var(--muted); cursor: pointer; }
  .tab.active { color: inherit; border-bottom-color: var(--accent); }
  button, .button { font: inherit; font-size: 13px; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-text); cursor: pointer; text-decoration: none; }
  button:disabled { opacity: .5; cursor: default; }
  button.secondary { background: transparent; color: var(--accent); border-color: var(--line-strong); }
  button.danger { background: transparent; color: var(--bad); border-color: var(--bad); }
  button.ghost { background: transparent; color: var(--muted); border-color: transparent; }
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
  /* The selected session's rule controls, rendered by the shared control renderers (panel/control-render.ts). */
  .ctl-banner { margin: 10px 0 0; padding: 8px 12px; border: 1px solid var(--bad); border-radius: 8px; }
  .ctl-banner.problem { border-color: var(--bad); }
  .delegation { border-color: var(--warn); }
  .helper-runs { margin: 12px 0; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; }
  .helper-runs h3 { margin: 0 0 4px; font-size: 14px; }
  .helper-run { padding: 8px 0; border-top: 1px solid var(--line); }
  .helper-run > strong { margin-right: 8px; }
  .helper-run .helper-state, .helper-task { margin-top: 2px; overflow-wrap: anywhere; }
  .helper-run .actions { justify-content: flex-start; margin-top: 6px; }
  .helper-run .actions button { font-size: 12px; padding: 2px 10px; }
  .helper-steps { margin-top: 8px; padding: 8px 10px; max-height: 220px; overflow: auto; border-radius: 8px; background: var(--panel); font: 12px/1.6 ui-monospace, monospace; overflow-wrap: anywhere; }
  .delegation h3 { margin: 0 0 6px; }
  .delegation ul { margin: 4px 0; padding-left: 20px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .delegation pre { margin: 4px 0 10px; padding: 8px; max-height: 260px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; border: 1px solid var(--line); border-radius: 8px; }
  .delegation .actions { justify-content: flex-start; }
  /* The review of staged (unsaved) file and Git changes, in the Files tab where they were made. */
  .draft-review { margin: 14px 0 0; padding: 10px 12px; border: 1px solid var(--accent); border-radius: 8px; }
  .draft-review.conflict { border-color: var(--bad); }
  .draft-review .confirm { background: var(--bad); border-color: var(--bad); color: var(--accent-text); }
  .draft-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }
  .conflict-line { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 6px 0; color: var(--warn); font-size: 12px; overflow-wrap: anywhere; }
  .conflict-line .reset { color: var(--accent); border-color: var(--line); }
  .save-error { color: var(--bad); font-size: 12px; overflow-wrap: anywhere; }
  /* The Settings tab: one block per setting, with where its value comes from. */
  .scope { display: flex; gap: 6px; flex-wrap: wrap; margin: 4px 0 10px; }
  .scope button[aria-pressed="true"] { background: var(--accent); color: var(--accent-text); }
  .setting { padding: 10px 0; border-bottom: 1px solid var(--line); }
  .setting .head-line { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .setting .label { font-weight: 600; }
  .setting .chain, .setting .effect { color: var(--muted); font-size: 12px; margin-top: 4px; }
  .setting .effect.pending { color: var(--warn); }
  .setting .confirm-box { margin-top: 8px; padding: 8px 10px; border: 1px solid var(--warn); border-radius: 8px; }
  .setting .controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 6px; }
  .subhead { font-size: 13px; margin: 14px 0 6px; }
  .kv { display: flex; gap: 8px; align-items: baseline; padding: 2px 0; }
  .kv .k { color: var(--muted); flex: none; min-width: 140px; }
  .kv .v { overflow-wrap: anywhere; }
  .add-host-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 14px; }
  .add-host-row input { font: inherit; flex: 1; min-width: 200px; box-sizing: border-box; padding: 6px 9px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  .denial { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 3px 0; }
  .denial.failed { color: var(--muted); }
  .denial .name { font-family: ui-monospace, monospace; }
  .head, .row { display: grid; grid-template-columns: minmax(160px, 0.9fr) minmax(360px, 1.6fr); align-items: start; gap: 8px; padding: 4px 0; }
  .head { color: var(--muted); font-size: 12px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
  .name { font-family: ui-monospace, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: left; }
  .caret { display: inline-block; width: 18px; padding: 0; border: none; background: transparent; color: var(--muted); cursor: pointer; font: inherit; text-align: center; }
  /* Nesting indents only the name column, so every row's access control starts at the same place
     however deep the path is; a long name is cut with an ellipsis and its row's title shows it whole.
     The faint lines drawn in the indent stand in for the old nested borders. */
  .kids { margin: 0; padding: 0; border: none; }
  .row .name { background-image: repeating-linear-gradient(to right, var(--line) 0 1px, transparent 1px 18px); background-repeat: no-repeat; background-position: 8px 0; background-size: 0 100%; }
  .row.d1 .name { padding-left: 18px; background-size: 18px 100%; }
  .row.d2 .name { padding-left: 36px; background-size: 36px 100%; }
  .row.d3 .name { padding-left: 54px; background-size: 54px 100%; }
  .row.d4 .name { padding-left: 72px; background-size: 72px 100%; }
  .row.d5 .name { padding-left: 90px; background-size: 90px 100%; }
  .row.d6 .name { padding-left: 108px; background-size: 108px 100%; }
  .row.d7 .name { padding-left: 126px; background-size: 126px 100%; }
  .row.d8 .name { padding-left: 144px; background-size: 144px 100%; }
  .row.d9 .name { padding-left: 162px; background-size: 162px 100%; }
  /* Wraps as a whole: a hint that cannot fit beside the select moves below it instead of shrinking to a sliver that splits words. */
  .access { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0; text-align: left; }
  .access select { max-width: 100%; font-size: 13px; padding: 3px 6px; flex: none; }
  .access button, .access .badge, .access .level-fixed, .access .level-locked { flex: none; }
  .access .hint { flex: 1 1 180px; min-width: 0; font-size: 11px; overflow-wrap: break-word; }
  .access .hint.warning { color: var(--warn); }
  /* One width for every access choice (a file offers fewer levels than a folder), so the column reads as one straight line. */
  select.level { width: 152px; flex: 0 0 152px; }
  .level-fixed { font-size: 13px; }
  .level-fixed.level-warning { color: var(--warn); font-weight: 600; }
  .level-rule { border-color: var(--accent); font-weight: 600; }
  .level-inherited { color: var(--muted); }
  .level-locked { color: var(--muted); font-weight: 600; }
  .reset { font-size: 11px; padding: 1px 8px; }
  .denied-badge { font: 11px inherit; font-family: inherit; padding: 0 7px; border-radius: 99px; border: 1px solid var(--bad); background: transparent; color: var(--bad); cursor: pointer; }
  .row.locked .name { color: var(--muted); }
  /* Finding a path in a large project: the box sits right above the tree it narrows. */
  .tree-search { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 4px 0 6px; }
  .tree-search input { flex: 1 1 260px; max-width: 420px; }
  .tree-search .muted { font-size: 12px; }
  .row.match .name { color: var(--accent); font-weight: 600; }
  /* The plain-language answer above the tree: every explicit rule grouped by its access level. */
  .permissions-summary { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin: 6px 0 10px; }
  .permissions-summary h4 { margin: 0 0 4px; font-size: 13px; }
  .summary-group { display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; margin: 3px 0; }
  .summary-level { font-weight: 600; }
  .summary-paths { display: flex; flex-wrap: wrap; gap: 4px 8px; }
  .path-link { font: 12px ui-monospace, monospace; padding: 0; border: none; background: transparent; color: var(--accent); text-decoration: underline; cursor: pointer; text-align: left; overflow-wrap: anywhere; }
  /* Unsaved changes stay in sight while scrolling the tree. */
  .perm-unsaved { position: sticky; top: 0; z-index: 2; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 6px 10px; margin: 0 0 8px; border: 1px solid var(--warn); border-radius: 8px; background: Canvas; }
  .perm-unsaved button { font-size: 12px; padding: 2px 8px; }
  /* rules-tabs */
  .link-button { font: inherit; padding: 0; border: none; background: transparent; color: var(--accent); cursor: pointer; text-decoration: underline; }
  .status-line { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; margin: 4px 0 10px; }
  .host-group { margin: 8px 0 10px; }
  .host-group-title { font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; margin: 0 0 3px; }
  .host-row { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; padding: 2px 0; }
  .host-added { color: var(--muted); }
  .network-diff { margin: 10px 0; padding: 8px 10px; border: 1px solid var(--warn); border-radius: 8px; }
  .network-diff-title { font-weight: 600; color: var(--warn); margin-bottom: 2px; }
  .blocked-host { padding: 5px 0; border-bottom: 1px solid var(--line); }
  .blocked-host:last-child { border-bottom: none; }
  .blocked-more { margin: 4px 0 0; }
  .code-chip { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 2px 0; }
  .code-chip code { font: 12px ui-monospace, monospace; padding: 2px 6px; border: 1px solid var(--line); border-radius: 4px; user-select: all; overflow-wrap: anywhere; }
  .code-chip .copy-chip { font-size: 11px; padding: 1px 8px; }
  .all-traffic { margin-top: 14px; }
  .all-traffic > summary { margin: 6px 0 8px; }
  .system-files { margin: 4px 0; }
  .system-files > summary { margin: 2px 0; }
  .changed-group-title { font-weight: 600; margin: 8px 0 2px; }
  .denial-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 4px 0; }
  .denial-fix { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 0 0 6px 12px; }
  .chip[aria-pressed="true"], .scope button[aria-pressed="true"] { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
  .chip[aria-pressed="false"] { background: transparent; color: var(--accent); border-color: var(--line); }
  .scope { display: inline-flex; gap: 0; flex-wrap: wrap; margin: 2px 0 8px; }
  .scope button { border-radius: 0; margin-left: -1px; font-size: 12px; padding: 3px 10px; }
  .scope button:first-child { border-radius: 6px 0 0 6px; margin-left: 0; }
  .scope button:last-child { border-radius: 0 6px 6px 0; }
  .setting { padding: 9px 0; border-bottom: 1px solid var(--line); }
  .setting .head-line { display: flex; gap: 10px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  .setting .controls { margin-top: 0; }
  .setting-desc { margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
  .setting-source { font-size: 11px; margin-top: 2px; }
  .setting-more { margin: 4px 0 0; font-size: 12px; }
  @media (max-width: 640px) {
    .head, .row { grid-template-columns: 1fr; }
    .access { flex-wrap: wrap; }
    .access .hint { flex-basis: 100%; }
    .kv .k { min-width: 104px; }
  }
  .empty { padding: 24px 8px; color: var(--muted); }
  .empty button { margin-top: 8px; }
  /* overview-activity */
  .overview-card { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 10px 0; }
  .overview-card h3 { margin: 0 0 6px; font-size: 13px; }
  .overview-card p { margin: 4px 0; }
  .overview-row { display: flex; gap: 8px; align-items: baseline; width: 100%; box-sizing: border-box; text-align: left; font: inherit; color: inherit; background: transparent; border: none; border-radius: 6px; padding: 4px 2px; cursor: pointer; }
  .overview-row:hover { background: var(--panel); }
  .overview-row .overview-label { color: var(--muted); flex: none; min-width: 64px; }
  .overview-row .overview-value { overflow-wrap: anywhere; }
  .overview-blocked-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 4px 0; }
  .overview-card .overview-actions { margin-top: 8px; }
  .overview-blocked-row button, .overview-card .overview-actions button { font-size: 12px; padding: 2px 10px; }
  .overview-card .overview-happened { margin: 4px 0; }
  .toggle-chip { background: transparent; color: var(--muted); border: 1px solid var(--line); border-radius: 99px; padding: 3px 10px; font-size: 12px; }
  .toggle-chip[aria-pressed="true"] { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
  .activity-switch { gap: 6px; }
  .timeline-day { font-size: 12px; font-weight: 600; color: var(--muted); margin: 12px 0 2px; }
  .timeline-minute { font-size: 11px; color: var(--muted); margin: 4px 0 0; }
  .timeline-row { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; padding: 2px 0; }
  .timeline-time { color: var(--muted); font-size: 12px; flex: none; min-width: 42px; }
  .program-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; margin: 6px 0 2px; }
  .technical-notes { margin-top: 16px; }
  .technical-notes h4 { font-size: 12px; color: var(--muted); margin: 10px 0 4px; }
  @media (max-width: 700px) {
    #layout { flex-direction: column; }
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
    .add-host-row input { min-width: 150px; }
  }
  /* shell */
  #header-right { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  #status.status-pill { font-size: 12px; padding: 2px 9px; border-radius: 99px; border: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
  #status.status-pill.running { color: var(--ok); border-color: var(--ok); }
  #status.status-pill.error { color: var(--bad); border-color: var(--bad); }
  #status[hidden] { display: none; }
  #dashboard-stop-box { margin-left: 0; }
  #dashboard-stop-box #dashboard-stop { font-size: 12px; padding: 3px 9px; }
  #layout { min-height: calc(100vh - 45px); background: var(--bg); }
  .badge { font-size: 11px; padding: 0 7px; border-radius: 99px; border: 1px solid var(--line); color: var(--muted); }
  #detail { padding: var(--space-4) var(--space-5) 40px; }
  .session-card { padding: var(--space-4); border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
  #detail-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  #detail-title { font-size: 18px; font-weight: 600; margin: 0; overflow-wrap: anywhere; }
  .session-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; font-size: 13px; color: var(--muted); }
  .session-meta .project-name { color: var(--text); font: 600 13px ui-monospace, monospace; overflow-wrap: anywhere; }
  .session-meta .chip, .chip { display: inline-block; font-size: 12px; padding: 1px 8px; border-radius: 99px; border: 1px solid var(--line-strong); color: var(--muted); }
  .actions { display: flex; justify-content: flex-end; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: var(--space-3); }
  #restart-box, #stop-box { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: 0; }
  .actions .rowline { margin: 0; }
  .menu-wrap { position: relative; display: inline-flex; }
  .menu-wrap .menu-toggle { font-size: 13px; }
  .menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; min-width: 176px; padding: 4px; border: 1px solid var(--line-strong); border-radius: var(--radius); background: var(--card); box-shadow: 0 6px 20px rgb(0 0 0 / 12%); display: flex; flex-direction: column; gap: 2px; }
  .menu .export { margin: 0; padding: 0; border: 0; display: flex; flex-direction: column; gap: 2px; }
  .menu .menu-item { width: 100%; box-sizing: border-box; text-align: left; font-size: 13px; padding: 6px 10px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--text); }
  .menu .menu-item:hover { background: var(--panel); }
  .menu .menu-item.danger-text { color: var(--bad); }
  .header-confirm { margin-top: 12px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 13px; }
  .header-confirm .confirm { background: var(--bad); border-color: var(--bad); color: var(--accent-text); }
  .attention { display: flex; flex-direction: column; gap: 6px; margin-top: var(--space-3); }
  .attention .alert-row { width: 100%; box-sizing: border-box; text-align: left; font-size: 13px; padding: 8px 12px; border-radius: var(--radius); border: 1px solid var(--line); background: transparent; color: var(--text); }
  .attention .alert-row.blocked { border-color: var(--bad); color: var(--bad); font-weight: 600; }
  .attention .alert-row.warn { border-color: var(--warn); color: var(--warn); }
  .empty-guide { max-width: 580px; margin: var(--space-5) auto; padding: var(--space-5); border: 1px solid var(--line); border-radius: 10px; background: var(--card); color: var(--text); }
  .empty-guide h2 { font-size: 16px; margin: 0 0 8px; }
  .empty-guide p { margin: 0 0 8px; color: var(--muted); }
  .empty-guide .guide-tabs { margin: 16px 0 0; display: grid; grid-template-columns: max-content 1fr; gap: 6px 12px; font-size: 13px; }
  .empty-guide dt { font-weight: 600; }
  .empty-guide dd { margin: 0; color: var(--muted); }
  /* Beside each other, the session list and the session scroll on their own and the page never does. On a narrow screen they are stacked, and the page scrolls. */
  @media (min-width: 761px) {
    body:not(.stopped) { height: 100vh; height: 100dvh; display: flex; flex-direction: column; overflow: hidden; }
    body > header, #banner { flex: none; }
    #layout { flex: 1; min-height: 0; }
    #list-pane, #detail-pane { min-height: 0; }
    /* Holds the labels only screen readers see, which would otherwise stretch the page itself. */
    #session-list, #detail { position: relative; }
    /* As wide as the pane, so the wheel works and the scroll bar sits at the window's edge; the padding keeps the text column centred. */
    #detail { min-height: 0; max-width: none; padding-inline: max(var(--space-5), calc(50% - 496px)); }
  }
  @media (max-width: 760px) {
    header { padding: 8px 12px; }
    #layout { flex-direction: column; min-height: 0; }
    #detail { padding: var(--space-3) var(--space-3) 32px; }
    .session-card { padding: var(--space-3); }
    .actions { justify-content: flex-start; }
    .menu { left: 0; right: auto; }
    .empty-guide { margin: var(--space-3) 0; padding: var(--space-4); }
  }
${SIDEBAR_CSS}
</style></head>
<body>
<header><h1>Vajra</h1><span id="status" class="status-pill" hidden></span><div id="header-right">${helpersHtml}${systemHtml}<span id="dashboard-stop-box"></span></div></header>
<div id="banner" hidden><span id="banner-text"></span></div>
<div id="layout">
  ${SIDEBAR_HTML}
  <section id="detail-pane">
    <div id="detail"><div class="empty">Select a session.</div></div>
  </section>
</div>
<script nonce="${nonce}">
(function () {
  var hash = location.hash.slice(1);
  var hashToken = hash.indexOf('=') >= 0 ? new URLSearchParams(hash).get('token') : hash;
  // The fragment token is exchanged once (POST /api/login) for a signed cookie the browser sends itself plus a second secret derived by the server. Only that second secret is kept, for this tab's life in sessionStorage (an origin's storage is port-scoped, and the key names the port too), so reloading the tab still works and a new link in another tab replaces nothing in this one: every login to the same server run hands out the same pair. Storage can be unavailable or throw, and then the secret lives only in this variable until reload.
  var SECRET_KEY = location.port ? 'vajra-ui-secret-' + location.port : 'vajra-ui-secret';
  var secret = null;
  var loginToken = hashToken || null;
  var loginInFlight = false;
  var authFailed = false;
  function storedSecret() { try { return window.sessionStorage ? window.sessionStorage.getItem(SECRET_KEY) : null; } catch (e) { return null; } }
  function saveSecret(value) { secret = value; try { if (window.sessionStorage) window.sessionStorage.setItem(SECRET_KEY, value); } catch (e) {} }
  function dropSecret() { secret = null; try { if (window.sessionStorage) window.sessionStorage.removeItem(SECRET_KEY); } catch (e) {} }
  function rejectAuth() {
    if (authFailed) return;
    authFailed = true;
    loginToken = null;
    dropSecret();
    show('This page needs its sign-in link. In a terminal run vajra ui, then open the link it prints (it ends in #…). A new tab, another device or a restarted dashboard needs a fresh link.', true, 'auth');
    setStatus('No valid link', 'error');
  }
  function attemptLogin() {
    if (loginInFlight || !loginToken) return Promise.resolve(null);
    loginInFlight = true;
    var presented = loginToken;
    return fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Authorization: 'Bearer ' + presented, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) { var err = new Error(data.error || res.statusText); err.status = res.status; throw err; } return data; });
    }).then(function (data) {
      loginInFlight = false;
      // The access token is forgotten here: nothing below this point may send it, and it is never put in storage.
      loginToken = null;
      if (!data || typeof data.secret !== 'string' || !data.secret) { rejectAuth(); return null; }
      saveSecret(data.secret);
      hideConnectionBanner();
      return data;
    }, function (error) {
      loginInFlight = false;
      if (error && error.status && error.status < 500) { loginToken = null; rejectAuth(); return null; }
      // A network failure (or a server error) is not a refused login: keep the token for the next poll tick's retry and say the connection is being retried, as the poller does.
      show(connectionText(error), true, 'connection');
      setStatus('Connection lost \\u2014 retrying\\u2026', 'error');
      return null;
    });
  }
  if (!hashToken) secret = storedSecret();
  history.replaceState(null, '', location.pathname);
  // The preset host lists come from the same table the guard enforces, so a grouped host list names only hosts the policy can actually allow.
  var CTL_PRESET_HOSTS = ${JSON.stringify(NETWORK_PRESETS).replace(/</g, '\\u003c')};
${CONTROL_RENDER_JS}
  var detailEl = document.getElementById('detail');
  // What the selected session's own control socket says, kept beside the id it was fetched for: status
  // (pending change, git mode, overload, problem), network, and the folders of the rights tree the poll
  // fetched. A poll for one session never fills these for another (see pollDetail), and switching the
  // selection resets them, so half-typed text or an expanded folder cannot follow the user to a
  // different session and be sent there by accident.
  var controlStatus = null;
  var controlNetwork = null;
  var controlAvailable = false;
  var controlUnavailable = null;
  var controlSessionId = null;
  var controlLists = Object.create(null);
  var controlExpanded = { '': true };
  var controlPendingRights = Object.create(null);
  var controlPendingGit = null;
  var confirmDiscardDraft = false;
  var savingDraft = false;
  var draftSaveError = null;
  var controlAddHostDraft = '';
  var controlRemoveHost = null;
  var controlListsError = null;
  // The Files tab's search: the text typed, and the session's last answer for it (kept with the text it
  // answered, so a reply that arrives after the user typed more is never shown as the new result).
  var treeSearch = '';
  var controlFind = null;
  var controlFindError = null;
  var treeSearchTimer = null;
  var controlRules = null;
  var controlRulesError = null;
  // Set when a summary path is clicked, so the next render scrolls to and focuses that row.
  var controlRevealPath = null;
  var controlEffectiveOpen = {};
  // The Settings tab: the session's last answer, which layer the controls edit, and a choice waiting for its confirmation.
  var controlSettings = null;
  var settingsScope = 'session';
  var settingsConfirming = null;
  var statusEl = document.getElementById('status');
  var banner = document.getElementById('banner');
  var bannerText = document.getElementById('banner-text');
  var sessions = [];
  var selectedId = null;
  // Which kind of session the list shows ('sessions' or 'commands'); kept here, not in the rebuilt list, so the poll keeps the chosen view.
  var listView = 'sessions';
  var activeTab = 'overview';
  // Which session and tab the detail pane last showed.
  var detailPlace = '';
  // Activity merges the old Timeline and Commands tabs: one switch picks which list it shows.
  var activityView = 'timeline';
  var confirmStopFor = null;
  // Removal confirmations and the header More menu live here, not in the rebuilt detail DOM, so the 2-second poll keeps them open.
  var confirmRemoveFor = null;
  var actionMenuOpen = false;
  var confirmRemoveAllIds = null;
  var removing = false;
  // Timeline filter state lives here, not in the rebuilt DOM, so the 2-second
  // poll (and toggling a chip) keeps what the user picked while the page is open.
  // Notes and the shell's own startup line are hidden at first so they do not bury the work.
  var timelineKinds = { cmd: true, net: true, file: true, note: false };
  var timelineStartupLines = false;
  var timelineFilter = '';
  var timelineFilterActive = false;
  // Null prototype: a program really can be named __proto__ or constructor.
  var expandedPrograms = Object.create(null);
  var lastDetail = null;
  // Whether Overview's extra fields are unfolded.
  var moreOpen = false;
  // Inside-session tab filters, likewise kept across the 2-second poll.
  var commandsFilter = '';
  var hostsFilter = '';
  var hostsDeniedOnly = false;
  var trafficOpen = false;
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
  // The dashboard stop leaves the page static: a flag guards late poll answers and the timer is cleared, so no request keeps retrying a stopped server.
  var dashboardStopped = false;
  var pollTimer = null;

  // The header's Stop dashboard button: in-page confirmation, then the same close and record clean-up
  // as vajra ui --stop, which also leaves running sessions untouched and watchDashboard from
  // restarting it. Every word is written with textContent.
  function setupDashboardStop() {
    var box = document.getElementById('dashboard-stop-box');
    if (!box) return;
    function showButton() {
      box.replaceChildren();
      var button = el('button', 'secondary', 'Stop dashboard');
      button.id = 'dashboard-stop';
      button.type = 'button';
      button.title = 'Stop the dashboard server. Running sessions keep running.';
      button.onclick = function () {
        box.replaceChildren();
        box.appendChild(el('span', '', 'Stop the dashboard? Running sessions keep running; start it again with vajra ui.'));
        var yes = el('button', 'confirm', 'Yes, stop dashboard');
        yes.id = 'dashboard-stop-confirm';
        yes.type = 'button';
        yes.onclick = function () {
          yes.disabled = true;
          api('/api/dashboard/stop', {}).then(function () {
            dashboardStopped = true;
            if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
            document.body.replaceChildren();
            document.body.className = 'stopped';
            var wrap = el('main');
            wrap.id = 'dashboard-stopped';
            wrap.appendChild(el('h1', '', 'Vajra dashboard stopped'));
            wrap.appendChild(el('p', '', 'Running sessions keep running. Start it again with:'));
            // The restart command is the one thing left to do here, so it can be copied in one click;
            // the page needs no server for that, the clipboard is the browser's own.
            var copyRow = el('div', 'copy-row');
            var command = el('code', '', 'vajra ui');
            command.id = 'dashboard-restart-command';
            var copy = el('button', 'secondary', 'Copy');
            copy.type = 'button';
            copy.id = 'dashboard-restart-copy';
            copy.setAttribute('aria-label', 'Copy the command vajra ui');
            copy.onclick = function () {
              function selectIt() {
                var range = document.createRange();
                range.selectNodeContents(command);
                var selection = window.getSelection();
                if (selection) { selection.removeAllRanges(); selection.addRange(range); }
                copy.textContent = 'Selected';
              }
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText('vajra ui').then(function () { copy.textContent = 'Copied'; }, selectIt);
              } else { selectIt(); }
            };
            copyRow.appendChild(command);
            copyRow.appendChild(copy);
            wrap.appendChild(copyRow);
            document.body.appendChild(wrap);
          }, function (error) {
            if (error && error.status === 401) return;
            show(error.message, true);
            showButton();
          });
        };
        var no = el('button', 'secondary', 'Cancel');
        no.type = 'button';
        no.onclick = function () { showButton(); };
        box.appendChild(yes);
        box.appendChild(no);
      };
      box.appendChild(button);
    }
    showButton();
  }

  function api(path, body) {
    if (authFailed) return Promise.reject(new Error('missing or wrong token'));
    var headers = { 'Content-Type': 'application/json' };
    if (secret) headers['X-Vajra-Dashboard-Secret'] = secret;
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) { var err = new Error(data.error || res.statusText); err.status = res.status; if (res.status === 401) rejectAuth(); throw err; } return data; });
    });
  }
  // The policy loader prefixes its own errors with the policy file name; the page already
  // names .vajra.json where it matters, so the prefix is only dropped for display here.
  function displayText(text) {
    return String(text === undefined || text === null ? '' : text).replace(/^\\.vajra\\.json: /, '');
  }
  function show(text, isError, kind) {
    if (authFailed && kind !== 'auth') return;
    banner.hidden = false; banner.className = isError ? 'error' : ''; bannerText.textContent = displayText(text);
    bannerKind = kind || 'message';
    if (kind !== 'receipt') receipt = null;
  }
  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.hidden = !text;
    statusEl.className = 'status-pill' + (kind ? ' ' + kind : '');
  }
  function hideConnectionBanner() {
    if (bannerKind === 'connection') { banner.hidden = true; bannerKind = null; }
  }
  // A receipt is a message that reports work already started or done ("Restarting the shell...", "Stopped."). It must end
  // when that work is visibly over, so the banner never describes a restart that finished long ago. Problems with the rules
  // and a lost connection are not receipts: they describe the present and stay. The polls decide when a receipt is spent;
  // a minimum time on screen keeps a quick action readable, and a restart too fast for the poll to see a gap in the control
  // socket is taken as finished after three polls with nothing pending.
  var receipt = null;
  var RECEIPT_MIN_MS = 2500;
  function showReceipt(text, kind, id) {
    show(text, false, 'receipt');
    receipt = { kind: kind, id: id, shownAt: Date.now(), gap: false, polls: 0 };
  }
  function settleReceipt(counted) {
    if (receipt === null) return;
    if (bannerKind !== 'receipt') { receipt = null; return; }
    var r = receipt;
    // The message belongs to one session; looking at another one ends it.
    if (selectedId !== r.id) { banner.hidden = true; bannerKind = null; receipt = null; return; }
    var entry = sessions.filter(function (session) { return session.id === r.id; })[0];
    var running = !!entry && entry.state === 'running';
    var reachable = controlAvailable && controlStatus !== null && controlSessionId === r.id;
    if (counted) r.polls += 1;
    var done;
    if (r.kind === 'stopped') {
      done = !running;
    } else {
      if (!running || !reachable) r.gap = true;
      var pending = (!!entry && entry.rulesChanged === true) || (reachable && ((!!controlStatus.change && controlStatus.change.kind !== 'none') || !!draftOf(controlStatus)));
      done = running && reachable && !pending && (r.kind === 'applied' || r.gap || r.polls >= 3);
    }
    if (done && Date.now() - r.shownAt >= RECEIPT_MIN_MS) { banner.hidden = true; bannerKind = null; receipt = null; }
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
  // quiet: the box only records the text and onValue decides when to redraw (the tree search waits
  // for a pause in typing), so the box under the user's fingers is not replaced on every key.
  function filterBox(placeholder, label, value, kind, onValue, quiet) {
    var box = document.createElement('input');
    box.type = 'search';
    box.value = value;
    box.placeholder = placeholder;
    box.setAttribute('aria-label', label);
    // Marks the box so a poll's rebuild can hand focus back to it while the user is still typing.
    box.dataset.focusKind = kind;
    box.oninput = function () {
      onValue(box.value);
      detailFocusKind = kind;
      if (quiet) return;
      if (lastDetail) renderDetail(lastDetail); else pollDetail();
    };
    restoreFilterFocus(box, kind);
    return box;
  }
  function toggleChip(label, on, onToggle) {
    var chip = el('button', 'chip' + (on ? '' : ' secondary'), label);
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
${systemScript}
${helpersScript}

  // Everything control-shaped for the selected session starts again when the selection changes: the
  // expanded folders, the half-typed host and any edit still in flight belong to the session they were
  // made for, and must not be shown (or sent) under another one.
  function resetControlState(id) {
    controlSessionId = id;
    controlStatus = null;
    controlNetwork = null;
    controlAvailable = false;
    controlUnavailable = null;
    controlLists = Object.create(null);
    controlExpanded = { '': true };
    controlPendingRights = Object.create(null);
    controlPendingGit = null;
    confirmDiscardDraft = false;
    savingDraft = false;
    draftSaveError = null;
    controlAddHostDraft = '';
    controlRemoveHost = null;
    controlListsError = null;
    treeSearch = '';
    controlFind = null;
    controlFindError = null;
    controlRules = null;
    controlRulesError = null;
    controlRevealPath = null;
    controlEffectiveOpen = {};
    controlSettings = null;
    settingsScope = 'session';
    settingsConfirming = null;
    actionMenuOpen = false;
  }
  // Editing is offered only for a running session the dashboard has actually reached through its
  // control socket; every other selected session is read-only, with the reason named in one line.
  function controlEditable(detail) {
    return !!detail && detail.session.state === 'running' && !detail.session.headless && controlAvailable && controlStatus !== null && controlSessionId === detail.session.id;
  }
  function controlReadOnlyReason(detail) {
    var session = detail.session;
    if (session.headless) return 'This session is headless, so its rules cannot be changed here.';
    if (session.state === 'ended') return 'This session has ended, so its rules cannot be changed here.';
    if (session.state === 'stale') return 'This session is stale: its recorded process is gone, so its rules cannot be changed here.';
    if (controlUnavailable) return 'The dashboard cannot reach this session to change its rules: ' + controlUnavailable;
    return 'These rules can only be changed for a running session the dashboard can reach.';
  }

  // The session's staged (unsaved) file and Git changes, from its status answer: held by the
  // session, entering its pending policy only when the reviewed batch is saved. Null when there
  // is no batch (or the answer predates staging, from an older session).
  function draftOf(status) {
    if (!status || !status.draft) return null;
    var draft = status.draft;
    if ((!draft.rights || !draft.rights.length) && !draft.git) return null;
    return draft;
  }
  function draftRightsByPath(draft) {
    var out = Object.create(null);
    if (draft) (draft.rights || []).forEach(function (entry) { out[entry.path] = entry.after; });
    return out;
  }
  function draftCopyRights(rights) {
    return { read: !!(rights && rights.read), write: !!(rights && rights.write), delete: !!(rights && rights.delete), create: !!(rights && rights.create) };
  }
  function draftSameRights(a, b) {
    return !!a && !!b && a.read === b.read && a.write === b.write && a.delete === b.delete && a.create === b.create;
  }
  function draftParentOf(path) {
    var cut = path.lastIndexOf('/');
    return cut < 0 ? '' : path.slice(0, cut);
  }
  function draftAncestors(path) {
    var parts = path.split('/');
    var out = [];
    for (var length = parts.length - 1; length >= 1; length -= 1) out.push(parts.slice(0, length).join('/'));
    return out;
  }
  // The explicit rules after every staged/draft choice is overlaid on the session's saved rules,
  // plus the root default. The review uses this to spot combinations the policy loader or view
  // planner would refuse before Save reaches the session.
  function draftMergedRules() {
    if (!controlRules) return null;
    var rootSource = controlRules.default || {};
    var root = { read: !!rootSource.read, write: false, delete: false, create: !!rootSource.create };
    var rules = Object.create(null);
    function put(path, isDir, rights) {
      rules[path] = { path: path, isDir: isDir, rights: draftCopyRights(rights) };
    }
    (controlRules.rules || []).forEach(function (rule) {
      if (!rule || typeof rule.path !== 'string' || rule.path === '') return;
      var path = rule.path;
      if (path.charAt(path.length - 1) === '/') path = path.slice(0, -1);
      if (path === '') return;
      put(path, !!rule.isDir, rule.rights);
    });
    var draft = draftOf(controlStatus);
    if (draft) {
      (draft.rights || []).forEach(function (entry) {
        if (!entry || typeof entry.path !== 'string') return;
        if (entry.path === '') {
          root = { read: !!(entry.after && entry.after.read), write: false, delete: false, create: !!(entry.after && entry.after.create) };
          return;
        }
        var existingDraft = rules[entry.path];
        put(entry.path, existingDraft ? existingDraft.isDir : !!entry.isDir, entry.after);
      });
    }
    Object.keys(controlPendingRights).forEach(function (path) {
      if (path === '') {
        root = { read: !!(controlPendingRights[path] && controlPendingRights[path].read), write: false, delete: false, create: !!(controlPendingRights[path] && controlPendingRights[path].create) };
        return;
      }
      var existingPending = rules[path];
      var listed = existingPending ? null : treeEntryByPath(path);
      put(path, existingPending ? existingPending.isDir : !!(listed && listed.isDir), controlPendingRights[path]);
    });
    return { root: root, rules: rules };
  }
  function draftNearestParent(path, merged) {
    var ancestors = draftAncestors(path);
    for (var i = 0; i < ancestors.length; i += 1) {
      var candidate = merged.rules[ancestors[i]];
      if (candidate && candidate.isDir) return candidate;
    }
    return null;
  }
  function draftConflicts() {
    var merged = draftMergedRules();
    if (!merged) return [];
    var out = [];
    Object.keys(merged.rules).sort().forEach(function (path) {
      var entry = merged.rules[path];
      var rights = entry.rights;
      var parent = draftNearestParent(path, merged);
      var parentPath = parent ? parent.path : '';
      var parentRights = parent ? parent.rights : merged.root;
      var parentLabel = parentPath === '' ? 'the project root' : parentPath + '/';
      var label = path + (entry.isDir ? '/' : '');
      var reasons = [];
      function add(reason) { if (reasons.indexOf(reason) < 0) reasons.push(reason); }
      if (parentRights.write && !rights.write) add('cannot lose write inside ' + parentLabel + ', which allows editing');
      if (parentRights.delete && !rights.delete) add('cannot lose delete inside ' + parentLabel + ', which allows deleting');
      if (!entry.isDir && rights.delete && !parentRights.delete) add('cannot have delete on its own');
      if (rights.create && !rights.read) add('has create without read');
      if (!rights.read && parentRights.create && draftParentOf(path) === parentPath) {
        add('cannot be hidden inside ' + parentLabel + ', which allows adding new files (create)');
      }
      if (!rights.read && parentRights.write) add('cannot be hidden inside ' + parentLabel + ', which allows editing');
      if (!rights.read && parentRights.delete) add('cannot be hidden inside ' + parentLabel + ', which allows deleting');
      var writableAbove = null;
      var hiddenAbove = null;
      draftAncestors(path).forEach(function (above) {
        var aboveRule = merged.rules[above];
        if (!aboveRule || !aboveRule.isDir) return;
        if (hiddenAbove === null && !aboveRule.rights.read) hiddenAbove = above;
        if (writableAbove === null && (aboveRule.rights.write || aboveRule.rights.delete)) writableAbove = above;
      });
      if (!rights.read) {
        if (writableAbove !== null && writableAbove !== parentPath) {
          var wr = merged.rules[writableAbove].rights;
          var allowText = wr.write && wr.delete ? 'editing and deleting' : wr.write ? 'editing' : 'deleting';
          add('cannot be hidden inside ' + writableAbove + '/, which allows ' + allowText);
        }
        if (hiddenAbove !== null) add('is inside ' + hiddenAbove + '/, which is hidden, so its own rule has no effect');
      } else if (hiddenAbove !== null) {
        if (rights.write || rights.delete) add('cannot be writable inside ' + hiddenAbove + '/, which is hidden');
        if (rights.create) add('cannot create inside ' + hiddenAbove + '/, which is hidden');
      }
      if (!reasons.length) return;
      var inherited = { read: !!parentRights.read, write: !!parentRights.write, delete: !!parentRights.delete, create: false };
      var skipDelete = !entry.isDir && inherited.delete;
      var canReset = !skipDelete && !draftSameRights(inherited, rights);
      out.push({
        path: path,
        isDir: entry.isDir,
        label: label,
        reason: label + ' ' + reasons.join('; ') + '.',
        inherited: inherited,
        canReset: canReset,
        skipDelete: skipDelete,
      });
    });
    return out;
  }

  function gitWord(mode) { return mode === 'commit' ? 'Allow commits' : 'Read only'; }

  // The agents a record can name. Only these make a session an agent session: a recorded name that is none of them still shows, under Commands, as the text it is.
  var KNOWN_AGENT_NAMES = ['claude', 'opencode', 'codex'];

  function isAgentSession(session) {
    // The record's agent is the marker: it also covers a headless vajra run -- claude, which never opened an interactive shell.
    return !!session.agent && KNOWN_AGENT_NAMES.indexOf(session.agent) >= 0;
  }

  function commandText(session) {
    if (!session.command) return '';
    var joined = Array.isArray(session.command) ? session.command.join(' ') : String(session.command);
    return joined.trim();
  }

  // Only a one-off run has an explicit command; a plain shell ran none, so it stays with the sessions, not the commands.
  function isCommandSession(session) {
    return !isAgentSession(session) && !!commandText(session);
  }

  function viewSessions() {
    return sessions.filter(function (session) { return listView === 'sessions' ? !isCommandSession(session) : isCommandSession(session); });
  }

  // Keep the selection inside the shown view: a session the view switch (or a poll that removes it) leaves behind is replaced by a running one there, or by none when the view is empty.
  function ensureSelectionInView() {
    var inView = viewSessions();
    var stillThere = inView.some(function (session) { return session.id === selectedId; });
    if (stillThere) return;
    var first = inView.filter(function (session) { return session.state === 'running'; })[0] || inView[0];
    selectedId = first ? first.id : null;
    confirmStopFor = null;
  }

  function runningCount(list) {
    return list.filter(function (session) { return session.state === 'running'; }).length;
  }

  function sessionTitle(session) {
    return session.name || (session.project ? session.project.split('/').pop() : session.id);
  }

  function baseName(path) { return path ? path.split('/').pop() : ''; }
  function pad2(value) { return (value < 10 ? '0' : '') + value; }
  var MONTH_WORDS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function sameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }
  // A row's start time is short, local and human: today 20:41, yesterday, or Dec 13.
  function humanStartTime(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    var now = new Date(Date.now());
    var time = pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    if (sameLocalDay(date, now)) return 'today ' + time;
    var yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (sameLocalDay(date, yesterday)) return 'yesterday';
    var label = MONTH_WORDS[date.getMonth()] + ' ' + date.getDate();
    if (date.getFullYear() !== now.getFullYear()) label += ', ' + date.getFullYear();
    return label;
  }
  function clockTime(iso) {
    if (!iso) return null;
    var date = new Date(iso);
    if (isNaN(date.getTime())) return null;
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  }
  function durationText(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return null;
    var seconds = Math.round(ms / 1000);
    if (seconds < 60) return seconds + ' sec';
    var minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + ' min';
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    if (hours < 24) return hours + ' h' + (rest ? ' ' + rest + ' min' : '');
    return Math.floor(hours / 24) + ' d';
  }
  function updateRunningPill() {
    var running = runningCount(sessions);
    if (running > 0) setStatus(running + ' running', 'running');
    else setStatus('', '');
  }

  // After a successful removal the next poll must not be skipped by the connection backoff: the removal itself just proved the server answers.
  function pollAfterRemoval() {
    connFailures = 0;
    skipTicks = 0;
    serverUp = true;
    pollSessions();
  }

  function removeOne(session, button) {
    if (removing) return;
    removing = true;
    if (button) button.disabled = true;
    api('/api/sessions/' + encodeURIComponent(session.id) + '/remove', {}).then(function (data) {
      removing = false;
      confirmRemoveFor = null;
      confirmRemoveAllIds = null;
      show(data.message || ('Removed session ' + session.id + '.'), false);
      pollAfterRemoval();
    }, function (error) {
      removing = false;
      confirmRemoveFor = null;
      show(error.message, true);
      pollSessions();
    });
  }

  // The sidebar module (ui/sidebar.ts) owns renderList and switchView; it is injected here in the same IIFE.
${SIDEBAR_JS}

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
    var exportHeaders = {};
    if (secret) exportHeaders['X-Vajra-Dashboard-Secret'] = secret;
    fetch('/api/sessions/' + encodeURIComponent(session.id) + '/export?format=' + format, {
      credentials: 'same-origin',
      headers: exportHeaders,
    }).then(function (res) {
      if (res.status === 401) rejectAuth();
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
      var button = el('button', 'ghost menu-item', pair[1]);
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.setAttribute('aria-label', 'Download the ' + pair[1].toLowerCase() + ' export of session ' + session.id);
      button.onclick = function () {
        actionMenuOpen = false;
        downloadExport(session, pair[0], button);
        if (lastDetail) renderDetail(lastDetail); else pollDetail();
      };
      wrap.appendChild(button);
    });
    into.appendChild(wrap);
  }

  // Restart a running session from here: the same verified signal as vajra restart. It resumes the agent
  // under this session's pending rules. A headless session has no restart loop, so it gets no button. Alongside it, the
  // session's own pending change (from its control socket) gets its Apply: a live network change applies
  // with no restart, any other pending change applies and restarts through the socket, saying why first.
  // While file or Git changes are staged (unsaved), neither button is offered: the one way to restart
  // for them is the review panel in the Files tab, whose Save changes and restart shell also applies
  // anything already saved, and a plain restart here would leave the staged batch behind unsaved with
  // nothing saying so. The notice below just points there.
  // Every button is bound to the session it was rendered for; a late answer for a session no longer
  // selected is ignored rather than shown under the new one.
  function renderRestartBox(into, session) {
    if (!session || session.state !== 'running' || session.headless) return;
    var forId = session.id;
    var status = controlSessionId === forId ? controlStatus : null;
    var draft = draftOf(status);
    var wrap = el('div'); wrap.id = 'restart-box';
    if (draft || Object.keys(controlPendingRights).length > 0 || controlPendingGit !== null) {
      if (activeTab !== 'files') {
        wrap.appendChild(el('span', 'muted', 'Unsaved file or Git changes are waiting to be reviewed in the Files tab. '));
        var review = el('button', 'secondary', 'Review unsaved changes');
        review.type = 'button';
        review.onclick = function () { openTab('files'); };
        wrap.appendChild(review);
      }
      into.appendChild(wrap);
    } else {
      var button = el('button', 'secondary', session.rulesChanged ? 'Restart to apply the new rules' : 'Restart session');
      button.type = 'button';
      button.onclick = function () {
        button.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/restart', {}).then(function (data) {
          if (forId !== selectedId) return;
          showReceipt(data.message || 'Restart requested.', 'restart', forId);
          pollSessions();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      button.title = 'Resumes the agent under this session\u2019s pending rules.';
      wrap.appendChild(button);
      if (session.rulesChanged) wrap.appendChild(el('span', 'muted', 'This session\u2019s pending rules differ from the ones it is running with.'));
      into.appendChild(wrap);
    }
    var change = status && status.change;
    // What the session itself says the change needs, and what the restart would end (text only: process names come from the shell).
    if (!draft && Object.keys(controlPendingRights).length === 0 && controlPendingGit === null && change && change.kind === 'restart') {
      var detail = ctlChangeDetail(change, status.preview);
      if (detail) line(into, detail, 'muted');
      var applyRestart = el('button', '', 'Apply and restart shell');
      applyRestart.type = 'button';
      applyRestart.onclick = function () {
        applyRestart.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/apply', {}).then(function () {
          if (forId !== selectedId) return;
          showReceipt('Restarting the shell...', 'restart', forId);
          pollDetail();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      into.appendChild(applyRestart);
    }
    if (!draft && Object.keys(controlPendingRights).length === 0 && controlPendingGit === null && change && change.kind === 'live') {
      var applyNow = el('button', '', 'Apply the network change now');
      applyNow.type = 'button';
      applyNow.onclick = function () {
        applyNow.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/apply', {}).then(function () {
          if (forId !== selectedId) return;
          showReceipt('Applied now, with no restart.', 'applied', forId);
          pollDetail();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      into.appendChild(applyNow);
    }
  }

  // The running session's own warnings, above the tabs so they stay in sight on every tab: overload
  // (with the time left to act when critical) and a policy file that cannot be used.
  function renderControlBanners(into, detail) {
    if (!controlStatus || controlSessionId !== detail.session.id) return;
    var overloadText = ctlOverloadText(controlStatus.overload);
    if (overloadText) into.appendChild(el('div', 'ctl-banner', overloadText));
    if (controlStatus.problem) into.appendChild(el('div', 'ctl-banner problem', 'The rules cannot be used: ' + controlStatus.problem));
  }

  // A request from the agent that goes beyond what the developer allowed at the start. Every word in it was
  // chosen by the agent, so it is text only, and what is asked beyond the ceiling comes before the task.
  var delegationSeen = { digest: null, at: 0 };
  var DELEGATION_READ_MS = 1000;
  function renderDelegation(into, detail) {
    if (!controlStatus || controlSessionId !== detail.session.id || !controlStatus.delegation) return;
    var asked = controlStatus.delegation;
    var forId = detail.session.id;
    if (delegationSeen.digest !== asked.digest) delegationSeen = { digest: asked.digest, at: Date.now() };
    var box = el('div', 'ctl-banner delegation');
    box.id = 'delegation';
    box.appendChild(el('h3', '', 'The agent asks for a helper with more than you allowed'));
    var names = { agent: 'Helper', model: 'Model', read: 'Read', write: 'Change', host: 'Reach host', minutes: 'Run for (minutes)', runs: 'Helper number', 'day-runs': 'Helper number today', 'day-minutes': 'Minutes today' };
    var list = el('ul');
    asked.beyond.forEach(function (entry) { list.appendChild(el('li', '', names[entry.what] + ': ' + (entry.what === 'read' || entry.what === 'write' ? JSON.stringify(entry.value) : entry.value))); });
    box.appendChild(el('div', '', 'Not in your ceiling:'));
    box.appendChild(list);
    box.appendChild(el('div', '', 'The whole request:'));
    var all = el('ul');
    all.appendChild(el('li', '', 'Helper: ' + asked.agent + ', model ' + asked.model));
    // One path a line and quoted: a name may hold commas and spaces.
    asked.read.forEach(function (path) { all.appendChild(el('li', '', 'Can read: ' + JSON.stringify(path))); });
    asked.write.forEach(function (path) { all.appendChild(el('li', '', 'Can change, in its own copy: ' + JSON.stringify(path))); });
    if (!asked.write.length) all.appendChild(el('li', '', 'Can change: nothing'));
    all.appendChild(el('li', '', 'Can reach: its model' + (asked.hosts.length ? ', ' + asked.hosts.join(', ') : ' only')));
    all.appendChild(el('li', '', 'For up to ' + asked.minutes + ' minutes, from commit ' + asked.commit.slice(0, 12)));
    box.appendChild(all);
    box.appendChild(el('div', '', 'The task, written by the agent:'));
    box.appendChild(el('pre', '', asked.task));
    var actions = el('div', 'actions');
    function answer(label, allow) {
      var button = el('button', '', label);
      button.type = 'button';
      button.onclick = function () {
        // A request that appears just as the person clicks something else must not be answered by that click.
        if (Date.now() - delegationSeen.at < DELEGATION_READ_MS) { show('This request has only just arrived. Read it, then choose again.', false); return; }
        button.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/delegation', { id: asked.id, digest: asked.digest, allow: allow }).then(function () {
          if (forId !== selectedId) return;
          show(allow ? 'Allowed once. Your ceiling has not changed.' : 'Denied. The agent is told so.', false);
          pollDetail();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      actions.appendChild(button);
    }
    answer('Deny', false);
    answer('Allow once', true);
    box.appendChild(actions);
    into.appendChild(box);
  }

  // What helpers are doing, as they do it. Their words are the agent's own, so they are text only.
  var helperLogsOpen = Object.create(null);
  var helperLogTops = Object.create(null);
  function renderHelperRuns(into, detail) {
    if (!controlStatus || controlSessionId !== detail.session.id || !controlStatus.helpers || !controlStatus.helpers.length) return;
    var forId = detail.session.id;
    var box = el('div', 'helper-runs');
    box.id = 'helper-runs';
    var tops = [];
    var working = controlStatus.helpers.filter(function (one) { return one.endedAt === null; }).length;
    box.appendChild(el('h3', '', working ? working + (working === 1 ? ' helper' : ' helpers') + ' working' : 'Helpers'));
    controlStatus.helpers.forEach(function (one) {
      var running = one.endedAt === null;
      var row = el('div', 'helper-run');
      var name = helperName(one.agent);
      var last = one.log.length ? one.log[one.log.length - 1].text : 'Starting';
      var minutes = Math.max(0, Math.floor(((running ? Date.now() : one.endedAt) - one.startedAt) / 60000));
      row.appendChild(el('strong', '', name));
      row.appendChild(el('span', 'muted', one.model + ' \u00b7 ' + (minutes < 1 ? 'under a minute' : minutes + ' min') + (running && one.minutes ? ' of ' + one.minutes : '')));
      var state = running ? ['ok', one.stopping ? 'Stopping' : last] : one.outcome && one.outcome.ok ? ['', 'Done: ' + one.outcome.message] : ['warn', 'Ended: ' + (one.outcome ? one.outcome.message : 'no result')];
      row.appendChild(el('div', 'helper-state ' + state[0], state[1]));
      if (one.task) row.appendChild(el('div', 'muted helper-task', 'Task: ' + one.task));
      var actions = el('div', 'actions');
      var open = helperLogsOpen[one.id] === true;
      var more = el('button', 'secondary', open ? 'Hide steps' : 'Show steps');
      more.type = 'button';
      more.id = 'helper-steps-' + one.id;
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
      more.onclick = function () { helperLogsOpen[one.id] = !open; pollDetail(); };
      actions.appendChild(more);
      if (running) {
        var stop = el('button', 'secondary', 'Stop');
        stop.type = 'button';
        stop.id = 'helper-stop-' + one.id;
        stop.setAttribute('aria-label', 'Stop this ' + name + ' helper');
        stop.disabled = one.stopping;
        stop.onclick = function () {
          stop.disabled = true;
          api('/api/sessions/' + encodeURIComponent(forId) + '/control/helper-stop', { id: one.id }).then(function () { if (forId === selectedId) pollDetail(); }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
        };
        actions.appendChild(stop);
      }
      row.appendChild(actions);
      if (open) {
        var steps = el('div', 'helper-steps');
        steps.setAttribute('tabindex', '0');
        steps.setAttribute('role', 'log');
        steps.setAttribute('aria-label', 'What this helper did');
        // The newest first, so it is in sight without scrolling.
        one.log.slice().reverse().forEach(function (entry) { steps.appendChild(el('div', '', clockTime(new Date(entry.at).toISOString()) + '  ' + entry.text)); });
        if (!one.log.length) steps.appendChild(el('div', '', 'Nothing yet'));
        steps.onscroll = function () { helperLogTops[one.id] = steps.scrollTop; };
        tops.push(function () { steps.scrollTop = helperLogTops[one.id] || 0; });
        row.appendChild(steps);
      }
      box.appendChild(row);
    });
    into.appendChild(box);
    tops.forEach(function (put) { put(); });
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
        var forId = session.id;
        api('/api/sessions/' + encodeURIComponent(forId) + '/stop', {}).then(function (data) {
          if (forId !== selectedId) return;
          confirmStopFor = null;
          showReceipt(data.message || 'Stopped.', 'stopped', forId);
          pollSessions();
        }, function (error) {
          if (forId !== selectedId) return;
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

  function renderSessionMenu(into, session) {
    var wrap = el('div', 'menu-wrap');
    var toggle = el('button', 'secondary menu-toggle', 'More');
    toggle.id = 'session-more';
    toggle.type = 'button';
    toggle.title = 'More actions for this session';
    toggle.setAttribute('aria-haspopup', 'menu');
    toggle.setAttribute('aria-expanded', actionMenuOpen ? 'true' : 'false');
    toggle.setAttribute('aria-controls', 'session-menu');
    toggle.onclick = function () {
      actionMenuOpen = !actionMenuOpen;
      if (lastDetail) renderDetail(lastDetail); else pollDetail();
    };
    wrap.appendChild(toggle);
    if (actionMenuOpen) {
      var menu = el('div', 'menu');
      menu.id = 'session-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', 'Session actions');
      renderExportBox(menu, session);
      if (session.state !== 'running') {
        var remove = el('button', 'ghost menu-item danger-text', 'Remove');
        remove.type = 'button';
        remove.setAttribute('role', 'menuitem');
        remove.setAttribute('aria-label', 'Remove session ' + sessionTitle(session) + ' (' + session.id + ')');
        remove.title = 'Delete this record. It cannot be undone.';
        remove.onclick = function () {
          actionMenuOpen = false;
          confirmRemoveFor = session.id;
          confirmStopFor = null;
          if (lastDetail) renderDetail(lastDetail); else pollDetail();
        };
        menu.appendChild(remove);
      }
      wrap.appendChild(menu);
    }
    into.appendChild(wrap);
  }

  function renderRemoveConfirm(into, session) {
    var box = el('div', 'remove-confirm header-confirm');
    box.appendChild(el('span', '', 'Remove ' + sessionTitle(session) + '? Its record will be deleted and cannot be undone.'));
    var yes = el('button', 'confirm', 'Yes, remove it');
    yes.type = 'button';
    yes.setAttribute('aria-label', 'Confirm removing session ' + sessionTitle(session) + ' (' + session.id + ')');
    yes.onclick = function () { removeOne(session, yes); };
    var no = el('button', 'secondary', 'Cancel');
    no.type = 'button';
    no.setAttribute('aria-label', 'Cancel removing session ' + sessionTitle(session) + ' (' + session.id + ')');
    no.onclick = function () { confirmRemoveFor = null; if (lastDetail) renderDetail(lastDetail); else pollDetail(); };
    box.appendChild(yes);
    box.appendChild(no);
    into.appendChild(box);
  }

  // Plain time text for the overview and command groups: "today 20:41 (12 min ago)" instead of raw ISO strings.
  function timeMs(value) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value !== 'string' || !value) return null;
    var parsed = Date.parse(value);
    return isFinite(parsed) ? parsed : null;
  }
  function clockText(ms) {
    var date = new Date(ms);
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  }
  var PLAIN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function dayLabel(ms) {
    var date = new Date(ms);
    var now = new Date(Date.now());
    var thenDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    var nowDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var days = Math.round((nowDay - thenDay) / 86400000);
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    var label = PLAIN_MONTHS[date.getMonth()] + ' ' + date.getDate();
    if (date.getFullYear() !== now.getFullYear()) label += ' ' + date.getFullYear();
    return label;
  }
  function friendlyAgo(ago) {
    if (!ago) return '';
    var text = String(ago).trim();
    if (text === 'so far') return text;
    var match = text.match(/^(\\d+)\\s*([smhd])(?:\\s+ago)?$/i);
    if (!match) return text;
    var count = Number(match[1]);
    var unit = match[2].toLowerCase();
    var word = unit === 's' ? 'sec' : unit === 'm' ? 'min' : unit === 'h' ? 'hr' : 'day';
    return count + ' ' + word + (unit === 'd' && count !== 1 ? 's' : '') + ' ago';
  }
  function plainWhen(value, ago) {
    var ms = timeMs(value);
    if (ms === null) return friendlyAgo(ago) || (value ? String(value) : '');
    var text = dayLabel(ms) + ' ' + clockText(ms);
    var rel = friendlyAgo(ago);
    if (rel && rel !== 'so far') text += ' (' + rel + ')';
    return text;
  }
  // Vajra launches bash, zsh and fish without startup files; those exec rows are the shell's
  // own setup, not something the agent chose, so the timeline keeps them behind a toggle.
  function isShellStartupRow(row) {
    if (!row || row.kind !== 'cmd') return false;
    var text = String(row.text || '').trim();
    if (!/^(?:\\S*\\/)?(?:bash|sh|zsh|fish|dash)(?:\\s|$)/.test(text)) return false;
    return /(?:^|\\s)(?:--noprofile|--norc|--no-config|-f)(?:\\s|$)/.test(text);
  }
  // The same explicit rules and staged changes the Files tab summary draws from, reduced
  // to one plain sentence for the Overview card.
  function overviewFilesSummary() {
    if (!controlRules) return null;
    var rules = Object.create(null);
    (controlRules.rules || []).forEach(function (rule) {
      if (!rule || typeof rule.path !== 'string' || rule.path === '') return;
      rules[rule.path] = { path: rule.path, isDir: !!rule.isDir, rights: rule.rights || null };
    });
    var root = { read: !!(controlRules.default && controlRules.default.read), write: false, delete: false, create: !!(controlRules.default && controlRules.default.create) };
    var draft = draftOf(controlStatus);
    if (draft) {
      (draft.rights || []).forEach(function (entry) {
        if (!entry || typeof entry.path !== 'string') return;
        if (entry.path === '') { root = entry.after || root; return; }
        rules[entry.path] = { path: entry.path, isDir: !!entry.isDir, rights: entry.after || null };
      });
    }
    Object.keys(controlPendingRights).forEach(function (path) {
      var rights = controlPendingRights[path];
      if (path === '') { root = rights; return; }
      var existing = rules[path];
      var listed = existing ? null : treeEntryByPath(path);
      rules[path] = { path: path, isDir: existing ? existing.isDir : !!(listed && listed.isDir), rights: rights };
    });
    var groups = { full: [], edit: [], add: [], read: [], hidden: [] };
    if (root.create) groups.add.push('project root');
    Object.keys(rules).forEach(function (path) {
      var rule = rules[path];
      var level = ctlLevelOf(rule.isDir, rule.rights, false);
      groups[level].push(path + (rule.isDir ? '/' : ''));
    });
    var parts = [];
    CTL_LEVEL_ORDER.forEach(function (level) {
      if (!groups[level].length) return;
      groups[level].sort(function (a, b) { return a.localeCompare(b); });
      parts.push(ctlLevelLabel(level) + ': ' + groups[level].join(', '));
    });
    parts.push('everything else ' + ctlLevelLabel(ctlLevelOf(true, controlDefaultRights(), false)).toLowerCase());
    return parts.join(' · ');
  }
  // What was allowed or hidden when the session was started (--allow-edit and the like), as [level, paths].
  // The rules beside it do not hold these, so without this line an editable folder would read as read only.
  function typedRights() {
    var typed = controlStatus && controlStatus.typed;
    if (!typed) return [];
    var write = typed.allowWrite || [];
    var remove = typed.allowDelete || [];
    var both = write.filter(function (path) { return remove.indexOf(path) >= 0; });
    return [
      ['Edit and delete', both],
      ['Edit', write.filter(function (path) { return both.indexOf(path) < 0; })],
      ['Delete', remove.filter(function (path) { return both.indexOf(path) < 0; })],
      ['Hidden', typed.denyRead || []]
    ].filter(function (group) { return group[1].length > 0; });
  }
  function typedText() {
    return typedRights().map(function (group) { return group[0] + ': ' + group[1].join(', '); }).join(' \u00b7 ');
  }
  function blockedFileAttemptsCount(detail) {
    var session = detail.session;
    if (session.deniedFileAttempts !== null && session.deniedFileAttempts !== undefined) return session.deniedFileAttempts;
    if (!detail.fileOperations) return 0;
    return detail.fileOperations.reduce(function (sum, attempt) {
      return sum + (attempt.denied || []).reduce(function (inner, entry) { return inner + (entry.count || 1); }, 0);
    }, 0);
  }

  function renderOverview(into, detail) {
    var session = detail.session;
    if (session.overload) line(into, 'Overload ' + session.overload.level + ': ' + session.overload.why, 'muted');
    if (session.state === 'stale') line(into, 'This session is stale: its recorded process is gone. What follows is the record as it was left.', 'muted');
    if (session.state === 'running') line(into, 'Still running: this record is partial and grows as the agent works.', 'muted');
    if (session.startedAt) line(into, 'Started ' + plainWhen(session.startedAt, session.age) + '.', 'muted');

    var can = el('section', 'overview-card');
    can.id = 'overview-can';
    can.appendChild(el('h3', '', 'What the agent can do'));
    function linkRow(label, text, tab) {
      var button = el('button', 'overview-row');
      button.type = 'button';
      button.appendChild(el('span', 'overview-label', label));
      button.appendChild(el('span', 'overview-value', text));
      button.setAttribute('aria-label', label + ': ' + text);
      button.title = 'Open ' + tab.charAt(0).toUpperCase() + tab.slice(1);
      button.onclick = function () { openTab(tab); };
      can.appendChild(button);
    }
    var filesText = overviewFilesSummary();
    linkRow('Files', filesText === null ? 'See Files' : filesText, 'files');
    if (typedText()) linkRow('This session', typedText(), 'files');
    var networkText;
    if (session.network === 'open') networkText = 'Open';
    else if (session.network === 'restricted') networkText = 'Restricted' + (session.allowlistSize === null || session.allowlistSize === undefined ? '' : ': ' + session.allowlistSize + ' allowed host' + (session.allowlistSize === 1 ? '' : 's'));
    else if (session.network === 'learning') networkText = 'Learning (allows hosts as the agent tries them)';
    else networkText = 'See Network';
    linkRow('Network', networkText, 'network');
    var gitMode = null;
    if (controlSessionId === session.id && controlStatus) {
      var stagedGit = controlPendingGit || (controlStatus.draft && controlStatus.draft.git ? controlStatus.draft.git.to : null);
      gitMode = stagedGit || controlStatus.git || 'read-only';
    }
    linkRow('Git', gitMode === null ? 'See Files' : gitMode === 'commit' ? 'can commit' : 'read only', 'files');
    into.appendChild(can);

    var blocked = el('section', 'overview-card');
    blocked.id = 'overview-blocked';
    blocked.appendChild(el('h3', '', 'Blocked'));
    var fileBlocked = blockedFileAttemptsCount(detail);
    var refusedHosts = detail.hosts.filter(function (host) { return host.denied > 0; }).length;
    if (!fileBlocked && !refusedHosts) line(blocked, 'Nothing blocked.');
    else {
      if (fileBlocked) {
        var fileRow = el('div', 'overview-blocked-row');
        fileRow.appendChild(el('span', '', fileBlocked + ' blocked file attempt' + (fileBlocked === 1 ? '' : 's')));
        var seeFiles = el('button', 'secondary', 'See Files');
        seeFiles.type = 'button';
        seeFiles.onclick = function () { openTab('files'); };
        fileRow.appendChild(seeFiles);
        blocked.appendChild(fileRow);
      }
      if (refusedHosts) {
        var hostRow = el('div', 'overview-blocked-row');
        hostRow.appendChild(el('span', '', refusedHosts + ' refused host' + (refusedHosts === 1 ? '' : 's')));
        var seeNetwork = el('button', 'secondary', 'See Network');
        seeNetwork.type = 'button';
        seeNetwork.onclick = function () { openTab('network'); };
        hostRow.appendChild(seeNetwork);
        blocked.appendChild(hostRow);
      }
    }
    into.appendChild(blocked);

    var happened = el('section', 'overview-card');
    happened.id = 'overview-happened';
    happened.appendChild(el('h3', '', 'What happened'));
    var created = detail.changes.created.length;
    var modified = detail.changes.modified.length;
    var deleted = detail.changes.deleted.length;
    var changed = created + modified + deleted;
    line(happened, changed === 0 ? 'No files changed.' : changed + ' file' + (changed === 1 ? '' : 's') + ' changed (' + created + ' created, ' + modified + ' modified, ' + deleted + ' deleted).', 'overview-happened');
    if (!detail.commands) line(happened, 'Commands were not recorded for this session.', 'overview-happened');
    else if (!detail.commands.total) line(happened, 'No commands run yet.', 'overview-happened');
    else line(happened, detail.commands.total + ' command' + (detail.commands.total === 1 ? '' : 's') + ' run.', 'overview-happened');
    var reached = detail.hosts.filter(function (host) { return host.allowed > 0; }).length;
    if (session.sources && session.sources.net === false) line(happened, 'Hosts were not recorded for this session.', 'overview-happened');
    else if (!reached) line(happened, 'No hosts reached yet.', 'overview-happened');
    else line(happened, reached + ' host' + (reached === 1 ? '' : 's') + ' reached.', 'overview-happened');
    var overviewActions = el('div', 'overview-actions');
    var seeActivity = el('button', 'secondary', 'See Activity');
    seeActivity.type = 'button';
    seeActivity.onclick = function () { openTab('activity'); };
    overviewActions.appendChild(seeActivity);
    happened.appendChild(overviewActions);
    into.appendChild(happened);

    var technical = el('details', 'technical-notes');
    technical.open = moreOpen;
    technical.ontoggle = function () { moreOpen = technical.open; };
    technical.appendChild(el('summary', '', 'Technical notes'));
    fieldList(technical, [
      ['Session', session.id],
      ['Name', session.name],
      ['Agent', session.agent],
      ['Project', session.project],
      ['Command', session.command && session.command.length ? session.command.join(' ') : null],
      ['State', session.state],
      ['Started', session.startedAt ? plainWhen(session.startedAt, session.age) : null],
      ['Ended', session.endedAt ? plainWhen(session.endedAt, null) : null],
      ['Duration', Math.round((session.durationMs || 0) / 1000) + 's'],
      ['Exit code', session.exitCode === null || session.exitCode === undefined ? null : String(session.exitCode)],
      ['PID', session.pid],
      ['Headless', yesNo(session.headless)],
      ['Kernel limits', kernelLimitsText(session.cgroup)],
      ['Policy', session.policy],
      ['Recorded', 'hosts ' + yesNo(session.sources.net) + ', commands ' + yesNo(session.sources.exec) + ', file operations ' + yesNo(session.sources.files) + ', project changes ' + yesNo(session.sources.changes)],
    ]);
    technical.appendChild(el('h4', '', 'Notes'));
    renderNotes(technical, detail);
    into.appendChild(technical);
  }

  var TIMELINE_KINDS = ['cmd', 'net', 'file', 'note'];
  var TIMELINE_KIND_LABELS = { cmd: 'Commands', net: 'Network', file: 'Files', note: 'Notes' };
  var TIMELINE_KIND_BADGES = { cmd: 'Command', net: 'Network', file: 'File', note: 'Note' };

  // Activity keeps the old Timeline and Commands together behind a switch whose pressed state
  // is its filled style, so the two views are one tab and one choice.
  function renderActivity(into, detail) {
    var switchRow = el('div', 'rowline activity-switch');
    switchRow.setAttribute('role', 'group');
    switchRow.setAttribute('aria-label', 'Activity view');
    [['timeline', 'Timeline'], ['programs', 'By program']].forEach(function (pair) {
      var button = el('button', 'toggle-chip', pair[1]);
      button.type = 'button';
      button.setAttribute('aria-pressed', activityView === pair[0] ? 'true' : 'false');
      button.onclick = function () {
        activityView = pair[0];
        timelineFilterActive = false;
        detailFocusKind = null;
        if (lastDetail) renderDetail(lastDetail); else pollDetail();
      };
      switchRow.appendChild(button);
    });
    into.appendChild(switchRow);
    if (activityView === 'programs') renderCommands(into, detail);
    else renderTimeline(into, detail);
  }

  function renderTimeline(into, detail) {
    var chips = el('div', 'rowline timeline-chips');
    TIMELINE_KINDS.forEach(function (kind) {
      var chip = el('button', 'toggle-chip', TIMELINE_KIND_LABELS[kind]);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', timelineKinds[kind] ? 'true' : 'false');
      chip.onclick = function () {
        timelineKinds[kind] = !timelineKinds[kind];
        timelineFilterActive = false;
        detailFocusKind = null;
        if (lastDetail) renderDetail(lastDetail); else pollDetail();
      };
      chips.appendChild(chip);
    });
    var startupChip = el('button', 'toggle-chip', 'Shell startup');
    startupChip.type = 'button';
    startupChip.title = 'The shell\\u2019s own startup command, such as /bin/bash --noprofile --norc';
    startupChip.setAttribute('aria-pressed', timelineStartupLines ? 'true' : 'false');
    startupChip.onclick = function () {
      timelineStartupLines = !timelineStartupLines;
      timelineFilterActive = false;
      detailFocusKind = null;
      if (lastDetail) renderDetail(lastDetail); else pollDetail();
    };
    chips.appendChild(startupChip);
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
      line(into, 'Commands were not recorded for this session \\u2014 it was recorded before command recording was on by default, so there are no command rows here.', 'muted');
    }
    var needle = timelineFilter.trim().toLowerCase();
    var allRows = detail.timeline || [];
    var rows = allRows.filter(function (row) {
      if (!timelineKinds[row.kind]) return false;
      if (isShellStartupRow(row) && !timelineStartupLines) return false;
      return !needle || row.text.toLowerCase().indexOf(needle) >= 0;
    });
    if (!rows.length) {
      line(into, allRows.length ? 'No activity matches those filters.' : 'Nothing recorded yet. Activity appears here as the agent works.');
    }
    var fileHeadingShown = false;
    var lastDay = null;
    var lastMinute = null;
    rows.forEach(function (row) {
      if (row.kind === 'file') {
        if (!fileHeadingShown) {
          fileHeadingShown = true;
          line(into, 'Files changed so far', 'timeline-day');
        }
        var fileRow = el('div', 'rowline timeline-row');
        var fileTime = el('span', 'timeline-time', 'so far');
        fileTime.title = 'files changed so far';
        fileRow.appendChild(fileTime);
        fileRow.appendChild(el('span', 'badge', TIMELINE_KIND_BADGES[row.kind] || row.kind));
        fileRow.appendChild(el('span', '', row.text));
        into.appendChild(fileRow);
        lastDay = null;
        lastMinute = null;
        return;
      }
      var ms = timeMs(row.t);
      var clock;
      if (ms !== null) {
        var day = dayLabel(ms);
        if (day !== lastDay) {
          lastDay = day;
          lastMinute = null;
          line(into, day.charAt(0).toUpperCase() + day.slice(1), 'timeline-day');
        }
        clock = clockText(ms);
        if (clock !== lastMinute) {
          lastMinute = clock;
          line(into, clock, 'timeline-minute');
        }
      } else {
        clock = 'so far';
      }
      var rowLine = el('div', 'rowline timeline-row');
      var timeSpan = el('span', 'timeline-time', clock);
      timeSpan.title = friendlyAgo(row.ago) || row.ago || '';
      rowLine.appendChild(timeSpan);
      rowLine.appendChild(el('span', 'badge', TIMELINE_KIND_BADGES[row.kind] || row.kind));
      rowLine.appendChild(el('span', row.kind === 'cmd' ? 'mono' : '', row.text));
      into.appendChild(rowLine);
    });
    if (detail.timelineTruncated) {
      line(into, 'Timeline cut: showing the newest ' + (detail.timeline || []).length + ' rows; run vajra activity show for the full record.', 'muted');
    }
  }

  function renderCommands(into, detail) {
    if (!detail.commands) { line(into, 'Commands were not recorded for this session \\u2014 it was recorded before command recording was on by default, so there are no commands to group.'); return; }
    var boxRow = el('div', 'rowline');
    boxRow.appendChild(filterBox('Filter commands', 'Filter commands by program name or command line', commandsFilter, 'commands', function (value) { commandsFilter = value; }));
    into.appendChild(boxRow);
    line(into, detail.commands.total + ' commands run (' + detail.commands.programs.length + ' programs)');
    if (!detail.commands.programs.length) { line(into, 'No commands yet. They appear here as the agent runs them.'); return; }
    var needle = commandsFilter.trim().toLowerCase();
    var programs = detail.commands.programs.filter(function (program) {
      if (!needle) return true;
      if (program.name.toLowerCase().indexOf(needle) >= 0) return true;
      return program.lines.some(function (commandLine) { return commandLine.toLowerCase().indexOf(needle) >= 0; });
    });
    if (needle) line(into, programs.length + ' of ' + detail.commands.programs.length + ' programs match.', 'muted');
    if (!programs.length) { line(into, 'No commands match that filter.'); return; }
    programs.forEach(function (program) {
      var head = el('div', 'rowline program-head');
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
      // Parent pids are internal numbers a reader cannot follow, so the group names only the
      // program, its count and when it last ran; the toggle expands to the exact command lines.
      if (program.lastSeenAt) head.appendChild(el('span', 'muted', 'last run ' + plainWhen(program.lastSeenAt, program.lastSeenAgo)));
      else if (program.lastSeenAgo) head.appendChild(el('span', 'muted', 'last run ' + friendlyAgo(program.lastSeenAgo)));
      into.appendChild(head);
      if (expandedPrograms[program.name]) {
        // A name match shows every kept line; a line-only match shows just
        // the lines that match, so a search for one line is not buried.
        var nameMatches = !needle || program.name.toLowerCase().indexOf(needle) >= 0;
        var shownLines = nameMatches ? program.lines : program.lines.filter(function (commandLine) { return commandLine.toLowerCase().indexOf(needle) >= 0; });
        if (!shownLines.length) line(into, 'No command lines recorded for this program.', 'muted');
        shownLines.forEach(function (commandLine) { line(into, '$ ' + commandLine, 'mono'); });
        if (program.omittedLines && nameMatches) line(into, '+' + program.omittedLines + ' more distinct command lines not shown', 'muted');
      }
    });
  }

  // One rights tick, bound to the session it was rendered for: it stages the change with the
  // session (nothing enters its pending policy yet; the review panel in the Files tab is where the
  // batch is saved or discarded). What was ticked is kept as pending until the session answers, so
  // a poll re-render in between cannot untick it; a refused tick is dropped and the tree goes back
  // to what the session holds, staged or pending.
  function stageRights(forId, entry, desired) {
    draftSaveError = null;
    controlPendingRights[entry.path] = { read: desired.read, write: desired.write, delete: desired.delete, create: desired.create };
    if (lastDetail) renderDetail(lastDetail);
    api('/api/sessions/' + encodeURIComponent(forId) + '/control/draft/rights', { path: entry.path, isDir: entry.isDir, read: desired.read, write: desired.write, delete: desired.delete, create: desired.create }).then(function () {
      if (forId !== selectedId) return;
      delete controlPendingRights[entry.path];
      pollDetail();
    }, function (error) {
      if (forId !== selectedId) return;
      delete controlPendingRights[entry.path];
      show(error.message, true);
      pollDetail();
    });
  }

  // A link-like button that switches tabs, so a tab points at the one place a shared setting is edited.
  function settingsTabButton(label) {
    var button = el('button', 'link-button', label);
    button.type = 'button';
    button.onclick = function () { openTab('settings'); };
    return button;
  }
  // Git access changes in one place (the Settings tab); the Files tab only says what it is and where to change it.
  function renderGitLine(into, detail) {
    var status = controlSessionId === detail.session.id ? controlStatus : null;
    var mode = status && status.git === 'commit' ? 'commit' : 'read only';
    var row = el('div', 'rowline git-line');
    row.id = 'git-line';
    row.appendChild(el('span', 'muted', 'Git: ' + mode + ' · '));
    row.appendChild(settingsTabButton('change in Settings'));
    into.appendChild(row);
  }

  // The review of everything staged in the Files tab, before any of it is saved: each right that
  // would change (allowed/not allowed, before and after), the Git change, why a restart is needed,
  // and the restart preview (what resumes, what ends). Saving puts the whole batch into this
  // session's pending policy at once and restarts the shell, applying anything already pending
  // too; discarding forgets the batch and leaves the pending policy unchanged. The one save
  // action is labelled for both.
  function renderDraftReview(into, detail) {
    var forId = detail.session.id;
    var status = controlSessionId === forId ? controlStatus : null;
    var draft = draftOf(status);
    if (!draft) { confirmDiscardDraft = false; draftSaveError = null; return; }
    var conflicts = draftConflicts();
    var blockedByConflict = !!draft.conflict || conflicts.length > 0;
    var box = el('div', 'draft-review' + (blockedByConflict ? ' conflict' : ''));
    var editsInFlight = Object.keys(controlPendingRights).length > 0 || controlPendingGit !== null;
    box.id = 'draft-review';
    // Focusable without joining the tab order, so the unsaved bar can send the user here.
    box.setAttribute('tabindex', '-1');
    box.appendChild(el('h3', 'subhead', 'Unsaved changes \\u2014 review before saving'));
    line(box, 'These changes are held by this session only. They are not yet in its pending rules, and the running shell is unchanged.', 'muted');
    (draft.rights || []).forEach(function (entry) {
      var label = entry.path === '' ? '(project root)' : entry.path + (entry.isDir ? '/' : '');
      var isRoot = entry.path === '';
      var beforeLevel = ctlLevelOf(entry.isDir, entry.before, isRoot);
      var afterLevel = ctlLevelOf(entry.isDir, entry.after, isRoot);
      var diff = label + ' \\u2014 ' + ctlLevelLabel(beforeLevel) + ' \\u2192 ' + ctlLevelLabel(afterLevel);
      if (beforeLevel === afterLevel) diff += ' \\u2014 no net change by itself; it is kept because a folder above it also changed';
      line(box, diff, 'mono');
    });
    if ((draft.rights || []).some(function (entry) { return entry.isDir && entry.path !== ''; })) {
      line(box, 'Folder changes can affect items inside. Their rows show saved rights unless those items are also staged.', 'muted');
    }
    var noReplace = (draft.rights || []).filter(function (entry) { return entry.isDir && entry.path !== '' && ctlLevelOf(true, entry.after, false) === 'edit'; });
    if (noReplace.length) {
      line(box, 'Many edit tools save by replacing the file, which Edit does not allow: ' + noReplace.map(function (entry) { return entry.path + '/'; }).join(', ') + '. Choose Edit and delete if the agent should work there normally.');
    }
    if (draft.git) line(box, 'Git access: ' + gitWord(draft.git.from) + ' \\u2192 ' + gitWord(draft.git.to), 'mono');
    var explanation = ctlChangeDetail({ reasons: draft.reasons || [] }, status.preview);
    if (explanation) line(box, explanation);
    if (!status.preview) line(box, 'The restart preview is not available for this session, so what resumes and what ends cannot be shown here.', 'muted');
    if (status.change && status.change.kind === 'restart') line(box, 'Saving and restarting also applies the changes already in this session\u2019s pending rules.', 'muted');
    if (draft.conflict) line(box, draft.conflict, 'muted');
    conflicts.forEach(function (conflict) {
      var conflictRow = el('div', 'conflict-line');
      var conflictText = 'Conflict: ' + conflict.reason + ' Saving is disabled until ' + (conflict.canReset ? 'it is reset or the batch is discarded.' : 'the batch is discarded or the folder above is changed.');
      conflictRow.appendChild(el('span', '', conflictText));
      if (conflict.canReset) {
        var reset = el('button', 'secondary reset conflict-reset', 'Reset ' + conflict.path);
        reset.type = 'button';
        reset.title = 'Stage the inherited rights for ' + conflict.label + ', which lets it follow the changed folder above.';
        reset.setAttribute('aria-label', 'Reset ' + conflict.path + ' to inherited rights');
        reset.onclick = function () {
          reset.disabled = true;
          stageRights(forId, { path: conflict.path, isDir: conflict.isDir }, conflict.inherited);
        };
        conflictRow.appendChild(reset);
      }
      box.appendChild(conflictRow);
    });
    var row = el('div', 'draft-actions');
    if (confirmDiscardDraft) {
      row.appendChild(el('span', '', 'Discard all unsaved file and Git changes? This session\u2019s pending rules will not change.'));
      var yes = el('button', 'confirm', 'Yes, discard them');
      yes.type = 'button';
      yes.disabled = savingDraft || editsInFlight;
      yes.onclick = function () {
        yes.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/draft/discard', {}).then(function () {
          if (forId !== selectedId) return;
          confirmDiscardDraft = false;
          draftSaveError = null;
          show('Discarded the unsaved changes. This session\u2019s pending rules were not changed.', false);
          pollDetail();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      var keep = el('button', 'secondary', 'Keep them');
      keep.type = 'button';
      keep.onclick = function () { confirmDiscardDraft = false; if (lastDetail) renderDetail(lastDetail); };
      row.appendChild(yes);
      row.appendChild(keep);
    } else {
      var save = el('button', '', 'Save changes and restart shell');
      save.type = 'button';
      save.disabled = savingDraft || editsInFlight || blockedByConflict;
      if (draft.conflict) save.title = 'Saving is refused until the unsaved changes are discarded: ' + draft.conflict;
      else if (conflicts.length) save.title = 'Saving is disabled until the conflicts are reset or the batch is discarded: ' + conflicts.map(function (conflict) { return conflict.reason; }).join(' ');
      else save.title = 'Puts the reviewed changes into this session\u2019s pending rules together, then restarts the shell.';
      save.onclick = function () {
        if (savingDraft || Object.keys(controlPendingRights).length > 0 || controlPendingGit !== null || blockedByConflict) return;
        savingDraft = true;
        draftSaveError = null;
        save.disabled = true;
        discard.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/draft/save', {}).then(function (data) {
          if (forId !== selectedId) return;
          savingDraft = false;
          confirmDiscardDraft = false;
          draftSaveError = null;
          if (data && data.restarted) showReceipt('Saved the unsaved changes. Restarting the shell\\u2026', 'restart', forId);
          else show(data && data.live ? 'Saved the unsaved changes, and applied the network change now with no restart.' : 'Saved the unsaved changes.', false);
          pollDetail();
        }, function (error) {
          if (forId !== selectedId) return;
          savingDraft = false;
          draftSaveError = displayText(error.message);
          show(error.message, true);
          pollDetail();
        });
      };
      var discard = el('button', 'secondary', 'Discard unsaved changes');
      discard.type = 'button';
      discard.disabled = savingDraft || editsInFlight;
      discard.onclick = function () { draftSaveError = null; confirmDiscardDraft = true; if (lastDetail) renderDetail(lastDetail); };
      row.appendChild(save);
      row.appendChild(discard);
    }
    if (draftSaveError) row.appendChild(el('span', 'save-error', draftSaveError));
    box.appendChild(row);
    into.appendChild(box);
  }

  function treeEntryByPath(path) {
    var found = null;
    Object.keys(controlLists).forEach(function (folder) {
      if (found) return;
      var list = controlLists[folder];
      (list && list.entries || []).forEach(function (entry) {
        if (!found && entry && entry.path === path) found = entry;
      });
    });
    return found;
  }
  function controlDefaultRights() {
    var source = controlRules && controlRules.default ? controlRules.default : null;
    return { read: !!(source && source.read), write: !!(source && source.write), delete: !!(source && source.delete), create: false };
  }
  // The plain-language answer above the tree: every explicit rule grouped by its access level,
  // with staged changes overlaid so a person sees what the project will allow after saving.
  function renderPermissionSummary(into, detail) {
    var box = el('div', 'permissions-summary');
    box.id = 'perm-summary';
    box.appendChild(el('h4', '', 'What the agent can do here'));
    if (!controlRules) {
      line(box, controlRulesError ? 'The rules could not be read: ' + controlRulesError : 'Loading the rules\\u2026', 'muted');
      into.appendChild(box);
      return;
    }
    var rules = Object.create(null);
    (controlRules.rules || []).forEach(function (rule) {
      if (!rule || typeof rule.path !== 'string' || rule.path === '') return;
      rules[rule.path] = { path: rule.path, isDir: !!rule.isDir, rights: rule.rights || null };
    });
    var root = { read: !!(controlRules.default && controlRules.default.read), write: false, delete: false, create: !!(controlRules.default && controlRules.default.create) };
    var draft = draftOf(controlStatus);
    if (draft) {
      (draft.rights || []).forEach(function (entry) {
        if (!entry || typeof entry.path !== 'string') return;
        if (entry.path === '') { root = entry.after || root; return; }
        rules[entry.path] = { path: entry.path, isDir: !!entry.isDir, rights: entry.after || null };
      });
    }
    Object.keys(controlPendingRights).forEach(function (path) {
      var rights = controlPendingRights[path];
      if (path === '') { root = rights; return; }
      var existing = rules[path];
      var listed = existing ? null : treeEntryByPath(path);
      rules[path] = { path: path, isDir: existing ? existing.isDir : !!(listed && listed.isDir), rights: rights };
    });
    var groups = { full: [], edit: [], add: [], read: [], hidden: [] };
    if (root.create) groups.add.push({ path: '', label: 'project root' });
    Object.keys(rules).forEach(function (path) {
      var rule = rules[path];
      var level = ctlLevelOf(rule.isDir, rule.rights, false);
      groups[level].push({ path: path, label: path + (rule.isDir ? '/' : '') });
    });
    CTL_LEVEL_ORDER.forEach(function (level) {
      if (!groups[level].length) return;
      groups[level].sort(function (a, b) { return a.label.localeCompare(b.label); });
      var row = el('div', 'summary-group');
      row.appendChild(el('span', 'summary-level', ctlLevelLabel(level) + ': '));
      var paths = el('span', 'summary-paths');
      groups[level].forEach(function (item) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'path-link';
        button.textContent = item.label;
        button.title = 'Show ' + item.label + ' in the tree';
        button.setAttribute('aria-label', 'Show ' + item.label + ' in the tree');
        button.onclick = function () { revealTreePath(item.path); };
        paths.appendChild(button);
      });
      row.appendChild(paths);
      box.appendChild(row);
    });
    var rest = ctlLevelOf(true, controlDefaultRights(), false);
    line(box, 'Everything else: ' + ctlLevelLabel(rest), 'muted');
    if (typedText()) line(box, 'Given to this session when it started, on top of the rules here: ' + typedText());
    into.appendChild(box);
  }
  function scrollAndFocus(target) {
    if (!target) return;
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
    target.focus();
  }
  function revealTreePath(path) {
    var parts = path === '' ? [] : path.split('/');
    for (var i = 1; i < parts.length; i += 1) controlExpanded[parts.slice(0, i).join('/')] = true;
    controlRevealPath = path;
    pollDetail();
  }
  function renderUnsavedBar(into, detail) {
    var draft = draftOf(controlStatus);
    if (!draft) return;
    var count = (draft.rights || []).length + (draft.git ? 1 : 0);
    if (!count) return;
    var bar = el('div', 'perm-unsaved');
    bar.id = 'perm-unsaved';
    bar.appendChild(el('span', '', count + ' unsaved change' + (count === 1 ? '' : 's')));
    bar.appendChild(el('span', 'muted', ' \\u00b7 '));
    var review = el('button', '', 'Review and restart');
    review.type = 'button';
    review.title = 'Show the reviewed batch and the restart preview below';
    review.onclick = function () { scrollAndFocus(document.getElementById('draft-review')); };
    bar.appendChild(review);
    bar.appendChild(el('span', 'muted', ' \\u00b7 '));
    var discard = el('button', 'secondary', 'Discard');
    discard.type = 'button';
    discard.title = 'Ask to discard the unsaved changes; this session\\u2019s pending rules stay unchanged';
    discard.onclick = function () {
      draftSaveError = null;
      confirmDiscardDraft = true;
      if (lastDetail) renderDetail(lastDetail);
      scrollAndFocus(document.getElementById('draft-review'));
    };
    bar.appendChild(discard);
    into.appendChild(bar);
  }
  function deniedCountsByPath(detail) {
    var counts = Object.create(null);
    var project = detail && detail.session && detail.session.project ? detail.session.project : '';
    var projectRoot = project.replace(/\\/+$/g, '');
    ((detail && detail.fileOperations) || []).forEach(function (attempt) {
      (attempt.denied || []).forEach(function (entry) {
        if (!entry || typeof entry.path !== 'string') return;
        var path = entry.path;
        if (path.charAt(0) === '/') {
          // Recorded paths are absolute or project-relative; absolute paths outside the project have no row to count on.
          if (!projectRoot || path.indexOf(projectRoot + '/') !== 0) return;
          path = path.slice(projectRoot.length + 1);
        }
        path = path.replace(/^\\/+|\\/+$/g, '');
        counts[path] = (counts[path] || 0) + (typeof entry.count === 'number' && entry.count > 0 ? entry.count : 1);
      });
    });
    return counts;
  }

  // The search above the tree: the session walks the project and answers with the matches and the
  // folders leading to them, so a file deep in a large project is found without opening folders by
  // hand. Returns what the tree needs to narrow itself, or null when no answer for this text is in yet.
  function renderTreeSearch(into) {
    var row = el('div', 'tree-search');
    row.appendChild(filterBox('Find a file or folder', 'Find a file or folder in the project by name, or by path with a slash', treeSearch, 'treesearch', function (value) {
      treeSearch = value;
      controlFindError = null;
      // Asking the session once the typing pauses, not on every key.
      if (treeSearchTimer !== null) clearTimeout(treeSearchTimer);
      treeSearchTimer = setTimeout(function () { treeSearchTimer = null; if (lastDetail) renderDetail(lastDetail); pollDetail(); }, 250);
    }, true));
    var needle = treeSearch.trim();
    var answer = needle !== '' && controlFind && controlFind.needle === needle ? controlFind : null;
    if (needle !== '') {
      var status;
      if (controlFindError) status = 'Search failed: ' + controlFindError;
      else if (!answer) status = 'Searching\u2026';
      else if (answer.matches.length === 0) status = 'Nothing named like that' + (answer.truncated ? ' in the part of the project searched; the project is too large to search all of it' : '') + '.';
      else status = answer.matches.length + (answer.matches.length === 1 ? ' match' : ' matches') + (answer.truncated ? ' (the first ones only; type more to narrow it)' : '');
      row.appendChild(el('span', 'muted', status));
      var clear = el('button', 'secondary', 'Clear');
      clear.type = 'button';
      clear.onclick = function () { treeSearch = ''; controlFind = null; controlFindError = null; if (lastDetail) renderDetail(lastDetail); };
      row.appendChild(clear);
    }
    into.appendChild(row);
    if (!answer) return null;
    var matches = Object.create(null);
    var open = Object.create(null);
    answer.matches.forEach(function (match) {
      matches[match.path] = true;
      var parts = match.path.split('/');
      for (var end = 1; end < parts.length; end += 1) open[parts.slice(0, end).join('/')] = true;
    });
    return { matches: matches, open: open };
  }

  // Files, upper half: the permissions edited here, drawn from the folders the poll fetched
  // for this session. Read-only sessions get the one line that says why, and the changes below them.
  function renderPermissions(into, detail) {
    var forId = detail.session.id;
    into.appendChild(el('h3', '', 'File permissions'));
    if (!controlEditable(detail)) { line(into, controlReadOnlyReason(detail), 'muted'); return; }
    if (controlListsError) line(into, controlListsError, 'muted');
    renderPermissionSummary(into, detail);
    renderUnsavedBar(into, detail);
    var search = renderTreeSearch(into);
    var treeBox = el('div');
    treeBox.id = 'perm-tree';
    into.appendChild(treeBox);
    // Staged rights overlay the on-disk ones in the tree (an edit still in flight wins over the
    // staged answer the last poll fetched), so a selected level stays selected while its batch is unsaved.
    var shown = draftRightsByPath(draftOf(controlStatus));
    Object.keys(controlPendingRights).forEach(function (path) { shown[path] = controlPendingRights[path]; });
    var defaults = controlDefaultRights();
    ctlRenderTree(treeBox, {
      expanded: controlExpanded,
      pending: shown,
      inFlight: controlPendingRights,
      denied: deniedCountsByPath(detail),
      defaultRights: defaults,
      search: search,
      getFolder: function (path) { return controlLists[path] || null; },
      onExpand: function (path) {
        if (forId !== selectedId) return;
        controlExpanded[path] = !controlExpanded[path];
        pollDetail();
      },
      onToggle: function (entry, desired) { stageRights(forId, entry, desired); },
    });
    var reveal = controlRevealPath;
    controlRevealPath = null;
    if (reveal !== null) {
      var targetRow = null;
      treeBox.querySelectorAll('.row').forEach(function (row) {
        if (!targetRow && row.dataset.path === reveal) targetRow = row;
      });
      if (targetRow) {
        // Focus once the rebuilt detail is attached to the page.
        Promise.resolve().then(function () { scrollAndFocus(targetRow); });
      }
    }
    line(into, 'Pick an access level to stage a change; review below to save or discard.', 'muted');
    renderGitLine(into, detail);
    renderDraftReview(into, detail);
  }

  function projectRootOf(detail) {
    var project = detail && detail.session && detail.session.project ? String(detail.session.project) : '';
    return project.replace(/\\/+$/g, '');
  }
  // Recorded paths may be absolute under the project; the page shows them relative to it.
  function projectRelativePath(detail, path) {
    var text = String(path === undefined || path === null ? '' : path);
    var root = projectRootOf(detail);
    if (root && text.indexOf(root + '/') === 0) return text.slice(root.length + 1);
    if (root && text === root) return '.';
    return text;
  }
  function relativizeText(detail, text) {
    var root = projectRootOf(detail);
    var value = String(text === undefined || text === null ? '' : text);
    if (!root) return value;
    return value.split(root + '/').join('');
  }
  function copyChip(parent, command, label) {
    var chip = el('span', 'code-chip');
    chip.appendChild(el('code', 'mono', command));
    var copy = el('button', 'secondary copy-chip', 'Copy');
    copy.type = 'button';
    copy.setAttribute('aria-label', 'Copy ' + label);
    copy.onclick = function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(command).then(function () { copy.textContent = 'Copied'; }, function () { copy.textContent = 'Selected'; });
      } else { copy.textContent = 'Selected'; }
    };
    chip.appendChild(copy);
    parent.appendChild(chip);
    return chip;
  }

  // Blocked and failed hosts from the running shell and the session's traffic record, merged into one list:
  // each blocked host has its Allow action, its count and time, and its per-project command inside a folded row.
  function renderControlDenials(into, detail, denials) {
    var forId = detail.session.id;
    var blocked = [];
    var failed = [];
    var seenBlocked = Object.create(null);
    var seenFailed = Object.create(null);
    (denials || []).forEach(function (denial) {
      if (!denial) return;
      if (denial.kind === 'failed') {
        seenFailed[denial.target] = true;
        failed.push({ target: denial.target, reason: denial.reason, count: denial.count, lastSeen: denial.lastSeen });
        return;
      }
      seenBlocked[denial.target] = true;
      blocked.push({ target: denial.target, reason: denial.reason, count: denial.count, lastSeen: denial.lastSeen, offerable: !!denial.offerable, source: 'denial' });
    });
    ((detail && detail.hosts) || []).forEach(function (host) {
      if (!host) return;
      if (host.denied > 0 && !seenBlocked[host.target]) {
        seenBlocked[host.target] = true;
        blocked.push({ target: host.target, reason: host.reason, count: host.denied, lastSeen: null, offerable: !!host.offerable, source: 'activity' });
      }
      if (host.failed > 0 && !seenFailed[host.target]) {
        seenFailed[host.target] = true;
        failed.push({ target: host.target, reason: host.reason, count: host.failed, lastSeen: null });
      }
    });
    into.appendChild(el('h3', 'subhead', 'Blocked hosts'));
    if (!blocked.length) line(into, 'No blocked hosts.', 'muted');
    var agent = (detail.session && detail.session.agent) || 'default';
    blocked.forEach(function (entry) {
      var box = el('div', 'blocked-host');
      var row = el('div', 'rowline');
      row.appendChild(el('span', 'mono', entry.target));
      var bits = ['refused ' + entry.count + ' time' + (entry.count === 1 ? '' : 's')];
      if (entry.lastSeen) bits.push('last seen ' + new Date(entry.lastSeen).toLocaleTimeString());
      row.appendChild(el('span', 'muted', bits.join(' · ')));
      if (entry.reason) row.appendChild(el('span', 'muted', entry.reason));
      if (entry.source === 'denial') {
        if (entry.offerable && controlEditable(detail)) {
          var allow = el('button', '', 'Allow ' + entry.target);
          allow.type = 'button';
          allow.onclick = function () {
            allow.disabled = true;
            api('/api/sessions/' + encodeURIComponent(forId) + '/control/network/allow-denied', { host: entry.target }).then(function (data) {
              if (forId !== selectedId) return;
              show(data && data.live ? 'Allowed ' + entry.target + ' now, with no restart. Ask the agent to try again.' : 'Saved ' + entry.target + '; it waits for the restart the session already needs.', false);
              pollDetail();
            }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
          };
          row.appendChild(allow);
        } else if (!entry.offerable) {
          row.appendChild(el('span', 'muted', 'not a valid host:443 denial, so it cannot be allowed here'));
        }
      } else if (entry.offerable && controlEditable(detail)) {
        // The session's own control socket can allow it for this project at once, with no restart.
        var now = el('button', '', 'Allow now');
        now.type = 'button';
        now.onclick = function () {
          now.disabled = true;
          api('/api/sessions/' + encodeURIComponent(forId) + '/control/allow', { host: entry.target }).then(function (data) {
            if (forId !== selectedId) return;
            show(data.live ? 'Allowed ' + entry.target + ' now, with no restart. Ask the agent to try again.' : 'Saved ' + entry.target + '; it waits for the restart the session already needs.', false);
            pollDetail();
          }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
        };
        row.appendChild(now);
      } else if (!entry.offerable) {
        row.appendChild(el('span', 'muted', 'Refused, but not a valid host:443 name, so vajra config set would refuse it; check with vajra why first.'));
      }
      box.appendChild(row);
      var more = document.createElement('details');
      more.className = 'blocked-more';
      more.appendChild(el('summary', '', 'Allow in every project'));
      var command = 'vajra config set ' + agent + ' network.allow ' + entry.target;
      var lineBox = el('div', 'allow-line');
      copyChip(lineBox, command, 'the allow command for ' + entry.target);
      more.appendChild(lineBox);
      more.appendChild(el('div', 'muted', 'The command adds this host to the agent\u2019s default list in every project; Allow now adds it to this project only and takes effect at once. Check with vajra why first.'));
      box.appendChild(more);
      into.appendChild(box);
    });
    if (failed.length) {
      into.appendChild(el('h3', 'subhead', 'Allowed hosts that failed to connect'));
      failed.forEach(function (entry) {
        into.appendChild(ctlDenialRow({ target: entry.target, reason: entry.reason, count: entry.count, lastSeen: entry.lastSeen, kind: 'failed' }));
      });
    }
  }

  // Network, upper half: one plain status line, the grouped host list and the add row. Changing the mode
  // lives in Settings; the add box's half-typed host lives in a variable, so the poll rebuild neither
  // loses it nor moves focus away from it while it is being typed.
  function renderNetworkRules(into, detail) {
    var forId = detail.session.id;
    if (!controlEditable(detail)) { line(into, controlReadOnlyReason(detail), 'muted'); return; }
    if (!controlNetwork) { line(into, 'Loading network rules…', 'muted'); return; }
    var data = controlNetwork;
    var applied = data.applied, pending = data.pending;
    var shown = ctlEffectiveNetwork(data);
    // A removal that waits for the restart has changed nothing yet, so the count is of what runs.
    var reachable = ctlRemovedHosts(applied, pending).length ? applied : shown;
    var statusRow = el('div', 'status-line');
    statusRow.appendChild(el('span', 'network-status', data.learning ? 'Learning \u2014 every host is let through and recorded' : ctlNetworkStatusText(reachable)));
    statusRow.appendChild(settingsTabButton('Change in Settings'));
    into.appendChild(statusRow);
    if (data.problem) line(into, 'The rules cannot be used: ' + data.problem, 'muted');
    ctlRenderNetworkHosts(into, shown, shown && shown.mode === 'restricted' && !data.learning ? function (row, host) { renderHostRemoval(row, host, forId); } : null);
    ctlRenderNetworkDiff(into, applied, pending);
    var pendingMode = pending ? pending.mode : applied ? applied.mode : 'open';
    var addRow = el('div', 'add-host-row');
    var addLabel = el('label', '', 'Add a host');
    addLabel.setAttribute('for', 'ctl-network-add-host');
    addRow.appendChild(addLabel);
    var input = document.createElement('input');
    input.type = 'text';
    input.id = 'ctl-network-add-host';
    input.value = controlAddHostDraft;
    input.placeholder = 'e.g. api.example.com:443 — applies on the agent\u2019s next try';
    input.setAttribute('aria-label', 'Add a host');
    input.disabled = pendingMode !== 'restricted';
    input.oninput = function () {
      controlAddHostDraft = input.value;
      detailFocusKind = 'addhost';
      if (lastDetail) renderDetail(lastDetail);
    };
    restoreFilterFocus(input, 'addhost');
    var addButton = el('button', '', 'Add host');
    addButton.type = 'button';
    addButton.disabled = pendingMode !== 'restricted';
    addButton.onclick = function () {
      var host = controlAddHostDraft.trim();
      if (!host) return;
      addButton.disabled = true;
      api('/api/sessions/' + encodeURIComponent(forId) + '/control/network/allow', { host: host }).then(function (result) {
        if (forId !== selectedId) return;
        controlAddHostDraft = '';
        show(result && result.live ? 'Allowed ' + host + ' now, with no restart. Ask the agent to try again.' : 'Saved ' + host + '; it takes effect after Apply and restart shell.', false);
        pollDetail();
      }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
    };
    addRow.appendChild(input);
    addRow.appendChild(addButton);
    into.appendChild(addRow);
  }

  // The same wording as formatSize on the command line.
  function dataSize(bytes) {
    var units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    var value = bytes, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
    if (unit === 0) return Math.round(value) + ' B';
    return (value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\\.0$/, '')) + ' ' + units[unit];
  }

  // Two steps, because it ends whatever is using the host: the first press only asks. The question lives in a variable, so the poll rebuild keeps it.
  function renderHostRemoval(row, host, forId) {
    if (controlRemoveHost !== host) {
      var ask = el('button', 'secondary', 'Remove');
      ask.type = 'button';
      ask.setAttribute('aria-label', 'Remove host ' + host);
      ask.onclick = function () { controlRemoveHost = host; if (lastDetail) renderDetail(lastDetail); };
      row.appendChild(ask);
      return;
    }
    row.appendChild(el('span', 'muted', 'Open connections to it are closed.'));
    var confirm = el('button', '', 'Remove host');
    confirm.type = 'button';
    confirm.setAttribute('aria-label', 'Confirm removing host ' + host);
    confirm.onclick = function () {
      confirm.disabled = true;
      controlRemoveHost = null;
      api('/api/sessions/' + encodeURIComponent(forId) + '/control/network/remove', { host: host }).then(function (result) {
        if (forId !== selectedId) return;
        show(result && result.live ? 'Removed ' + host + ' now, with no restart. Its open connections are closed.' : 'Saved without ' + host + ', but the running shell can still reach it until the restart the session needs.', false);
        pollDetail();
      }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
    };
    row.appendChild(confirm);
    var keep = el('button', 'secondary', 'Keep');
    keep.type = 'button';
    keep.setAttribute('aria-label', 'Keep host ' + host);
    keep.onclick = function () { controlRemoveHost = null; if (lastDetail) renderDetail(lastDetail); };
    row.appendChild(keep);
  }

  function renderNetwork(into, detail) {
    renderNetworkRules(into, detail);
    renderControlDenials(into, detail, controlNetwork ? (controlNetwork.denials || []) : []);
    var traffic = document.createElement('details');
    traffic.className = 'all-traffic';
    traffic.id = 'all-traffic';
    traffic.open = trafficOpen;
    traffic.ontoggle = function () { trafficOpen = traffic.open; };
    traffic.appendChild(el('summary', '', 'All traffic'));
    into.appendChild(traffic);
    if (!detail.hosts.length) { line(traffic, 'No hosts recorded yet.', 'muted'); return; }
    var controls = el('div', 'rowline');
    controls.appendChild(filterBox('Filter hosts', 'Filter hosts by name, port or refusal reason', hostsFilter, 'hosts', function (value) { hostsFilter = value; }));
    controls.appendChild(toggleChip('Denied only', hostsDeniedOnly, function (on) { hostsDeniedOnly = on; }));
    traffic.appendChild(controls);
    var needle = hostsFilter.trim().toLowerCase();
    var hosts = detail.hosts.filter(function (host) {
      if (hostsDeniedOnly && !(host.denied > 0)) return false;
      if (!needle) return true;
      return (host.target + ' ' + (host.reason || '')).toLowerCase().indexOf(needle) >= 0;
    });
    if (needle || hostsDeniedOnly) line(traffic, 'Showing ' + hosts.length + ' of ' + detail.hosts.length + ' hosts.', 'muted');
    if (!hosts.length) { line(traffic, 'No hosts match those filters.', 'muted'); return; }
    hosts.forEach(function (host) {
      var row = el('div', 'rowline');
      row.appendChild(el('span', 'mono', host.target));
      var bits = [];
      if (host.allowed) bits.push('allowed ' + host.allowed + ' time' + (host.allowed === 1 ? '' : 's'));
      if (host.denied) bits.push('refused ' + host.denied + ' time' + (host.denied === 1 ? '' : 's'));
      if (host.failed) bits.push('failed ' + host.failed + ' time' + (host.failed === 1 ? '' : 's'));
      if (typeof host.sent === 'number') bits.push('sent ' + dataSize(host.sent));
      if (typeof host.received === 'number') bits.push('received ' + dataSize(host.received));
      row.appendChild(el('span', 'muted', bits.join(' · ')));
      if (host.reason && (host.denied || host.failed)) row.appendChild(el('span', 'muted', host.reason));
      traffic.appendChild(row);
    });
  }

  function denialFixParts(detail, fix) {
    var text = String(fix === undefined || fix === null ? '' : fix);
    var hint = text;
    var command = '';
    var marker = text.indexOf('; check: ');
    if (marker >= 0) {
      hint = text.slice(0, marker);
      command = text.slice(marker + '; check: '.length);
    } else if (text.indexOf('check: vajra why') === 0) {
      hint = '';
      command = text.slice('check: '.length);
    }
    hint = relativizeText(detail, hint);
    if (command.indexOf('vajra why ') === 0) {
      command = 'vajra why ' + projectRelativePath(detail, command.slice('vajra why '.length));
    }
    return { hint: hint, command: command };
  }

  function renderFiles(into, detail) {
    renderPermissions(into, detail);
    var controls = el('div', 'rowline');
    controls.appendChild(filterBox('Filter changes', 'Filter changed files and blocked attempts by path, operation or denied rule', filesFilter, 'files', function (value) { filesFilter = value; }));
    controls.appendChild(toggleChip('Denied only', filesDeniedOnly, function (on) { filesDeniedOnly = on; }));
    into.appendChild(controls);
    var needle = filesFilter.trim().toLowerCase();
    function matchesText(text) { return !needle || String(text).toLowerCase().indexOf(needle) >= 0; }
    var shownAny = false;
    if (!detail.fileOperations) {
      line(into, 'Denied-attempt badges appear only when the session records file operations; start the session with --trace or --trace-reads to record them.', 'muted');
    }
    if (!filesDeniedOnly) {
      into.appendChild(el('h3', 'subhead', 'Changed files'));
      function group(title, prefix, paths) {
        var kept = needle ? paths.filter(function (path) { return matchesText(projectRelativePath(detail, path)); }) : paths;
        if (needle && !kept.length) return;
        shownAny = true;
        line(into, title + ': ' + kept.length);
        kept.forEach(function (path) { line(into, prefix + ' ' + projectRelativePath(detail, path), 'mono'); });
      }
      group('Created', '+', detail.changes.created);
      group('Modified', '~', detail.changes.modified);
      group('Deleted', '-', detail.changes.deleted);
      if (detail.fileOperations) {
        detail.fileOperations.forEach(function (attempt) {
          var filteredByOp = {};
          Object.keys(attempt.byOp).forEach(function (op) {
            filteredByOp[op] = needle
              ? attempt.byOp[op].filter(function (path) { return matchesText(op + ' ' + projectRelativePath(detail, path)); })
              : attempt.byOp[op];
          });
          var filteredNotInView = needle
            ? attempt.notInView.filter(function (path) { return matchesText('not in view ' + projectRelativePath(detail, path)); })
            : attempt.notInView;
          var zoneHasRows = filteredNotInView.length > 0
            || Object.keys(filteredByOp).some(function (op) { return filteredByOp[op].length > 0; });
          if (!zoneHasRows) return;
          shownAny = true;
          var isSystem = attempt.zone === 'system';
          var zoneBox;
          if (isSystem) {
            zoneBox = document.createElement('details');
            zoneBox.className = 'system-files';
            zoneBox.appendChild(el('summary', '', 'System files'));
          } else {
            // The per-file trace is detail most people never need, so it folds behind a one-line
            // count; a search opens it, because then the matching lines are the point.
            zoneBox = document.createElement('details');
            zoneBox.className = 'zone-block';
            zoneBox.open = !!needle;
            var parts = Object.keys(filteredByOp).filter(function (op) { return filteredByOp[op].length > 0; }).map(function (op) { return op + ' ' + filteredByOp[op].length; }).join(', ');
            zoneBox.appendChild(el('summary', '', 'Traced operations in the ' + (attempt.zone || 'files') + ': ' + parts + (filteredNotInView.length ? ' (' + filteredNotInView.length + ' not in the view)' : '')));
          }
          Object.keys(filteredByOp).forEach(function (op) {
            filteredByOp[op].forEach(function (path) {
              line(zoneBox, (isSystem ? '' : '  ') + op + ' ' + (isSystem ? path : projectRelativePath(detail, path)), 'mono');
            });
          });
          filteredNotInView.forEach(function (path) {
            line(zoneBox, (isSystem ? '' : '  ') + 'not in view: ' + (isSystem ? path : projectRelativePath(detail, path)), 'mono');
          });
          into.appendChild(zoneBox);
        });
      }
    }
    if (detail.fileOperations) {
      var deniedBox = el('div');
      deniedBox.id = 'files-denied';
      deniedBox.setAttribute('tabindex', '-1');
      deniedBox.appendChild(el('h3', 'subhead', 'Blocked attempts'));
      var deniedTotal = detail.session.deniedFileAttempts;
      if (deniedTotal === null || deniedTotal === undefined) {
        deniedTotal = detail.fileOperations.reduce(function (sum, attempt) {
          return sum + (attempt.denied || []).reduce(function (inner, entry) { return inner + (entry.count || 0); }, 0);
        }, 0);
      }
      var deniedSummary = el('div', 'muted', deniedTotal + ' blocked attempt' + (deniedTotal === 1 ? '' : 's') + ' (policy evaluation)');
      deniedSummary.title = 'Policy evaluation denied these attempts; the kernel verdict is not observed.';
      deniedBox.appendChild(deniedSummary);
      detail.fileOperations.forEach(function (attempt) {
        var deniedEntries = (attempt.denied || []).filter(function (entry) {
          return matchesText(projectRelativePath(detail, entry.path) + ' ' + entry.path + ' ' + entry.op + ' ' + entry.kind + ' ' + entry.rule + ' ' + entry.fix);
        });
        deniedEntries.forEach(function (entry) {
          shownAny = true;
          var rel = projectRelativePath(detail, entry.path);
          var row = el('div', 'denial-row');
          row.appendChild(el('span', 'mono', entry.op + ' ' + rel + ' (' + entry.kind + (entry.count > 1 ? ', ×' + entry.count : '') + ') — ' + entry.rule));
          // Staging an allow never saves on its own: it holds the change with the session, where
          // the review panel below is where it is saved (and the shell restarted) or discarded.
          // Hidden and protected attempts are never offered one; their fix line is the advice.
          if (entry.offerable && entry.allowPath && controlEditable(detail)) {
            var stage = el('button', 'secondary', 'Stage allow');
            stage.type = 'button';
            stage.title = 'Stages the right this attempt needed, with this session. Nothing is saved until you review the unsaved changes below and choose Save changes and restart shell.';
            stage.setAttribute('aria-label', 'Stage allowing ' + rel);
            stage.onclick = function () {
              stage.disabled = true;
              draftSaveError = null;
              var forId = detail.session.id;
              api('/api/sessions/' + encodeURIComponent(forId) + '/control/draft/allow-denied', { path: entry.allowPath, op: entry.op }).then(function () {
                if (forId !== selectedId) return;
                show('Staged an allow for ' + rel + '. Nothing is written yet: review the unsaved changes below, then save and restart the shell, or discard them.', false);
                pollDetail();
              }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
            };
            row.appendChild(stage);
          }
          deniedBox.appendChild(row);
          var fixParts = denialFixParts(detail, entry.fix);
          if (fixParts.hint || fixParts.command) {
            var fixRow = el('div', 'denial-fix');
            if (fixParts.hint) fixRow.appendChild(el('span', 'muted', fixParts.hint));
            if (fixParts.command) copyChip(fixRow, fixParts.command, 'the check command for ' + rel);
            deniedBox.appendChild(fixRow);
          }
        });
      });
      into.appendChild(deniedBox);
    }
    if ((needle || filesDeniedOnly) && !shownAny) {
      if (!detail.fileOperations) line(into, filesDeniedOnly ? 'No denied file attempts to show.' : 'No files match that filter.');
      else line(into, filesDeniedOnly ? 'No denied file attempts match those filters.' : 'No files match that filter.');
    }
  }

  function renderNotes(into, detail) {
    if (!detail.notes.length) { line(into, 'No notes recorded.'); return; }
    detail.notes.forEach(function (note) { line(into, note); });
  }

  // The Settings tab. Every row says what the value is, which layer decided it (this session, the project's default, the global
  // default, the flags typed for the run, or built in) and whether a change needs a restart. The same controls edit the
  // session's own choice, the project's default for new sessions, or the global default: the layer is picked above the list.
  // Nothing here is HTML: every word comes from the build's registry or is a short value checked on the way in.
  var RECORDING_LABELS = { off: 'Off', exec: 'Commands', full: 'Commands + file changes', reads: 'Everything incl. reads' };
  function settingWord(value) { return typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value); }
  // Friendly labels for values whose stored names are jargon; the value sent to the session is unchanged.
  function settingValueText(row, value) {
    if (row && row.name === 'tracing' && Object.prototype.hasOwnProperty.call(RECORDING_LABELS, value)) return RECORDING_LABELS[value];
    return settingWord(value);
  }
  function shortSettingDescription(text) {
    var value = String(text === undefined || text === null ? '' : text);
    if (value.length <= 86) return value;
    var cut = value.slice(0, 85);
    var space = cut.lastIndexOf(' ');
    if (space > 40) cut = cut.slice(0, space);
    return cut + '…';
  }
  function settingScopeTitle(scope) { return scope === 'project' ? 'the project default for new sessions' : scope === 'global' ? 'the global default for every new session' : 'this session only'; }
  function postSetting(forId, row, value, confirmText) {
    var forScope = settingsScope;
    var body = { name: row.name, value: value };
    if (confirmText) body.confirm = confirmText;
    var path = forScope === 'session' ? '/control/settings' : '/defaults';
    if (forScope !== 'session') body.scope = forScope;
    settingsConfirming = null;
    return api('/api/sessions/' + encodeURIComponent(forId) + path, body).then(function (data) {
      if (forId !== selectedId) return;
      if (forScope === 'session' && data && data.settings) controlSettings = data;
      var word = row.label.toLowerCase();
      if (value === null) show('Cleared ' + word + ' for ' + settingScopeTitle(forScope) + '.', false);
      else if (forScope !== 'session') show('Saved ' + word + ' ' + settingValueText(row, value) + ' as ' + settingScopeTitle(forScope) + '. Running sessions keep what they have until they restart.', false);
      else if (data && data.live) show('Applied ' + word + ' ' + settingValueText(row, value) + ' now, with no restart.', false);
      else if (!row.wired) show('Saved ' + word + ' ' + settingValueText(row, value) + ' for this session. ' + row.note, false);
      else show('Saved ' + word + ' ' + settingValueText(row, value) + ' for this session. It applies when the shell restarts.', false);
      pollDetail();
    }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
  }
  function chooseSetting(forId, row, value) {
    var choice = row.choices.filter(function (entry) { return entry.value === value; })[0];
    if (choice && choice.confirm) { settingsConfirming = { name: row.name, value: value, text: choice.confirm, scope: settingsScope }; if (lastDetail) renderDetail(lastDetail); return; }
    postSetting(forId, row, value, null);
  }
  function renderSettingRow(into, row, forId) {
    var box = el('div', 'setting');
    var head = el('div', 'head-line');
    head.appendChild(el('span', 'label', row.label));
    var controls = el('div', 'controls');
    var select = document.createElement('select');
    select.setAttribute('aria-label', row.label + ' for ' + settingScopeTitle(settingsScope));
    var layerValue = settingsScope === 'session' ? row.value : row.layers[settingsScope];
    if (settingsScope !== 'session') {
      var none = document.createElement('option');
      none.value = ''; none.textContent = 'not set';
      select.appendChild(none);
    }
    row.choices.forEach(function (choice) {
      var option = document.createElement('option');
      option.value = String(choice.value);
      option.textContent = settingValueText(row, choice.value) + (choice.confirm ? ' (asks to confirm)' : '');
      // A value that may not be a default stays visible but cannot be picked in the default scopes, with the reason on it.
      if (settingsScope !== 'session' && choice.notDefault) { option.disabled = true; option.title = choice.notDefault; }
      select.appendChild(option);
    });
    select.value = layerValue === undefined ? '' : String(layerValue);
    select.onchange = function () {
      var raw = select.value;
      if (raw === '') {
        if (settingsScope === 'session') return;
        postSetting(forId, row, null, null);
        return;
      }
      var picked = row.type === 'boolean' ? raw === 'true' : raw;
      chooseSetting(forId, row, picked);
    };
    controls.appendChild(select);
    if (settingsScope === 'session' && row.overridden) {
      var clear = el('button', 'secondary', 'Clear: back to ' + settingValueText(row, row.fallback) + ' (' + row.fallbackSourceText + ')');
      clear.type = 'button';
      clear.onclick = function () { clear.disabled = true; postSetting(forId, row, null, null); };
      controls.appendChild(clear);
    }
    head.appendChild(controls);
    box.appendChild(head);
    var desc = el('div', 'muted setting-desc', shortSettingDescription(row.description));
    desc.title = row.description || '';
    box.appendChild(desc);
    box.appendChild(el('div', 'muted setting-source', 'from: ' + row.sourceText + (row.from ? ' (' + row.from + ')' : '') + ' · ' + (row.apply === 'live' ? 'applies now when it can' : 'applies on restart')));
    if (settingsConfirming && settingsConfirming.name === row.name && settingsConfirming.scope === settingsScope) {
      var ask = el('div', 'confirm-box');
      ask.appendChild(el('div', '', settingsConfirming.text));
      var yes = el('button', '', 'Confirm');
      yes.type = 'button';
      yes.onclick = function () { yes.disabled = true; postSetting(forId, row, settingsConfirming.value, settingsConfirming.text); };
      var no = el('button', 'secondary', 'Cancel');
      no.type = 'button';
      no.onclick = function () { settingsConfirming = null; if (lastDetail) renderDetail(lastDetail); };
      var buttons = el('div', 'controls');
      buttons.appendChild(yes); buttons.appendChild(no);
      ask.appendChild(buttons);
      box.appendChild(ask);
    }
    if (row.pendingRestart) box.appendChild(el('div', 'effect pending', 'Waiting for a restart: the running shell has ' + settingValueText(row, row.applied) + '.'));
    var more = document.createElement('details');
    more.className = 'setting-more';
    more.appendChild(el('summary', '', 'More'));
    if (shortSettingDescription(row.description) !== (row.description || '')) more.appendChild(el('div', 'muted', row.description));
    var chain = ['built-in ' + settingValueText(row, row.layers.builtIn)];
    [['global', 'global'], ['project', 'project'], ['cli', 'this run'], ['session', 'this session']].forEach(function (pair) {
      if (row.layers[pair[0]] !== undefined) chain.push(pair[1] + ' ' + settingValueText(row, row.layers[pair[0]]));
    });
    more.appendChild(el('div', 'chain', 'Now ' + settingValueText(row, row.value) + ' \\u2014 ' + chain.join(' \\u2192 ')));
    if (!row.wired && row.note) more.appendChild(el('div', 'effect', row.note));
    if (row.apply === 'live' && row.liveNote) more.appendChild(el('div', 'effect', row.liveNote));
    box.appendChild(more);
    into.appendChild(box);
  }
  function renderSettings(into, detail) {
    var forId = detail.session.id;
    if (!controlEditable(detail)) {
      line(into, controlReadOnlyReason(detail), 'muted');
      line(into, 'What an ended session was allowed, settings included, is kept: vajra session permissions ' + detail.session.id, 'muted');
      return;
    }
    if (!controlSettings) { line(into, 'Loading settings\\u2026', 'muted'); return; }
    if (controlStatus && controlStatus.helpersOn) {
      var helpersLine = el('div', 'rowline');
      helpersLine.appendChild(el('span', '', 'This session can hand tasks to helpers.'));
      var helpersOff = el('button', 'secondary', 'Turn off helpers now');
      helpersOff.type = 'button';
      helpersOff.title = 'Stops a running helper and refuses new ones until this session ends. What you chose for other sessions stays.';
      helpersOff.onclick = function () {
        helpersOff.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/helpers-off', {}).then(function () {
          if (forId !== selectedId) return;
          show('Helpers are off for the rest of this session.', false);
          pollDetail();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      helpersLine.appendChild(helpersOff);
      into.appendChild(helpersLine);
    }
    var scopes = el('div', 'scope');
    scopes.setAttribute('role', 'group');
    scopes.setAttribute('aria-label', 'Where a change is saved');
    [['session', 'This session'], ['project', 'Project default'], ['global', 'Global default']].forEach(function (pair) {
      var button = el('button', 'secondary', pair[1]);
      button.type = 'button';
      button.setAttribute('aria-pressed', settingsScope === pair[0] ? 'true' : 'false');
      button.onclick = function () { settingsScope = pair[0]; settingsConfirming = null; if (lastDetail) renderDetail(lastDetail); };
      scopes.appendChild(button);
    });
    into.appendChild(scopes);
    line(into, 'Editing ' + settingScopeTitle(settingsScope) + '. A new session uses built-in → global → project → flags, then this session.', 'muted');
    controlSettings.settings.forEach(function (row) { renderSettingRow(into, row, forId); });
    if (controlSettings.pendingRestart) {
      var apply = el('button', '', 'Apply and restart shell');
      apply.type = 'button';
      apply.onclick = function () {
        apply.disabled = true;
        api('/api/sessions/' + encodeURIComponent(forId) + '/control/apply', {}).then(function () {
          if (forId !== selectedId) return;
          showReceipt('Restarting the shell...', 'restart', forId);
          pollDetail();
        }, function (error) { if (forId !== selectedId) return; show(error.message, true); pollDetail(); });
      };
      into.appendChild(apply);
    }
  }

  var TABS = [
    ['overview', 'Overview', renderOverview],
    ['files', 'Files', renderFiles],
    ['network', 'Network', renderNetwork],
    ['activity', 'Activity', renderActivity],
    ['settings', 'Settings', renderSettings],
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

  // Old links and callers still name the old Timeline and Commands keys: those map to the Activity
  // tab, with the matching sub-view chosen for the old Commands key.
  function openTab(name) {
    if (name === 'timeline') { activityView = 'timeline'; name = 'activity'; }
    else if (name === 'commands') { activityView = 'programs'; name = 'activity'; }
    activeTab = name;
    actionMenuOpen = false;
    timelineFilterActive = false;
    detailFocusKind = null;
    pollDetail();
  }

  // Each alert is a clear row and the way to the tab that explains it.
  function renderAttention(into, detail) {
    var session = detail.session;
    var alerts = [];
    var refused = detail.hosts.filter(function (host) { return host.denied > 0; }).length;
    if (refused) alerts.push([refused + (refused === 1 ? ' host refused' : ' hosts refused') + ' \u2014 Review in Network', 'network', 'warn']);
    if (session.deniedFileAttempts > 0) alerts.push([session.deniedFileAttempts + (session.deniedFileAttempts === 1 ? ' file attempt was blocked' : ' file attempts were blocked') + ' \u2014 Review in Files', 'files', 'blocked']);
    if (session.overload) alerts.push(['Overload ' + session.overload.level + ' \u2014 Review in Overview', 'overview', 'warn']);
    if (!alerts.length) return;
    var box = el('div', 'attention');
    alerts.forEach(function (alert) {
      var button = el('button', 'alert-row ' + alert[2], alert[0]);
      button.type = 'button';
      button.onclick = function () { actionMenuOpen = false; openTab(alert[1]); };
      box.appendChild(button);
    });
    into.appendChild(box);
  }

  // A short guide when nothing is selected (first run or an empty view): what Vajra is, how to start, and what each tab covers.
  function renderGuide(into, message) {
    var box = el('div', 'empty-guide');
    box.appendChild(el('h2', '', message));
    box.appendChild(el('p', '', 'Vajra runs a coding agent\u2019s shell inside a Linux sandbox, limited to the project and rules you allow.'));
    box.appendChild(el('p', '', 'To start one, run vajra in a project folder (or vajra claude, vajra opencode, vajra codex, or vajra run -- <command>); then pick it from the list.'));
    var tabs = el('dl', 'guide-tabs');
    [
      ['Overview', 'What the agent can do, what was blocked and what happened, in plain words.'],
      ['Files', 'Which folders and files the agent can read, change or not see, and blocked attempts.'],
      ['Network', 'Which hosts the agent can reach, and hosts it was refused.'],
      ['Activity', 'Every command, host and file change, newest first, or grouped by program.'],
      ['Settings', 'This session\u2019s settings and the defaults for new sessions.'],
    ].forEach(function (item) {
      tabs.appendChild(el('dt', '', item[0]));
      tabs.appendChild(el('dd', '', item[1]));
    });
    box.appendChild(tabs);
    into.appendChild(box);
  }

  function renderDetail(detail) {
    lastDetail = detail;
    // A rebuild replaces the box being typed in; remembering which one keeps focus and the caret
    // there, instead of losing them every couple of seconds while someone types a search.
    var focused = document.activeElement;
    if (focused && focused.dataset && focused.dataset.focusKind) detailFocusKind = focused.dataset.focusKind;
    // A poll keeps the place being read; another session or tab starts at its top.
    var place = detail ? detail.session.id + ' ' + activeTab : '';
    var detailScroll = place === detailPlace ? detailEl.scrollTop : 0;
    detailPlace = place;
    detailEl.replaceChildren();
    if (!detail) {
      var emptyText;
      if (sessions.length === 0) {
        emptyText = 'No sessions yet.';
      } else if (viewSessions().length === 0) {
        // Nothing is selected because the shown view holds nothing: name the other view instead of asking for a selection that cannot be made.
        emptyText = listView === 'sessions'
          ? 'No sessions. Switch to Commands to see your one-off commands.'
          : 'No command sessions. Switch to Sessions to see your agents and plain shells.';
      } else {
        emptyText = 'Select a session.';
      }
      renderGuide(detailEl, emptyText);
      return;
    }
    var session = detail.session;
    var card = el('section', 'session-card');
    var head = el('div'); head.id = 'detail-head';
    var titleEl = el('h2', '', session.name || baseName(session.project) || session.id);
    titleEl.id = 'detail-title';
    head.appendChild(titleEl);
    head.appendChild(el('span', 'badge ' + session.state, session.state));
    card.appendChild(head);
    var meta = el('div', 'session-meta');
    if (session.project) {
      var projectEl = el('span', 'project-name', baseName(session.project));
      projectEl.title = session.project;
      meta.appendChild(projectEl);
    }
    var startedClock = clockTime(session.startedAt);
    var duration = durationText(session.durationMs);
    if (startedClock) {
      meta.appendChild(el('span', '', 'started ' + startedClock + (duration ? ' \u00b7 ' + duration : '')));
    }
    if (session.network) {
      var networkChip = el('span', 'chip network-chip', session.network + ' network');
      networkChip.title = 'Network mode';
      meta.appendChild(networkChip);
    }
    if (meta.children.length) card.appendChild(meta);
    var actions = el('div', 'actions');
    renderRestartBox(actions, session);
    renderStopBox(actions, session);
    renderSessionMenu(actions, session);
    card.appendChild(actions);
    if (confirmRemoveFor === session.id) renderRemoveConfirm(card, session);
    detailEl.appendChild(card);
    renderControlBanners(detailEl, detail);
    renderDelegation(detailEl, detail);
    renderHelperRuns(detailEl, detail);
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
    if (detail.truncated) line(detailEl, 'Some lists were cut to fit; run vajra activity show for the full record.', 'muted');
    detailEl.scrollTop = detailScroll;
  }

  function pollDetail() {
    if (dashboardStopped) return Promise.resolve();
    if (authFailed) return Promise.resolve();
    if (!selectedId) { renderDetail(null); return; }
    var id = selectedId;
    // The selection changed since the last poll: start its control state again before asking again.
    if (id !== controlSessionId) resetControlState(id);
    var summary = null;
    sessions.forEach(function (session) { if (session.id === id) summary = session; });
    var running = !!summary && summary.state === 'running' && !summary.headless;
    // A session with no control socket (headless, an older build) is simply not controllable: its
    // status answer fails and is remembered as the reason, not shown as a page error.
    function controlView(suffix) {
      return api('/api/sessions/' + encodeURIComponent(id) + '/control' + suffix).then(function (data) { return { data: data }; }, function (error) { return { error: error }; });
    }
    var statusView = running ? controlView('/status') : Promise.resolve(null);
    var networkView = running ? controlView('/network') : Promise.resolve(null);
    // The rights tree needs the folders the user has opened (the root always); asking for them only
    // while the Files tab is showing keeps every other poll to the status and network answers.
    var listPaths = running && activeTab === 'files'
      ? Object.keys(controlExpanded).filter(function (path) { return controlExpanded[path]; })
      : [];
    if (running && activeTab === 'files' && listPaths.indexOf('') < 0) listPaths.unshift('');
    var listViews = listPaths.map(function (path) {
      return api('/api/sessions/' + encodeURIComponent(id) + '/control/list?path=' + encodeURIComponent(path)).then(function (data) { return { path: path, data: data }; }, function (error) { return { path: path, error: error }; });
    });
    // A search typed above the tree is asked for on each poll while it is shown, so its folders stay
    // as current as the ones the user opened (an edit or a new file shows up the same way).
    var findNeedle = running && activeTab === 'files' ? treeSearch.trim() : '';
    var findView = findNeedle !== '' ? controlView('/find?q=' + encodeURIComponent(findNeedle)) : Promise.resolve(null);
    // The Settings tab asks for its own answer, and only while it is showing.
    var settingsView = running && activeTab === 'settings' ? controlView('/settings') : Promise.resolve(null);
    // The project-wide rule summary feeds both the Files tab and the Overview's "What the agent can do" card.
    var rulesShown = activeTab === 'files' || activeTab === 'overview';
    var rulesView = running && rulesShown ? controlView('/rules') : Promise.resolve(null);
    var requests = [api('/api/sessions/' + encodeURIComponent(id)), statusView, networkView].concat(listViews).concat([findView, rulesView, settingsView]);
    return Promise.all(requests).then(function (results) {
      // A late answer for a session that is no longer selected must not overwrite the one now shown:
      // the poll that follows the switch is already asking for the new session.
      if (id !== selectedId) return;
      if (running) {
        var statusResult = results[1];
        if (statusResult && statusResult.data) {
          controlStatus = statusResult.data;
          controlAvailable = true;
          controlUnavailable = null;
        } else {
          controlStatus = null;
          controlAvailable = false;
          controlUnavailable = statusResult && statusResult.error ? statusResult.error.message : 'it did not answer';
        }
        var networkResult = results[2];
        controlNetwork = networkResult && networkResult.data ? networkResult.data : null;
        var listsError = null;
        var listEnd = 3 + listViews.length;
        results.slice(3, listEnd).forEach(function (result) {
          if (result.data) controlLists[result.path] = result.data;
          else if (result.error) {
            listsError = result.error.message;
            if (result.path === '') delete controlLists[''];
          }
        });
        controlListsError = listsError;
        var findResult = results[listEnd];
        if (findNeedle !== '') {
          if (findResult && findResult.data) {
            var folders = findResult.data.folders || {};
            Object.keys(folders).forEach(function (path) { controlLists[path] = { entries: folders[path] }; });
            controlFind = { needle: findNeedle, matches: findResult.data.matches || [], truncated: findResult.data.truncated === true };
            controlFindError = null;
          } else {
            controlFindError = findResult && findResult.error ? findResult.error.message : 'no answer';
          }
        }
        var rulesResult = results[listEnd + 1];
        if (rulesShown) {
          if (rulesResult && rulesResult.data) {
            controlRules = rulesResult.data;
            controlRulesError = null;
          } else {
            controlRules = null;
            controlRulesError = rulesResult && rulesResult.error ? rulesResult.error.message : 'no rules answer';
          }
        }
        var settingsResult = results[results.length - 1];
        controlSettings = settingsResult && settingsResult.data ? settingsResult.data : (activeTab === 'settings' ? controlSettings : null);
      } else {
        controlStatus = null;
        controlNetwork = null;
        controlSettings = null;
        controlRules = null;
        controlRulesError = null;
        controlAvailable = false;
        controlUnavailable = null;
      }
      if (bannerKind === 'detail') { banner.hidden = true; bannerKind = null; }
      settleReceipt(true);
      renderDetail(results[0]);
    }, function (error) {
      if (authFailed) return;
      if (id !== selectedId) return;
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
    if (dashboardStopped) return Promise.resolve();
    if (authFailed) return Promise.resolve();
    if (skipTicks > 0) { skipTicks--; return Promise.resolve(); }
    // Until the one login exchange has handed over the second secret there is nothing to poll with: a fragment token retries the login here (each interval tick is a retry), and with neither token nor secret this tab was never logged in, which the plain message says once instead of polling a refused credential forever.
    if (!secret) {
      if (loginToken) return attemptLogin().then(function (data) { return data && !authFailed ? pollSessions() : null; });
      rejectAuth();
      return Promise.resolve();
    }
    return api('/api/sessions').then(function (data) {
      connFailures = 0;
      skipTicks = 0;
      serverUp = true;
      hideConnectionBanner();
      sessions = data.sessions || [];
      // The poll replaces the list but not the chosen view: a selection that is gone, or was never in this view, is replaced from within the view.
      ensureSelectionInView();
      // An open removal confirmation survives this poll while its sessions are still there; one whose record is gone is dropped.
      if (confirmRemoveFor !== null && !sessions.some(function (session) { return session.id === confirmRemoveFor; })) confirmRemoveFor = null;
      if (confirmRemoveAllIds !== null) {
        confirmRemoveAllIds = confirmRemoveAllIds.filter(function (id) { return sessions.some(function (session) { return session.id === id; }); });
        if (!confirmRemoveAllIds.length) confirmRemoveAllIds = null;
      }
      renderList();
      settleReceipt(false);
      pollSystem();
      return pollDetail();
    }, function (error) {
      if (authFailed) return;
      markSystemStale();
      connFailures += 1;
      serverUp = false;
      skipTicks = Math.min(Math.pow(2, connFailures) - 1, 15);
      show(connectionText(error), true, 'connection');
      setStatus('Connection lost \\u2014 retrying\\u2026', 'error');
    });
  }

  setupDashboardStop();
  pollSessions();
  pollTimer = setInterval(pollSessions, 2000);
})();
</script></body></html>`
}
