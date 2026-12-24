// keepalive.js — 后台守护：不依赖标签页存活
// 背景：藏宝阁页面是 Vue 客户端渲染，Chrome 的 Memory Saver 会把长时间在后台的标签页
// 冻结甚至丢弃（用户早上看到白页），监控随之中断。这里用 chrome.alarms 做兜底：
//   1) 定期检查标签页是否还活着、页面是否白屏，必要时重新加载并注入脚本；
//      —— 时段外/非扫描日同样保活，保证进入监控时段时页面是活的；
//   2) 定期检查「最近一次成功查询」距今多久，超时就推送企微报警，让问题暴露而不是静默。
//      —— 报警只在监控时段内进行，时段外/非扫描日静默不报警。

const ALARM_NAME = 'pm-keepalive';
const ALARM_PERIOD_MIN = 5;      // 每 5 分钟巡检一次
const STALE_MIN = 60;            // 超过 60 分钟没有成功查询 → 认为监控已停摆

const MONITOR_HOST = 'id5.cbg.163.com';

function matchPattern(pattern, url) {
  const p = (pattern || '').trim();
  if (!p) return false;
  try {
    const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    if (re.test(url)) return true;
  } catch (e) { /* ignore */ }
  return false;
}

// 页面是否“白屏/失败”：正文几乎为空
async function pageLooksBroken(tabId) {
  try {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel) => {
        const text = (document.body ? document.body.innerText : '').trim();
        const cards = document.querySelectorAll(sel).length;
        return {
          textLen: text.length,
          cards,
          title: document.title,
          ready: document.readyState
        };
      },
      args: ['.product-item.product-item-cards']
    });
    if (!result) return { broken: true, reason: '无法读取页面' };
    const { textLen, cards, ready } = result;
    // 有卡片 → 正常
    if (cards > 0) return { broken: false, cards };
    // 没卡片且正文极短 → 白屏/被回收
    if (textLen < 40) return { broken: true, reason: `页面近乎空白（文本 ${textLen} 字，卡片 0 个）` };
    // 没卡片但有内容 → 可能只是列表空，不算坏
    return { broken: false, cards: 0, note: `无卡片（文本 ${textLen} 字，readyState=${ready}）` };
  } catch (e) {
    return { broken: true, reason: '脚本无法注入：' + ((e && e.message) || e) };
  }
}

async function notifyStale(detail) {
  const { pm_config = {} } = await chrome.storage.local.get('pm_config');
  // 停摆消息总开关：未勾选「停摆消息发送」时一律不发（企微与本地弹窗都不发）。
  // 返回 false 表示本次没有真正发出消息，供调用方的 staleWarned 日志如实记录。
  if (!pm_config.stallAlertEnabled) {
    console.info('[价格监控] 检测到停摆但「停摆消息发送」未勾选，静默跳过：' + detail);
    return false;
  }
  const webhook = (pm_config.webhook || '').trim();
  const msg = [
    '### ⚠️ 价格监控已停摆',
    `**原因**：${detail}`,
    `**建议**：打开藏宝阁页面，点扩展图标 →「监控当前页面」重新开始`,
    `> 检测时间：${new Date().toLocaleString('zh-CN')}`
  ].join('\n');

  if (webhook) {
    try {
      await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { content: msg } })
      });
    } catch (e) { /* 推送失败也要弹本地通知 */ }
  }
  try {
    await chrome.notifications.create('pm-stale-' + Date.now(), {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '价格监控已停摆',
      message: String(detail).slice(0, 180)
    });
  } catch (e) { /* ignore */ }
  await chrome.storage.local.set({ pm_stale_notified_at: Date.now() });
  return true;
}

// ---------- 时段判断：统一使用 window-shared.js 的 PMWindow（与 content.js 同一套实现） ----------
// 关键：只有在"应该工作"的时段内停摆才算异常。时段外停摆是正常现象，不报警。
const PMWindow = self.PMWindow || { inWorkWindow: () => true, windowStartMs: () => null };
function toNum(v, dflt) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return isFinite(n) ? n : dflt;
}

// 停摆/页面丢失这类同一状态的重复提醒间隔（v0.20.19：原来 30 分钟，真停摆一天能响十几次）
const STALE_ALERT_GAP_MS = 2 * 60 * 60 * 1000;
// 超过这么久没在巡检里见到监控页 → 当作“页面刚重新打开”，停摆计时重来
const TAB_GAP_FRESH_MS = 15 * 60 * 1000;

async function tickKeepAlive() {
  let { pm_config: cfg, pm_log: log = [], pm_stale_notified_at: lastWarn, pm_config_backup: backup,
        pm_paused_reason: paused, pm_tab_seen_at: tabSeenAt, pm_tab_fresh_from: tabFreshFrom } =
    await chrome.storage.local.get(['pm_config', 'pm_log', 'pm_stale_notified_at', 'pm_config_backup',
      'pm_paused_reason', 'pm_tab_seen_at', 'pm_tab_fresh_from']);

  // 配置丢了但有上次保存的备份 → 自动恢复（v0.20.15）。
  // 背景：v0.20.13 之前遇到过 pm_config 被存储重建丢掉、监控静默死了一个月没人发现。
  // 备份不含 Webhook（敏感值不另存，v0.20.16），没有密钥就先停用并弹本地通知，别让它空转假跑。
  if (!cfg && backup && backup.cfg && typeof backup.cfg === 'object') {
    cfg = { ...backup.cfg };
    const noHook = !cfg.webhook;
    if (noHook) cfg.enabled = false;
    try {
      await chrome.storage.local.set({ pm_config: cfg });
      console.info('[价格监控] pm_config 缺失，已从备份恢复（' + new Date(backup.at || 0).toLocaleString('zh-CN') + '）');
    } catch (e) { /* 恢复失败就当作未配置 */ }
    if (noHook) {
      try {
        await chrome.notifications.create('pm-need-webhook-' + Date.now(), {
          type: 'basic',
          iconUrl: 'icons/icon128.png',
          title: '价格监控需要重新填 Webhook',
          message: '配置已从备份恢复，但 Webhook 不在备份里，监控已暂停：打开配置页贴回 Webhook 并勾选启用即可。'
        });
      } catch (e) { /* ignore */ }
    }
  }

  if (!cfg || !cfg.enabled) return { skipped: '未启用' };

  // ---- 0) 时段判断：决定“要不要保活 / 要不要报警” ----
  const nowMs = Date.now();
  // 周几筛选：未勾选的日子静默等待，停摆属正常，不报警
  const offDay = PMWindow.inActiveDay ? !PMWindow.inActiveDay(cfg, nowMs) : false;
  const inWindow = PMWindow.inWorkWindow(cfg, nowMs);

  // ---- 0.5) 闲时保活开关（v0.20.14）----
  // 闲时 = 监控时段外 或 不监测日。勾选「闲时保活」才在闲时继续巡检、重载白屏页；
  // 不勾选则闲时完全不动作（夜里不碰藏宝阁，少发无谓请求）。
  // 旧配置没有这个字段时按“勾选”处理，行为与 v0.20.13 一致。
  const idle = offDay || !inWindow;
  if (idle && cfg.idleKeepaliveEnabled === false) {
    return { skipped: 'idle', detail: '当前是闲时（时段外/不监测日）且未勾选「闲时保活」，本轮不巡检' };
  }

  // ---- 1) 找监控中的标签页 ----
  const tabs = await chrome.tabs.query({});
  const targets = (tabs || []).filter(t => t && t.url && matchPattern(cfg.pattern, t.url));

  // ---- 2) 检查页面是否白屏，必要时重新加载 ----
  // 闲时勾了保活也执行：夜间页面被冻结/回收成白屏后不恢复，进入时段监控就是死的。
  let recovered = 0;
  for (const t of targets) {
    const st = await pageLooksBroken(t.id);
    if (st.broken) {
      try {
        await chrome.tabs.reload(t.id);
        recovered++;
      } catch (e) { /* ignore */ }
    }
  }

  // ---- 2.5) 时段外：只保活不报警（停摆属正常现象） ----
  if (offDay) {
    return { checked: targets.length, recovered, skipped: 'off-day-keepalive',
      detail: '今天不在勾选的扫描日内（周几筛选），仅保活不报警' };
  }
  if (!inWindow) {
    return { checked: targets.length, recovered, skipped: 'outside-window-keepalive',
      detail: `当前不在监控时段（${cfg.windowStart}:00-${cfg.windowEnd}:00），仅保活不报警` };
  }

  // 刚进入“本段监控”不久，给页面留出恢复时间，避免"刚上班 1 分钟就报停摆"。
  // 起点取“连续监控段”的起点（含周几筛选）：不监测日结束后的 0:00 也重新计时，
  // 否则不监测日的静默会被累计成停摆。
  const runStart = PMWindow.activeRunStartMs
    ? PMWindow.activeRunStartMs(cfg, nowMs)
    : PMWindow.windowStartMs(cfg, nowMs);
  const into = runStart == null ? Infinity : (nowMs - runStart) / 60000;
  const GRACE_MIN = 15;

  // ---- 2.6) 风控/登录导致暂停：这是“按设计停住”，不是停摆（v0.20.19）----
  // 以前完全不看 pm_paused_reason：页面被验证页挡住后 pm_log 自然不再增长，
  // 于是每隔一阵就再推一条“已超过 N 分钟没有新的查询记录”，把风控消息重复一遍，文案还误导人去点“监控当前页面”。
  if (paused) {
    return {
      checked: targets.length, recovered, skipped: 'paused',
      detail: '监控因风控/登录暂停中（不是停摆）：'
        + (paused.detail || paused.reason || paused.kind || '')
    };
  }

  // ---- 2.7) 页面刚出现（此前没有 / 断档很久）→ 重新计时（v0.20.19）----
  // 以前只看“最后一条日志多久前”，所以白天关着页面、下午才打开时，
  // 第一轮巡检就会把“页面关着的那几个小时”算成停摆，一打开就误报。
  let freshFrom = toNum(tabFreshFrom, 0);
  if (targets.length) {
    const seenAt = toNum(tabSeenAt, 0);
    if (!seenAt || nowMs - seenAt > TAB_GAP_FRESH_MS) {
      freshFrom = nowMs;
      try { await chrome.storage.local.set({ pm_tab_fresh_from: freshFrom, pm_tab_seen_at: nowMs }); } catch (e) { /* ignore */ }
    } else {
      try { await chrome.storage.local.set({ pm_tab_seen_at: nowMs }); } catch (e) { /* ignore */ }
    }
  } else {
    freshFrom = 0;
    try { await chrome.storage.local.set({ pm_tab_seen_at: 0, pm_tab_fresh_from: 0 }); } catch (e) { /* ignore */ }
  }
  const freshGrace = !!freshFrom && (nowMs - freshFrom) < GRACE_MIN * 60000;

  const inGrace = (runStart != null && into >= 0 && into < GRACE_MIN) || freshGrace;

  if (!targets.length) {
    const detail = '监控页面已被关闭（找不到匹配的标签页）';
    // 刚进入时段给宽限（刚开机还没打开页面）；整个时段都没动静且标签页也没了，就是要报警的真异常
    if (inGrace) return { action: 'no-tab-grace', detail, into: Math.round(into) };
    // 同一状态不反复刷屏（v0.20.19：30 分钟 → 2 小时，一次真停摆不再一天响十几遍）
    if (!lastWarn || Date.now() - lastWarn > STALE_ALERT_GAP_MS) await notifyStale(detail);
    return { action: 'no-tab', detail };
  }

  // ---- 3) 检查是否长时间没有新日志 ----
  const newest = Array.isArray(log) && log.length
    ? Math.max(...log.map(x => Number(x && x.ts) || 0))
    : 0;
  // 不监测日/时段外的静默不计入停摆：观测起点 = max(最后查询时间, 本段监控起点, 页面重新出现的时间)。
  // 否则不监测日结束后的第一秒、或页面刚重新打开的那一刻，就会把整段静默当成停摆立刻补发。
  const observedFrom = Math.max(newest, runStart || 0, freshFrom || 0);
  const ageMin = observedFrom ? (nowMs - observedFrom) / 60000 : Infinity;

  let staleWarned = false;
  if (inGrace) {
    return { checked: targets.length, recovered, ageMin: Math.round(ageMin), staleWarned, graced: true };
  }

  // 停摆阈值跟随配置：整轮周期 + 词数 × 轮内间隔，再留 1.5 倍余量。
  // 固定 60 分钟会在"皮肤多、周期长"时误报，在"周期短"时又太迟钝。
  const staleLimitMin = (() => {
    const n = Math.max(1, (cfg.keywords || []).length);
    const period = Math.max(60, toNum(cfg.baseInterval, 1800)) + Math.max(0, toNum(cfg.jitter, 0));
    const hop = Math.max(15, toNum(cfg.hopMinSec, 20) * 1.5);
    const oneRound = Math.max(period, (n - 1) * hop);
    // 至少给 60 分钟，最多 3 小时，避免极端配置导致长期不报警
    return Math.min(180, Math.max(60, Math.ceil(oneRound / 60 * 2.5)));
  })();

  if (ageMin > staleLimitMin) {
    if (!lastWarn || Date.now() - lastWarn > STALE_ALERT_GAP_MS) {
      staleWarned = await notifyStale(
        `已超过 ${staleLimitMin} 分钟没有新的查询记录（当前在监控时段内）`
        + (recovered ? `；已自动重载页面 ${recovered} 个` : '')
      );
    }
  }

  return { checked: targets.length, recovered, ageMin: Math.round(ageMin), staleLimitMin, staleWarned };
}

// ---------- 每日 0:00 汇总（补货 / 卖出） ----------
const DAILY_ALARM = 'pm-daily-summary';
const DAILY_KEY = 'pm_daily';

// 计算距离下一个本地 0:00 还有多少分钟（chrome.alarms 用 periodInMinutes 只能等间隔，
// 所以每次触发后重算下一次的 when，保证每天都在 0:00 左右）
function minutesUntilMidnight() {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 30, 0);
  return Math.max(1, Math.round((next.getTime() - now.getTime()) / 60000));
}

async function scheduleDailySummary() {
  try { await chrome.alarms.clear(DAILY_ALARM); } catch (e) { /* ignore */ }
  chrome.alarms.create(DAILY_ALARM, { when: Date.now() + minutesUntilMidnight() * 60000 });
}

// 汇总"昨天"的补货/卖出事件（0:00 触发时，要总结的是刚结束的那一天）
async function buildDailySummary() {
  const got = await chrome.storage.local.get([DAILY_KEY, 'pm_config']);
  const cfg = got.pm_config || {};
  const daily = got[DAILY_KEY] || {};

  const y = new Date();
  y.setDate(y.getDate() - 1);
  const day = y.toLocaleDateString('zh-CN');

  const events = (daily.days && daily.days[day]) ? daily.days[day].slice() : [];
  const restocks = events.filter(e => e.kind === 'restock');
  const solds = events.filter(e => e.kind === 'sold');

  // 按皮肤聚合
  const byKw = {};
  events.forEach(e => {
    if (!byKw[e.keyword]) byKw[e.keyword] = { restock: [], sold: [] };
    if (e.kind === 'restock') byKw[e.keyword].restock.push(e);
    else byKw[e.keyword].sold.push(e);
  });

  const fmt = (n) => (Math.round(n * 100) / 100);

  // 标题里带上涉及的皮肤名（最多 3 个），方便一眼知道是哪些皮肤有动静
  const kwNames = [...new Set(events.map(e => e.keyword).filter(Boolean))];
  const nameLabel = kwNames.length
    ? kwNames.slice(0, 3).join('/') + (kwNames.length > 3 ? ` 等${kwNames.length}个` : '')
    : '无变动';
  const lines = [`### 📊 ${nameLabel} · 昨日补货/卖出（${day}）`, ''];

  if (!events.length) {
    lines.push('昨天没有检测到补货或卖出。');
  } else {
    lines.push(`**总计**：补货 ${restocks.length} 次，卖出 ${solds.length} 次`, '');
    Object.keys(byKw).forEach(kw => {
      const g = byKw[kw];
      lines.push(`**${kw}**`);
      if (g.restock.length) {
        const lowest = Math.min(...g.restock.map(e => e.price));
        lines.push(`- 🆕 补货 ${g.restock.length} 次，最低到 ¥${fmt(lowest)}`);
        g.restock.slice(0, 3).forEach(e =>
          lines.push(`  · ${e.time.slice(-8)} ¥${fmt(e.prevPrice)} → ¥${fmt(e.price)}`));
      }
      if (g.sold.length) {
        const highest = Math.max(...g.sold.map(e => e.price));
        lines.push(`- 📤 卖出 ${g.sold.length} 次，最高到 ¥${fmt(highest)}`);
        g.sold.slice(0, 3).forEach(e =>
          lines.push(`  · ${e.time.slice(-8)} ¥${fmt(e.prevPrice)} → ¥${fmt(e.price)}`));
      }
      lines.push('');
    });
  }

  lines.push(`> 汇总时间：${new Date().toLocaleString('zh-CN')}`);
  const content = lines.join('\n');

  const webhook = (cfg.webhook || '').trim();
  if (webhook) {
    try {
      if (typeof postWeCom === 'function') {
        await postWeCom(webhook, content);
      } else {
        await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ msgtype: 'markdown', markdown: { content } })
        });
      }
    } catch (e) { /* ignore */ }
  }

  // 清理 8 天前的数据
  try {
    const keys = Object.keys(daily.days || {}).sort();
    let changed = false;
    while (keys.length > 8) { delete daily.days[keys.shift()]; changed = true; }
    if (changed) await chrome.storage.local.set({ [DAILY_KEY]: daily });
  } catch (e) { /* ignore */ }

  return { day, restocks: restocks.length, solds: solds.length, content };
}

async function tickDailySummary() {
  const r = await buildDailySummary();
  await scheduleDailySummary();   // 重排下一次 0:00
  return r;
}

chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MIN, delayInMinutes: 1 });
chrome.alarms.get(DAILY_ALARM).then(a => { if (!a) scheduleDailySummary(); }).catch(() => scheduleDailySummary());

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) { tickKeepAlive().catch(() => {}); return; }
  if (alarm.name === DAILY_ALARM) { tickDailySummary().catch(() => {}); return; }
});

// 浏览器启动/扩展更新后立刻巡检一次；若错过了 0:00，启动时补发
chrome.runtime.onStartup.addListener(() => {
  tickKeepAlive().catch(() => {});
  chrome.alarms.get(DAILY_ALARM).then(a => { if (!a) scheduleDailySummary(); }).catch(() => {});
});
chrome.runtime.onInstalled.addListener(() => {
  tickKeepAlive().catch(() => {});
  scheduleDailySummary();
});
