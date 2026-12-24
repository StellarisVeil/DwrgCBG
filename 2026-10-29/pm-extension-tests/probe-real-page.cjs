// 只读：抓取真实藏宝阁搜索页，检查页面结构与选择器是否匹配
const { chromium } = require('playwright');

(async () => {
  const url = 'https://id5.cbg.163.com/cgi/mweb/pl?keyword=%E8%B5%A4%E5%AE%B4&order_by=price%20ASC';
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
    locale: 'zh-CN'
  });
  const page = await ctx.newPage();
  let status = null;
  page.on('response', r => { if (r.url().includes('/pl')) status = r.status(); });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    console.log('goto 失败:', e.message);
  }
  await page.waitForTimeout(8000);

  const info = await page.evaluate(() => {
    const q = (s) => document.querySelectorAll(s).length;
    const bodyText = (document.body.innerText || '').slice(0, 400);
    return {
      title: document.title,
      url: location.href,
      len: document.body.innerHTML.length,
      counts: {
        'product-item': q('.product-item'),
        'product-item-cards': q('.product-item.product-item-cards'),
        'row-hd .price': q('.row-hd .price'),
        '.price': q('.price'),
        'card-item': q('.card-item'),
        'name-wrap': q('.name-wrap'),
        'main-title': q('.main-title'),
        a_href: q('a[href]'),
        img: q('img'),
        any_card_like: q('[class*="product"]'),
        item_: q('[class*="item"]')
      },
      classes: Array.from(new Set(Array.from(document.querySelectorAll('[class]'))
        .slice(0, 400)
        .flatMap(el => String(el.className).split(/\s+/))
        .filter(c => c && /(product|item|price|card|list|goods|row)/i.test(c))
      )).slice(0, 40),
      text: bodyText
    };
  });
  console.log('HTTP status:', status);
  console.log('title:', info.title);
  console.log('final url:', info.url.slice(0, 120));
  console.log('html length:', info.len);
  console.log('\n选择器命中数:');
  for (const [k, v] of Object.entries(info.counts)) console.log(`  ${k}: ${v}`);
  console.log('\n页面里出现的相关 class 名:');
  console.log(' ', info.classes.join(', '));
  console.log('\n页面文本前 400 字:');
  console.log(info.text);

  await browser.close();
})().catch(e => { console.error('异常:', e.message); process.exit(2); });
