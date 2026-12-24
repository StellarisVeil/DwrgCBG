const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs'), path = require('path');
const EXT = path.resolve(process.env.PM_EXT);
const CONTENT_SRC = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');

const page = (kw) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
  <div id="app"><div class="loading">加载中…</div></div>
  <script>
    setTimeout(function () {
      document.getElementById('app').innerHTML =
        '<div class="list"><div class="list-item product-item product-item-cards">' +
        '<a class="main-title" href="/item/9">${kw}-A</a>' +
        '<div class="row-hd"><span class="price">¥1,150</span></div>' +
        '</div></div>';
    }, 3500);
  </script>
</body></html>`;

(async () => {
  const navs = [];
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    navs.push(u.searchParams.get('keyword') || '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(u.searchParams.get('keyword') || ''));
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${s.address().port}`;

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.on('pageerror', e => console.log('PAGEERROR:', String(e).slice(0, 300)));
  p.on('console', m => console.log('CONSOLE:', m.type(), m.text().slice(0, 300)));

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
    window.chrome = {
      storage: {
        local: {
          get(k) {
            const list = k == null ? Object.keys(window.__store) : (Array.isArray(k) ? k : [k]);
            const o = {}; list.forEach(x => { if (x in window.__store) o[x] = window.__store[x]; });
            return Promise.resolve(JSON.parse(JSON.stringify(o)));
          },
          set(o) { Object.assign(window.__store, JSON.parse(JSON.stringify(o))); return Promise.resolve(); }
        },
        onChanged: { addListener() {} }
      },
      runtime: { lastError: undefined, sendMessage(m, cb) { if (cb) cb({ ok: true }); } }
    };
  }, { store });

  await p.goto(`${origin}/pl?keyword=${encodeURIComponent('赤宴')}`, { waitUntil: 'domcontentloaded' });
  try {
    await p.addScriptTag({ content: CONTENT_SRC });
    console.log('script injected OK');
  } catch (e) {
    console.log('inject error:', String(e.message).slice(0, 400));
  }
  await p.waitForTimeout(12000);
  const out = await p.evaluate(() => ({
    logs: window.__store.pm_log || [],
    cards: document.querySelectorAll('.product-item.product-item-cards').length,
    hasChrome: !!window.chrome,
    keys: Object.keys(window.__store)
  }));
  console.log('hasChrome:', out.hasChrome, 'storeKeys:', out.keys);
  console.log('cards in DOM now:', out.cards);
  console.log('logs:', JSON.stringify(out.logs, null, 1));
  await browser.close(); await new Promise(r => s.close(r));
})().catch(e => { console.error(e); process.exit(2); });
