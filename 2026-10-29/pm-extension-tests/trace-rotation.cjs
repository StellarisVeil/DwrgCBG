// 精确定位：搜索模式下首轮是否走完所有关键词
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHookServer } = require('./hook-server.cjs');

const EXT = path.resolve(process.env.PM_EXT);

const page = (kw, cards) => `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
  <h1>${kw || 'list'}</h1>
  <div class="product-item product-item-cards">
    <a class="main-title" href="/item/9">${kw || '号A'}</a>
    <div class="row-hd"><span class="price">¥1,100</span></div>
  </div>
</body></html>`;

(async () => {
  const hook = await createHookServer();
  const navs = [];
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-trace-'));

  const ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
           '--no-first-run', '--no-default-browser-check']
  });

  let sw = ctx.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'));
  if (!sw) { try { sw = await ctx.waitForEvent('serviceworker', { timeout: 8000 }); } catch (e) {} }
  const extId = new URL(sw.url()).host;

  await ctx.route('https://id5.cbg.163.com/**', async (route) => {
    const u = new URL(route.request().url());
    const kw = u.searchParams.get('keyword') || '';
    navs.push({ t: Date.now(), path: u.pathname, kw });
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: page(kw) });
  });

  // 写入 3 个关键词的搜索配置
  const setup = await ctx.newPage();
  await setup.goto(`chrome-extension://${extId}/options.html`);
  await setup.waitForTimeout(400);
  await setup.evaluate(async (hookUrl) => {
    await chrome.storage.local.set({
      pm_config: {
        enabled: true, pattern: 'https://id5.cbg.163.com/*', mode: 'search',
        baseInterval: 60, jitter: 30, reload: true,
        timeWindowEnabled: false, windowStart: 9, windowEnd: 23,
        itemSelector: '.product-item.product-item-cards', linkSelector: '',
        skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
        skins: [], threshold: 0,
        keywords: [
          { name: '于此岸赴宴', target: 300 },
          { name: '蜃景', target: 1000 },
          { name: '赤宴', target: 1200 }
        ],
        searchUrlTemplate: 'https://id5.cbg.163.com/cgi/mweb/pl?keyword={keyword}&order_by=price%20ASC',
        searchPriceThreshold: 50,
        searchPriceSelector: '.row-hd .price',
        searchPassId: 'p-TEST', __kwSig: 'sig',
        webhook: hookUrl
      },
      pm_notified: {}, pm_best: {}
    });
  }, hook.url);

  const t0 = Date.now();
  const p = await ctx.newPage();
  const logs = [];
  p.on('console', m => logs.push(m.text()));
  await p.goto('https://id5.cbg.163.com/cgi/mweb/pl', { waitUntil: 'domcontentloaded' });

  await p.waitForTimeout(110000);

  console.log('\n跳转时间线（相对起点，秒）:');
  navs.forEach(n => console.log(`  ${((n.t - t0) / 1000).toFixed(1)}s  keyword="${n.kw}"`));
  const kws = navs.filter(n => n.kw).map(n => n.kw);
  console.log('\n访问过的关键词:', JSON.stringify(kws));
  const uniq = [...new Set(kws)];
  console.log('不同关键词数量:', uniq.length, '/ 3');
  console.log('是否首轮走完全部:', uniq.length === 3 ? '是' : '否  ←←← 问题');
  console.log('控制台:', JSON.stringify(logs.slice(-8)));
  console.log('webhook 收到:', hook.state.hits.length);

  await ctx.close();
  await hook.close();
})().catch(e => { console.error('异常：', e); process.exit(2); });
