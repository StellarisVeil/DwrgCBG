// 验证「重复验证也要发消息」：
//   1) 登录页/验证页不在搜索结果页上（URL 不带 keyword）时也要识别并发消息（旧版会静默死等）
//   2) 同一启用令牌内、同一页面同一原因的重复触发不刷屏（保活重载不轰炸）
//   3) 用户手动重新启用（runToken 变了）后再次被要求验证 → 必须再发一条消息
const { chromium } = require('playwright-core');
const fs = require('fs'), path = require('path'), http = require('http');
const EXT = path.resolve(process.env.PM_EXT || path.join(__dirname, '..', 'price-monitor-extension'));
const CONTENT_SRC = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
const SHARED_SRC = fs.readFileSync(path.join(EXT, 'window-shared.js'), 'utf8');

const BROWSERS = [
  process.env.PM_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);

let pass = 0, fail = 0; const failures = [];
function check(n, c, d) {
  if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; failures.push(n + (d ? ' → ' + d : '')); console.log('  ✗ ' + n + (d ? ' → ' + d : '')); }
}

const PAGES = {
  // 滑块验证页
  slider: `<html><body><div id="nc_1_wrapper"><div>请拖动滑块完成验证</div></div></body></html>`,
  // 登录墙：标题里没有「登录」二字，靠登录表单识别（新增规则）
  loginWall: `<html><head><title>第五人格藏宝阁</title></head><body>
      <div class="login-form"><h2>扫码登录</h2>
        <input type="password" placeholder="密码"><button>登录</button></div>
    </body></html>`,
  normal: `<html><body><div class="product-item product-item-cards">
      <a class="main-title" href="/item/9">号A</a>
      <div class="row-hd"><span class="price">¥1,100</span></div>
    </div></body></html>`
};

(async () => {
  const navs = [];
  let plPage = 'normal';
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    navs.push({ t: Date.now(), kw: u.searchParams.get('keyword') || '', path: u.pathname });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (u.pathname === '/user/signin') { res.end(PAGES.loginWall); return; }
    res.end(PAGES[plPage] || PAGES.normal);
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${s.address().port}`;

  const exe = BROWSERS.find(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
  if (!exe) { console.error('找不到可用的 Edge/Chrome，无法运行'); process.exit(2); }
  const browser = await chromium.launch({ executablePath: exe, headless: true });

  const cfg = {
    enabled: true, pattern: origin + '/*', mode: 'search',
    baseInterval: 60, jitter: 0,
    hopMinSec: 15, hopMaxSec: 15,
    timeWindowEnabled: false, windowStart: 0, windowEnd: 0,
    itemSelector: '.product-item.product-item-cards', linkSelector: '',
    skinNameSelector: '', titleSelector: '', accountPriceSelector: '',
    skins: [], threshold: 0,
    keywords: [{ name: '赤宴', target: 1200 }, { name: '蜃景', target: 1000 }],
    searchUrlTemplate: origin + '/pl?keyword={keyword}&order_by=price%20ASC',
    searchPriceThreshold: 50, searchPriceSelector: '.row-hd .price',
    searchPassId: 'p1', runToken: 'r1', webhook: ''
  };
  const seed = JSON.parse(JSON.stringify({
    pm_config: cfg, pm_notified: {}, pm_best: {}, pm_log: []
  }));

  // 装 storage / runtime 桩（每个页面加载都会重置 __sent）
  const installStub = (p) => p.addInitScript(({ seedData }) => {
    const KEY = '__pm_store';
    if (!localStorage.getItem(KEY)) localStorage.setItem(KEY, JSON.stringify(seedData));
    const read = () => JSON.parse(localStorage.getItem(KEY) || '{}');
    window.__readStore = read;
    window.__sent = [];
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
      runtime: {
        lastError: undefined,
        sendMessage(m, cb) { window.__sent.push(m); if (cb) cb({ ok: true }); }
      }
    };
  }, { seedData: seed });

  // content.js 在真实扩展里是 document_idle 注入（DOM 已就绪），
  // 这里在 DOMContentLoaded 之后手动注入，避免 document start 时 body 还不存在造成误判。
  const inject = async (p) => {
    await p.addScriptTag({ content: SHARED_SRC });
    await p.addScriptTag({ content: CONTENT_SRC });
  };
  const open = async (p, url) => {
    await p.goto(url, { waitUntil: 'domcontentloaded' });
    await inject(p);
  };
  const reopen = async (p) => {
    await p.reload({ waitUntil: 'domcontentloaded' });
    await inject(p);
  };

  const readSent = (p) => p.evaluate(() => window.__sent || []);
  const readStore = (p) => p.evaluate(() => window.__readStore());

  // ---------- 1. 登录墙不在搜索页上（URL 无 keyword）也要发消息 ----------
  console.log('\n[1] 登录页不是搜索结果页（/user/signin，无 keyword）');
  {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const errs = [];
    p.on('pageerror', e => errs.push(String(e)));
    await installStub(p);
    const navBefore = navs.length;
    await open(p, `${origin}/user/signin`);
    await p.waitForTimeout(2500);

    const sent = await readSent(p);
    const store = await readStore(p);
    const jumped = navs.slice(navBefore + 1).filter(n => n.kw);

    check('发出 PM_CHALLENGE', sent.some(m => m.type === 'PM_CHALLENGE'), JSON.stringify(sent.map(m => m.type)));
    check('原因是登录态失效', !!store.pm_paused_reason && /登录/.test(store.pm_paused_reason.reason), JSON.stringify(store.pm_paused_reason));
    check('已写入查询记录', (store.pm_log || []).some(l => /已暂停监控/.test(l.result || '')), JSON.stringify((store.pm_log || []).map(l => l.result)));
    check('没有继续跳到搜索页', jumped.length === 0, JSON.stringify(jumped.map(n => n.kw)));
    check('无脚本异常', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---------- 2. 滑块页（在搜索结果页上）照旧报警 ----------
  console.log('\n[2] 搜索结果页出现滑块验证');
  {
    plPage = 'slider';
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await installStub(p);
    const navBefore = navs.length;
    await open(p, `${origin}/pl?keyword=${encodeURIComponent('赤宴')}`);
    await p.waitForTimeout(2500);

    const sent = await readSent(p);
    const store = await readStore(p);
    const jumped = navs.slice(navBefore + 1).filter(n => n.kw);
    check('发出 PM_CHALLENGE', sent.some(m => m.type === 'PM_CHALLENGE'), JSON.stringify(sent.map(m => m.type)));
    check('原因是滑块验证', !!store.pm_paused_reason && /验证/.test(store.pm_paused_reason.reason), JSON.stringify(store.pm_paused_reason));
    check('停止后续跳转', jumped.length === 0, JSON.stringify(jumped.map(n => n.kw)));
    await ctx.close();
  }

  // ---------- 3. 重复验证：同令牌重载不刷屏，重新启用后必须再报 ----------
  console.log('\n[3] 重复验证：保活重载 vs 重新启用');
  {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await installStub(p);
    await open(p, `${origin}/user/signin`);
    await p.waitForTimeout(2500);
    const first = await readSent(p);
    check('首次触发有消息', first.filter(m => m.type === 'PM_CHALLENGE').length === 1, String(first.length));

    // 同一启用令牌下重载（模拟保活脚本重载页面）：10 分钟内不重复轰炸
    await reopen(p);
    await p.waitForTimeout(2500);
    const second = await readSent(p);
    const store2 = await readStore(p);
    check('同令牌重载不重复发消息', second.filter(m => m.type === 'PM_CHALLENGE').length === 0, JSON.stringify(second.map(m => m.type)));
    check('重载后仍记录为暂停', !!store2.pm_paused_reason, JSON.stringify(store2.pm_paused_reason));

    // 用户手动重新启用（runToken 变了）→ 再次被要求验证必须收到新消息
    await p.evaluate(() => {
      const KEY = '__pm_store';
      const st = JSON.parse(localStorage.getItem(KEY) || '{}');
      st.pm_config = st.pm_config || {};
      st.pm_config.runToken = 'r2';
      localStorage.setItem(KEY, JSON.stringify(st));
    });
    await reopen(p);
    await p.waitForTimeout(2500);
    const third = await readSent(p);
    check('重新启用后再验证又发消息', third.filter(m => m.type === 'PM_CHALLENGE').length === 1, JSON.stringify(third.map(m => m.type)));
    await ctx.close();
  }

  // ---------- 4. 正常页面不误报 ----------
  console.log('\n[4] 正常结果页（不应误报）');
  {
    plPage = 'normal';
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await installStub(p);
    await open(p, `${origin}/pl?keyword=${encodeURIComponent('赤宴')}`);
    await p.waitForTimeout(4000);
    const sent = await readSent(p);
    const store = await readStore(p);
    check('不触发风控', !store.pm_paused_reason, JSON.stringify(store.pm_paused_reason));
    check('没有 PM_CHALLENGE', !sent.some(m => m.type === 'PM_CHALLENGE'), JSON.stringify(sent.map(m => m.type)));
    check('照常读到价格', (store.pm_log || []).some(l => l.price != null), JSON.stringify((store.pm_log || []).map(l => l.price)));
    await ctx.close();
  }

  await browser.close();
  await new Promise(r => s.close(r));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) { failures.forEach(f => console.log('  FAIL: ' + f)); process.exit(1); }
})().catch(e => { console.error('异常:', e); process.exit(2); });