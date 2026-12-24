// 复现用户路径：搜索跑过一轮 → 回到主页 → 关掉再开启 → 是否立刻搜索
const { chromium } = require('playwright');
const fs = require('fs'), os = require('os'), path = require('path');
const { createHookServer } = require('./hook-server.cjs');
const EXT = path.resolve(process.env.PM_EXT);

const html = (kw) => `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
  <h1>${kw || 'home'}</h1>
  <div class="product-item product-item-cards">
    <a class="main-title" href="/item/9">${kw || '号A'}</a>
    <div class="row-hd"><span class="price">¥1,100</span></div>
  </div>
</body></html>`;

(async () => {
  const hook = await createHookServer();
  const navs = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-toggle-'));
  const ctx = await chromium.launchPersistentContext(dir, {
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
    navs.push({ t: Date.now(), kw });
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html(kw) });
  });

  const setup = await ctx.newPage();
  await setup.goto(`chrome-extension://${extId}/options.html`);
  await setup.waitForTimeout(300);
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
        searchPriceThreshold: 50, searchPriceSelector: '.row-hd .price',
        searchPassId: 'p1', __kwSig: 'sig', runToken: 'r-init', webhook: hookUrl
      },
      pm_notified: {}, pm_best: {}
    });
  }, hook.url);

  const p = await ctx.newPage();
  await p.goto('https://id5.cbg.163.com/cgi/mweb/pl', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(12000);
  console.log('\n[第一次启用] 访问记录:');
  navs.forEach(n => console.log(`  keyword="${n.kw}"`));

  // ==== 回到主页 ====
  console.log('\n===== 回到主页，观察是否立刻去搜索 =====');
  const before = navs.length;
  const t0 = Date.now();
  await p.goto('https://id5.cbg.163.com/', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(6000);
  const homeNavs = navs.slice(before);
  console.log('  主页停留 6 秒内的跳转:', JSON.stringify(homeNavs.map(n => n.kw)));
  console.log('  是否自动去搜索:', homeNavs.some(n => n.kw) ? '是' : '否  ←←← 问题');

  // ==== 关闭再开启 ====
  console.log('\n===== 用弹窗开关关掉再开启 =====');
  const pop = await ctx.newPage();
  await pop.goto(`chrome-extension://${extId}/popup.html`);
  await pop.waitForTimeout(300);
  await p.bringToFront();
  const before2 = navs.length;
  const t1 = Date.now();
  await pop.evaluate(() => document.getElementById('enabled').click()); // 关
  await pop.waitForTimeout(800);
  await pop.evaluate(() => document.getElementById('enabled').click()); // 开
  await pop.waitForTimeout(8000);
  const toggleNavs = navs.slice(before2);
  console.log('  开关后 8 秒内跳转:', JSON.stringify(toggleNavs.map(n => n.kw)));
  const firstSearch = toggleNavs.find(n => n.kw);
  console.log('  是否去搜索:', firstSearch ? '是' : '否  ←←← 问题');
  if (firstSearch) console.log('  首个搜索耗时:', ((firstSearch.t - t1) / 1000).toFixed(1), '秒');

  await ctx.close();
  await hook.close();
})().catch(e => { console.error('异常:', e); process.exit(2); });
