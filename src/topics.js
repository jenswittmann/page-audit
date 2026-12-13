// "By topic" report: the same findings as the per-page report, but grouped by what to do
// (headings, links, text, ...) with every page listed under the finding it belongs to.
// Sections without findings are left out.

const T = (s) => String(s || '').replace(/\u00ad/g, '').replace(/\s+/g, ' ').trim();
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const code = (s) => '`' + String(s).replace(/`/g, "'") + '`';

function table(head, rows) {
  if (!rows.length) return [];
  return ['| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|', ...rows.map((r) => '| ' + r.map((c) => (Array.isArray(c) ? c.map(cell).join('<br>') : cell(c))).join(' | ') + ' |'), ''];
}

function topicReport(results, ctx) {
  const { rules, fileLinkSuggestions, identicalLinks, groupSa11y, totalPages } = ctx;
  const ok = results.filter((r) => r.data);
  const name = (r) => `[${cell(T(r.data.headings[0]?.text) || r.url)}](${r.url})`;
  const find = (r, rule) => [...r.structure, ...r.principles].filter((x) => x.rule === rule);
  const sa = (r, test) => (r.sa11y || []).filter((x) => (typeof test === 'function' ? test(x.test) : x.test === test));
  const L = [];
  let n = 0;
  const section = (title, intro, build) => {
    const out = build();
    if (!out.length) return;
    n++;
    L.push(`## ${n}. ${title}`, '');
    if (intro) L.push(intro, '');
    L.push(...out);
  };
  const date = new Date().toLocaleDateString('de-DE');

  L.push('# Was ist zu tun?', '', `${date} · ${totalPages} Seiten geprüft`, '');
  L.push('Die Befunde des Seiten-Audits, nach Thema statt nach Seite sortiert. Alle Seitennamen sind verlinkt. Was in Ordnung war, steht nicht drin.', '');

  // 1. headings -------------------------------------------------------------------------
  section('Überschriften', null, () => {
    const out = [];
    const h1 = ok.filter((r) => find(r, 'h1').length);
    if (h1.length) {
      out.push('### H1 fehlt oder ist mehrfach vorhanden', '', 'Jede Seite braucht genau eine H1 (Hauptüberschrift).', '');
      h1.forEach((r) => out.push(`- ${name(r)} (${r.data.headings.filter((h) => h.level === 1).length} H1)`));
      out.push('');
    }
    const rows = [];
    for (const r of ok) {
      for (const x of [...find(r, 'heading-skip'), ...find(r, 'heading-empty'), ...find(r, 'heading-duplicate')]) rows.push([name(r), x.message]);
      for (const x of sa(r, 'QA_FAKE_HEADING')) rows.push([name(r), 'Wirkt wie eine Überschrift, ist aber nur formatiert: ' + (x.element || '').replace(/^[a-z0-9]+: /, '').slice(0, 60)]);
      for (const x of sa(r, 'CUSTOM').filter((c) => /Großbuchstaben/.test(c.message))) rows.push([name(r), 'Überschrift nur in Großbuchstaben: ' + (x.element || '').replace(/^[a-z0-9]+: /, '').slice(0, 60)]);
    }
    if (rows.length) out.push('### Weitere Überschriftenbefunde', '', ...table(['Seite', 'Befund'], rows));
    return out;
  });

  // 2. links ----------------------------------------------------------------------------
  section('Links', null, () => {
    const out = [];
    // internal links that lead nowhere
    const broken = [];
    for (const r of ok) for (const x of find(r, 'link-broken')) broken.push([name(r), x.text ? '„' + x.text + '“' : '–', code(x.match.replace(/^https?:\/\/[^/]+/, '')), 'HTTP ' + x.status]);
    if (broken.length) out.push('### Interne Links führen ins Leere', '', 'Link im Editor korrigieren oder entfernen. Bei Seiten mit mehreren Sprachen auch den Sprachumschalter und die Seitenadresse (Slug) der Zielseite prüfen.', '', ...table(['Seite', 'Linktext', 'Ziel', 'Antwort'], broken));
    // full URL as link text
    const urlRows = [];
    for (const r of ok) {
      const hits = find(r, 'link-url-text');
      if (!hits.length) continue;
      const sug = new Map((r.urlLinks || []).map((u) => [u.now, u.better]));
      urlRows.push([name(r), hits.map((h) => code(h.match)), hits.map((h) => (sug.get(h.match) && !/^</.test(sug.get(h.match)) ? `Überschrift der Zielseite: „${sug.get(h.match)}“ (als Anhaltspunkt)` : 'sprechender Name des Ziels')) ]);
    }
    if (urlRows.length) out.push('### Volle URL als Linktext', '', 'Stattdessen einen sprechenden Namen verwenden (Name der Seite bzw. des Dokuments). Screenreader lesen eine URL Zeichen für Zeichen vor.', '', ...table(['Seite', 'Aktueller Linktext', 'Vorschlag'], urlRows));
    // file link without type
    const fileRows = [];
    for (const r of ok) {
      const g = groupSa11y(sa(r, 'LINK_FILE_EXT'))[0];
      if (!g) continue;
      const f = fileLinkSuggestions(r.data, g.all);
      if (f.length) fileRows.push([name(r), f.map((x) => x.now), f.map((x) => x.better)]);
    }
    if (fileRows.length) out.push('### Datei-Link ohne Dateityp', '', ...table(['Seite', 'Jetzt', 'Besser'], fileRows));
    // empty or vague link text
    const vague = [];
    for (const r of ok) {
      for (const x of find(r, 'link-text')) vague.push([name(r), `Linktext „${x.match}“ nennt das Ziel nicht.`, 'Das Ziel benennen, z. B. „Name des Dokuments (PDF)“']);
      for (const x of sa(r, (t) => /^LINK_EMPTY|^LINK_SMS/.test(t))) vague.push([name(r), 'Ein Link ohne sichtbaren Text (auch für Screenreader nicht erkennbar).', 'Link im Editor suchen: Text ergänzen oder den leeren Link entfernen']);
    }
    if (vague.length) out.push('### Unspezifischer oder leerer Linktext', '', ...table(['Seite', 'Befund', 'Vorschlag'], vague));
    // identical text, different targets
    const ident = [];
    for (const r of ok) if (sa(r, 'LINK_IDENTICAL_NAME').length) for (const d of identicalLinks(r.data)) ident.push([name(r), d.text, d.hrefs.map((h) => code(h.slice(0, 70)))]);
    if (ident.length) out.push('### Gleicher Linktext, unterschiedliche Ziele', '', 'Den Link nur einmal setzen oder die weiteren umbenennen, damit Screenreader-Nutzende die Ziele unterscheiden können.', '', ...table(['Seite', 'Linktext', 'Ziele'], ident));
    // split links
    const split = ok.filter((r) => r.data.splitLinks.length).map((r) => [name(r), r.data.splitLinks.map((x) => x.replace(' + ', ' | '))]);
    if (split.length) out.push('### Ein Link in zwei Links zerbrochen', '', 'Beide Teile führen auf dasselbe Ziel, Screenreader lesen sie als zwei Links vor. Im Editor den ganzen Namen markieren und den Link neu setzen.', '', ...table(['Seite', 'Linkteile (getrennt durch „|“)'], split));
    return out;
  });

  // 3. text and formatting --------------------------------------------------------------
  section('Text und Formatierung', null, () => {
    const out = [];
    const q = [];
    for (const r of ok) for (const x of r.principles.filter((p) => /^quote-|^straight-quotes$/.test(p.rule))) q.push([name(r), x.match.startsWith('…') ? x.match : '„' + x.match + '“', x.hint || x.message.split(' → ')[0]]);
    if (q.length) out.push('### Anführungszeichen', '', ...table(['Seite', 'Stelle', 'Problem'], q));
    // other regex rules, grouped by rule
    const byRule = new Map();
    for (const r of ok) for (const x of r.principles.filter((p) => p.hint && !/^quote-|^straight-quotes$/.test(p.rule))) {
      if (!byRule.has(x.rule)) byRule.set(x.rule, { hint: x.hint, rows: [] });
      byRule.get(x.rule).rows.push([name(r), '„' + x.match + '“']);
    }
    for (const [, g] of byRule) out.push(`### ${g.hint.split(/[:.]/)[0]}`, '', g.hint, '', ...table(['Seite', 'Fund'], g.rows));
    const blank = ok.filter((r) => r.data.blankLineItems.length).sort((a, b) => b.data.blankLineItems.length - a.data.blankLineItems.length);
    if (blank.length) out.push('### Leerzeilen in Listen', '', 'Listenpunkte enden mit einem überzähligen Zeilenumbruch (Shift+Enter) oder haben zwei hintereinander; im Editor erscheint das als Leerzeile in der Liste. Den Umbruch am Ende des Punkts löschen. Ein Umbruch mitten im Punkt darf bleiben.', '', ...table(['Seite', 'Listenpunkte'], blank.map((r) => [name(r), String(r.data.blankLineItems.length)])));
    const sp = ok.filter((r) => r.data.spacingParagraphs?.length).sort((a, b) => b.data.spacingParagraphs.length - a.data.spacingParagraphs.length);
    if (sp.length) out.push('### Abstand durch Leerzeilen', '', 'Leere Absätze oder Zeilenumbrüche am Anfang/Ende bzw. doppelt sind kein Gestaltungsmittel: sie landen so in Screenreadern, Suchmaschinen und Übersetzungen. Besser: H3-Zwischenüberschrift, getrennte Absätze oder eine eigene Abstandseinstellung.', '', ...table(['Seite', 'Absätze'], sp.map((r) => [name(r), String(r.data.spacingParagraphs.length)])));
    const tt = ok.filter((r) => find(r, 'toc-thin').length);
    if (tt.length) out.push('### Lange Seite ohne Gliederung', '', 'Viel Text, aber zu wenige H2-Abschnitte für ein Inhaltsverzeichnis. Den Text in Abschnitte gliedern (H2) oder zusammengehörige Punkte kompakt als Liste setzen.', '', ...table(['Seite', 'Wörter', 'H2'], tt.map((r) => [name(r), String(r.data.words), String(r.data.headings.filter((h) => h.level === 2 && h.id !== rules.structure.tocId).length)])));
    const acc = ok.filter((r) => find(r, 'accordion-open').length);
    if (acc.length) out.push('### Akkordeons: mehrere beim Laden geöffnet', '', 'Beim Laden soll höchstens ein Akkordeon geöffnet sein.', '', ...table(['Seite', 'Geöffnet'], acc.map((r) => [name(r), r.data.openDetails])));
    const empty = ok.filter((r) => find(r, 'empty-element').length || sa(r, 'CUSTOM').some((c) => /leere Absätze/.test(c.message)));
    if (empty.length) out.push('### Leere Absätze', '', 'Leere Absätze im Fließtext entfernen.', '', ...empty.map((r) => `- ${name(r)}`), '');
    const thin = ok.filter((r) => find(r, 'thin-content').length);
    if (thin.length) out.push('### Sehr wenig Inhalt', '', 'Platzhalter oder reine Einbettungen? Bitte prüfen.', '', ...thin.map((r) => `- ${name(r)} (${r.data.words} Wörter)`), '');
    return out;
  });

  // 4. not checkable --------------------------------------------------------------------
  section('Nicht automatisch prüfbar', 'Eingebettete Inhalte (Videos) kann Sa11y nicht beurteilen. Bitte von Hand auf Untertitel bzw. Transkript prüfen:', () => {
    const e = ok.filter((r) => sa(r, (t) => /^EMBED/.test(t)).length);
    return e.length ? [...e.map((r) => `- ${name(r)}`), ''] : [];
  });

  // 5. other accessibility findings -----------------------------------------------------
  const handled = /^(LINK_URL|LINK_FILE_EXT|LINK_IDENTICAL_NAME|LINK_EMPTY|LINK_SMS|EMBED|QA_FAKE_HEADING|HEADING_MISSING_ONE|CUSTOM)/;
  section('Weitere Barrierefreiheit (Sa11y)', null, () => {
    const g = new Map();
    for (const r of ok) for (const x of groupSa11y((r.sa11y || []).filter((i) => !handled.test(i.test)))) {
      const k = x.test;
      if (!g.has(k)) g.set(k, { label: x.label, type: x.type, pages: [] });
      g.get(k).pages.push(`${name(r)}${x.n > 1 ? ` (${x.n}×)` : ''}`);
    }
    const out = [];
    for (const [test, v] of [...g].sort((a, b) => b[1].pages.length - a[1].pages.length)) out.push(`### ${v.type === 'error' ? '❌' : '⚠️'} ${test}`, '', v.label, '', ...v.pages.map((p) => `- ${p}`), '');
    return out;
  });

  // 6. spelling -------------------------------------------------------------------------
  section('Rechtschreibung', 'LanguageTool-Funde, nach Wort zusammengefasst. Namen und Fachbegriffe sind oft richtig: bitte in den Regeln unter `spelling.ignoreWords` eintragen, dann tauchen sie nicht mehr auf.', () => {
    const g = new Map();
    for (const r of ok) for (const s of r.spell?.items || []) {
      const k = s.word + '→' + s.suggestions[0];
      if (!g.has(k)) g.set(k, { word: s.word, better: s.suggestions.join(' / '), msg: s.message.replace(/\s+/g, ' '), pages: [] });
      g.get(k).pages.push(name(r));
    }
    const rows = [...g.values()].sort((a, b) => b.pages.length - a.pages.length).map((x) => [x.word, x.better || '–', x.msg, x.pages.length > 3 ? `${x.pages.slice(0, 3).join(', ')} und ${x.pages.length - 3} weitere` : x.pages.join(', ')]);
    return table(['Jetzt', 'Besser', 'Hinweis', 'Seiten'], rows);
  });

  // 7. HTML -----------------------------------------------------------------------------
  section('HTML', 'Fehler im Inhalt der Seite (nicht in der Vorlage), gefunden mit dem W3C-Validator.', () => {
    const g = new Map();
    for (const r of ok) for (const i of r.html?.items?.filter((x) => x.scope === 'content') || []) {
      if (!g.has(i.message)) g.set(i.message, { severity: i.severity, extract: i.extract, pages: new Set() });
      g.get(i.message).pages.add(name(r));
    }
    const rows = [...g].map(([m, v]) => [v.severity === 'error' ? '❌' : '⚠️', m, code(v.extract), [...v.pages].join(', ')]);
    return table(['', 'Meldung', 'Beispiel', 'Seiten'], rows);
  });

  // 8. hints ----------------------------------------------------------------------------
  section('Hinweise', null, () => {
    const out = [];
    const meta = ok.filter((r) => find(r, 'meta-description').length);
    if (meta.length) out.push('### Keine Meta-Beschreibung', '', 'Meta-Beschreibung ergänzen (ca. 120–155 Zeichen), sie erscheint in Suchergebnissen.', '', ...meta.map((r) => `- ${name(r)}`), '');
    const lang = ok.filter((r) => find(r, 'lang').length);
    if (lang.length) out.push('### Falsche Seitensprache', '', ...lang.map((r) => `- ${name(r)}: ${find(r, 'lang')[0].message}`), '');
    return out;
  });

  if (n === 0) L.push('Keine Befunde.', '');
  return L.join('\n') + '\n';
}

module.exports = { topicReport };
