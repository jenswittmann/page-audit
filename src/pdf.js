// Markdown report -> PDF through the browser that Playwright already installed.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

async function writePdf(markdown, { out, theme, footer, title }) {
  const css = fs.readFileSync(theme || path.join(__dirname, '..', 'themes', 'default.css'), 'utf8');
  const { marked } = await import('marked'); // ESM-only package
  const body = marked.parse(markdown, { gfm: true });
  const html = `<!doctype html><html lang="de"><meta charset="utf-8"><title>${title}</title><style>${css}</style><body>${body}`;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'load' });
  const footerCss = 'font-size:7.5pt;width:100%;padding:0 16mm;color:#6d6d6d;display:flex;justify-content:space-between;font-family:"Avenir Next",Avenir,"Helvetica Neue",Arial,sans-serif';
  await page.pdf({
    path: out, format: 'A4', printBackground: true, displayHeaderFooter: true,
    margin: { top: '16mm', bottom: '20mm', left: '16mm', right: '16mm' },
    headerTemplate: '<span></span>',
    footerTemplate: `<div style='${footerCss}'><span>${esc(footer || '')}</span><span>${esc(title)} · <span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
  });
  await browser.close();
}

module.exports = { writePdf };
