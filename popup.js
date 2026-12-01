const $ = (id) => document.getElementById(id);
const SITE = 'https://sta1n156.github.io/';
const HUB_URL = 'https://sta1n156.github.io/RP-Hub/';
const WORK_URL = 'https://sta1n156.github.io/';

async function tab() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t && t.url && t.url.startsWith(SITE) ? t : null;
}

function showError(text) { $('err').textContent = text || ''; }

async function send(msg) {
  const t = await tab();
  if (!t) { showError('当前不在 RP-Hub 站点，请先打开 https://sta1n156.github.io/RP-Hub/notexist'); return null; }
  try {
    const r = await chrome.tabs.sendMessage(t.id, msg);
    if (r && r.ok === false && r.msg) showError(r.msg);
    return r;
  } catch (e) { showError('页面未响应，请刷新 RP-Hub 页面后重试：' + e.message); return null; }
}

async function refresh() {
  const r = await send({ cmd: 'status' });
  if (!r) { $('status').textContent = '当前不在 RP-Hub 站点'; return; }
  if (!r.ok) { $('status').textContent = '状态读取失败'; return; }
  $('status').textContent = `当前数据：${r.count} 条记录\n`
    + `备份文件夹：${r.folder || '未设置'}\n`
    + `全量备份：${r.backups} 份（保留 3）· 冷存档：${r.cold} 份\n`
    + `自动备份：${r.auto ? '每 30 分钟' : '关闭'}`;
}

let rolesCache = [];

// 轻量定位当前角色：只读角色卡，不统计聊天条数（避免大数组反复载入）
async function currentRoleLight() {
  const r = await send({ cmd: 'rolesLight' });
  return r && r.ok ? (r.role || null) : null;
}

document.addEventListener('DOMContentLoaded', () => {
  refresh();
  const switchPage = (to) => {
    chrome.runtime.sendMessage({ cmd: 'switch', to }, (r) => {
      const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
      if (err || !r || !r.ok) {
        showError('切换失败：' + (err || (r && r.msg) || '无响应')
          + '\n请确认扩展已重新加载为 v2.2.3 或更高版本');
      } else window.close();
    });
  };
  $('tohub').onclick = () => switchPage('hub');
  $('towork').onclick = () => switchPage('work');
  $('bk').onclick = async () => {
    showError(''); $('status').textContent = '正在备份…';
    const r = await send({ cmd: 'backup' });
    if (r && r.ok) $('status').textContent = `完成：${r.count} 条 → ${r.name}（${r.folder || '下载文件夹'}）`;
    refresh();
  };
  $('rs').onclick = async () => {
    if (!confirm('恢复会用备份覆盖本机同名数据，确定继续？建议先点一次“一键备份”。')) return;
    showError(''); $('status').textContent = '正在恢复…';
    const r = await send({ cmd: 'restore' });
    if (r && r.ok) $('status').textContent = `完成：${r.count} 条已恢复（失败 ${r.failed} 条），来自 ${r.label}`;
    refresh();
  };
  $('dir').onclick = async () => {
    showError(''); const r = await send({ cmd: 'setFolder' });
    if (r && r.ok) $('status').textContent = '已记住文件夹：' + r.folder;
    refresh();
  };
  $('focus').onclick = async () => {
    const r = await send({ cmd: 'focus' });
    if (!r || !r.ok) showError('页面上没找到面板，请刷新 RP-Hub 页面');
    else window.close();
  };
  $('roles').onclick = async () => {
    showError(''); const r = await send({ cmd: 'roles' });
    if (!r || !r.ok) return;
    rolesCache = r.roles;
    const box = $('rolelist');
    box.style.display = 'block';
    box.innerHTML = rolesCache.length ? rolesCache.map(x =>
      `<div>${x.active ? '★' : '&nbsp;'} ${x.name.slice(0, 20)} — ${x.messages} 条${x.branches ? ` / ${x.branches} 分支` : ''}</div>`
    ).join('') : '<div>（未找到角色卡）</div>';
  };
  $('trim').onclick = async () => {
    const cur = await currentRoleLight();
    if (!cur) { showError('没有找到当前角色。请先在 RP-Hub 里打开一个角色对话。'); return; }
    const raw = prompt(`裁剪「${cur.name}」的聊天。\n保留最近多少条？（会自动先全量备份）`, '200');
    if (raw === null) return;
    const keep = parseInt(raw, 10);
    if (!Number.isInteger(keep) || keep < 1) { showError('保留条数必须是正整数'); return; }
    if (!confirm(`确定裁到最近 ${keep} 条？旧对话只在备份文件里。`)) return;
    showError(''); $('status').textContent = '正在裁剪…';
    const r = await send({ cmd: 'trim', uuid: cur.uuid, keep });
    if (r && r.ok) {
      const total = r.changes.reduce((a, c) => a + (c.before - c.after), 0);
      $('status').textContent = `完成：删除 ${total} 条旧消息，完整备份 ${r.backup}`;
      rolesCache = (await send({ cmd: 'rolesLight' })).roles;   // 轻量刷新，避免重复统计几百 MB 聊天
    }
    refresh();
  };
  $('cold').onclick = async () => {
    const cur = await currentRoleLight();
    if (!cur) { showError('没有找到当前角色。请先在 RP-Hub 里打开一个角色对话。'); return; }
    if (!confirm(`冷存档「${cur.name}」？\n导出全部数据后从主库移除，可从“恢复最近冷存档”导回。\n\n【重要】请先关闭 RP-Hub 正页、只留 404 页操作，避免内存叠加导致崩溃。\n归档完成后点“↩ RP-Hub 正页”，会自动关掉 404 页。`)) return;
    showError(''); $('status').textContent = '正在归档…';
    const r = await send({ cmd: 'cold', uuid: cur.uuid });
    if (r && r.ok) {
      $('status').textContent = `归档完成：${r.name}\n移除 ${r.removed} 项数据${r.replaced ? `\n已覆盖 ${r.replaced} 份旧冷存档` : ''}\n\n点上方“↩ RP-Hub 正页”可自动关掉 404 页继续玩。`;
      rolesCache = (await send({ cmd: 'rolesLight' })).roles;   // 轻量刷新，避免重复统计几百 MB 聊天
    }
    refresh();
  };
  $('coldrs').onclick = async () => {
    if (!confirm('恢复最近的冷存档？角色卡会加回列表。\n大聊天解析时页面可能短暂无响应，请勿关闭页面。')) return;
    showError(''); $('status').textContent = '正在恢复…（大文件可能需十几秒，请勿关闭页面）';
    const r = await send({ cmd: 'coldRestore' });
    if (r && r.ok) $('status').textContent = `恢复完成：${r.count} 项${r.failed ? `（失败 ${r.failed} 项）` : ''}，来自 ${r.name}`;
    refresh();
  };
});
