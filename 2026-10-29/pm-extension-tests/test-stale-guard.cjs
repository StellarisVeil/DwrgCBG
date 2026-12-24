// 停摆报警的误报修复（v0.20.19）：
//   1) 风控/登录暂停期间不报停摆（那是按设计停住，且有单独的风控消息）
//   2) 页面刚重新打开时重新计时，不把“页面关着的那几小时”算成停摆
//   3) 同一状态 2 小时内不重复报警（原来 30 分钟一次，一天能响十几次）
//   4) 页面真消失、或时段内真长时间无日志 → 仍然要报（不能被修成哑巴）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = path.join(__dirname, '..', 'price-monitor-extension');
const WINDOW_SRC = fs.readFileSync(path.join(EXT, 'window-shared.js'), 'utf8');
const KA_SRC = fs.readFileSync(path.join(EXT, 'keepalive.js'), 'utf8');

let pass = 0, fail = 0; const failures = [];
function check(n, c, d) {
  if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; failures.push(n + (d ? ' → ' + d : '')); console.log('  ✗ ' + n + (d ? ' → ' + d : '')); }
}

const nowHour = new Date().getHours();
// 用「两小时前开始」的时段，避免刚进入时段的 15 分钟宽限把用例掩盖掉
const LONG_RUNNING = { timeWindowEnabled: true, windowStart: (nowHour - 2 + 24) % 24, windowEnd: (nowHour + 1) % 24 };
const OUTSIDE = { timeWindowEnabled: true, windowStart: (nowHour + 2) % 24, windowEnd: (nowHour + 3) % 24 };

function makeEnv({ cfg, tabs = true, log = [], extra = {} }) {
  const calls = { reload: [], notifications: [], posts: [] };
  const store = { pm_config: cfg, pm_log: log, pm_stale_notified_at: 0, ...extra };
  const chrome = {
    storage: { local: {
      get(keys) {
        const list = keys == null ? Object.keys(store) : (Array.isArray(keys) ? keys : [keys]);
        const o = {}; list.forEach(k => { if (k in store) o[k] = store[k]; });
        return Promise.resolve(JSON.parse(JSON.stringify(o)));
      },
      set(obj) { Object.assign(store, JSON.parse(JSON.stringify(obj))); return Promise.resolve(); },
      remove(k) { (Array.isArray(k) ? k : [k]).forEach(x => delete store[x]); return Promise.resolve(); }
    } },
    tabs: {
      query: async () => tabs ? [{ id: 1, url: 'https://id5.cbg.163.com/cgi/mweb/pl?keyword=x' }] : [],
      reload: async (id) => { calls.reload.push(id); }
    },
    scripting: { executeScript: async () => [{ result: { textLen: 800, cards: 6, title: '', ready: 'complete' } }] },
    notifications: { create: async (id, opts) => { calls.notifications.push(opts); return id; } },
    alarms: { create() {}, get: async () => null, clear: async () => true, onAlarm: { addListener() {} } },
    runtime: { onStartup: { addListener() {} }, onInstalled: { addListener() {} } }
  };
  const sandbox = { chrome, console: { info() {}, warn() {}, log() {} }, Date, Math, JSON, Promise, setTimeout, clearTimeout,
    fetch: async (url, opt) => { calls.posts.push({ url, opt }); return { ok: true }; } };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(WINDOW_SRC, sandbox);
  vm.runInContext(KA_SRC, sandbox);
  return { sandbox, calls, store };
}

const base = {
  enabled: true, pattern: 'https://id5.cbg.163.com/*', mode: 'search',
  baseInterval: 1800, jitter: 0, hopMinSec: 20, hopMaxSec: 45,
  keywords: [{ name: '赤宴', target: 1200 }],
  webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
  stallAlertEnabled: true,
  idleKeepaliveEnabled: true
};
const oldLog = () => [{ ts: Date.now() - 5 * 3600 * 1000, keyword: 'A', price: 100 }];

(async () => {
  // ---- 1. 风控暂停中：不报停摆 ----
  console.log('\n[1] 风控/登录暂停中（pm_paused_reason 存在）');
  {
    const { sandbox, calls } = makeEnv({
      cfg: { ...base, ...LONG_RUNNING }, log: oldLog(),
      extra: { pm_paused_reason: { kind: 'challenge', detail: '页面要求登录（登录态可能已失效）', at: Date.now() - 60000 } }
    });
    const r = await sandbox.tickKeepAlive();
    check('识别为暂停而非停摆', r.skipped === 'paused', JSON.stringify(r));
    check('不推企微', calls.posts.length === 0, String(calls.posts.length));
    check('不弹本地通知', calls.notifications.length === 0, String(calls.notifications.length));
  }

  // ---- 2. 页面刚出现：重新计时，不把“关着的那几小时”算成停摆 ----
  console.log('\n[2] 页面刚重新打开（此前没有监控页）');
  {
    const { sandbox, calls, store } = makeEnv({ cfg: { ...base, ...LONG_RUNNING }, log: oldLog() });
    const r = await sandbox.tickKeepAlive();
    check('不报警（给了重新计时宽限）', calls.posts.length === 0 && calls.notifications.length === 0,
      `push ${calls.posts.length}, notif ${calls.notifications.length}`);
    check('写入了页面首次出现时间', !!store.pm_tab_fresh_from && !!store.pm_tab_seen_at, JSON.stringify(store.pm_tab_fresh_from));
    check('返回宽限标记', r.graced === true, JSON.stringify(r));
  }

  // ---- 3. 页面一直在 + 日志很旧 → 真停摆，要报 ----
  console.log('\n[3] 页面一直在但长时间无查询');
  {
    const { sandbox, calls } = makeEnv({
      cfg: { ...base, ...LONG_RUNNING }, log: oldLog(),
      extra: { pm_tab_seen_at: Date.now() - 60 * 1000, pm_tab_fresh_from: Date.now() - 4 * 3600 * 1000 }
    });
    const r = await sandbox.tickKeepAlive();
    check('推了企微', calls.posts.length === 1, String(calls.posts.length));
    check('弹了本地通知', calls.notifications.length === 1, String(calls.notifications.length));
    check('返回 staleWarned', r.staleWarned === true, JSON.stringify(r));
  }

  // ---- 4. 同一状态 2 小时内不重复报警 ----
  console.log('\n[4] 重复报警节流');
  {
    const recent = makeEnv({
      cfg: { ...base, ...LONG_RUNNING }, log: oldLog(),
      extra: { pm_tab_seen_at: Date.now() - 60000, pm_tab_fresh_from: Date.now() - 4 * 3600 * 1000,
        pm_stale_notified_at: Date.now() - 10 * 60 * 1000 }
    });
    await recent.sandbox.tickKeepAlive();
    check('10 分钟前报过 → 不再报', recent.calls.posts.length === 0, String(recent.calls.posts.length));

    const stale = makeEnv({
      cfg: { ...base, ...LONG_RUNNING }, log: oldLog(),
      extra: { pm_tab_seen_at: Date.now() - 60000, pm_tab_fresh_from: Date.now() - 8 * 3600 * 1000,
        pm_stale_notified_at: Date.now() - 3 * 3600 * 1000 }
    });
    await stale.sandbox.tickKeepAlive();
    check('3 小时前报过 → 可以再报一次', stale.calls.posts.length === 1, String(stale.calls.posts.length));
  }

  // ---- 5. 页面真的被关掉 → 仍要报，并清掉“页面出现时间” ----
  console.log('\n[5] 监控页被关闭');
  {
    const { sandbox, calls, store } = makeEnv({
      cfg: { ...base, ...LONG_RUNNING }, tabs: false, log: oldLog(),
      extra: { pm_tab_seen_at: Date.now() - 60 * 1000 }
    });
    const r = await sandbox.tickKeepAlive();
    check('报“页面已关闭”', calls.posts.length === 1, String(calls.posts.length));
    check('清空页面存在标记', store.pm_tab_seen_at === 0, JSON.stringify(store.pm_tab_seen_at));
    check('返回 no-tab', r.action === 'no-tab', JSON.stringify(r));
  }

  // ---- 6. 时段外仍然静默（回归） ----
  console.log('\n[6] 时段外（回归）');
  {
    const { sandbox, calls } = makeEnv({
      cfg: { ...base, ...OUTSIDE }, log: oldLog(),
      extra: { pm_tab_seen_at: Date.now() - 60000, pm_tab_fresh_from: Date.now() - 6 * 3600 * 1000 }
    });
    const r = await sandbox.tickKeepAlive();
    check('时段外不报警', calls.posts.length === 0 && calls.notifications.length === 0,
      `push ${calls.posts.length}, notif ${calls.notifications.length}`);
    check('仍返回仅保活', /outside-window/.test(r.skipped || ''), JSON.stringify(r));
  }

  // ---- 7. 关掉停摆开关 → 一律不发 ----
  console.log('\n[7] 停摆开关关闭');
  {
    const { sandbox, calls } = makeEnv({
      cfg: { ...base, ...LONG_RUNNING, stallAlertEnabled: false }, log: oldLog(),
      extra: { pm_tab_seen_at: Date.now() - 60000, pm_tab_fresh_from: Date.now() - 4 * 3600 * 1000 }
    });
    const r = await sandbox.tickKeepAlive();
    check('不发企微也不弹通知', calls.posts.length === 0 && calls.notifications.length === 0,
      `push ${calls.posts.length}, notif ${calls.notifications.length}`);
    check('staleWarned 为 false', r.staleWarned === false, JSON.stringify(r));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) { failures.forEach(f => console.log('  FAIL: ' + f)); process.exit(1); }
})().catch(e => { console.error('异常:', e); process.exit(2); });