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
    + `全量备份：${r.backups} 份（保留 3）\n`
    + `冷存档：${r.cold} 份 · 裁剪存档：${r.trims || 0} 份\n`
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
    if (!confirm(`确定裁到最近 ${keep} 条？\n被裁掉的旧对话会单独存成裁剪存档（不参与轮转），之后可在“裁剪存档管理”里合并导出。`)) return;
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
    if (!confirm('恢复最近的冷存档？角色卡会加回列表。\n大文件约需 10 秒，期间请稍候。')) return;
    showError(''); $('status').textContent = '正在恢复…';
    const r = await send({ cmd: 'coldRestore' });
    if (r && r.ok) $('status').textContent = `恢复完成：${r.count} 项${r.failed ? `（失败 ${r.failed} 项）` : ''}，来自 ${r.name}`;
    refresh();
  };

  const esc = (s) => String(s).replace(/"/g, '&quot;');
  const showList = (list, html) => {
    const box = $('archivelist');
    box.style.display = 'block';
    box.innerHTML = list.length ? list.map(f =>
      `<div><span>${esc(f.name)}<br>${(f.size / 1048576).toFixed(2)} MB</span><span>${html(esc(f.name))}</span></div>`
    ).join('') : '<div>（没有存档）</div>';
    return box;
  };

  // 冷存档：逐份恢复 / 逐份删除，不再只能恢复最新一份
  $('coldmgr').onclick = async () => {
    showError('');
    const r = await send({ cmd: 'coldList' });
    if (!r || !r.ok) return;
    const box = showList(r.list, n =>
      `<button class="go" data-restore="${n}">恢复</button><button class="danger" data-del="${n}">删除</button>`);
    box.querySelectorAll('[data-restore]').forEach(b => {
      b.onclick = async () => {
        const n = b.getAttribute('data-restore');
        if (!confirm(`恢复冷存档「${n}」？\n会覆盖主库里同名角色的数据，建议先一键备份。`)) return;
        showError(''); $('status').textContent = '正在恢复指定冷存档…';
        const rr = await send({ cmd: 'coldRestore', name: n });
        if (rr && rr.ok) $('status').textContent = `恢复完成：${rr.count} 项，来自 ${rr.name}`;
        refresh();
      };
    });
    box.querySelectorAll('[data-del]').forEach(b => {
      b.onclick = async () => {
        const n = b.getAttribute('data-del');
        if (!confirm(`删除冷存档「${n}」？\n此操作不可撤销，该角色之后将无法再恢复。`)) return;
        const rr = await send({ cmd: 'archiveDelete', name: n });
        if (rr && rr.ok) { showError(''); b.closest('div').remove(); $('status').textContent = '已删除：' + n; }
        refresh();
      };
    });
  };

  // 裁剪存档：按当前角色筛选，逐份删除 / 整批删除 / 合并导出
  $('trimmgr').onclick = async () => {
    const cur = await currentRoleLight();
    if (!cur) { showError('没有找到当前角色。请先在 RP-Hub 里打开一个角色对话。'); return; }
    showError('');
    const r = await send({ cmd: 'trimList', uuid: cur.uuid });
    if (!r || !r.ok) return;
    const box = $('archivelist');
    box.style.display = 'block';
    box.innerHTML = `<div style="border-bottom:1px solid #eee;padding-bottom:4px;margin-bottom:4px">`
      + `<button class="merge" data-cmd="mergeall">合并导出</button>`
      + `<button class="danger" data-cmd="delall">删除全部</button></div>`
      + (r.list.length ? r.list.map(f =>
        `<div><span>${esc(f.name)}<br>${(f.size / 1048576).toFixed(2)} MB</span><span>`
        + `<button class="danger" data-del="${esc(f.name)}">删除</button></span></div>`
      ).join('') : '<div>（该角色暂无裁剪存档）</div>');
    box.querySelectorAll('[data-del]').forEach(b => {
      b.onclick = async () => {
        const n = b.getAttribute('data-del');
        if (!confirm(`删除裁剪存档「${n}」？\n这段旧对话会永久消失，此操作不可撤销。`)) return;
        const rr = await send({ cmd: 'archiveDelete', name: n });
        if (rr && rr.ok) { showError(''); b.closest('div').remove(); $('status').textContent = '已删除：' + n; }
        refresh();
      };
    });
    box.querySelector('[data-cmd="mergeall"]').onclick = () => $('merge').click();
    box.querySelector('[data-cmd="delall"]').onclick = async () => {
      if (!r.list.length) { showError('没有可删除的裁剪存档'); return; }
      if (!confirm(`删除「${cur.name}」的全部 ${r.list.length} 份裁剪存档？\n这些旧对话将永久消失，此操作不可撤销。`)) return;
      $('status').textContent = '正在删除…';
      const rr = await send({ cmd: 'trimsDeleteAll', uuid: cur.uuid });
      if (rr && rr.ok) { showError(''); $('status').textContent = `已删除 ${rr.count} 份裁剪存档。`; $('trimmgr').click(); }
      refresh();
    };
  };

  $('merge').onclick = async () => {
    const cur = await currentRoleLight();
    if (!cur) { showError('没有找到当前角色。请先在 RP-Hub 里打开一个角色对话。'); return; }
    showError('');
    const t = await send({ cmd: 'trimList', uuid: cur.uuid });
    if (!t || !t.ok) return;
    if (!t.list.length) { showError('该角色还没有裁剪存档，无需合并。'); return; }
    if (!confirm(`把「${cur.name}」的 ${t.list.length} 份裁剪存档 + 当前对话合并导出为文本？\n只导出不写回主库，可用于细细品味完整历史。`)) return;
    $('status').textContent = '正在合并导出…';
    const r = await send({ cmd: 'mergeHistory', uuid: cur.uuid });
    if (r && r.ok) {
      showError('');
      $('status').textContent = `完成：${r.written} 条消息${r.skipped ? `（去重跳过 ${r.skipped} 条）` : ''}\n文件：${r.name}`;
    }
    refresh();
  };
});
