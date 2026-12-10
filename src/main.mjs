import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActorSession, safePublicFetch } from './runtime.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTOR_ROOT = path.resolve(__dirname, '..');
const HARD_CAP_LINKS = 250;
const MAX_CONSECUTIVE_FAILURES = 4;
const MAX_UNCHARGED_FAILURES = 4;
const MAX_RUN_MS = 180_000;
const PER_ITEM_DEADLINE_MS = 8_000;

const STRUCTURED_IN_STOCK_RE = /schema\.org\/InStock|"availability"\s*:\s*"(?:https?:\/\/schema\.org\/)?InStock"/i;
const STRUCTURED_OOS_PATTERNS = [
  /schema\.org\/OutOfStock/i,
  /schema\.org\/Discontinued/i,
  /"availability"\s*:\s*"(?:https?:\/\/schema\.org\/)?(OutOfStock|Discontinued|SoldOut)"/i
];
const TEXT_OOS_RE = /\b(currently unavailable|out of stock|sold out|tijdelijk uitverkocht|niet leverbaar|derzeit nicht verf(?:u|ü)gbar|temporarily out of stock)\b/i;

export function classifyAffiliateResponse({ inputUrl, finalUrl, status, html, expectedTagParams = [] }) {
  const inputParsed = new URL(inputUrl);
  const finalParsed = new URL(finalUrl || inputUrl);
  const bodySlice = String(html || '').slice(0, 250_000);

  const strippedParams = [];
  for (const param of expectedTagParams.slice(0, 25)) {
    const cleanParam = String(param || '').slice(0, 64);
    if (cleanParam && inputParsed.searchParams.has(cleanParam) && !finalParsed.searchParams.has(cleanParam)) {
      strippedParams.push(cleanParam);
    }
  }

  let oosSignal = null;
  for (const re of STRUCTURED_OOS_PATTERNS) {
    const m = bodySlice.match(re);
    if (m) {
      oosSignal = m[0];
      break;
    }
  }
  if (!oosSignal && !STRUCTURED_IN_STOCK_RE.test(bodySlice)) {
    const textOnly = bodySlice.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
    const m = textOnly.match(TEXT_OOS_RE);
    if (m) oosSignal = m[0];
  }

  const homepageDump = inputParsed.pathname.length > 3 && (finalParsed.pathname === '/' || finalParsed.pathname === '');

  let statusLabel = '200_SAFE';
  let revenueLeak = false;
  if (status >= 400 || status === 0) {
    statusLabel = status === 404 ? '404_DEAD' : `HTTP_${status || 'ERR'}`;
    revenueLeak = true;
  } else if (oosSignal) {
    statusLabel = '200_OUT_OF_STOCK';
    revenueLeak = true;
  } else if (strippedParams.length > 0) {
    statusLabel = 'TAG_STRIPPED';
    revenueLeak = true;
  } else if (homepageDump) {
    statusLabel = 'HOMEPAGE_DUMP';
    revenueLeak = true;
  }

  return {
    inputUrl,
    finalUrl: finalParsed.toString(),
    httpStatus: status,
    statusLabel,
    revenueLeak,
    strippedParams,
    outOfStockSignal: oosSignal
  };
}

export async function runActor({ customFetcher = null, customDnsLookup = null } = {}) {
  const session = await createActorSession(ACTOR_ROOT, { eventPriceUsd: 0.015 });
  const runStartedAt = Date.now();
  let processed = 0;
  let consecutiveFailures = 0;
  let totalUnchargedFailures = 0;
  let cap = 50;
  let queueLen = 0;
  let runErr = null;

  try {
    const {
      links = [],
      expectedTagParams = ['tag', 'awc', 'tt', 'ref', 'sca_ref', 'subid', 'clickref', 'epi', 'pubref'],
      maxLinks = 50
    } = session.input || {};
    cap = Math.max(1, Math.min(HARD_CAP_LINKS, Number(maxLinks) || 50));
    const cleanParams = Array.isArray(expectedTagParams)
      ? expectedTagParams.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim().slice(0, 64)).slice(0, 25)
      : [];
    const queue = Array.isArray(links)
      ? [...new Set(links.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, cap)
      : [];
    queueLen = queue.length;

    for (const rawUrl of queue) {
      if (Date.now() - runStartedAt > MAX_RUN_MS) break;
      if (!session.hasBudgetFor(1)) break;

      processed++;
      if (rawUrl.length > 2048) {
        consecutiveFailures++;
        totalUnchargedFailures++;
        await session.pushData({ inputUrl: rawUrl.slice(0, 200), finalUrl: rawUrl.slice(0, 200), httpStatus: 0, statusLabel: 'REJECTED_URL_TOO_LONG', revenueLeak: false, strippedParams: [], outOfStockSignal: null, error: 'URL exceeds 2048 character cap (rejected, not truncated)', auditedAt: new Date().toISOString() });
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES || totalUnchargedFailures >= MAX_UNCHARGED_FAILURES) break;
        continue;
      }

      try {
        const remainingRunMs = Math.max(50, MAX_RUN_MS - (Date.now() - runStartedAt));
        const fetchRes = await safePublicFetch(rawUrl, {
          maxHops: 4,
          maxBytes: 1_500_000,
          totalDeadlineMs: Math.min(PER_ITEM_DEADLINE_MS, remainingRunMs),
          headers: {
            'User-Agent': 'DynoNode-RevenueGuard-Scanner/1.0 (+https://revenueguard.dynonode.com)',
            'Accept-Encoding': 'identity'
          },
          customFetcher,
          customDnsLookup
        });

        if (fetchRes.blocked || fetchRes.error) {
          consecutiveFailures++;
          totalUnchargedFailures++;
          const label = fetchRes.blocked
            ? (rawUrl === fetchRes.finalUrl
              ? (/DNS resolution failed|No DNS/i.test(fetchRes.error || '') ? 'DNS_UNRESOLVED' : 'BLOCKED_INVALID_OR_PRIVATE')
              : 'BLOCKED_REDIRECT_TARGET')
            : 'FETCH_ERROR';
          await session.pushData({
            inputUrl: rawUrl,
            finalUrl: fetchRes.finalUrl || rawUrl,
            httpStatus: fetchRes.status || 0,
            statusLabel: label,
            revenueLeak: false,
            strippedParams: [],
            outOfStockSignal: null,
            error: fetchRes.error,
            auditedAt: new Date().toISOString()
          });
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES || totalUnchargedFailures >= MAX_UNCHARGED_FAILURES) break;
          continue;
        }

        consecutiveFailures = 0;
        if ([403, 429, 502, 503, 504].includes(Number(fetchRes.status))) {
          consecutiveFailures++;
          totalUnchargedFailures++;
          await session.pushData({
            inputUrl: rawUrl,
            finalUrl: fetchRes.finalUrl || rawUrl,
            httpStatus: fetchRes.status,
            statusLabel: 'BOT_CHALLENGE_OR_GATEWAY_UNBILLED',
            revenueLeak: false,
            strippedParams: [],
            outOfStockSignal: null,
            error: `Merchant WAF/gateway/rate-limit challenge HTTP ${fetchRes.status} (unbilled)`,
            auditedAt: new Date().toISOString()
          });
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES || totalUnchargedFailures >= MAX_UNCHARGED_FAILURES) break;
          continue;
        }
        const classified = classifyAffiliateResponse({
          inputUrl: rawUrl,
          finalUrl: fetchRes.finalUrl,
          status: fetchRes.status,
          html: fetchRes.html,
          expectedTagParams: cleanParams
        });
        const chargeRes = await session.charge('link-audited', 1);
        if (chargeRes.charged) {
          await session.pushData({ ...classified, error: null, auditedAt: new Date().toISOString() });
        }
        if (chargeRes.eventChargeLimitReached) break;
      } catch (err) {
        consecutiveFailures++;
        totalUnchargedFailures++;
        await session.pushData({
          inputUrl: rawUrl,
          finalUrl: rawUrl,
          httpStatus: 0,
          statusLabel: 'FETCH_ERROR',
          revenueLeak: false,
          strippedParams: [],
          outOfStockSignal: null,
          error: err.message,
          auditedAt: new Date().toISOString()
        });
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES || totalUnchargedFailures >= MAX_UNCHARGED_FAILURES) break;
      }
    }
  } catch (err) {
    runErr = err;
  }
  const exitOut = await session.exit({ actor: 'affiliate-revenue-leak-scanner', processed, cap, skippedDueToCapOrBreaker: Math.max(0, queueLen - processed), totalUnchargedFailures, failed: Boolean(runErr), error: runErr ? runErr.message : null });
  if (runErr) throw runErr;
  return exitOut;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runActor().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
