// 确认：同一轮里既有价格变动又命中目标价时，实际产生几条记录 / 几条企微消息
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs'), path = require('path');
const EXT = path.resolve(process.env.PM_EXT);
const CONTENT_SRC = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
const { createHookServer } = require('./hook-server.cjs');

let idx = 0;
const PRICES = [2000, 1800];
const page = (p) => `<html><body><div class="product-item product-item-cards">
  <a class="main-title" href="/i/${p}">x</a><div class="row-hd"><span class="price">¥${p}</span></div>
</div></body></html>`;

(async () => {
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/favicon.ico') { res.writeHead(404); res.end(); return; }
    const p = PRICES[Math.min(idx++, PRICES.length - 1)];
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(p));
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${s.address().port}`;

  const hook = await createHookServer();
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const p = await ctx.newPage();

  // 目标价 1900：1800 既"补货"又"命中目标价"
  const cfg = {
    enabled: true, pattern: origin + '/*', mode: 'search',
    baseInterval: 60, jitter: 0, hopMinSec: 15, hopMaxSec: 15,
    timeWindowEnabled: false, windowStart: 0, windowEnd: 0,
    itemSelector: '.product-item.product-item-cards', linkSelector: '',
    skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
    skins: [], threshold: 0,
    keywords: [{ name: 'A', target: 1900 }, { name: 'B', target: 1 }],  // B 永远不会命中
    searchUrlTemplate: origin + '/pl?keyword={keyword}&order_by=price%20ASC',
    searchPriceThreshold: 1900, searchPriceSelector: '.row-hd .price',
    searchPassId: 'p1', runToken: 'r1', webhook: hook.url
  };

  await p.addInitScript(({ seed }) => {
    const KEY = '__pm_store';
    if (!localStorage.getItem(KEY)) localStorage.setItem(KEY, JSON.stringify(seed));
    const read = () => JSON.parse(localStorage.getItem(KEY) || '{}');
    window.__readStore = read;
    window.__sent = JSON.parse(localStorage.getItem('__sent') || '[]');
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
      runtime: { lastError: undefined, sendMessage(m, cb) { window.__sent.push(m); localStorage.setItem('__sent', JSON.stringify(window.__sent)); if (cb) cb({ ok: true }); } }
    };
  }, { seed: { pm_config: cfg, pm_notified: {}, pm_best: {}, pm_log: [], pm_track: {} } });

  await p.addInitScript({ content: CONTENT_SRC });
  await p.goto(`${origin}/pl?keyword=${encodeURIComponent('A')}`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(80000);

  const out = await p.evaluate(() => ({
    sent: window.__sent,
    logs: (window.__readStore().pm_log) || []
  }));

  console.log('\n=== 查询记录（共 ' + out.logs.length + ' 条）===');
  out.logs.forEach((l, i) => {
    console.log(`  #${i + 1} [${l.keyword}] ${l.time} ¥${l.price} event=${l.event || '-'} | ${String(l.result).slice(0, 70)}`);
  });

  console.log('\n=== 发出的消息（共 ' + out.sent.length + ' 条）===');
  out.sent.forEach((m, i) => {
    const kinds = (m.hits || []).map(h => h.kind).join(',');
    console.log(`  #${i + 1} ${m.type} hits=[${kinds}]`);
  });

  console.log('\n=== 结论 ===');
  const dupLog = out.logs.length > 2;
  console.log('  查询记录是否重复（同一价格出现多行）:', dupLog ? '是' : '否');
  console.log('  企微消息是否分开（补货/卖出 + 命中各一条）:', out.sent.length > 2 ? '是' : '否');

  await ctx.close();
  await browser.close();
  await new Promise(r => s.close(r));
  await hook.close();
})().catch(e => { console.error(e); process.exit(2); });
