# page-audit

Audits web pages for editors and writes a Markdown report. Meant for content teams: every finding says what is wrong and what to do about it.

**The report is in German.** Messages and the default rules (gender spelling, German quotation marks, `TT.MM.JJJJ` dates) target German content; the code and this README are in English.

## What it checks

| Check | What it finds |
|---|---|
| Structure | missing or multiple H1, skipped heading levels, empty headings, table of contents (optional), thin content, empty paragraphs, list items with blank lines, links split in two, internal links that lead nowhere (404/5xx) |
| Writing rules | regex rules (`rules/default.json`), vague link texts ("hier"), full URLs as link text, unpaired / mixed / wrong-style quotation marks |
| Accessibility | [Sa11y](https://github.com/ryersondmp/sa11y) (German), injected from the npm package, so it works on any site; no contrast check. Extra checks: anchor links without a target on the page, anchors that a `<base>` tag sends to another page, duplicate ids |
| Spelling | [LanguageTool](https://languagetool.org) command line, minus your ignore list |
| HTML | W3C Nu validator (`vnu`), errors split into "content" and "template" |

## Install

```bash
git clone <this repo> && cd page-audit
npm install
npx playwright install chromium
brew install languagetool vnu   # optional: spelling and HTML check (both need Java)
```

Node 20 or newer.

## Use

```bash
# one or more pages
node bin/page-audit.js https://example.org/about https://example.org/contact

# paths with a base URL
node bin/page-audit.js /about /contact --base https://example.org

# every page of a sitemap, optionally filtered, written to a file
node bin/page-audit.js --sitemap https://example.org/sitemap.xml --filter /de/ --out report.md
```

| Option | |
|---|---|
| `--base URL` | base for paths (or env `AUDIT_BASE_URL`) |
| `--sitemap URL` `--filter TEXT` | add the URLs of a sitemap, keep only those containing TEXT |
| `--rules file.json` | your own rules, merged into the defaults (see below) |
| `--root SELECTOR` | content area to check, default `main` (falls back to `body`) |
| `--sa11y-script file.js` | extra Sa11y checks; the script gets `sa11y` and may push to `sa11y.results` |
| `--sa11y-param NAME` | instead of injecting Sa11y, load the page with `?NAME` and read the `sa11y` object the site itself creates (use this if your site already runs Sa11y with its own custom checks) |
| `--out file.md` | write the report to a file, otherwise stdout |
| `--pdf file.pdf` | also write a PDF (Avenir Next / Iowan Old Style, violet accent; both ship with macOS) |
| `--theme file.css` `--footer TEXT` | own PDF stylesheet (CSS variables at the top of `themes/default.css`) and footer text on the left |
| `--by-topic` | group the report by topic (headings, links, text, accessibility, spelling, HTML) instead of by page; each finding lists its pages |
| `--only-findings` | leave out pages without a finding |
| `--no-spell` `--no-html` `--no-sa11y` `--no-links` | skip a check |

The exit code is 1 if a check reports an error, so it can run in CI.

## Internal links

Every internal link in the content area is requested once per run (HEAD, then GET if the server rejects HEAD; redirects are not followed, a 3xx counts as working). A 404, 410 or 5xx answer is an error (`link-broken`), other 4xx answers and unreachable URLs are warnings (`link-blocked`: some servers refuse automated requests). External links are not checked. `links.ignore` in your rules is a list of regular expressions for URLs to skip; `--no-links` turns the check off. The by-topic report lists the broken links under "Links".

## Own rules

`rules/default.json` holds the defaults. `--rules my-rules.json` is merged into them: `text` rules are merged by `id`, word lists (`linkTexts.bad`, `spelling.ignoreWords`, `spelling.disableRules`) are appended, other keys are replaced. See `rules/example.json`:

```json
{
  "structure": { "tocId": "toc-title", "expectedLang": "de" },
  "text": [
    { "id": "brand", "severity": "warning", "message": "Write “Example Ltd.”", "pattern": "Example\\s+Ltd(?!\\.)", "flags": "g" }
  ],
  "spelling": { "ignoreWords": ["Examplename"] }
}
```

For a project, put the options into a thin wrapper script and an npm script: `examples/project-wrapper/` shows one (default base URL, `/de/` prefix for short paths, project rules, the site's own Sa11y).

`structure.tocId` switches on the table-of-contents checks (the id of the title above the contents list). `structure.noTocSelector` (a CSS selector) exempts pages from the "no table of contents" warning when the selector matches inside the content area, e.g. pages built from modules. `structure.tocMinWords` (default 300): a page with at least that many words but fewer H2 sections than `tocMinH2` is reported as a long page without structure.

Paragraphs used as vertical space (empty, `<br>` at the start or end, or two `<br>` in a row) are reported as `spacing-break`, and the by-topic report has sections for them and for long pages without structure.

## Limits

- It reads the rendered page, so it can only point at the text; the fix happens in your CMS.
- Quotation marks, spelling and link texts are hints. Names, brand spellings and quotes may be correct on purpose; put them in your rules.
- Videos and other embeds cannot be judged automatically.

## Licence

MIT
