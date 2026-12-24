// 修正版：卡片异步渲染（Vue 客户端渲染）场景下，扩展能否读到底价
// 注意：搜索模式会在扫描后导航到下一个关键词，所以桩存储必须跨导航持久
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs'), path = require('path');
const EXT = path.resolve(process.env.PM_EXT);
const CONTENT_SRC = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');

let pass = 0, fail = 0; const failures = [];
function check(n, c, d) {
  if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; failures.push(n + (d ? ' → ' + d : '')); console.log('  ✗ ' + n + (d ? ' → ' + d : '')); }
}

const RENDER_DELAY = Number(process.env.RENDER_DELAY || 3500);

const html = (kw, price) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
  <div id="app"><div class="loading">加载中…</div></div>
  <script>
    setTimeout(function () {
      document.getElementById('app').innerHTML =
        '<div class="list"><div class="list-item product-item product-item-cards">' +
        '<a class="main-title" href="/item/9">${kw}-号A</a>' +
        '<div class="row-hd"><span class="price">¥${price}</span></div>' +
        '</div></div>';
    }, ${RENDER_DELAY});
  </script>
</body></html>`;

const PRICES = { '赤宴': '1,150', '蜃景': '3,600', '于此岸赴宴': '280' };

function startSite() {
  const navs = [];
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const kw = u.searchParams.get('keyword') || '';
    navs.push({ t: Date.now(), kw });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html(kw || 'home', PRICES[kw] || '1000'));
  });
  return new Promise(r => s.listen(0, '127.0.0.1', () => r({ port: s.address().port, navs, close: () => new Promise(c => s.close(c)) })));
}

(async () => {
  const site = await startSite();
  const origin = `http://127.0.0.1:${site.port}`;
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', e => { errors.push(String(e)); console.log('[pageerror]', String(e).slice(0, 300)); });
  p.on('console', m => { const t = m.text(); if (t.includes('价格监控')) console.log('[c]', t.slice(0, 200)); });

  const cfg = {
    enabled: true, pattern: origin + '/*', mode: 'search',
    baseInterval: 2, jitter: 0, reload: true,
    timeWindowEnabled: false, windowStart: 0, windowEnd: 0,
    itemSelector: '.product-item.product-item-cards', linkSelector: '',
    skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
    skins: [], threshold: 0,
    keywords: [
      { name: '赤宴', target: 1200 },
      { name: '蜃景', target: 1000 },
      { name: '于此岸赴宴', target: 300 }
    ],
    searchUrlTemplate: origin + '/pl?keyword={keyword}&order_by=price%20ASC',
    searchPriceThreshold: 50, searchPriceSelector: '.row-hd .price',
    searchPassId: 'p1', runToken: 'r1', webhook: ''
  };

  // 桩：用 localStorage 持久化，跨导航不丢（贴近真实 chrome.storage）
  await p.addInitScript(({ seed }) => {
    const KEY = '__pm_store';
    if (!localStorage.getItem(KEY)) localStorage.setItem(KEY, JSON.stringify(seed));
    const read = () => JSON.parse(localStorage.getItem(KEY) || '{}');
    const write = (o) => localStorage.setItem(KEY, JSON.stringify(o));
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
            const st = read();
            Object.assign(st, JSON.parse(JSON.stringify(obj)));
            write(st);
            return Promise.resolve();
          }
        },
        onChanged: { addListener() {} }
      },
      runtime: { lastError: undefined, sendMessage(m, cb) { if (cb) cb({ ok: true }); } }
    };
  }, { seed: { pm_config: cfg, pm_notified: {}, pm_best: {}, pm_log: [] } });

  // 每个新文档都自动注入 content.js（模拟 manifest 的声明式注入，跨导航有效）
  await p.addInitScript({ content: CONTENT_SRC });

  console.log(`\n[场景] 卡片在 ${RENDER_DELAY}ms 后才渲染（模拟 Vue 异步渲染）`);
  await p.goto(`${origin}/pl?keyword=${encodeURIComponent('赤宴')}`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(30000);

  const logs = await p.evaluate(() => (window.__readStore().pm_log) || []);
  console.log('  日志条数:', logs.length);
  logs.forEach(l => console.log(`    ${l.time} | ${l.keyword} | price=${l.price} | ${l.result}`));
  const navKws = site.navs.filter(n => n.kw).map(n => n.kw);

  check('读到真实底价（不再是"未找到商品卡片"）', logs.some(l => l.price != null),
    logs.map(l => l.result).join(' | '));
  check('三个关键词都扫到价格', logs.filter(l => l.price != null).length >= 3,
    '实际 ' + logs.filter(l => l.price != null).length);
  check('赤宴底价 1150', logs.some(l => l.keyword === '赤宴' && l.price === 1150), '');
  check('蜃景底价 3600', logs.some(l => l.keyword === '蜃景' && l.price === 3600), '');
  check('于此岸赴宴底价 280', logs.some(l => l.keyword === '于此岸赴宴' && l.price === 280), '');
  check('完成了关键词轮转', navKws.length >= 3, JSON.stringify(navKws));
  check('无未捕获异常', errors.length === 0, errors.join('|'));

  await browser.close();
  await site.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) { failures.forEach(f => console.log('  FAIL: ' + f)); process.exit(1); }
})().catch(e => { console.error('异常:', e); process.exit(2); });
