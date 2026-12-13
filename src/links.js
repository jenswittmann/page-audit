// Checks that the internal links of a page lead somewhere: one request per distinct URL,
// remembered for the whole run, so a link that is in every page's navigation costs one request.
// Redirects are not followed: a 3xx answer means the link works (where it goes is the site's business).

// HEAD first (no body), GET if the server does not like HEAD
async function status(request, url, timeout) {
  const opts = { maxRedirects: 0, failOnStatusCode: false, timeout, ignoreHTTPSErrors: true };
  try {
    let res = await request.head(url, opts);
    if (res.status() >= 400) res = await request.get(url, opts);
    return { status: res.status() };
  } catch (e) {
    return { status: 0, error: String(e.message || e).split('\n')[0].slice(0, 120) };
  }
}

// links: [{ url, text }] from the page (hash already removed), cache: Map url -> result
async function linkFindings(request, links, cache, cfg) {
  const ignore = (cfg.ignore || []).map((p) => new RegExp(p));
  const unique = [...new Map(links.map((l) => [l.url, l])).values()].filter((l) => !ignore.some((re) => re.test(l.url)));
  const todo = unique.filter((l) => !cache.has(l.url));
  // small pool of parallel requests
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency || 6, todo.length) }, async () => {
    while (next < todo.length) {
      const l = todo[next++];
      cache.set(l.url, await status(request, l.url, cfg.timeout || 15000));
    }
  }));
  const f = [];
  for (const l of unique) {
    const r = cache.get(l.url);
    const text = (l.text || '').slice(0, 60);
    const where = `„${text || l.url}“ → ${l.url}`;
    if (r.status === 404 || r.status === 410) f.push({ severity: 'error', rule: 'link-broken', status: r.status, match: l.url, text, message: `Interner Link führt ins Leere (HTTP ${r.status}): ${where}` });
    else if (r.status >= 500) f.push({ severity: 'error', rule: 'link-broken', status: r.status, match: l.url, text, message: `Interner Link: Server-Fehler (HTTP ${r.status}): ${where}` });
    else if (r.status >= 400) f.push({ severity: 'warning', rule: 'link-blocked', status: r.status, match: l.url, text, message: `Interner Link antwortet mit HTTP ${r.status} (Zugriff verweigert oder Anfrage abgelehnt?): ${where}` });
    else if (r.status === 0) f.push({ severity: 'warning', rule: 'link-blocked', status: 0, match: l.url, text, message: `Interner Link nicht erreichbar (${r.error}): ${where}` });
  }
  return f;
}

module.exports = { linkFindings };
