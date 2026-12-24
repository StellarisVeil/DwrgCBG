// 深挖 addLog 是否真的写入
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs'), path = require('path');
const EXT = path.resolve(process.env.PM_EXT);
let SRC = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');

const probes = [
  ['function addLog(entry) {', 'function addLog(entry) { console.log("PROBE addLog called");'],
  ['const price = readCardPrice(first);', 'const price = readCardPrice(first); console.log("PROBE price=" + price + " target=" + target);'],
  ['        await chrome.storage.local.set({ [LOG_KEY]: list });', '        await chrome.storage.local.set({ [LOG_KEY]: list }); console.log("PROBE log written len=" + list.length);']
];
for (const [a, b] of probes) {
  if (!SRC.includes(a)) console.log('MISS PROBE:', a);
  SRC = SRC.replace(a, b);
}

const html = (kw) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
  <div id="app"><div class="loading">加载中…</div></div>
  <script>
    setTimeout(function () {
      document.getElementById('app').innerHTML =
        '<div class="list"><div class="list-item product-item product-item-cards">' +
        '<a class="main-title" href="/item/9">x-A</a>' +
        '<div class="row-hd"><span class="price">¥1,150</span></div>' +
        '</div></div>';
    }, 3500);
  </script>
</body></html>`;

(async () => {
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html(u.searchParams.get('keyword') || ''));
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${s.address().port}`;

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.on('console', m => { const t = m.text(); if (t.startsWith('PROBE') || t.includes('价格监控')) console.log('[c]', t.slice(0, 200)); });
  p.on('pageerror', e => console.log('[pageerror]', String(e).slice(0, 300)));

  const store = {
    pm_config: {
      enabled: true, pattern: origin + '/*', mode: 'search',
      baseInterval: 1, jitter: 0, reload: true,
      timeWindowEnabled: false, windowStart: 0, windowEnd: 0,
      itemSelector: '.product-item.product-item-cards', linkSelector: '',
      skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
      skins: [], threshold: 0,
      keywords: [{ name: '赤宴', target: 1200 }],
      searchUrlTemplate: origin + '/pl?keyword={keyword}&order_by=price%20ASC',
      searchPriceThreshold: 50, searchPriceSelector: '.row-hd .price',
      searchPassId: 'p1', runToken: 'r1', webhook: ''
    },
    pm_notified: {}, pm_best: {}, pm_log: []
  };
  await p.addInitScript(({ store }) => {
    window.__store = store;
    window.__writes = [];
    window.chrome = {
      storage: {
        local: {
          get(k) {
            const list = k == null ? Object.keys(window.__store) : (Array.isArray(k) ? k : [k]);
            const o = {}; list.forEach(x => { if (x in window.__store) o[x] = window.__store[x]; });
            return Promise.resolve(JSON.parse(JSON.stringify(o)));
          },
          set(o) {
            window.__writes.push(Object.keys(o).join(','));
            Object.assign(window.__store, JSON.parse(JSON.stringify(o)));
            return Promise.resolve();
          }
        },
        onChanged: { addListener() {} }
      },
      runtime: { lastError: undefined, sendMessage(m, cb) { if (cb) cb({ ok: true }); } }
    };
  }, { store });

  await p.goto(`${origin}/pl?keyword=${encodeURIComponent('赤宴')}`, { waitUntil: 'domcontentloaded' });
  await p.addScriptTag({ content: SRC });
  await p.waitForTimeout(14000);
  const out = await p.evaluate(() => ({ logs: window.__store.pm_log || [], writes: window.__writes, sameStore: window.__store === window.__storeRef }));
  console.log('writes:', JSON.stringify(out.writes));
  console.log('logs:', out.logs.length, JSON.stringify(out.logs, null, 1).slice(0, 500));
  await browser.close(); await new Promise(r => s.close(r));
})().catch(e => { console.error(e); process.exit(2); });
