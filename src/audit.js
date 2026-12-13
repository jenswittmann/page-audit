/**
 * page-audit: audit one or more web pages and write a German Markdown report.
 *
 *   page-audit <page> [<page> ...] [--base URL] [--sitemap URL [--filter TEXT]] [--rules file.json]
 *              [--root SELECTOR] [--out report.md] [--no-spell] [--no-html] [--no-sa11y] [--no-links]
 *
 * <page> is a full URL, or a path (/de/about) that is added to --base / AUDIT_BASE_URL.
 *
 * Checks (the editable parts are in rules/default.json, extend them with --rules):
 *   1. structure   H1, heading levels, table of contents, thin content, empty elements,
 *                  list items with blank lines, links split in two, internal links that 404
 *   2. writing     regex rules, link texts, full URLs as link text, quotation marks
 *   3. Sa11y       accessibility checker, injected from the npm package (no contrast check)
 *   4. spelling    LanguageTool (brew install languagetool), minus ignore list
 *   5. HTML        W3C Nu validator (brew install vnu), split into errors in the content
 *                  area and outside it (template)
 * Exit code 1 if a check reports an error.
 */
const { chromium } = require('playwright');
const { execFileSync, spawnSync } = require('child_process');
const { injectSa11y } = require('./sa11y');
const { linkFindings } = require('./links');
const fs = require('fs');
const os = require('os');
const path = require('path');

// rules: the defaults, extended by --rules (text rules are merged by id, word lists are appended, other keys replaced)
const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', 'default.json'), 'utf8'));
function mergeRules(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (k.startsWith('_')) continue;
    if (k === 'text') out.text = [...base.text.filter((r) => !v.some((x) => x.id === r.id)), ...v];
    else if (k === 'linkTexts') out.linkTexts = { ...base.linkTexts, ...v, bad: [...base.linkTexts.bad, ...(v.bad || [])] };
    else if (k === 'spelling') out.spelling = { ...base.spelling, ...v, ignoreWords: [...base.spelling.ignoreWords, ...(v.ignoreWords || [])], disableRules: [...base.spelling.disableRules, ...(v.disableRules || [])] };
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { ...base[k], ...v };
    else out[k] = v;
  }
  return out;
}
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args.splice(i, 2)[1]; };
const flag = (name) => { const i = args.indexOf(name); if (i === -1) return false; args.splice(i, 1); return true; };
const base = (opt('--base') || process.env.AUDIT_BASE_URL || '').replace(/\/$/, '');
const outFile = opt('--out');
const sitemapUrl = opt('--sitemap');
const sitemapFilter = opt('--filter');
const rulesFile = opt('--rules');
const rootSelector = opt('--root') || 'main';
const pdfFile = opt('--pdf');
const theme = opt('--theme');
const footerText = opt('--footer');
const onlyFindings = flag('--only-findings');
const byTopic = flag('--by-topic');
const noSpell = flag('--no-spell');
const noHtml = flag('--no-html');
const noSa11y = flag('--no-sa11y');
const noLinks = flag('--no-links');
const rules = rulesFile ? mergeRules(defaults, JSON.parse(fs.readFileSync(rulesFile, 'utf8'))) : defaults;
let targets = args.filter((a) => !a.startsWith('--'));
const extraSa11y = opt('--sa11y-script');
const sa11yParam = opt('--sa11y-param');
const USAGE = 'Aufruf: page-audit <Seite> [...] [--base URL] [--sitemap URL [--filter TEXT]] [--rules datei.json] [--root SELEKTOR] [--sa11y-script datei.js | --sa11y-param NAME] [--out bericht.md] [--pdf bericht.pdf [--theme datei.css] [--footer TEXT]] [--only-findings] [--by-topic] [--no-spell] [--no-html] [--no-sa11y] [--no-links]';

const toUrl = (t) => /^https?:\/\//.test(t) ? t : base + (t.startsWith('/') ? t : '/' + t);
const ICON = { error: '❌', warning: '⚠️', info: 'ℹ️' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ---- in-page collection (runs in the browser) ---------------------------------------------
async function collect(page) {
  return page.evaluate((cfg) => {
    const main = document.querySelector(cfg.root) || document.body;
    const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
    const headings = [...main.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) => ({ level: +h.tagName[1], id: h.id, text: text(h) }));
    const tocTitle = cfg.tocId ? main.querySelector('#' + cfg.tocId) : null;
    const tocLinks = tocTitle ? [...tocTitle.closest('nav').querySelectorAll('a[href]')].map((a) => ({ href: a.getAttribute('href'), text: text(a) })) : [];
    const links = [...main.querySelectorAll('a[href]')].map((a) => ({ text: text(a), href: a.getAttribute('href'), blank: a.target === '_blank' }));
    // internal links, resolved by the browser (so a <base> tag counts), without the #fragment
    const internalLinks = [...main.querySelectorAll('a[href]')]
      .map((a) => ({ url: a.href.split('#')[0], text: text(a) }))
      .filter((l) => l.url.startsWith(location.origin + '/'));

    // text blocks for spelling and regex rules: own text of p/li/headings/captions/alt
    const blocks = [];
    main.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,figcaption,summary,dt,dd,td,th,blockquote').forEach((el) => {
      if ((cfg.tocId && el.closest('#' + cfg.tocId)) || el.closest('nav')) return;
      const clone = el.cloneNode(true);
      clone.querySelectorAll('ul,ol,table,details,figure').forEach((n) => n.remove());
      clone.querySelectorAll('br').forEach((br) => br.replaceWith(' '));
      const t = clone.textContent.replace(/\s+/g, ' ').trim();
      if (t) blocks.push({ tag: el.tagName.toLowerCase(), text: t });
    });
    main.querySelectorAll('img[alt]').forEach((img) => { if (img.alt.trim()) blocks.push({ tag: 'img-alt', text: img.alt.trim() }); });

    return {
      title: document.title,
      lang: document.documentElement.lang,
      description: !!document.querySelector('meta[name=description]'),
      headings, tocFound: !!tocTitle,
      // pages built from modules/sections never have a table of contents: structure.noTocSelector marks them
      noToc: !!(cfg.noTocSelector && main.querySelector(cfg.noTocSelector)),
      tocLinks, links, internalLinks, blocks,
      // list items that end in a line break or contain two in a row: the editor shows them as a blank line inside the list
      blankLineItems: [...main.querySelectorAll('li')].filter((li) => {
        const c = li.cloneNode(true);
        c.querySelectorAll('ul,ol').forEach((n) => n.remove());
        return /(<br\s*\/?>\s*){2,}|<br\s*\/?>\s*$/i.test(c.innerHTML);
      }).map((li) => text(li).slice(0, 60)),
      // paragraphs used as vertical space: only breaks/nbsp, or a break at the start or end, or two breaks in a row
      spacingParagraphs: [...main.querySelectorAll('p')].filter((p) => !p.closest('li,nav') && !p.querySelector('img,svg,iframe')).map((p) => {
        const h = p.innerHTML.replace(/&nbsp;|\u00a0/g, ' ').trim();
        const kind = /^(\s|<br\s*\/?>)*$/i.test(h) ? 'empty' : /^<br\s*\/?>/i.test(h) ? 'leading' : /<br\s*\/?>\s*$/i.test(h) ? 'trailing' : /(<br\s*\/?>\s*){2,}/i.test(h) ? 'double' : '';
        return kind && { kind, text: text(p).slice(0, 60) };
      }).filter(Boolean),
      // accordions (details) that are open on load
      openDetails: [...main.querySelectorAll('details[open]')].map((d) => text(d.querySelector('summary') || d).slice(0, 60)),
      emptyBlocks: main.querySelectorAll(cfg.emptySelector).length,
      // two links in a row with the same target and nothing between them: one link that broke in two
      splitLinks: [...main.querySelectorAll('a[href]')].filter((a) => {
        const n = a.nextSibling;
        return n && n.nodeType === 1 && n.tagName === 'A' && n.getAttribute('href') === a.getAttribute('href');
      }).map((a) => text(a) + ' + ' + text(a.nextSibling)),
      words: main.innerText.split(/\s+/).filter(Boolean).length,
      counts: {
        lists: main.querySelectorAll('ul,ol').length,
        images: main.querySelectorAll('img').length,
        externalLinks: main.querySelectorAll('a[target=_blank]').length,
      },
    };
  }, { ...rules.structure, root: rootSelector });
}

async function sa11yResults(page) {
  // Sa11y runs on its own after load; wait until its result count stops changing
  await page.waitForFunction(() => typeof sa11y !== 'undefined' && sa11y.results, null, { timeout: 20000 }).catch(() => {});
  let last = -1, stable = 0;
  for (let i = 0; i < 30 && stable < 3; i++) {
    await sleep(700);
    const n = await page.evaluate(() => (typeof sa11y !== 'undefined' && sa11y.results ? sa11y.results.length : -1));
    stable = n === last && n >= 0 ? stable + 1 : 0;
    last = n;
  }
  return page.evaluate(() => {
    if (typeof sa11y === 'undefined') return null;
    return sa11y.results
      .filter((r) => r.type === 'error' || r.type === 'warning')
      .map((r) => ({
        type: r.type,
        test: r.test || 'CUSTOM',
        message: (r.content && r.content.textContent ? r.content.textContent : String(r.content || '')).replace(/\s+/g, ' ').trim(),
        element: r.element ? r.element.tagName.toLowerCase() + ': ' + r.element.textContent.replace(/\s+/g, ' ').trim().slice(0, 100) : '',
      }));
  });
}

// ---- checks (run in node) -----------------------------------------------------------------
function structureFindings(d) {
  const f = [];
  const add = (severity, message, rule) => f.push({ severity, message, rule });
  const h1 = d.headings.filter((h) => h.level === 1);
  if (h1.length !== 1) add('error', `${h1.length} H1-Überschriften gefunden, erwartet genau eine.`, 'h1');
  d.headings.forEach((h) => { if (!h.text) add('error', `Leere Überschrift (H${h.level}).`, 'heading-empty'); });
  let prev = 0;
  for (const h of d.headings) {
    if (prev && h.level > prev + 1) add('error', `Überschriftenebene übersprungen: H${prev} → H${h.level} („${h.text.slice(0, 50)}“).`, 'heading-skip');
    prev = h.level;
  }
  const contentH2 = d.headings.filter((h) => h.level === 2 && h.id !== rules.structure.tocId);
  if (rules.structure.tocId && contentH2.length >= rules.structure.tocMinH2 && !d.tocFound && !d.noToc && rules.structure.tocId) add('warning', `Kein Inhaltsverzeichnis, obwohl ${contentH2.length} H2-Abschnitte vorhanden sind.`, 'toc-missing');
  if (d.tocFound) {
    const ids = new Set(d.headings.map((h) => h.id));
    d.tocLinks.forEach((l) => { const id = l.href.split('#')[1]; if (!id || !ids.has(id)) add('error', `Inhaltsverzeichnis-Link „${l.text}“ führt ins Leere.`, 'toc-broken'); });
    const linked = new Set(d.tocLinks.map((l) => l.href.split('#')[1]));
    contentH2.filter((h) => h.id && !linked.has(h.id)).forEach((h) => add('warning', `H2 „${h.text}“ fehlt im Inhaltsverzeichnis.`, 'toc-incomplete'));
  }
  if (d.tocFound && d.tocLinks.length > rules.structure.tocMaxEntries) {
    const h3 = d.headings.filter((h) => h.level === 3).length;
    add('warning', `Inhaltsverzeichnis mit ${d.tocLinks.length} Einträgen (empfohlen: höchstens ${rules.structure.tocMaxEntries}). Vorschlag: verwandte H2-Abschnitte zusammenfassen und die Feinteile als H3 darunter setzen (H3 steht nicht im Verzeichnis${h3 ? `, aktuell ${h3} H3 auf der Seite` : ''}).`, 'toc-long');
  }
  const seen = new Map();
  contentH2.forEach((h) => seen.set(h.text, (seen.get(h.text) || 0) + 1));
  seen.forEach((n, t) => { if (n > 1) add('warning', `Überschrift „${t}“ kommt ${n}× vor.`, 'heading-duplicate'); });
  if (d.words < rules.structure.minWords) add('warning', `Sehr wenig Inhalt: ${d.words} Wörter (Platzhalter?).`, 'thin-content');
  // a long page with fewer H2 than tocMinH2 gets no table of contents: the sections are missing, not just the list
  if (rules.structure.tocId && d.words >= (rules.structure.tocMinWords ?? 300) && contentH2.length < rules.structure.tocMinH2 && !d.noToc) {
    const h3 = d.headings.filter((h) => h.level === 3).length;
    add('warning', `${d.words} Wörter, aber nur ${contentH2.length} H2-Abschnitt(e): ohne mindestens ${rules.structure.tocMinH2} H2 gibt es kein Inhaltsverzeichnis${h3 ? ` (${h3} H3 vorhanden: die oberste Ebene als H2 setzen?)` : ''}. Text in Abschnitte mit H2 gliedern.`, 'toc-thin');
  }
  if (d.spacingParagraphs.length) {
    const n = (k) => d.spacingParagraphs.filter((x) => x.kind === k).length;
    const parts = [['empty', 'leere(r) Absatz/Absätze'], ['leading', 'Absatz/Absätze mit Umbruch am Anfang'], ['trailing', 'Absatz/Absätze mit Umbruch am Ende'], ['double', 'Absatz/Absätze mit doppeltem Umbruch']].filter(([k]) => n(k)).map(([k, l]) => `${n(k)} ${l}`);
    add('warning', `Abstand durch Leerzeilen erzeugt (${parts.join(', ')}): stattdessen H3-Zwischenüberschriften, getrennte Absätze oder eine eigene Abstandseinstellung nutzen, z. B. bei „${d.spacingParagraphs[0].text}“.`, 'spacing-break');
  }
  if (d.blankLineItems.length) add('warning', `${d.blankLineItems.length} Listenpunkt(e) mit Leerzeile (Zeilenumbruch am Ende oder doppelt): in der Liste den überzähligen Umbruch (Shift+Enter) entfernen, z. B. bei „${d.blankLineItems[0]}“.`, 'list-blank-line');
  if (d.splitLinks.length) add('warning', `${d.splitLinks.length} Link(s) in zwei Teile zerbrochen (gleiches Ziel, direkt hintereinander): im Editor den ganzen Namen markieren und den Link neu setzen, z. B. „${d.splitLinks[0].slice(0, 70)}“.`, 'link-split');
  if (d.openDetails.length > 1) add('warning', `${d.openDetails.length} Akkordeons sind beim Laden geöffnet (${d.openDetails.join(', ')}): empfohlen ist höchstens eines.`, 'accordion-open');
  if (d.emptyBlocks) add('warning', `${d.emptyBlocks} leere(s) Element(e) im Fließtext.`, 'empty-element');
  if (!d.description) add('info', 'Keine Meta-Beschreibung (meta name="description", ca. 120–155 Zeichen).', 'meta-description');
  if (rules.structure.expectedLang && d.lang !== rules.structure.expectedLang) add('warning', `Sprache der Seite ist „${d.lang}“, erwartet „${rules.structure.expectedLang}“.`, 'lang');
  return f;
}

function principleFindings(d) {
  const f = [];
  const seen = new Set();
  for (const b of d.blocks) {
    for (const r of rules.text) {
      const re = new RegExp(r.pattern, r.flags || 'g');
      for (const m of b.text.matchAll(re)) {
        const key = r.id + m[0];
        if (seen.has(key)) continue;
        seen.add(key);
        f.push({ severity: r.severity, message: `${r.message} → „${clean(m[0])}“`, rule: r.id, match: clean(m[0]), hint: r.message });
      }
    }
  }
  f.push(...quoteFindings(d));
  const bad = new Set(rules.linkTexts.bad);
  const flagged = new Set();
  d.links.forEach((l) => {
    const t = l.text.toLowerCase().replace(/[.:!]+$/, '');
    if (bad.has(t) && !flagged.has(t + l.href)) { flagged.add(t + l.href); f.push({ severity: rules.linkTexts.severity, message: `${rules.linkTexts.message} → „${l.text}“ (${l.href.slice(0, 60)})`, rule: 'link-text', match: l.text, href: l.href }); }
  });
  // Link text that is itself a full URL: screenreaders spell it out character by character.
  const urlFlagged = new Set();
  d.links.forEach((l) => {
    const t = l.text.trim();
    if (!/^(https?:\/\/|www\.)\S+$/i.test(t) || urlFlagged.has(t + l.href)) return;
    urlFlagged.add(t + l.href);
    let host = t;
    try { host = new URL(/^www\./i.test(t) ? 'https://' + t : t).hostname.replace(/^www\./, ''); } catch {}
    const href = l.href.slice(0, 80);
    f.push({
      severity: 'warning',
      message: `Volle URL als Linktext: „${t.slice(0, 70)}“. Besser einen sprechenden Namen verwenden, z. B. \`<a href="${href}">Website von ${host}</a>\` (oder den Namen der Seite bzw. des Dokuments).`,
      rule: 'link-url-text',
      match: t,
      href: l.href,
    });
  });
  return f;
}

// Quotation marks that are open, mixed or in the wrong style. A tool can convert straight quotes
// pair by pair, but it cannot guess the missing half of a broken pair, so this is for editors.
function quoteFindings(d) {
  const q = rules.quotes;
  if (!q) return [];
  const de = d.lang === 'de';
  const f = [];
  const seen = new Set();
  const count = (t, re) => (t.match(re) || []).length;
  const add = (id, message, t, i) => {
    const context = clean(t.slice(Math.max(0, i - 35), i + 36));
    if (seen.has(id + context)) return;
    seen.add(id + context);
    f.push({ severity: q.severity, message: `${message} → „…${context}…“`, rule: id, match: '…' + context + '…', hint: message });
  };
  for (const b of d.blocks) {
    const t = b.text;
    const straight = [...t.matchAll(/"/g)].map((m) => m.index);
    // German: „ opens, “ closes. English: “ opens, ” closes. A “…” pair in German text is the English style.
    const englishPairs = de ? count(t, /“[^“”„]+”/g) : 0;
    const opening = count(t, de ? /„/g : /“/g) + englishPairs;
    const closing = count(t, de ? /[“”]/g : /”/g) - englishPairs;
    if (englishPairs) add('quote-english', q.english, t, t.search(/“[^“”„]+”/));
    if (straight.length % 2 && !opening && !closing) add('quote-unpaired', q.unpaired, t, straight.at(-1));
    if (straight.length && (opening || closing)) add('quote-mixed', q.mixed, t, straight[0]);
    if (!straight.length && opening !== closing) {
      const re = opening > closing ? (de ? /„(?!.*„)/s : /“(?!.*“)/s) : (de ? /[“”]/ : /”/);
      add('quote-unbalanced', `${q.unbalanced} (${opening} öffnend, ${closing} schließend)`, t, Math.max(0, t.search(re)));
    }
  }
  return f;
}

// HTML validation of the served page with the Nu validator.
async function htmlCheck(page, url) {
  const tmp = path.join(os.tmpdir(), `audit-${process.pid}.html`);
  try {
    // read-only request through Playwright: neither node's fetch nor the API context trusts the local development certificate
    const res = await page.request.get(url, { ignoreHTTPSErrors: true });
    const html = await res.text();
    fs.writeFileSync(tmp, html);
    const lines = html.split('\n');
    const mainStart = lines.findIndex((l) => /<main(?![\w-])/.test(l)) + 1;
    const mainEnd = lines.findIndex((l, i) => i + 1 >= mainStart && l.includes('</main')) + 1;
    // vnu prints its JSON to stderr and exits with 1 when it found errors, so read both streams
    const run = spawnSync('vnu', ['--filterpattern', rules.html.ignore, '--format', 'json', tmp], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (run.error) return { error: 'vnu nicht verfügbar (brew install vnu): ' + run.error.message, items: [] };
    const out = (run.stdout || '') + (run.stderr || '');
    if (!out.includes('{')) return { error: 'vnu lieferte keine Ausgabe: ' + out.slice(0, 200), items: [] };
    const json = JSON.parse(out.slice(out.indexOf('{')));
    const items = json.messages
      .filter((m) => m.type === 'error' || (m.type === 'info' && m.subType === 'warning'))
      .map((m) => ({
        severity: m.type === 'error' ? 'error' : 'warning',
        message: m.message.replace(/\s+/g, ' ').replace(/ \(Suppressing further errors from this subtree\.\)/, ''),
        line: m.lastLine,
        // a stray end tag right at the edge of <main> is an unbalanced wrapper in the template, not content
        scope: m.lastLine >= mainStart && m.lastLine <= mainEnd && !(/^Stray end tag/.test(m.message) && (m.lastLine <= mainStart + 3 || m.lastLine >= mainEnd - 3)) ? 'content' : 'template',
        extract: clean(m.extract || '').replace(/`/g, "'").slice(0, 110),
        fatal: m.subType === 'fatal',
      }));
    return { items };
  } catch (e) {
    return { error: 'HTML-Prüfung fehlgeschlagen: ' + e.message, items: [] };
  } finally { fs.rmSync(tmp, { force: true }); }
}
function groupHtml(items) {
  const g = new Map();
  for (const i of items) {
    const key = i.scope + '|' + i.severity + '|' + i.message;
    if (!g.has(key)) g.set(key, { ...i, n: 0, lines: [] });
    const e = g.get(key); e.n++; if (e.lines.length < 4) e.lines.push(i.line);
  }
  return [...g.values()].sort((a, b) => (a.severity === b.severity ? b.n - a.n : a.severity === 'error' ? -1 : 1));
}

function spelling(d) {
  const tmp = path.join(os.tmpdir(), `audit-${process.pid}.txt`);
  const blocks = d.blocks.filter((b) => b.tag !== 'summary' || b.text.length > 1);
  const text = blocks.map((b) => b.text).join('\n\n');
  fs.writeFileSync(tmp, text);
  const starts = []; let pos = 0;
  blocks.forEach((b) => { starts.push(pos); pos += b.text.length + 2; });
  let json;
  try {
    const out = execFileSync('languagetool', ['-l', rules.spelling.language, '--json', '-d', rules.spelling.disableRules.join(','), tmp], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    json = JSON.parse(out.slice(out.indexOf('{')));
  } catch (e) {
    return { error: 'LanguageTool nicht verfügbar (brew install languagetool): ' + e.message.split('\n')[0], items: [] };
  } finally { fs.rmSync(tmp, { force: true }); }
  const ignore = new Set(rules.spelling.ignoreWords.map((w) => w.toLowerCase()));
  const items = [];
  for (const m of json.matches) {
    const word = text.substr(m.offset, m.length);
    if (ignore.has(word.toLowerCase())) continue;
    // acronyms and abbreviations (SERA, NfL, ABl.) are rarely typos
    if (/^[A-ZÄÖÜ][A-Za-zÄÖÜäöü]{0,4}\d*$/.test(word) && word.length <= 5 && /[A-ZÄÖÜ].*[A-ZÄÖÜ]|^[A-Z][a-z]{0,2}[A-Z]/.test(word)) continue;
    // known issue types only: skip pure style hints
    const issue = m.rule.issueType;
    if (!['misspelling', 'grammar', 'typographical', 'duplication', 'inconsistency'].includes(issue)) continue;
    let bi = 0; while (bi + 1 < starts.length && starts[bi + 1] <= m.offset) bi++;
    if (items.some((i) => i.word === word && i.rule === m.rule.id)) continue;
    items.push({ word, issue, rule: m.rule.id, message: m.message, suggestions: m.replacements.slice(0, 3).map((r) => r.value), context: blocks[bi].text.slice(Math.max(0, m.offset - starts[bi] - 30), m.offset - starts[bi] + m.length + 30) });
  }
  return { items };
}

// ---- report -------------------------------------------------------------------------------
const SA11Y_LABEL = {
  LINK_NEW_TAB: 'Link öffnet neuen Tab ohne Hinweis im Linktext',
  LINK_URL: 'Der Linktext ist selbst eine URL. Screenreader lesen sie Zeichen für Zeichen vor, besser ist ein sprechender Text (z. B. Name der Seite oder des Formulars)',
  LINK_FILE_EXT: 'Link auf Datei ohne Dateityp im Linktext',
  QA_PDF: 'PDF verlinkt: Barrierefreiheit der Datei prüfen',
  LINK_IDENTICAL_NAME: 'Gleicher Linktext, unterschiedliche Ziele. Empfehlung: den Link nur einmal setzen oder die weiteren Links umbenennen, damit Screenreader-Nutzende die Ziele unterscheiden können',
  DUPLICATE_TITLE: 'title-Attribut wiederholt den Linktext',
  LINK_SMS: 'Link nur mit Symbol/ohne Text',
  IMAGE_ALT_MISSING: 'Bild ohne Alt-Text',
  HEADING_EMPTY: 'Leere Überschrift',
  HEADING_SKIPPED_LEVEL: 'Überschriftenebene übersprungen',
  QA_BAD_LINK: 'Fehlerhafter Link',
  CUSTOM: 'Zusatzprüfung',
};
// Linktext + Dateityp: steht am Ende schon eine Klammer, kommt der Typ mit
// Semikolon hinein („… (Eltern, Schule; PDF)“), sonst wird „ (PDF)“ angehängt
function withFileType(text, type) {
  const t = text.trim();
  return /\([^()]*\)$/.test(t) ? t.replace(/\)$/, '; ' + type + ')') : t + ' (' + type + ')';
}
// Besser-Vorschlag für Links, deren Text eine URL ist: Titel der Zielseite (ohne
// Seitennamen-Zusatz wie „- Berlin.de“), sonst ein Platzhalter
async function titleOf(url) {
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0 (audit)' } });
    const html = (await res.text()).slice(0, 300000);
    const strip = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    let t = h1 ? strip(h1[1]) : '';
    if (!t) { const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i); t = m ? strip(m[1]) : ''; }
    const brand = new URL(url).hostname.replace(/^www\./, '').split('.')[0].toLowerCase();
    const parts = t.split(/\s+[-–|]\s+/);
    if (parts.length > 1 && parts.at(-1).toLowerCase().includes(brand)) parts.pop();
    return parts.join(' – ').trim() || null;
  } catch { return null; }
}
async function urlLinkSuggestions(data, snippets) {
  const out = [];
  for (const s of snippets) {
    const l = data.links.find((x) => /^https?:\/\//.test(x.text) && x.text.startsWith(s.trim()));
    if (!l) continue;
    out.push({ now: l.text, better: (await titleOf(l.href)) || '<Name der Zielseite oder des Formulars>' });
  }
  return out;
}
function identicalLinks(data) {
  const byText = new Map();
  for (const l of data.links) {
    const key = l.text.trim();
    if (!key) continue;
    if (!byText.has(key)) byText.set(key, new Set());
    byText.get(key).add(l.href.replace(/^https?:\/\/[^/]*\/de\/[^#]*(?=#)/, ''));
  }
  return [...byText].filter(([, hrefs]) => hrefs.size > 1).map(([text, hrefs]) => ({ text, hrefs: [...hrefs] }));
}
function fileLinkSuggestions(data, snippets) {
  const out = [];
  for (const s of snippets) {
    const l = data.links.find((x) => x.text.startsWith(s.trim()) && /\.(pdf|zip|docx?|xlsx?|pptx?)(?:[?#]|$)/i.test(x.href));
    if (!l) continue;
    const type = l.href.match(/\.(pdf|zip|docx?|xlsx?|pptx?)(?:[?#]|$)/i)[1].toUpperCase();
    out.push({ now: l.text, better: withFileType(l.text, type) });
  }
  return out;
}
function groupSa11y(list) {
  const g = new Map();
  for (const r of list) {
    const key = r.test + '|' + r.type + (r.test === 'CUSTOM' ? '|' + r.message : '');
    if (!g.has(key)) g.set(key, { ...r, n: 0, els: [], all: [] });
    const e = g.get(key); e.n++; if (r.element) e.all.push(r.element.replace(/^[a-z0-9]+: /, '')); if (e.els.length < 3 && r.element) e.els.push(r.element.replace(/^[a-z0-9]+: /, ''));
  }
  const short = (m) => (m.split(/(?<=[.!?])\s/)[0] || m).slice(0, 160);
  return [...g.values()].map((e) => ({ ...e, label: e.test === 'CUSTOM' ? e.message.slice(0, 320) : SA11Y_LABEL[e.test] || short(e.message) })).sort((a, b) => (a.type === b.type ? b.n - a.n : a.type === 'error' ? -1 : 1));
}

(async () => {
  if (sitemapUrl) {
    const xml = await (await fetch(sitemapUrl)).text();
    const found = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim()).filter((u) => !sitemapFilter || u.includes(sitemapFilter));
    targets = [...new Set([...targets, ...found])];
  }
  if (!targets.length) { console.error(USAGE); process.exit(2); }
  if (targets.some((t) => !/^https?:\/\//.test(t)) && !base) { console.error('Für Pfade ohne Domain wird --base (oder AUDIT_BASE_URL) gebraucht.\n' + USAGE); process.exit(2); }
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, bypassCSP: true });
  let results = [];
  const linkCache = new Map();
  for (const t of targets) {
    const url = toUrl(t);
    const page = await context.newPage();
    // --sa11y-param: the site loads its own Sa11y (with its own custom checks) when the URL has this parameter
    const resp = await page.goto(sa11yParam ? url + (url.includes('?') ? '&' : '?') + sa11yParam : url, { waitUntil: 'networkidle' });
    const status = resp ? resp.status() : 0;
    if (status >= 400) { results.push({ url, status }); await page.close(); continue; }
    const data = await collect(page);
    if (!noSa11y && !sa11yParam) await injectSa11y(page, { root: rootSelector, extraScript: extraSa11y });
    const sa11y = noSa11y ? null : await sa11yResults(page);
    const structure = structureFindings(data);
    // only links on the same site as the page: external links break for reasons we cannot judge from here
    if (!noLinks) structure.push(...await linkFindings(context.request, data.internalLinks, linkCache, rules.links || {}));
    results.push({ url, status, data, structure, principles: principleFindings(data), sa11y, spell: noSpell ? null : spelling(data), html: noHtml ? null : await htmlCheck(page, url) });
    await page.close();
  }
  await browser.close();

  // --only-findings: leave out pages without a finding (info hints alone do not count)
  const hasFindings = (r) => [...r.structure, ...r.principles].some((x) => x.severity !== 'info')
    || (r.sa11y || []).length || (r.spell && r.spell.items.length) || (r.html && r.html.items.some((x) => x.scope === 'content'));
  const total = results.length;
  if (onlyFindings) results = results.filter((r) => !r.data || hasFindings(r));

  for (const r of results) {
    const g = (r.sa11y || []).filter((x) => x.test === 'LINK_URL').map((x) => x.element.replace(/^[a-z0-9]+: /, ''));
    r.urlLinks = r.data && g.length ? await urlLinkSuggestions(r.data, g) : [];
  }

  if (byTopic) {
    // suggestion for every full-URL link text: the title of the target page (cached per URL)
    const titles = new Map();
    for (const r of results.filter((x) => x.data)) {
      r.urlLinks = r.urlLinks || [];
      for (const x of r.principles.filter((p) => p.rule === 'link-url-text')) {
        if (r.urlLinks.some((u) => u.now === x.match)) continue;
        const href = /^https?:/.test(x.href) ? x.href : /^www\./i.test(x.match) ? 'https://' + x.match : null;
        if (href && !titles.has(href)) titles.set(href, await titleOf(href));
        const better = href && titles.get(href);
        if (better) r.urlLinks.push({ now: x.match, better });
      }
    }
    const { topicReport } = require('./topics');
    const md = topicReport(results, { rules, fileLinkSuggestions, identicalLinks, groupSa11y, totalPages: total });
    return finish(md, results.filter((r) => r.data));
  }
  const lines = [];
  const now = new Date().toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
  lines.push(`# Seiten-Audit (${now})`, '');
  if (onlyFindings) lines.push(`${total} Seiten geprüft, ${results.length} davon mit Hinweisen. Seiten ohne Befund stehen nicht im Bericht.`, '');
  lines.push('Geprüft: Struktur, Schreibregeln (inkl. Anführungszeichen), Barrierefreiheit mit Sa11y (ohne Kontrastprüfung), Rechtschreibung mit LanguageTool, HTML mit dem W3C-Validator (vnu).', '');
  lines.push('| Seite | Struktur/Grundsätze | Sa11y | Rechtschreibung | HTML (Inhalt / Vorlage) |', '|---|---|---|---|---|');
  const count = (a, s) => a.filter((x) => x.severity === s).length;
  const htmlCell = (h) => !h ? 'übersprungen' : h.error ? 'n/a' : `${h.items.filter((x) => x.scope === 'content').length} / ${h.items.filter((x) => x.scope === 'template').length}`;
  for (const r of results) {
    if (!r.data) { lines.push(`| ${r.url} | HTTP ${r.status} | – | – | – |`); continue; }
    const all = [...r.structure, ...r.principles];
    const sa = r.sa11y ? `${r.sa11y.filter((x) => x.type === 'error').length} ❌ · ${r.sa11y.filter((x) => x.type === 'warning').length} ⚠️` : 'nicht geladen';
    lines.push(`| [${r.data.headings[0]?.text || r.url}](${r.url}) | ${count(all, 'error')} ❌ · ${count(all, 'warning')} ⚠️ · ${count(all, 'info')} ℹ️ | ${sa} | ${r.spell ? (r.spell.error ? 'n/a' : r.spell.items.length) : 'übersprungen'} | ${htmlCell(r.html)} |`);
  }
  const ok = results.filter((r) => r.data);
  if (ok.length > 1) {
    lines.push('', '## Struktur im Vergleich', '', '| Seite | H2 | Inhaltsverz. | Wörter | Listen | Bilder | Ext. Links | letzte H2 |', '|---|---|---|---|---|---|---|---|');
    for (const r of ok) {
      const h2 = r.data.headings.filter((h) => h.level === 2 && h.id !== rules.structure.tocId);
      lines.push(`| ${r.data.headings[0]?.text} | ${h2.length} | ${r.data.tocFound ? 'ja' : 'nein'} | ${r.data.words} | ${r.data.counts.lists} | ${r.data.counts.images} | ${r.data.counts.externalLinks} | ${h2.at(-1)?.text || '–'} |`);
    }
  }
  for (const r of ok) {
    lines.push('', `## ${r.data.headings[0]?.text || r.url}`, '', '### Struktur und Grundsätze', '');
    const all = [...r.structure, ...r.principles];
    if (!all.length) lines.push('Keine Auffälligkeiten.');
    for (const x of all) lines.push(`- ${ICON[x.severity]} ${x.message}`);
    lines.push('', '### Barrierefreiheit (Sa11y)', '');
    if (!r.sa11y) lines.push('Sa11y wurde nicht ausgeführt.');
    else if (!r.sa11y.length) lines.push('Keine Fehler oder Warnungen.');
    else for (const g of groupSa11y(r.sa11y)) {
      const fileLinks = g.test === 'LINK_FILE_EXT' ? fileLinkSuggestions(r.data, g.all) : g.test === 'LINK_URL' ? r.urlLinks : [];
      lines.push(`- ${g.type === 'error' ? '❌' : '⚠️'} **${g.test === 'CUSTOM' ? 'Zusatzprüfung' : g.test}** (${g.n}×): ${g.label}${g.els.length && !fileLinks.length && g.test !== 'LINK_IDENTICAL_NAME' ? ` _– z. B. ${g.els.map((e) => '„' + e.slice(0, ['LINK_URL', 'LINK_FILE_EXT', 'CUSTOM'].includes(g.test) ? 90 : 45).trim() + '“').join(', ')}_` : ''}`);
      if (g.test === 'LINK_IDENTICAL_NAME') identicalLinks(r.data).forEach((d) => lines.push(`  - „${d.text}“ führt zu: ${d.hrefs.map((h) => '`' + h.slice(0, 100) + '`').join(' und ')}`));
      fileLinks.forEach((f) => lines.push(`  - Jetzt: \`${f.now}\`  `, `    Besser: \`${f.better}\``));
    }
    lines.push('', '### Rechtschreibung (LanguageTool)', '');
    if (!r.spell) lines.push('Übersprungen.');
    else if (r.spell.error) lines.push(r.spell.error);
    else if (!r.spell.items.length) lines.push('Keine Auffälligkeiten.');
    else for (const s of r.spell.items) lines.push(`- ${s.issue === 'misspelling' ? '✏️' : '💬'} **${s.word}**${s.suggestions.length ? ` → ${s.suggestions.join(' / ')}` : ''} _(${s.message.replace(/\s+/g, ' ')}; „…${s.context.replace(/\s+/g, ' ')}…“)_`);
    lines.push('', '### HTML-Prüfung (vnu)', '');
    if (!r.html) lines.push('Übersprungen.');
    else if (r.html.error) lines.push(r.html.error);
    else if (!r.html.items.length) lines.push('Keine Fehler.');
    else {
      const groups = groupHtml(r.html.items);
      const part = (scope, title, hint) => {
        const list = groups.filter((x) => x.scope === scope);
        lines.push(`**${title}** (${list.reduce((n, x) => n + x.n, 0)})`, hint ? `_${hint}_` : '', '');
        if (!list.length) lines.push('Keine Fehler.', '');
        for (const x of list) lines.push(`- ${ICON[x.severity]} ${x.n > 1 ? `(${x.n}×) ` : ''}${x.message} _(Zeile ${x.lines.join(', ')}${x.n > x.lines.length ? ', …' : ''})_ → \`${x.extract}\``);
        if (list.length) lines.push('');
      };
      part('content', 'Im Inhalt der Seite (`<main>`)', 'Das lässt sich im Inhalt (Editor, CMS) beheben.');
      part('template', 'In der Vorlage (Header, Footer, Navigation)', 'Steht auf jeder Seite, kommt aus dem Template, nicht aus dem Inhalt.');
    }
  }
  finish(lines.join('\n') + '\n', ok);
  async function finish(md, okResults) {
  if (outFile) { fs.writeFileSync(outFile, md); console.error('Report geschrieben: ' + outFile); }
  else if (!pdfFile) process.stdout.write(md);
  if (pdfFile) {
    const { writePdf } = require('./pdf');
    await writePdf(md, { out: pdfFile, theme, footer: footerText, title: 'Seiten-Audit ' + new Date().toLocaleDateString('de-DE') });
    console.error('PDF geschrieben: ' + pdfFile);
  }
  process.exit(okResults.some((r) => [...r.structure, ...r.principles].some((x) => x.severity === 'error')) ? 1 : 0);
  }
})();
