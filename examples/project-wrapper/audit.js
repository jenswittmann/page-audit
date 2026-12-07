#!/usr/bin/env node
/**
 * Example: a thin project wrapper around page-audit (devDependency "page-audit").
 * Copy it next to your own rules.json and point an npm script at it:
 *
 *   "scripts": { "audit": "node audit/audit.js" }
 *   npm run audit -- about/team --by-topic
 *
 * What the wrapper adds:
 *   - a default base URL (override with --base or AUDIT_BASE_URL)
 *   - a page path without domain or leading slash (about/team) becomes /de/<path>
 *   - the project rules (rules.json next to this file) on top of the tool's defaults
 *   - --sa11y-param sa11y: the site loads its own Sa11y (with custom checks) when the
 *     URL carries ?sa11y. Remove this line if the site has no such hook.
 * All options of page-audit work as usual (--by-topic, --pdf, --only-findings, --sitemap, ...).
 */
const path = require('path');

// options that take a value, so the wrapper does not mistake the value for a page
const withValue = new Set(['--base', '--out', '--sitemap', '--filter', '--rules', '--root', '--pdf', '--theme', '--footer', '--sa11y-script', '--sa11y-param']);
const given = process.argv.slice(2);
const args = [];
for (let i = 0; i < given.length; i++) {
    const a = given[i];
    if (withValue.has(a)) { args.push(a, given[++i]); continue; }
    if (a.startsWith('--') || /^https?:\/\//.test(a) || a.startsWith('/')) { args.push(a); continue; }
    args.push('/de/' + a.replace(/^(de|en)\//, ''));
}
const has = (name) => args.includes(name);
if (!has('--base') && !process.env.AUDIT_BASE_URL) args.push('--base', 'https://staging.example.org');
if (!has('--rules')) args.push('--rules', path.join(__dirname, 'rules.json'));
if (!has('--sa11y-param') && !has('--sa11y-script') && !has('--no-sa11y')) args.push('--sa11y-param', 'sa11y');

process.argv = [process.argv[0], 'page-audit', ...args];
require('page-audit/bin/page-audit.js');
