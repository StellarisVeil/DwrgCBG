// 复现用户操作：装扩展 → 在藏宝阁页面点「监控当前页面」→ 观察是否真的去搜索
const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHookServer } = require('./hook-server.cjs');

const EXT = path.resolve(process.env.PM_EXT);

const LIST_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>藏宝阁</title></head><body>
  <div class="product-item product-item-cards">
    <a class="main-title" href="/item/1">号A</a>
    <div class="row-hd"><span class="price">¥1,880</span></div>
    <div class="card-item"><div class="name-wrap"><span class="name">赤宴</span></div></div>
  </div>
</body></html>`;

const SEARCH_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>搜索结果</title></head><body>
  <div class="product-item product-item-cards">
    <a class="main-title" href="/item/9">赤宴号</a>
    <div class="row-hd"><span class="price">¥1,100</span></div>
  </div>
</body></html>`;

(async () => {
  const hook = await createHookServer();
  const navs = [];
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-repro-'));

  const ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run', '--no-default-browser-check'
    ]
  });

  let sw = ctx.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'));
  if (!sw) { try { sw = await ctx.waitForEvent('serviceworker', { timeout: 8000 }); } catch (e) {} }
  const extId = new URL(sw.url()).host;

  // 拦截藏宝阁域名
  await ctx.route('https://id5.cbg.163.com/**', async (route) => {
    const u = new URL(route.request().url());
    navs.push(u.pathname + u.search);
    const isSearch = u.searchParams.has('keyword');
    await route.fulfill({
      status: 200, contentType: 'text/html; charset=utf-8',
      body: isSearch ? SEARCH_HTML : LIST_HTML
    });
  });

  const page = await ctx.newPage();
  const logs = [];
  page.on('console', m => logs.push(m.text()));

  // ==== 场景 A：用户从没配置过，直接点「监控当前页面」 ====
  console.log('\n===== 场景 A：全新安装，点「监控当前页面」 =====');
  await page.goto('https://id5.cbg.163.com/cgi/mweb/pl', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);

  const pop = await ctx.newPage();
  await pop.goto(`chrome-extension://${extId}/popup.html`);
  await pop.waitForTimeout(400);
  await page.bringToFront();           // 真实场景：活动标签是藏宝阁页
  await pop.waitForTimeout(200);
  const activeUrl = await pop.evaluate(async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return t && t.url;
  });
  console.log('  当前活动标签:', activeUrl);
  const navsBefore = navs.length;
  await pop.evaluate(() => document.getElementById('monitor').click());
  await pop.waitForTimeout(500);
  const popStatus = await pop.textContent('#status');

  const clickTs = Date.now();
  const cfgA = await pop.evaluate(async () => (await chrome.storage.local.get('pm_config')).pm_config);
  console.log('  弹窗提示:', JSON.stringify(popStatus));
  console.log('  写入配置 mode =', cfgA && cfgA.mode, '| enabled =', cfgA && cfgA.enabled,
              '| webhook =', cfgA && cfgA.webhook ? '(有)' : '(空)');
  console.log('  关键词 =', JSON.stringify(cfgA && cfgA.keywords));

  // 观察 8 秒内是否有搜索跳转
  for (let t = 0; t < 30; t += 2) {
    await page.waitForTimeout(2000);
    const ns = navs.slice(navsBefore);
    const searched = ns.filter(n => n.includes('keyword='));
    console.log(`  第 ${t + 2}s 跳转次数=${ns.length} 其中搜索=${searched.length}`);
    if (searched.length) { console.log('  ★ 首次搜索耗时约', t + 2, '秒'); break; }
  }
  const navsA = navs.slice(navsBefore);
  console.log('  全部跳转:', JSON.stringify(navsA));
  const searchedA = navsA.some(n => n.includes('keyword='));
  console.log('  是否真的发起了搜索:', searchedA ? '是' : '否  ←←← 问题所在');

  // ==== 场景 B：配置页保存过（搜索模式），再点「监控当前页面」 ====
  console.log('\n===== 场景 B：刚在配置页保存过，再点「监控当前页面」 =====');
  await pop.evaluate(async (hookUrl) => {
    await chrome.storage.local.set({
      pm_config: {
        enabled: false, pattern: 'https://id5.cbg.163.com/*', mode: 'search',
        baseInterval: 60, jitter: 30, reload: true,
        timeWindowEnabled: false, windowStart: 9, windowEnd: 23,
        itemSelector: '.product-item.product-item-cards', linkSelector: '',
        skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
        skins: [], threshold: 0,
        keywords: [{ name: '于此岸赴宴', target: 300 }, { name: '蜃景', target: 1000 }, { name: '赤宴', target: 1200 }],
        searchUrlTemplate: 'https://id5.cbg.163.com/cgi/mweb/pl?keyword={keyword}&order_by=price%20ASC',
        searchPriceThreshold: 50,
        searchPriceSelector: '.row-hd .price',
        webhook: hookUrl
      }
    });
  }, hook.url);

  await page.goto('https://id5.cbg.163.com/cgi/mweb/pl', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(500);
  await page.bringToFront();
  await pop.waitForTimeout(200);
  const activeUrl2 = await pop.evaluate(async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return t && t.url;
  });
  console.log('  当前活动标签:', activeUrl2);
  const navsBefore2 = navs.length;
  await pop.evaluate(() => document.getElementById('monitor').click());
  await page.waitForTimeout(20000);
  const navsB = navs.slice(navsBefore2);
  console.log('  9 秒内页面跳转:', JSON.stringify(navsB));
  console.log('  是否真的发起了搜索:', navsB.some(n => n.includes('keyword=')) ? '是' : '否  ←←← 问题所在');
  const pageLogs = await page.evaluate(() => (window.__pmLogs || []));
  console.log('  页面控制台:', JSON.stringify(logs.slice(-6)));
  void pageLogs;

  await ctx.close();
  await hook.close();
  /* 临时目录交由系统清理 */
})().catch(e => { console.error('复现脚本异常：', e); process.exit(2); });
