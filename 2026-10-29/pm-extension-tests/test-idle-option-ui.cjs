// 选项页冒烟测试：「闲时保活」勾选框存在、旧配置默认勾选、取消勾选后能落盘（v0.20.14）
const { chromium } = require('playwright-core');
const fs = require('fs'), path = require('path');
const EXT = path.join(__dirname, '..', 'price-monitor-extension');
const OPTIONS_URL = 'file:///' + path.join(EXT, 'options.html').replace(/\\/g, '/');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
let pass = 0, fail = 0; const failures = [];
function check(n, c, d) {
  if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; failures.push(n + (d ? ' → ' + d : '')); console.log('  ✗ ' + n + (d ? ' → ' + d : '')); }
}

const baseCfg = {
  enabled: false, pattern: 'https://id5.cbg.163.com/*', mode: 'search',
  baseInterval: 1800, jitter: 300, reload: true,
  timeWindowEnabled: true, windowStart: 9, windowEnd: 23,
  dayFilterEnabled: false, activeDays: [1, 2, 3, 4, 5, 6, 0],
  stallAlertEnabled: false,
  itemSelector: '.product-item.product-item-cards', linkSelector: '',
  keywords: [{ name: '赤宴', target: 1200 }],
  searchUrlTemplate: 'https://id5.cbg.163.com/cgi/mweb/pl?keyword={keyword}&order_by=price%20ASC',
  searchPriceThreshold: 50, searchPriceSelector: '.row-hd .price',
  webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test'
};

(async () => {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true });

  const openOptions = async (input) => {
    // 允许传整份 seed（含 pm_config_backup 等），也兼容只传 cfg
    const seed = (input && ('pm_config' in input || 'pm_config_backup' in input)) ? input : { pm_config: input, pm_notified: {}, pm_best: {}, pm_log: [] };
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const errs = [];
    p.on('pageerror', e => errs.push(String(e)));
    await p.addInitScript(({ seed }) => {
      const KEY = '__store';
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
            set(obj) { const st = read(); Object.assign(st, JSON.parse(JSON.stringify(obj))); localStorage.setItem(KEY, JSON.stringify(st)); return Promise.resolve(); },
            remove(k) { const st = read(); (Array.isArray(k) ? k : [k]).forEach(x => delete st[x]); localStorage.setItem(KEY, JSON.stringify(st)); return Promise.resolve(); }
          },
          onChanged: { addListener() {} }
        },
        tabs: { query: async () => [], update: async () => ({}) },
        runtime: { sendMessage: async () => ({ ok: true }), openOptionsPage() {}, lastError: undefined },
        alarms: { create() {}, get: async () => null, onAlarm: { addListener() {} } }
      };
    }, { seed });
    await p.goto(OPTIONS_URL, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(600);
    return { ctx, p, errs };
  };

  // ---- 1. 旧配置（没有该字段）→ 默认勾选 ----
  console.log('\n[1] 旧配置没有 idleKeepaliveEnabled');
  {
    const { ctx, p, errs } = await openOptions({ pm_config: { ...baseCfg }, pm_notified: {}, pm_best: {}, pm_log: [] });
    const has = await p.locator('#idleKeepaliveEnabled').count();
    const checked = has ? await p.locator('#idleKeepaliveEnabled').isChecked() : null;
    check('勾选框存在', has === 1, String(has));
    check('旧配置默认勾选（保持原行为）', checked === true, String(checked));
    check('无脚本异常', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---- 2. 已存 false → 取消勾选，且保存后仍为 false ----
  console.log('\n[2] 已存 idleKeepaliveEnabled:false');
  {
    const { ctx, p, errs } = await openOptions({ ...baseCfg, idleKeepaliveEnabled: false });
    const checked = await p.locator('#idleKeepaliveEnabled').isChecked();
    check('回显为不勾选', checked === false, String(checked));

    // 不启用监控 → 保存不需要 webhook/关键词校验，专测落盘
    await p.locator('#enabled').uncheck();
    await p.locator('#idleKeepaliveEnabled').uncheck();
    await p.locator('#save').click();
    await p.waitForTimeout(500);
    const saved = await p.evaluate(() => window.__readStore().pm_config || {});
    check('保存后仍为不勾选', saved.idleKeepaliveEnabled === false, JSON.stringify(saved.idleKeepaliveEnabled));
    check('无脚本异常', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---- 3. 勾上后保存 → true ----
  console.log('\n[3] 勾选闲时保活并保存');
  {
    const { ctx, p } = await openOptions({ ...baseCfg, idleKeepaliveEnabled: false });
    await p.locator('#enabled').uncheck();
    await p.locator('#idleKeepaliveEnabled').check();
    await p.locator('#save').click();
    await p.waitForTimeout(500);
    const saved = await p.evaluate(() => window.__readStore().pm_config || {});
    check('保存后为勾选', saved.idleKeepaliveEnabled === true, JSON.stringify(saved.idleKeepaliveEnabled));
    await ctx.close();
  }

  // ---- 4. 配置丢了但有备份 → 打开配置页自动恢复（v0.20.15 / 备份不含 Webhook） ----
  console.log('\n[4] pm_config 丢失 + 有备份 → 自动恢复（Webhook 不在备份里）');
  {
    const bakCfg = { ...baseCfg, enabled: true,
      keywords: [{ name: '宿伞-东风遥', target: 400 }, { name: '赤宴', target: 1200 }] };
    delete bakCfg.webhook;   // 备份不含敏感值
    const { ctx, p, errs } = await openOptions({
      pm_config_backup: { at: Date.now() - 86400000, cfg: bakCfg },
      pm_notified: {}, pm_best: {}, pm_log: []
    });
    const hook = await p.locator('#webhook').inputValue();
    const kw = await p.locator('#keywords').inputValue();
    const enabledChecked = await p.locator('#enabled').isChecked();
    const st = await p.locator('#status').innerText().catch(() => '');
    const store = await p.evaluate(() => window.__readStore());
    check('关键词已从备份回填', /宿伞-东风遥,400/.test(kw), kw);
    check('Webhook 保持空白（备份没有它）', hook === '', hook);
    check('缺 Webhook 时不自动启用', enabledChecked === false, String(enabledChecked));
    check('pm_config 已写回库', !!store.pm_config && Array.isArray(store.pm_config.keywords), JSON.stringify(store.pm_config && store.pm_config.enabled));
    check('状态栏提示要补 Webhook', /Webhook/.test(st) && /恢复/.test(st), st);
    check('无脚本异常', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---- 5. 保存时留下上一份配置的备份，且不含 Webhook（v0.20.16） ----
  console.log('\n[5] 保存时自动备份上一份配置（不含敏感值）');
  {
    const { ctx, p, errs } = await openOptions({ ...baseCfg, webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=old-one' });
    await p.locator('#enabled').uncheck();
    await p.fill('#webhook', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=new-one');
    await p.locator('#save').click();
    await p.waitForTimeout(500);
    const bak = await p.evaluate(() => window.__readStore().pm_config_backup || null);
    const cur = await p.evaluate(() => window.__readStore().pm_config || {});
    check('备份已写入', !!bak && !!bak.cfg, JSON.stringify(bak && bak.at));
    check('备份里没有 Webhook', !!bak && !!bak.cfg && !('webhook' in bak.cfg), JSON.stringify(bak && bak.cfg && Object.keys(bak.cfg).slice(0, 6)));
    check('备份里保留了关键词', !!bak && !!bak.cfg && Array.isArray(bak.cfg.keywords) && bak.cfg.keywords.length > 0, JSON.stringify(bak && bak.cfg && bak.cfg.keywords));
    check('当前配置是新 Webhook', /key=new-one/.test(cur.webhook || ''), cur.webhook);
    check('无脚本异常', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) { failures.forEach(f => console.log('  FAIL: ' + f)); process.exit(1); }
})().catch(e => { console.error('异常:', e); process.exit(2); });