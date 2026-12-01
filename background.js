// RP-Hub 数据保险箱 service worker
// 负责「正页 / 404 工作页」互斥切换：打开一个会自动关闭另一个，避免两页同时占用内存。
const SITE = 'https://sta1n156.github.io/';
const HUB_URL = SITE + 'RP-Hub/';
const WORK_URL = SITE;

self.addEventListener('install', () => {});

// 把标签页归为 hub（正页）/ work（404 工作页）/ other（不碰）
function classify(url) {
  if (!url || !url.startsWith(SITE)) return 'other';
  const rest = url.slice(SITE.length);
  // 工作页：根地址（GitHub Pages 默认 404），或项目下的 notexist
  if (rest === '' || /^[?#]/.test(rest)) return 'work';
  if (/^RP-Hub\/notexist/.test(rest)) return 'work';
  // 正页：/RP-Hub/（可带 query/hash），不含 notexist
  if (/^RP-Hub\/?([?#]|$)/.test(rest)) return 'hub';
  return 'other';
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.cmd !== 'switch') return false;

  (async () => {
    try {
      const to = message.to === 'hub' ? 'hub' : 'work';
      const opposite = to === 'hub' ? 'work' : 'hub';
      const tabs = await chrome.tabs.query({});
      const wanted = tabs.filter(t => classify(t.url) === to);
      const other = tabs.filter(t => classify(t.url) === opposite);

      // 先关对方页面，确保任何时刻只有一个工作页 / 正页存在
      if (other.length) await chrome.tabs.remove(other.map(t => t.id));

      if (wanted.length) {
        await chrome.tabs.update(wanted[0].id, { active: true });
        if (wanted.length > 1) await chrome.tabs.remove(wanted.slice(1).map(t => t.id));
        sendResponse({ ok: true, reused: true, closed: other.length });
      } else {
        await chrome.tabs.create({ url: to === 'hub' ? HUB_URL : WORK_URL });
        sendResponse({ ok: true, reused: false, closed: other.length });
      }
    } catch (e) {
      sendResponse({ ok: false, msg: e.message });
    }
  })();

  return true; // 异步 sendResponse
});
