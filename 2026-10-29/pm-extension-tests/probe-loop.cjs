// 探针：单关键词多轮循环，确认第二轮为何不触发
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs'), path = require('path');
const EXT = path.resolve(process.env.PM_EXT);
let SRC = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');

// 探针1：调度决策
SRC = SRC.replace(
  '    schedule(() => { location.href = nextUrl; }, delay);',
  '    console.log("PROBE sched delay=" + Math.round(delay/1000) + "s autoStart=" + autoStart + " newRound=" + startingNewRound + " complete=" + pass.complete + " next=" + kwName(nextKw));\n' +
  '    schedule(() => { location.href = nextUrl; }, delay);'
);
// 探针2：入口
SRC = SRC.replace(
  'async function runSearchCycle() {',
  'async function runSearchCycle() {\n    console.log("PROBE enter cycle url=" + location.href.slice(-40));'
);

let idx = 0;
const PRICES = [2000, 2000, 1800, 1800];
const page = (p) => `<html><body><div class="product-item product-item-cards">
  <a class="main-title" href="/i/${p}">x</a><div class="row-hd"><span class="price">¥${p}</span></div>
</div></body></html>`;

(async () => {
  const hits = [];
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/favicon.ico') { res.writeHead(404); res.end(); return; }
    hits.push({ t: Date.now(), kw: u.searchParams.get('keyword') || '', path: u.pathname });
    const p = PRICES[Math.min(idx++, PRICES.length - 1)];
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(p));
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${s.address().port}`;

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.on('console', m => { const t = m.text(); if (t.startsWith('PROBE')) console.log('  ' + t); });
  p.on('pageerror', e => console.log('  [pageerror]', String(e).slice(0, 200)));

  const cfg = {
    enabled: true, pattern: origin + '/*', mode: 'search',
    baseInterval: 60, jitter: 0, hopMinSec: 15, hopMaxSec: 15,
    timeWindowEnabled: false, windowStart: 0, windowEnd: 0,
    itemSelector: '.product-item.product-item-cards', linkSelector: '',
    skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
    skins: [], threshold: 0,
    keywords: [{ name: 'A', target: 999999 }, { name: 'B', target: 999999 }],
    searchUrlTemplate: origin + '/pl?keyword={keyword}&order_by=price%20ASC',
    searchPriceThreshold: 999999, searchPriceSelector: '.row-hd .price',
    searchPassId: 'p1', runToken: 'r1', webhook: ''
  };

  await p.addInitScript(({ seed }) => {
    const KEY = '__pm_store';
    if (!localStorage.getItem(KEY)) localStorage.setItem(KEY, JSON.stringify(seed));
    const read = () => JSON.parse(localStorage.getItem(KEY) || '{}');
    window.__readStore = read;
    window.chrome = {
      storage: {
        local: {
          get(k) {
            const st = read();
            const list = k == null ? Object.keys(st) : (Array.isArray(k) ? k : [k]);
            const o = {}; list.forEach(x => { if (x in st) o[x] = st[x]; });
            return Promise.resolve(JSON.parse(JSON.stringify(o)));
          },
          set(obj) {
            const st = read(); Object.assign(st, JSON.parse(JSON.stringify(obj)));
            localStorage.setItem(KEY, JSON.stringify(st)); return Promise.resolve();
          },
          remove(k) {
            const st = read(); (Array.isArray(k) ? k : [k]).forEach(x => delete st[x]);
            localStorage.setItem(KEY, JSON.stringify(st)); return Promise.resolve();
          }
        },
        onChanged: { addListener() {} }
      },
      runtime: { lastError: undefined, sendMessage(m, cb) { if (cb) cb({ ok: true }); } }
    };
  }, { seed: { pm_config: cfg, pm_notified: {}, pm_best: {}, pm_log: [], pm_track: {} } });
  await p.addInitScript({ content: SRC });

  const t0 = Date.now();
  await p.goto(`${origin}/pl?keyword=${encodeURIComponent('A')}`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(70000);

  console.log('\n  请求时间线:');
  hits.forEach(h => console.log(`    +${((h.t - t0) / 1000).toFixed(1)}s kw=${h.kw}`));

  const out = await p.evaluate(() => ({
    logs: (window.__readStore().pm_log) || [],
    track: window.__readStore().pm_track || {}
  }));
  console.log('\n  日志:', out.logs.map(l => `${l.time} ¥${l.price} ev=${l.event || '-'}`).join(' | '));
  console.log('  track:', JSON.stringify(out.track));

  await browser.close();
  await new Promise(r => s.close(r));
})().catch(e => { console.error(e); process.exit(2); });
