// 验证「闲时保活」开关（v0.20.14）：
//   勾选（含旧配置没存过该字段）→ 时段外/不监测日照旧巡检、重载白屏页，但不报警；
//   不勾选 → 闲时完全不动作（不查标签页、不重载、不发消息）；
//   监控时段内不受该开关影响。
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
const INSIDE = { timeWindowEnabled: true, windowStart: nowHour, windowEnd: (nowHour + 1) % 24 };
const OUTSIDE = { timeWindowEnabled: true, windowStart: (nowHour + 2) % 24, windowEnd: (nowHour + 3) % 24 };
const TOMORROW_ONLY = { dayFilterEnabled: true, activeDays: [(new Date().getDay() + 1) % 7] };

function makeEnv({ cfg, broken = true, log = [], extra = {} }) {
  const calls = { reload: [], notifications: [], posts: [] };
  const store = {
    pm_config: cfg,
    pm_log: log,
    pm_stale_notified_at: 0,
    ...extra
  };
  if (cfg === undefined) delete store.pm_config;
  const chrome = {
    storage: {
      local: {
        get(keys) {
          const list = keys == null ? Object.keys(store) : (Array.isArray(keys) ? keys : [keys]);
          const o = {};
          list.forEach(k => { if (k in store) o[k] = store[k]; });
          return Promise.resolve(JSON.parse(JSON.stringify(o)));
        },
        set(obj) { Object.assign(store, JSON.parse(JSON.stringify(obj))); return Promise.resolve(); }
      }
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://id5.cbg.163.com/cgi/mweb/pl?keyword=x' }],
      reload: async (id) => { calls.reload.push(id); }
    },
    scripting: {
      executeScript: async () => [{
        result: broken
          ? { textLen: 12, cards: 0, title: '', ready: 'complete' }
          : { textLen: 800, cards: 6, title: '', ready: 'complete' }
      }]
    },
    notifications: {
      create: async (id, opts) => { calls.notifications.push(opts); return id; }
    },
    alarms: {
      create() {}, get: async () => null, clear: async () => true,
      onAlarm: { addListener() {} }
    },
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
  enabled: true,
  pattern: 'https://id5.cbg.163.com/*',
  mode: 'search',
  baseInterval: 1800,
  jitter: 0,
  keywords: [{ name: '赤宴', target: 1200 }],
  webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
  stallAlertEnabled: true
};

(async () => {
  // ---- 1. 时段内 + 不勾闲时保活：照常重载（开关只管闲时） ----
  console.log('\n[1] 监控时段内 + 不勾闲时保活');
  {
    const { sandbox, calls } = makeEnv({ cfg: { ...base, ...INSIDE, idleKeepaliveEnabled: false }, broken: true });
    const r = await sandbox.tickKeepAlive();
    check('时段内照常重载白屏页', calls.reload.length === 1, JSON.stringify(calls));
    check('不在闲时跳过', !r.skipped, JSON.stringify(r));
  }

  // ---- 2. 时段外 + 不勾：完全不动作 ----
  console.log('\n[2] 时段外 + 不勾闲时保活');
  {
    const { sandbox, calls } = makeEnv({ cfg: { ...base, ...OUTSIDE, idleKeepaliveEnabled: false }, broken: true });
    const r = await sandbox.tickKeepAlive();
    check('闲时不巡检', r.skipped === 'idle', JSON.stringify(r));
    check('不重载页面', calls.reload.length === 0, JSON.stringify(calls.reload));
    check('不发任何消息', calls.notifications.length === 0 && calls.posts.length === 0, JSON.stringify(calls));
  }

  // ---- 3. 时段外 + 勾选：照常保活，但不报警 ----
  console.log('\n[3] 时段外 + 勾选闲时保活');
  {
    const { sandbox, calls } = makeEnv({ cfg: { ...base, ...OUTSIDE, idleKeepaliveEnabled: true }, broken: true });
    const r = await sandbox.tickKeepAlive();
    check('闲时仍重载白屏页', calls.reload.length === 1, JSON.stringify(calls.reload));
    check('闲时只保活不报警', r.skipped === 'outside-window-keepalive', JSON.stringify(r));
    check('没有发消息', calls.notifications.length === 0 && calls.posts.length === 0, JSON.stringify(calls));
  }

  // ---- 4. 时段外 + 勾选 + 页面正常：不动它 ----
  console.log('\n[4] 时段外 + 勾选，页面正常');
  {
    const { sandbox, calls } = makeEnv({ cfg: { ...base, ...OUTSIDE, idleKeepaliveEnabled: true }, broken: false });
    await sandbox.tickKeepAlive();
    check('正常页面不重载', calls.reload.length === 0, JSON.stringify(calls.reload));
  }

  // ---- 5. 不监测日 + 不勾：完全不动作 ----
  console.log('\n[5] 不监测日 + 不勾闲时保活');
  {
    const { sandbox, calls } = makeEnv({ cfg: { ...base, ...TOMORROW_ONLY, idleKeepaliveEnabled: false }, broken: true });
    const r = await sandbox.tickKeepAlive();
    check('不监测日不巡检', r.skipped === 'idle', JSON.stringify(r));
    check('不重载页面', calls.reload.length === 0, JSON.stringify(calls.reload));
  }

  // ---- 6. 旧配置没有该字段：按勾选处理（行为与 v0.20.13 一致） ----
  console.log('\n[6] 旧配置没有 idleKeepaliveEnabled 字段');
  {
    const cfg = { ...base, ...OUTSIDE };
    delete cfg.idleKeepaliveEnabled;
    const { sandbox, calls } = makeEnv({ cfg, broken: true });
    const r = await sandbox.tickKeepAlive();
    check('默认按勾选保活', calls.reload.length === 1, JSON.stringify(calls.reload));
    check('仍只保活不报警', r.skipped === 'outside-window-keepalive', JSON.stringify(r));
  }

  // ---- 7. 时段内停摆：报警链路未受影响 ----
  console.log('\n[7] 时段内停摆报警（回归）');
  {
    const { sandbox, calls } = makeEnv({
      cfg: { ...base, idleKeepaliveEnabled: false },   // 未启用时段 = 全天都在时段内
      broken: false,
      log: [{ ts: Date.now() - 4 * 3600 * 1000 }],
      // v0.20.19 起「页面刚出现」会重新计时，这里标记页面一直在，测的是真停摆报警
      extra: { pm_tab_seen_at: Date.now() - 60 * 1000 }
    });
    const r = await sandbox.tickKeepAlive();
    check('识别为停摆并报警', r.staleWarned === true, JSON.stringify(r));
    check('推了企微', calls.posts.length === 1, String(calls.posts.length));
    check('弹了本地通知', calls.notifications.length === 1, String(calls.notifications.length));
  }

  // ---- 8. pm_config 丢失但有备份：自动恢复（v0.20.15） ----
  console.log('\n[8] 配置丢失 + 有备份 → 自动恢复');
  {
    const backupCfg = { ...base, ...OUTSIDE, idleKeepaliveEnabled: true, webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=recovered' };
    const { sandbox, calls, store } = makeEnv({
      cfg: undefined,
      broken: true,
      extra: { pm_config_backup: { at: Date.now() - 86400000, cfg: backupCfg } }
    });
    const r = await sandbox.tickKeepAlive();
    check('已写回 pm_config', !!store.pm_config && store.pm_config.webhook === backupCfg.webhook, JSON.stringify(store.pm_config));
    check('恢复后继续按配置巡检', calls.reload.length === 1, JSON.stringify(calls.reload));
    check('不再判定为未启用', r.skipped !== '未启用', JSON.stringify(r));
  }

  // ---- 9. 备份里没有 Webhook：恢复后停用 + 弹通知（v0.20.16） ----
  console.log('\n[9] 备份不含 Webhook → 恢复后暂停并提醒');
  {
    const bakCfg = { ...base, ...OUTSIDE, idleKeepaliveEnabled: true, enabled: true };
    delete bakCfg.webhook;
    const { sandbox, calls, store } = makeEnv({
      cfg: undefined,
      broken: true,
      extra: { pm_config_backup: { at: Date.now() - 86400000, cfg: bakCfg } }
    });
    const r = await sandbox.tickKeepAlive();
    check('已写回 pm_config', !!store.pm_config, JSON.stringify(store.pm_config && store.pm_config.enabled));
    check('关键词保住了', !!store.pm_config && Array.isArray(store.pm_config.keywords), JSON.stringify(store.pm_config && store.pm_config.keywords));
    check('缺 Webhook 时自动停用', !!store.pm_config && store.pm_config.enabled === false, JSON.stringify(store.pm_config && store.pm_config.enabled));
    check('弹了「请重新填 Webhook」通知', calls.notifications.length === 1, String(calls.notifications.length));
    check('不再重载页面（已停用）', calls.reload.length === 0, JSON.stringify(calls.reload));
    check('返回未启用', r.skipped === '未启用', JSON.stringify(r));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) { failures.forEach(f => console.log('  FAIL: ' + f)); process.exit(1); }
})().catch(e => { console.error('异常:', e); process.exit(2); });