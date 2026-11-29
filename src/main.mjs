const OOS_RE = /(currently unavailable|out of stock|niet op voorraad|uitverkocht|product not found|campaign paused|link expired|page not found)/i;
const AFF_PARAMS = ['tag', 'aff', 'aff_id', 'ref', 'subid', 'clickid', 'utm_source', 'partner'];

export function detectAffiliateTagLoss(originalUrl, finalUrl) {
  try {
    const u1 = new URL(originalUrl);
    const u2 = new URL(finalUrl);
    const lost = [];
    for (const p of AFF_PARAMS) {
      if (u1.searchParams.has(p) && !u2.searchParams.has(p)) lost.push(p);
    }
    return lost;
  } catch {
    return [];
  }
}

if (process.argv.includes('--self-test')) {
  const lost = detectAffiliateTagLoss('https://shop.example.com/item?tag=myaff-20', 'https://shop.example.com/item');
  if (lost[0] !== 'tag') throw new Error('Self-test failed');
  console.log('SELF_TEST_OK:', lost);
  process.exit(0);
}

let Actor = null;
try { Actor = (await import('apify')).Actor; } catch {}
if (Actor) await Actor.init();

const input = Actor ? ((await Actor.getInput()) || {}) : {};
const pageUrls = (Array.isArray(input.pageUrls) ? input.pageUrls : ['https://example.com']).slice(0, 25);
const maxLinks = Math.min(Math.max(Number(input.maxLinksPerPage) || 40, 5), 150);
const outRows = [];

for (const pageUrl of pageUrls) {
  try {
    const res = await fetch(pageUrl, { redirect: 'follow', signal: AbortSignal.timeout(10000) });
    const html = (await res.text()).slice(0, 300000);
    const base = new URL(pageUrl);
    const hrefs = [...new Set([...html.matchAll(/href=["'](https?:\/\/[^"'#\s]+)["']/gi)].map((m) => m[1]))]
      .filter((u) => { try { return new URL(u).hostname !== base.hostname; } catch { return false; } })
      .slice(0, maxLinks);

    for (const link of hrefs) {
      try {
        const r = await fetch(link, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
        const snippet = (await r.text()).slice(0, 50000);
        const softOos = r.status === 200 && OOS_RE.test(snippet);
        const lostTags = detectAffiliateTagLoss(link, r.url);
        outRows.push({
          sourcePage: pageUrl,
          originalLink: link,
          finalUrl: r.url,
          httpStatus: r.status,
          brokenHttp: r.status >= 400,
          softOutOfStock: softOos,
          lostAffiliateParams: lostTags,
          revenueLeakDetected: r.status >= 400 || softOos || lostTags.length > 0
        });
      } catch (e) {
        outRows.push({ sourcePage: pageUrl, originalLink: link, httpStatus: 0, brokenHttp: true, revenueLeakDetected: true, error: e.message });
      }
    }
  } catch (e) {
    outRows.push({ sourcePage: pageUrl, error: e.message, revenueLeakDetected: true });
  }
}

if (Actor) {
  await Actor.pushData(outRows);
  await Actor.exit();
} else {
  console.log(JSON.stringify(outRows, null, 2));
}
