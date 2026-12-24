// 模拟藏宝阁页面的 HTML 生成器
const skinNames = (arr) => arr.map(n => `<div class="card-item"><div class="name-wrap"><span class="name">${n}</span></div></div>`).join('');

// 搜索结果 / 列表页卡片
// href 传 null / '' 时渲染成「没有链接的卡片」——真实藏宝阁列表就是这样（JS 跳转，卡片里没有 <a href>）。
// collect 用来模拟会变化的「18人收藏」这类热度文案。
function card({ title, price, href, skins = [], collect = '', goodsId = '' }) {
  const titleHtml = href
    ? `<a class="main-title" href="${href}">${title}</a>`
    : `<div class="main-title">${title}</div>`;
  return `<div class="product-item product-item-cards"${goodsId ? ` data-goods-id="${goodsId}"` : ''}>
    ${titleHtml}
    <div class="row-hd"><span class="price">${price}</span></div>
    ${collect ? `<div class="collect">${collect}</div>` : ''}
    <div class="card-item"><div class="name-wrap"><span class="name">${title}</span></div></div>
    ${skinNames(skins)}
  </div>`;
}

function searchPage(keyword, cards) {
  return page(`搜索结果：${keyword}`, `
    <h1>搜索 ${keyword}</h1>
    <div id="list">${cards.map(card).join('')}</div>
  `);
}

function listPage(cards) {
  return page('账号列表', `<div id="list">${cards.map(card).join('')}</div>`);
}

function page(title, body) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
  <style>body{font-family:system-ui;padding:16px}.product-item{border:1px solid #ddd;margin:8px 0;padding:8px}</style>
  </head><body>${body}</body></html>`;
}

module.exports = { searchPage, listPage, page };
