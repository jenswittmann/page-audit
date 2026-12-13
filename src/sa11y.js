// Injects Sa11y (npm package) into a loaded page, so the audit works on any site.
// Results end up in window.sa11y.results, which audit.js reads.
const fs = require('fs');
const path = require('path');

const dist = path.join(path.dirname(require.resolve('sa11y/package.json')), 'dist', 'js');

async function injectSa11y(page, { root = 'main', extraScript = null } = {}) {
  await page.addScriptTag({ content: fs.readFileSync(path.join(dist, 'lang', 'de.umd.js'), 'utf8') });
  await page.addScriptTag({ content: fs.readFileSync(path.join(dist, 'sa11y.umd.min.js'), 'utf8') });
  const extra = extraScript ? fs.readFileSync(extraScript, 'utf8') : '';
  await page.evaluate(({ root, extra }) => {
    Sa11y.Lang.addI18n(Sa11yLangDe.strings);
    document.addEventListener('sa11y-custom-checks', () => {
      const s = window.sa11y;
      // empty paragraphs and headings confuse screen readers
      s.find('p:empty, h1:empty, h2:empty, h3:empty, h4:empty, h5:empty, h6:empty', 'root').forEach((el) => {
        s.results.push({ element: el, type: 'error', content: 'Bitte leere Absätze und leere Überschriften entfernen, um Verwirrung zu vermeiden.', inline: false, position: 'beforebegin' });
      });
      // headings typed in capitals only: screen readers may spell them out letter by letter
      // (a word of 5+ letters is required so acronyms stay unflagged)
      s.find('h1, h2, h3, h4, h5, h6, [role="heading"]', 'root').forEach((h) => {
        const t = h.textContent.trim();
        if (/\p{L}{5,}/u.test(t) && !/\p{Ll}/u.test(t)) {
          s.results.push({ element: h, type: 'warning', content: 'Überschrift nur in Großbuchstaben: Screenreader lesen sie unter Umständen Buchstabe für Buchstabe vor. Bitte in normaler Groß- und Kleinschreibung schreiben.', inline: false, position: 'beforebegin' });
        }
      });
      // anchor links: the target id must exist on the page. A bare href="#id" is also wrong when a <base>
      // tag points elsewhere, because the browser then resolves it against the base, not against this page.
      s.find('a[href*="#"]', 'root').forEach((a) => {
        const raw = a.getAttribute('href');
        const url = new URL(a.href, document.baseURI);
        const id = decodeURIComponent(url.hash.slice(1));
        if (!id || raw === '#') return;
        const samePage = url.origin + url.pathname === location.origin + location.pathname;
        if (raw.startsWith('#') && !samePage) {
          s.results.push({ element: a, type: 'error', content: 'Der Anker „#' + id + '“ springt nicht auf diese Seite, sondern auf ' + url.pathname + ' (ein base-Tag verändert die Auflösung). Bitte die vollständige Adresse der Seite davor setzen.', inline: false, position: 'beforebegin' });
        } else if (samePage && !document.getElementById(id) && !document.getElementsByName(id).length) {
          s.results.push({ element: a, type: 'error', content: 'Der Anker „#' + id + '“ existiert auf dieser Seite nicht. Bitte den Link oder die Ziel-ID prüfen.', inline: false, position: 'beforebegin' });
        }
      });
      // the same id twice on one page: anchor links, labels and screen readers only find the first one
      const ids = new Map();
      s.find('[id]', 'root').forEach((el) => ids.set(el.id, (ids.get(el.id) || []).concat(el)));
      ids.forEach((els, id) => {
        if (els.length > 1) els.slice(1).forEach((el) => {
          s.results.push({ element: el, type: 'warning', content: 'Die ID „' + id + '“ kommt auf dieser Seite mehrfach vor. Anker-Links, Beschriftungen und Screenreader erreichen nur das erste Element.', inline: false, position: 'beforebegin' });
        });
      });
      // project-specific checks: the script from --sa11y-script runs here and may push to sa11y.results
      if (extra) new Function('sa11y', extra)(s);
      document.dispatchEvent(new CustomEvent('sa11y-resume'));
    });
    window.sa11y = new Sa11y.Sa11y({
      checkRoot: root,
      customChecks: 'listen',
      // links opening in a new tab and links to PDFs are fine here, no warning wanted
      checks: { LINK_NEW_TAB: false, QA_PDF: false },
      contrastPlugin: false,
    });
  }, { root, extra });
}

module.exports = { injectSa11y };
