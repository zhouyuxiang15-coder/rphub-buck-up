(() => {
  'use strict';
  if (window.__rphVaultLoaded) return;
  window.__rphVaultLoaded = true;

  const HANDLE_DB = 'RPHubBackupHandles';
  const HANDLE_STORE = 'h';
  const MAIN_DB = 'RPHubDB';
  const MAIN_STORE = 'store';
  const PANEL_ID = 'rph-vault-panel';
  const HUB_URL = 'https://sta1n156.github.io/RP-Hub/';
  const WORK_URL = 'https://sta1n156.github.io/';
  const AUTO_KEY = 'rph_vault_auto';
  const AUTO_MS = 30 * 60 * 1000;
  const KEEP = 3;                       // 备份轮转：保留最近 3 份
  const SCOPED_NAMES = ['chat', 'classic_memories', 'branches'];
  const BACKUP_RE = /^RPHub-\d{8}-\d{6}\.jsonl$/;
  // 文件命名约定：cold = 冷存档（单角色完整数据），trim = 裁剪片段（被裁掉的头部消息）
  // uuid 前 8 位固定放在时间戳前，便于按角色精确筛选，不受角色名里的连字符干扰
  const COLD_RE = /^RPHub-cold-.+-([0-9a-f]{8})-\d{8}-\d{6}\.jsonl$/i;
  const TRIM_RE = /^RPHub-trim-.+-([0-9a-f]{8})-\d{8}-\d{6}(?:-\d+)?\.jsonl$/i;
  const HISTORY_RE = /^RPHub-history-.+-([0-9a-f]{8})-\d{8}-\d{6}\.txt$/i;

  // 角色列表缓存：聊天数组可达 500MB+，短时间内复用结果，避免反复读取压垮页面
  let roleListCache = null;      // 轻量列表：角色卡 + active 标记
  let roleListAt = 0;
  let chatCountCache = null;     // uuid -> { messages, branches }
  let chatCountAt = 0;
  const ROLES_TTL = 5 * 60 * 1000;
  function invalidateRoles() {
    roleListCache = null; roleListAt = 0;
    chatCountCache = null; chatCountAt = 0;
  }

  // ---------- generic IndexedDB helpers ----------
  const openDb = (name, version, onUpgrade) => new Promise((resolve, reject) => {
    const req = version == null ? indexedDB.open(name) : indexedDB.open(name, version);
    if (onUpgrade) req.onupgradeneeded = () => onUpgrade(req.result, req.transaction);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('open failed'));
    req.onblocked = () => reject(new Error('数据库被其他标签页占用，请关闭其他 RP-Hub 页面后重试'));
  });

  const txDone = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });

  const getVal = (db, key) => new Promise((resolve, reject) => {
    const r = db.transaction(MAIN_STORE, 'readonly').objectStore(MAIN_STORE).get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error || new Error('读取失败: ' + key));
  });

  // 只取全部 key（体积极小），再逐 key get。避免用游标时事务在 await 磁盘写入后失效。
  const getAllKeys = (db) => new Promise((resolve, reject) => {
    const r = db.transaction(MAIN_STORE, 'readonly').objectStore(MAIN_STORE).getAllKeys();
    r.onsuccess = () => resolve(r.result || []);
    r.onerror = () => reject(r.error || new Error('读取 key 失败'));
  });

  const putVal = (db, key, value) => new Promise((resolve, reject) => {
    const tx = db.transaction(MAIN_STORE, 'readwrite');
    tx.objectStore(MAIN_STORE).put(value, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('写入失败: ' + key));
  });

  const delVal = (db, key) => new Promise((resolve, reject) => {
    const tx = db.transaction(MAIN_STORE, 'readwrite');
    tx.objectStore(MAIN_STORE).delete(key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('删除失败: ' + key));
  });

  // ---------- directory handle persistence ----------
  const openHandleDb = () => openDb(HANDLE_DB, 1, (db) => {
    if (!db.objectStoreNames.contains(HANDLE_STORE)) db.createObjectStore(HANDLE_STORE);
  });

  async function getDirHandle() {
    const db = await openHandleDb();
    try {
      return await new Promise((resolve) => {
        const q = db.transaction(HANDLE_STORE, 'readonly').objectStore(HANDLE_STORE).get('dir');
        q.onsuccess = () => resolve(q.result || null);
        q.onerror = () => resolve(null);
      });
    } finally { db.close(); }
  }

  async function setDirHandle(handle) {
    const db = await openHandleDb();
    try {
      const tx = db.transaction(HANDLE_STORE, 'readwrite');
      tx.objectStore(HANDLE_STORE).put(handle, 'dir');
      await txDone(tx);
    } finally { db.close(); }
  }

  async function ensurePermission(handle, mode = 'readwrite', needGesture = true) {
    let perm = await handle.queryPermission({ mode });
    if (perm === 'granted') return true;
    if (!needGesture) return false;
    perm = await handle.requestPermission({ mode });
    return perm === 'granted';
  }

  // ---------- data read / write ----------
  async function countRecords() {
    const db = await openDb(MAIN_DB);
    try {
      const names = Array.from(db.objectStoreNames);
      if (!names.length) return 0;
      const tx = db.transaction(names, 'readonly');
      const promises = names.map((name) => new Promise((resolve) => {
        const r = tx.objectStore(name).count();
        r.onsuccess = () => resolve(r.result || 0);
        r.onerror = () => resolve(0);
      }));
      const counts = await Promise.all(promises);
      await txDone(tx).catch(() => {});
      return counts.reduce((a, b) => a + b, 0);
    } finally { db.close(); }
  }

  const pad = (n) => String(n).padStart(2, '0');
  function stamp() {
    const d = new Date();
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }

  // 把值拆成小片段，绝不一次 JSON.stringify 整个巨型数组。
  // 542MB 的聊天数组若整体 stringify 会生成 5 亿字符的单字符串，逼近 V8 上限并撑爆内存。
  // emit 版用于流式写入（片段直接落盘，不攒数组）；parts 版保留给导出到下载（Blob 需要数组）。
  function pushValueEmit(emit, v) {
    if (v === null || typeof v !== 'object') { emit(JSON.stringify(v)); return; }
    if (Array.isArray(v)) {
      emit('[');
      for (let i = 0; i < v.length; i++) {
        if (i) emit(',');
        pushValueEmit(emit, v[i]);   // 逐元素，每个片段都是小字符串
      }
      emit(']');
      return;
    }
    const keys = Object.keys(v);
    emit('{');
    for (let i = 0; i < keys.length; i++) {
      if (i) emit(',');
      emit(JSON.stringify(keys[i])); emit(':');
      pushValueEmit(emit, v[keys[i]]);
    }
    emit('}');
  }

  function pushRecordEmit(emit, key, value) {
    emit('['); emit(JSON.stringify(key)); emit(',');
    pushValueEmit(emit, value);
    emit(']\n');
  }

  const pushValue = (parts, v) => pushValueEmit((s) => parts.push(s), v);
  const pushRecord = (parts, key, value) => pushRecordEmit((s) => parts.push(s), key, value);

  // 流式写入器：片段攒到 ~1MB 就落盘，内存里始终只保留一小段，不再攒完整 parts 数组。
  // 写入串行化，保证顺序；flush() 等待全部落盘后再关闭文件。
  function makeStreamWriter(writable, threshold = 1_000_000) {
    let buf = [], size = 0;
    let chain = Promise.resolve();
    const emit = (part) => {
      buf.push(part);
      size += part.length;
      if (size >= threshold) {
        const chunk = buf.join('');
        buf = []; size = 0;
        chain = chain.then(() => writable.write(chunk));
      }
    };
    emit.flush = async () => {
      if (buf.length) {
        const chunk = buf.join('');
        buf = []; size = 0;
        chain = chain.then(() => writable.write(chunk));
      }
      await chain;
    };
    return emit;
  }

  // 逐 key 读取并流式写入一个 writable，返回记录数。
  // 关键：一次只把一条记录读进内存，序列化后立即落盘并释放，峰值不再随数据库总体积增长。
  async function streamAllToWritable(writable, db) {
    const emit = makeStreamWriter(writable);
    let count = 0;
    const keys = await getAllKeys(db);
    for (const key of keys) {
      const value = await getVal(db, key);
      pushRecordEmit(emit, key, value);
      count++;
    }
    await emit.flush();
    return count;
  }

  async function collectLines() {
    const db = await openDb(MAIN_DB);
    const parts = [];
    let count = 0;
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(MAIN_STORE, 'readonly');
        const req = tx.objectStore(MAIN_STORE).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return resolve();
          try {
            pushRecord(parts, cursor.key, cursor.value);
            count++;
            cursor.continue();
          } catch (e) { reject(e); }
        };
        req.onerror = () => reject(req.error || new Error('读取失败'));
      });
    } finally { db.close(); }
    return { parts, count };
  }

  async function writeLinesToHandle(dirHandle, parts, name) {
    const fh = await dirHandle.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    try {
      // 把小片段攒成 ~1MB 的块再写，减少 write 调用次数，同时避免生成巨型字符串
      let buf = [], size = 0;
      for (const part of parts) {
        buf.push(part);
        size += part.length;
        if (size >= 1_000_000) {
          await writable.write(buf.join(''));
          buf = []; size = 0;
        }
      }
      if (buf.length) await writable.write(buf.join(''));
    } finally { await writable.close(); }
  }

  async function listBackupFiles(dirHandle) {
    const files = [];
    // 权限失效时 entries() 会抛 "The request is not allowed by the user agent..."，
    // 这里转成明确的中文错误，避免状态栏出现看不懂的英文。
    if (!(await ensurePermission(dirHandle, 'read', false))) {
      const e = new Error('文件夹权限已失效，请点“设置 / 更换备份文件夹”重新授权一次');
      e.code = 'PERM';
      throw e;
    }
    for await (const [name, handle] of dirHandle.entries()) {
      if (BACKUP_RE.test(name) || COLD_RE.test(name) || TRIM_RE.test(name) || HISTORY_RE.test(name)) {
        let size = 0;
        try { size = (await handle.getFile()).size; } catch (_) { }
        files.push({ name, handle, size });
      }
    }
    return files.sort((a, b) => a.name > b.name ? -1 : a.name < b.name ? 1 : 0);
  }

  // 按 uuid 前 8 位筛出某个角色的裁剪片段，按文件名升序（即时间先后）返回
  async function listTrimFiles(dirHandle, uuidTag) {
    const out = [];
    for await (const [name, handle] of dirHandle.entries()) {
      const m = name.match(TRIM_RE);
      if (!m) continue;
      if (uuidTag && m[1].toLowerCase() !== String(uuidTag).slice(0, 8).toLowerCase()) continue;
      let size = 0;
      try { size = (await handle.getFile()).size; } catch (_) { }
      out.push({ name, handle, size });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function listColdFiles(dirHandle) {
    const out = [];
    for await (const [name, handle] of dirHandle.entries()) {
      if (!COLD_RE.test(name)) continue;
      let size = 0;
      try { size = (await handle.getFile()).size; } catch (_) { }
      out.push({ name, handle, size });
    }
    return out.sort((a, b) => b.name.localeCompare(a.name));   // 最新在前
  }

  async function rotateBackups(dirHandle) {
    const files = (await listBackupFiles(dirHandle)).filter(f => BACKUP_RE.test(f.name));
    const removed = [];
    for (const f of files.slice(KEEP)) {
      try { await dirHandle.removeEntry(f.name); removed.push(f.name); } catch (_) { }
    }
    return removed;
  }

  async function backupToFolder({ silent = false } = {}) {
    const dir = await getDirHandle();
    if (!dir) {
      if (silent) return { ok: false, msg: '尚未设置备份文件夹' };
      const picked = await window.showDirectoryPicker({ mode: 'readwrite' });
      await setDirHandle(picked);
      return backupToFolder({ silent });
    }
    if (!(await ensurePermission(dir, 'readwrite', !silent))) {
      return { ok: false, msg: '文件夹权限被拒绝，请点“设置文件夹”重新授权' };
    }
    const name = `RPHub-${stamp()}.jsonl`;
    const db = await openDb(MAIN_DB);
    let count = 0;
    try {
      const fh = await dir.getFileHandle(name, { create: true });
      const writable = await fh.createWritable();
      try { count = await streamAllToWritable(writable, db); }
      finally { await writable.close(); }
    } finally { db.close(); }
    const removed = await rotateBackups(dir);
    return { ok: true, count, name, folder: dir.name, removed };
  }

  async function backupToDownload() {
    const { parts, count } = await collectLines();
    const blob = new Blob(parts, { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `RPHub-${stamp()}.jsonl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return { ok: true, count };
  }

  // ---------- 增量 JSONL 解析 ----------
  // 关键：一条聊天记录是 JSONL 里的一整行，可达 6 亿+ 字符，超过 V8 单字符串上限（约 5.37 亿）。
  // 旧实现把行内片段 join 成整行再 JSON.parse，必抛 Invalid string length。
  // 这里用状态机逐字符喂入，只有当前 token 留在缓冲，整行从不以单个字符串存在。
  function createRowParser(onRow) {
    const frames = [];
    let tok = 'none', buf = '', esc = false, strIsKey = false;
    let rootDone = false, rootValue;

    const deliver = (v) => {
      if (!frames.length) { rootValue = v; rootDone = true; return; }
      const f = frames[frames.length - 1];
      if (f.kind === 'arr') { f.val.push(v); f.phase = 1; }
      else { f.val[f.key] = v; f.phase = 3; f.key = null; }
    };
    const finishToken = () => {
      let v;
      if (tok === 'str') {
        // 多数字符串（聊天正文等）没有转义，buf 本身就是内容，直接用；
        // 含 \ 的才交给 JSON.parse 解码转义序列。省掉上万次原生 parse 调用。
        v = buf.indexOf('\\') >= 0 ? JSON.parse('"' + buf + '"') : buf;
      } else if (tok === 'num') v = Number(buf);            // 数字：避免每次 JSON.parse
      else if (buf === 'true') v = true;
      else if (buf === 'false') v = false;
      else v = null;                                       // null
      tok = 'none'; buf = '';
      if (strIsKey) {
        strIsKey = false;
        const f = frames[frames.length - 1];
        f.key = v; f.phase = 1;
      } else deliver(v);
    };
    const startValue = (c) => {
      if (c === '{') { frames.push({ kind: 'obj', val: {}, phase: 0, key: null }); return; }
      if (c === '[') { frames.push({ kind: 'arr', val: [], phase: 0 }); return; }
      if (c === '"') { tok = 'str'; buf = ''; esc = false; return; }
      if ((c >= '0' && c <= '9') || c === '-') { tok = 'num'; buf = c; return; }
      if (c === 't' || c === 'f' || c === 'n') { tok = 'lit'; buf = c; return; }
      throw new Error('非法 JSON 字符：' + JSON.stringify(c));
    };
    const feed = (str) => {
      const L = str.length;
      let i = 0;
      while (i < L) {
        const c = str[i], cc = str.charCodeAt(i);

        if (tok === 'str') {
          if (esc) { buf += c; esc = false; i++; continue; }
          // 字符串正文占绝大多数字符：用 indexOf 一次跳到下一个 " 或 \，避免逐字符拼接
          const q = str.indexOf('\\', i), e = str.indexOf('"', i);
          let pos, isEsc;
          if (e >= 0 && (q < 0 || e < q)) { pos = e; isEsc = false; }
          else if (q >= 0) { pos = q; isEsc = true; }
          else { buf += str.slice(i); i = L; break; }   // 延续到下一个 chunk
          buf += str.slice(i, pos);
          i = pos;
          if (isEsc) { buf += '\\'; esc = true; i++; } else { finishToken(); i++; }
          continue;
        }

        if (tok === 'num' || tok === 'lit') {
          // 空白 / 逗号 / 数组结束 / 对象结束：先收尾，再回头处理这个字符
          if (cc === 32 || cc === 10 || cc === 13 || cc === 9 || cc === 44 || cc === 93 || cc === 125) {
            finishToken(); continue;
          }
          buf += c; i++; continue;
        }

        i++;
        if (cc === 32 || cc === 10 || cc === 13 || cc === 9) continue;
        if (rootDone) continue;
        if (!frames.length) { startValue(c); continue; }
        const f = frames[frames.length - 1];
        if (f.kind === 'arr') {
          if (f.phase === 0) {
            if (cc === 93) { frames.pop(); deliver(f.val); }
            else startValue(c);
          } else if (cc === 44) f.phase = 0;
          else if (cc === 93) { frames.pop(); deliver(f.val); }
          continue;
        }
        // 对象：0=期待键或 }，1=期待冒号，2=期待值，3=期待逗号或 }
        if (f.phase === 0) {
          if (cc === 125) { frames.pop(); deliver(f.val); }
          else if (cc === 34) { tok = 'str'; buf = ''; esc = false; strIsKey = true; }
        } else if (f.phase === 1) {
          if (cc === 58) f.phase = 2;
        } else if (f.phase === 2) startValue(c);
        else if (f.phase === 3) {
          if (cc === 44) f.phase = 0;
          else if (cc === 125) { frames.pop(); deliver(f.val); }
        }
      }
    };
    const reset = () => {
      frames.length = 0; tok = 'none'; buf = ''; esc = false;
      strIsKey = false; rootDone = false; rootValue = undefined;
    };
    const endRow = () => {
      if (tok !== 'none') { try { finishToken(); } catch (_) { } }
      if (rootDone) { const v = rootValue; reset(); onRow(v); }
      else reset();
    };
    return { feed, endRow };
  }

  // 按 \n 切行（按字节边界处理，UTF-8 解码交给 TextDecoder），逐行交给增量解析器。
  // onRow 可能异步写库，用 pending 链保证顺序，避免一次性攒多行对象在内存里。
  async function streamJsonl(fileHandle, onRow, onProgress) {
    const report = (s) => { try { if (onProgress) onProgress(s); } catch (_) { } };
    const yieldUI = () => new Promise(r => setTimeout(r, 0));
    const file = await fileHandle.getFile();
    const reader = file.stream().getReader();
    const decoder = new TextDecoder('utf-8');
    let pending = Promise.resolve();
    const parser = createRowParser((row) => {
      pending = pending.then(() => onRow(row)).catch(() => { });
    });
    let lines = 0, chunks = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        let start = 0, idx;
        // 用 indexOf 批量定位换行，避免逐字符扫 6 亿次
        while ((idx = text.indexOf('\n', start)) >= 0) {
          if (idx > start) parser.feed(text.slice(start, idx));
          parser.endRow();
          start = idx + 1; lines++;
          await yieldUI();   // 行结束让出 UI
        }
        if (start < text.length) parser.feed(text.slice(start));
        if (lines) { report(`已解析 ${lines} 行…`); lines = 0; }
        // 长行内部每 64 个 chunk 让出一次，避免页面长时间无响应
        if (++chunks % 64 === 0) await yieldUI();
      }
      parser.feed(decoder.decode());
      parser.endRow();
      await pending;
    } finally { reader.releaseLock(); }
  }

  async function restoreFromFolder(onProgress) {
    const dir = await getDirHandle();
    if (!dir) return { ok: false, msg: '请先点“设置文件夹”' };
    if (!(await ensurePermission(dir, 'read', true))) return { ok: false, msg: '文件夹权限被拒绝' };

    let latest = null;
    for await (const [name, handle] of dir.entries()) {
      if (BACKUP_RE.test(name) && (!latest || name > latest.name)) latest = { name, handle };
    }
    if (!latest) return { ok: false, msg: '文件夹里没有 RPHub-*.jsonl 备份' };

    return await restoreFromFileHandle(latest.handle, latest.name, onProgress);
  }

  async function restoreFromFileHandle(fileHandle, label, onProgress) {
    const file = await fileHandle.getFile();
    const db = await openDb(MAIN_DB, 1, (d) => {
      if (!d.objectStoreNames.contains(MAIN_STORE)) d.createObjectStore(MAIN_STORE);
    });
    let ok = 0, failed = 0;
    try {
      await streamJsonl(fileHandle, async (row) => {
        if (!Array.isArray(row) || row.length < 2 || typeof row[0] !== 'string') { failed++; return; }
        try { await putVal(db, row[0], row[1]); ok++; }
        catch (e) { failed++; }
      }, onProgress);
    } finally { db.close(); }
    return { ok: true, count: ok, failed, label: label || file.name };
  }

  // ---------- roles / chats ----------
  function safeName(s) {
    return String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 24);
  }

  const idxOf = (chars, uuid) => Array.isArray(chars) ? chars.findIndex(c => c && c.uuid === uuid) : -1;

  // 轻量：只读角色卡 + rp_hub_last_active_char，不碰聊天大数组
  async function listRolesLight() {
    if (roleListCache && Date.now() - roleListAt < ROLES_TTL) return roleListCache;
    const db = await openDb(MAIN_DB);
    const roles = [];
    try {
      const chars = await getVal(db, 'rp_hub_characters');
      if (!Array.isArray(chars)) { roleListCache = roles; roleListAt = Date.now(); return roles; }
      const last = await getVal(db, 'rp_hub_last_active_char');
      for (let i = 0; i < chars.length; i++) {
        const c = chars[i] || {};
        roles.push({ index: i, uuid: c.uuid || '', name: c.name || '(未命名)', messages: -1, branches: 0, active: i === last });
      }
      roleListCache = roles;
      roleListAt = Date.now();
    } finally { db.close(); }
    return roles;
  }

  // 完整：逐个补上聊天条数。大数组只读一次，之后走缓存；读到的数组用完即弃，不长期持有
  async function listRoles(force = false) {
    const roles = (await listRolesLight()).map(r => ({ ...r }));
    if (!force && chatCountCache && Date.now() - chatCountAt < ROLES_TTL) {
      for (const r of roles) {
        const c = chatCountCache[r.uuid];
        if (c) { r.messages = c.messages; r.branches = c.branches; }
      }
      return roles;
    }
    const db = await openDb(MAIN_DB);
    const counts = {};
    try {
      for (const r of roles) {
        if (!r.uuid) continue;
        let messages = 0, branches = 0;
        let chat = await getVal(db, 'rp_hub_chat_' + r.uuid);
        if (Array.isArray(chat)) messages = chat.length;
        chat = null; // 释放引用，避免大数组滞留
        const br = await getVal(db, 'rp_hub_branches_' + r.uuid);
        if (br && Array.isArray(br.branches)) {
          for (const b of br.branches) {
            if (!b || b.id === 'main') continue;
            branches++;
            let bc = await getVal(db, `rp_hub_chat_${r.uuid}__branch__${b.id}`);
            if (Array.isArray(bc)) messages += bc.length;
            bc = null;
          }
        }
        counts[r.uuid] = { messages, branches };
      }
      chatCountCache = counts;
      chatCountAt = Date.now();
    } finally { db.close(); }
    for (const r of roles) {
      const c = counts[r.uuid];
      if (c) { r.messages = c.messages; r.branches = c.branches; }
    }
    return roles;
  }

  async function currentRole() {
    const roles = await listRolesLight();
    const r = roles.find(x => x.active);
    if (!r) return null;
    const full = await listRoles();
    return full.find(x => x.uuid === r.uuid) || { ...r, messages: -1 };
  }

  async function scopeIdsFor(db, uuid) {
    const ids = [uuid];
    const br = await getVal(db, 'rp_hub_branches_' + uuid);
    if (br && Array.isArray(br.branches)) {
      for (const b of br.branches) {
        if (b && b.id && b.id !== 'main') ids.push(`${uuid}__branch__${b.id}`);
      }
    }
    return ids;
  }

  // 裁剪聊天：先强制全量备份，再把「被裁掉的头部」逐条流式写入独立存档，
  // 最后才把主库 chat 截到最近 keepN 条。
  // 存档格式与全量备份一致（每行 [scope, message]），可直接复用 streamJsonl 解析。
  // 顺序至关重要：先落盘存档成功，再改主库；中途失败时主库数据原封不动。
  async function trimChat(uuid, keepN) {
    if (!uuid) throw new Error('没有有效的角色 uuid');
    if (!Number.isInteger(keepN) || keepN < 1) throw new Error('保留条数必须是正整数');
    const dir = await getDirHandle();
    if (!dir) throw new Error('请先设置备份文件夹（裁剪前必须全量备份）');
    if (!(await ensurePermission(dir, 'readwrite', true))) throw new Error('文件夹权限被拒绝');
    const pre = await backupToFolder({ silent: true });
    if (!pre.ok) throw new Error('裁剪前备份失败：' + pre.msg);

    const db = await openDb(MAIN_DB);
    const changes = [];
    let archive = null;
    try {
      const chars = await getVal(db, 'rp_hub_characters');
      const card = Array.isArray(chars) ? chars.find(c => c && c.uuid === uuid) : null;
      const safe = safeName(card && card.name || '角色');
      const base = `RPHub-trim-${safe}-${uuid.slice(0, 8)}-${stamp()}`;

      // 同名文件已存在时加序号，保证每次裁剪都是独立存档、绝不覆盖历史
      const taken = new Set();
      for await (const [name] of dir.entries()) taken.add(name);
      let name = base + '.jsonl', seq = 1;
      while (taken.has(name)) name = `${base}-${++seq}.jsonl`;

      const scopes = await scopeIdsFor(db, uuid);
      const pending = [];
      const fh = await dir.getFileHandle(name, { create: true });
      const writable = await fh.createWritable();
      const emit = makeStreamWriter(writable);
      try {
        for (const scope of scopes) {
          const key = 'rp_hub_chat_' + scope;
          const arr = await getVal(db, key);
          if (!Array.isArray(arr) || arr.length <= keepN) continue;
          const cut = arr.length - keepN;
          // 逐条写，不 slice 出整个头部数组，避免内存翻倍
          for (let i = 0; i < cut; i++) pushRecordEmit(emit, scope, arr[i]);
          const trimmed = arr.slice(-keepN);
          pending.push({ key, value: trimmed });
          changes.push({ scope, before: arr.length, after: trimmed.length, removed: cut });
        }
        await emit.flush();
      } finally { await writable.close(); }

      const totalRemoved = changes.reduce((a, c) => a + c.removed, 0);
      if (!totalRemoved) {
        // 没什么可裁的：删掉刚建的空文件，不留垃圾
        try { await dir.removeEntry(name); } catch (_) { }
      } else {
        // 存档已落盘成功，现在才写回主库
        for (const p of pending) await putVal(db, p.key, p.value);
        archive = name;
      }
    } finally { db.close(); }
    return { pre, changes, archive };
  }

  // 冷存档：把某角色的全部 scoped 数据 + 角色卡导出到独立文件，然后从主库移除
  async function coldArchive(uuid) {
    if (!uuid) throw new Error('没有有效的角色 uuid');
    const dir = await getDirHandle();
    if (!dir) throw new Error('请先设置备份文件夹');
    if (!(await ensurePermission(dir, 'readwrite', true))) throw new Error('文件夹权限被拒绝');

    const pre = await backupToFolder({ silent: true });
    if (!pre.ok) throw new Error('归档前备份失败：' + pre.msg);

    // 边读边写：只把 key 留作后续删除，value 序列化后立即落盘释放。
    // 原先把所有记录连同那条 542MB 聊天一起攒进内存，再叠加序列化片段，是冷存档崩溃的根源。
    let card, name, keysToDelete = [];
    const db = await openDb(MAIN_DB);
    try {
      const chars = await getVal(db, 'rp_hub_characters');
      if (!Array.isArray(chars)) throw new Error('未找到角色卡数组');
      const idx = chars.findIndex(c => c && c.uuid === uuid);
      if (idx < 0) throw new Error('未找到该角色卡');
      card = chars[idx];
      name = `RPHub-cold-${safeName(card.name)}-${uuid.slice(0, 8)}-${stamp()}.jsonl`;

      const fh = await dir.getFileHandle(name, { create: true });
      const writable = await fh.createWritable();
      const emit = makeStreamWriter(writable);
      try {
        const scopes = await scopeIdsFor(db, uuid);
        for (const scope of scopes) {
          for (const n of SCOPED_NAMES) {
            const key = `rp_hub_${n}_${scope}`;
            const value = await getVal(db, key);
            if (value !== undefined) {
              pushRecordEmit(emit, key, value);
              keysToDelete.push(key);
            }
          }
        }
        pushRecordEmit(emit, '__character_card__', card);
        await emit.flush();
      } finally { await writable.close(); }
    } finally { db.close(); }

    // 覆盖同角色的旧冷存档：必须先写新文件成功再删旧档，避免中途失败导致无档可恢复。
    // 用 uuid 前 8 位 + 时间戳后缀锚定，避免误删其他角色（角色名里可能含连字符）。
    const uuidTag = uuid.slice(0, 8);
    const oldRe = new RegExp(`-${uuidTag}-\\d{8}-\\d{6}\\.jsonl$`);
    const oldNames = [];
    for await (const [oldName] of dir.entries()) {
      if (/^RPHub-cold-/.test(oldName) && oldRe.test(oldName) && oldName !== name) oldNames.push(oldName);
    }
    const replaced = [];
    for (const oldName of oldNames) {
      try { await dir.removeEntry(oldName); replaced.push(oldName); } catch (_) { }
    }

    // 导出成功后才从主库移除，顺序：先删 scoped，再改 characters
    const db2 = await openDb(MAIN_DB);
    let removedKeys = 0;
    try {
      const chars = await getVal(db2, 'rp_hub_characters');
      const removedIdx = idxOf(chars, uuid);
      for (const key of keysToDelete) {
        await delVal(db2, key);
        removedKeys++;
      }
      const next = (chars || []).filter(c => !c || c.uuid !== uuid);
      await putVal(db2, 'rp_hub_characters', next);

      const last = await getVal(db2, 'rp_hub_last_active_char');
      if (Number.isInteger(last)) {
        if (removedIdx === last || next.length === 0) await delVal(db2, 'rp_hub_last_active_char');
        else if (removedIdx < last) await putVal(db2, 'rp_hub_last_active_char', last - 1);
      }
    } finally { db2.close(); }

    return { name, removedKeys, pre, replaced };
  }

  // 流式恢复：边读边解析边写库，不在内存里堆整个冷存档。
  // 传入 handle/name 时恢复指定那份，否则兼容旧行为——恢复最新一份。
  // onProgress 用于把「正在解析大记录」等提示实时写回面板，避免用户以为页面死了。
  async function restoreColdArchive({ handle: given, name: givenName, onProgress } = {}) {
    const report = (s) => { try { if (onProgress) onProgress(s); } catch (_) { } };
    // setTimeout(0) 是宏任务，能让浏览器先把进度文字画出来再继续干活
    const yieldUI = () => new Promise(r => setTimeout(r, 0));

    const dir = await getDirHandle();
    if (!dir) throw new Error('请先设置备份文件夹');
    if (!(await ensurePermission(dir, 'read', true))) throw new Error('文件夹权限被拒绝');
    let handle = given, name = givenName;
    if (!handle) {
      let latest = null;
      for await (const [n, h] of dir.entries()) {
        if (COLD_RE.test(n) && (!latest || n > latest.name)) latest = { name: n, handle: h };
      }
      if (!latest) throw new Error('文件夹里没有 RPHub-cold-*.jsonl 冷存档');
      handle = latest.handle; name = latest.name;
    }

    report('打开冷存档…');
    const db = await openDb(MAIN_DB, 1, (d) => {
      if (!d.objectStoreNames.contains(MAIN_STORE)) d.createObjectStore(MAIN_STORE);
    });
    let cardRow = null, ok = 0, failed = 0;

    try {
      await streamJsonl(handle, async (row) => {
        if (!Array.isArray(row) || row.length < 2 || typeof row[0] !== 'string') { failed++; return; }
        if (row[0] === '__character_card__') { cardRow = row; return; }
        try { await putVal(db, row[0], row[1]); ok++; }
        catch (e) { failed++; }
      }, report);
      if (!cardRow) throw new Error('冷存档缺少角色卡，文件可能损坏');

      report('正在更新角色列表…');
      await yieldUI();
      const chars = await getVal(db, 'rp_hub_characters');
      const next = Array.isArray(chars) ? chars.slice() : [];
      const existing = idxOf(next, cardRow[1] && cardRow[1].uuid);
      if (existing >= 0) next[existing] = cardRow[1];
      else next.push(cardRow[1]);
      await putVal(db, 'rp_hub_characters', next);
      // 恢复即“选它来玩”：把刚导回的角色设为当前角色
      const activeIdx = idxOf(next, cardRow[1] && cardRow[1].uuid);
      if (activeIdx >= 0) await putVal(db, 'rp_hub_last_active_char', activeIdx);
    } finally { db.close(); }
    invalidateRoles();
    return { name: name || handle.name, count: ok + 1, failed };
  }

  // 消息去重键：优先用稳定 id；无 id 的（多数 assistant 消息）用内容哈希兜底
  function dedupeKey(m) {
    if (!m || typeof m !== 'object') return null;
    if (m.id != null) return 'id:' + String(m.id);
    const s = String(m.role || '') + '\u0000' + String(m.name || '') + '\u0000'
      + String(m.content != null ? m.content : (m.text != null ? m.text : ''));
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return 'h:' + (h >>> 0) + ':' + s.length;
  }

  // 合并某角色的全部裁剪片段 + 当前对话，导出为可读文本。
  // 不写回主库——合并后数据库会重新膨胀，违背瘦身初衷；产物只供回味。
  async function mergeTrimHistory(uuid, onProgress) {
    const report = (s) => { try { if (onProgress) onProgress(s); } catch (_) { } };
    if (!uuid) throw new Error('没有有效的角色 uuid');
    const dir = await getDirHandle();
    if (!dir) throw new Error('请先设置备份文件夹');
    if (!(await ensurePermission(dir, 'readwrite', true))) throw new Error('文件夹权限被拒绝');

    const db0 = await openDb(MAIN_DB);
    let card = null, scopes = [];
    try {
      const chars = await getVal(db0, 'rp_hub_characters');
      card = Array.isArray(chars) ? chars.find(c => c && c.uuid === uuid) : null;
      scopes = await scopeIdsFor(db0, uuid);
    } finally { db0.close(); }

    const trims = await listTrimFiles(dir, uuid);
    const name = `RPHub-history-${safeName(card && card.name || '角色')}-${uuid.slice(0, 8)}-${stamp()}.txt`;
    const fh = await dir.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    const emit = makeStreamWriter(writable, 65536);
    const seen = new Set();
    let written = 0, skipped = 0;

    const writeMsg = (m) => {
      const k = dedupeKey(m);
      if (!k) return;
      if (seen.has(k)) { skipped++; return; }
      seen.add(k);
      const role = m.role === 'user' ? '主人'
        : m.role === 'assistant' ? (m.name || '角色')
          : (m.role || '未知');
      const content = m.content != null ? m.content : (m.text != null ? m.text : '');
      emit(`【${role}】\n${content}\n\n`);
      written++;
    };

    try {
      emit(`RP-Hub 对话历史合并导出\n角色：${(card && card.name) || '(已冷存档的角色)'}\n`
        + `导出时间：${new Date().toLocaleString()}\n来源：${trims.length} 份裁剪存档 + 当前对话（按时间先后拼接，按消息 ID 去重）\n`);
      emit('='.repeat(48) + '\n\n');

      for (const t of trims) {
        report(`正在合并：${t.name}`);
        await streamJsonl(t.handle, (row) => {
          // 存档每行是 [scope, message]
          if (Array.isArray(row) && row.length >= 2) writeMsg(row[1]);
        });
        await new Promise(r => setTimeout(r, 0));
      }

      report('正在读取当前对话…');
      const db = await openDb(MAIN_DB);
      try {
        for (const scope of scopes) {
          const arr = await getVal(db, 'rp_hub_chat_' + scope);
          if (!Array.isArray(arr)) continue;
          for (const m of arr) writeMsg(m);
        }
      } finally { db.close(); }

      emit(`\n${'='.repeat(48)}\n合计 ${written} 条消息${skipped ? `，去重跳过 ${skipped} 条` : ''}。\n`);
      await emit.flush();
    } finally { await writable.close(); }
    return { name, written, skipped, files: trims.length };
  }

  // 删除保险箱生成的文件。白名单校验，绝不碰目录里的其他文件。
  async function deleteArchive(name) {
    if (!/^RPHub-(cold|trim|history)-/i.test(name) && !BACKUP_RE.test(name)) {
      throw new Error('拒绝删除非保险箱文件：' + name);
    }
    const dir = await getDirHandle();
    if (!dir) throw new Error('请先设置备份文件夹');
    if (!(await ensurePermission(dir, 'readwrite', true))) throw new Error('文件夹权限被拒绝');
    await dir.removeEntry(name);
    return { ok: true, name };
  }

  // 批量删除某个角色的全部裁剪片段
  async function deleteTrimsFor(uuidTag) {
    const dir = await getDirHandle();
    if (!dir) throw new Error('请先设置备份文件夹');
    if (!(await ensurePermission(dir, 'readwrite', true))) throw new Error('文件夹权限被拒绝');
    const list = await listTrimFiles(dir, uuidTag);
    for (const f of list) await dir.removeEntry(f.name);
    return { ok: true, count: list.length, names: list.map(f => f.name) };
  }

  // ---------- UI ----------
  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return;
    const style = document.createElement('style');
    style.textContent = `
      #${PANEL_ID}{position:fixed;right:16px;bottom:16px;z-index:2147483000;width:262px;
        font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#eaeaea;
        background:#1d2126ee;border:1px solid #3a424a;border-radius:10px;box-shadow:0 8px 28px #0008;
        backdrop-filter:blur(6px);overflow:hidden}
      #${PANEL_ID} .hd{padding:9px 12px;background:#252b31;border-bottom:1px solid #3a424a;
        font-weight:600;display:flex;justify-content:space-between;align-items:center;cursor:pointer}
      #${PANEL_ID} .bd{padding:10px 12px;max-height:74vh;overflow:auto}
      #${PANEL_ID} .st{font-size:11px;color:#9aa3ab;line-height:1.6;margin-bottom:8px;word-break:break-all;white-space:pre-line}
      #${PANEL_ID} button{width:100%;margin:3px 0;padding:7px 8px;font-size:12px;cursor:pointer;
        background:#2e353c;color:#eaeaea;border:1px solid #404850;border-radius:6px}
      #${PANEL_ID} button:hover:not(:disabled){background:#3a434c}
      #${PANEL_ID} button:disabled{opacity:.5;cursor:not-allowed}
      #${PANEL_ID} button.main{background:#2f6b4f;border-color:#3f8768}
      #${PANEL_ID} button.restore{background:#2b5773;border-color:#3b6f90}
      #${PANEL_ID} button.warn{background:#4a3a2c;border-color:#6a5038}
      #${PANEL_ID} button.home{background:#5a3f66;border-color:#79548a}
      #${PANEL_ID} button.work{background:#2b5773;border-color:#3b6f90}
      #${PANEL_ID} .msg{font-size:11px;margin-top:8px;min-height:15px;color:#8fd0a8;word-break:break-all;white-space:pre-line}
      #${PANEL_ID} .msg.err{color:#ff9a9a}
      #${PANEL_ID} .ft{font-size:10px;color:#7c858d;margin-top:8px;border-top:1px solid #333a41;padding-top:7px}
      #${PANEL_ID} details{margin-top:8px;border-top:1px solid #333a41;padding-top:6px}
      #${PANEL_ID} summary{cursor:pointer;font-size:12px;color:#c5ccd2;padding:3px 0}
      #${PANEL_ID} .mini{font-size:11px;padding:5px 6px;margin:2px 0}
      #${PANEL_ID} .row{display:flex;gap:5px}
      #${PANEL_ID} .row button{margin:2px 0}
      #${PANEL_ID} .flist{font-size:10px;color:#9aa3ab;max-height:150px;overflow:auto;border:1px solid #333a41;border-radius:5px;padding:4px;margin:5px 0}
      #${PANEL_ID} .flist div{display:flex;justify-content:space-between;gap:4px;padding:2px 0;border-bottom:1px solid #2c3238}
      #${PANEL_ID} .flist button{width:auto;margin:0;padding:1px 6px;font-size:10px}
      #${PANEL_ID} .flist button.danger{background:#6a3232;border-color:#8c3a3a}
      #${PANEL_ID} .flist button.go{background:#2f6b4f;border-color:#3f8768}
      #${PANEL_ID} .flist button.merge{background:#5a3f66;border-color:#79548a}
      #${PANEL_ID} .flist span{word-break:break-all;flex:1;min-width:0}
    `;
    document.head.appendChild(style);

    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="hd" id="rph-vault-hd"><span>RP-Hub 数据保险箱</span><span id="rph-vault-toggle">−</span></div>
      <div class="bd" id="rph-vault-bd">
        <div class="st" id="rph-vault-st">读取状态中…</div>
        <div class="row">
          <button class="home" id="rph-tohub" title="打开 RP-Hub 正页，自动关闭 404 工作页">↩ RP-Hub 正页</button>
          <button class="work" id="rph-towork" title="打开 404 工作页，自动关闭 RP-Hub 正页">▤ 404 工作页</button>
        </div>
        <button class="main" id="rph-bk">一键备份到文件夹</button>
        <button class="restore" id="rph-rs">一键恢复（最新备份）</button>
        <button id="rph-files">管理备份文件</button>
        <button id="rph-dir">设置 / 更换备份文件夹</button>
        <div class="msg" id="rph-msg"></div>
        <details>
          <summary>角色与瘦身工具 ▾</summary>
          <button class="mini" id="rph-roles">查看角色 / 对话数</button>
          <div class="flist" id="rph-rolelist" style="display:none"></div>
          <div class="row">
            <button class="mini" id="rph-trim">裁剪当前角色聊天</button>
            <button class="mini" id="rph-cold">冷存档当前角色</button>
          </div>
          <button class="mini" id="rph-coldrs">恢复最近冷存档</button>
          <button class="mini" id="rph-coldmgr">冷存档管理（点选 / 删除）</button>
          <button class="mini" id="rph-trimmgr">裁剪存档管理（合并 / 删除）</button>
          <button class="mini" id="rph-merge">合并当前角色历史并导出</button>
          <div class="flist" id="rph-archivelist" style="display:none"></div>
        </details>
        <details>
          <summary>其他 ▾</summary>
          <button class="mini" id="rph-dl">导出到下载文件夹</button>
          <button class="mini warn" id="rph-auto">自动备份：关闭</button>
        </details>
        <div class="ft">全量备份留 ${KEEP} 份并轮转；裁剪存档与冷存档不参与轮转，只能手动删除。裁剪/归档前强制全量备份。数据含 API 密钥。</div>
      </div>`;
    document.body.appendChild(panel);

    const $ = (id) => document.getElementById(id);
    const msg = (text, err = false) => {
      const el = $('rph-msg');
      el.textContent = text;
      el.className = err ? 'msg err' : 'msg';
    };
    const ids = ['rph-bk', 'rph-rs', 'rph-files', 'rph-dir', 'rph-roles', 'rph-trim', 'rph-cold',
      'rph-coldrs', 'rph-coldmgr', 'rph-trimmgr', 'rph-merge', 'rph-dl'];
    const busy = (on) => { ids.forEach((id) => { $(id).disabled = on; }); };
    let roleCache = [];

    const switchPage = async (to) => {
      try {
        const r = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ cmd: 'switch', to }, (reply) => {
            const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
            resolve(err ? { ok: false, msg: err } : reply);
          });
        });
        if (!r || !r.ok) {
          msg('切换失败：' + ((r && r.msg) || '无响应')
            + '\n请确认扩展已重新加载为 v2.2.3 或更高版本（background 已注册）', true);
          return;
        }
        const name = to === 'hub' ? 'RP-Hub 正页' : '404 工作页';
        msg(`已打开${name}${r.closed ? `，关闭了 ${r.closed} 个${to === 'hub' ? '工作页' : '正页'}` : ''}`);
      } catch (e) { msg('切换失败：' + e.message, true); }
    };
    $('rph-tohub').onclick = () => switchPage('hub');
    $('rph-towork').onclick = () => switchPage('work');

    $('rph-vault-hd').onclick = () => {
      const bd = $('rph-vault-bd');
      const hidden = bd.style.display === 'none';
      bd.style.display = hidden ? '' : 'none';
      $('rph-vault-toggle').textContent = hidden ? '−' : '+';
    };

    const refreshStatus = async () => {
      try {
        const n = await countRecords();
        const dir = await getDirHandle();
        const auto = await new Promise((r) => chrome.storage.local.get(AUTO_KEY, (o) => r(!!o[AUTO_KEY])));
        let files = '', permWarn = '';
        if (dir) {
          try {
            const list = await listBackupFiles(dir);
            const full = list.filter(f => BACKUP_RE.test(f.name));
            const cold = list.filter(f => COLD_RE.test(f.name));
            const trim = list.filter(f => TRIM_RE.test(f.name));
            files = `\n备份文件：${full.length} 份（保留 ${KEEP}）· 冷存档：${cold.length} 份 · 裁剪存档：${trim.length} 份`;
          } catch (e) {
            // 权限失效单独提示，其余状态照常显示，不再整块标红成英文报错
            permWarn = e.code === 'PERM' ? '\n⚠ 文件夹权限失效，请点“设置 / 更换备份文件夹”重新授权' : `\n⚠ 读取备份目录失败：${e.message}`;
          }
        }
        // 只用轻量缓存，绝不为状态栏去读 542MB 聊天数组
        if (!roleCache.length) roleCache = await listRolesLight();
        const role = roleCache.find(r => r.active);
        const roleLine = role ? `\n当前角色：${role.name}${role.messages >= 0 ? `（${role.messages} 条对话）` : '（条数未统计，点“查看角色”获取）'}` : '';
        $('rph-vault-st').textContent = `当前数据：${n} 条记录${roleLine}\n备份文件夹：${dir ? dir.name : '未设置'}${files}${permWarn}\n自动备份：${auto ? '每 30 分钟' : '关闭'}`;
        $('rph-auto').textContent = `自动备份：${auto ? '开启（每 30 分钟）' : '关闭'}`;
      } catch (e) {
        $('rph-vault-st').textContent = `状态读取失败：${e.message}`;
      }
    };

    $('rph-bk').onclick = async () => {
      busy(true); msg('正在备份…');
      try {
        const r = await backupToFolder();
        if (r.ok) msg(`完成：${r.count} 条 → ${r.name}（${r.folder}）` + (r.removed.length ? `\n已轮转删除 ${r.removed.length} 份旧备份` : ''));
        else msg(r.msg, true);
      } catch (e) { msg('备份失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-rs').onclick = async () => {
      if (!confirm('恢复会用备份覆盖本机同名数据，确定继续？建议先点一次“一键备份”。')) return;
      busy(true); msg('正在恢复…');
      try {
        const r = await restoreFromFolder(msg);
        msg(r.ok ? `完成：${r.count} 条已恢复（失败 ${r.failed} 条），来自 ${r.label}\n建议刷新页面确认。` : r.msg, !r.ok);
      } catch (e) { msg('恢复失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-files').onclick = async () => {
      busy(true); msg('读取备份列表…');
      try {
        const dir = await getDirHandle();
        if (!dir) throw new Error('请先设置备份文件夹');
        const list = await listBackupFiles(dir);
        const box = $('rph-rolelist');
        box.style.display = 'block';
        box.innerHTML = list.length ? list.map(f =>
          `<div><span>${f.name}<br>${(f.size / 1048576).toFixed(1)} MB</span><button data-del="${f.name.replace(/"/g, '&quot;')}">删除</button></div>`
        ).join('') : '<div>（文件夹里没有备份文件）</div>';
        box.querySelectorAll('button[data-del]').forEach(b => {
          b.onclick = async () => {
            const name = b.getAttribute('data-del');
            if (!confirm(`确定删除备份：${name}？此操作不可撤销。`)) return;
            try { await dir.removeEntry(name); msg('已删除：' + name); b.parentElement.remove(); }
            catch (e) { msg('删除失败：' + e.message, true); }
            refreshStatus();
          };
        });
        msg(`共 ${list.length} 个文件（全量 ${list.filter(f => BACKUP_RE.test(f.name)).length} / 冷存档 ${list.filter(f => /^RPHub-cold-/.test(f.name)).length}）`);
      } catch (e) { msg('列出失败：' + e.message, true); }
      finally { busy(false); }
    };

    $('rph-dir').onclick = async () => {
      busy(true); msg('请选择文件夹…');
      try {
        const h = await window.showDirectoryPicker({ mode: 'readwrite' });
        await setDirHandle(h);
        msg('已记住文件夹：' + h.name);
      } catch (e) { if (e.name !== 'AbortError') msg('授权失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-roles').onclick = async () => {
      busy(true); msg('正在统计各角色对话数（大聊天可能需要十几秒，请勿重复点击）…');
      try {
        roleCache = await listRoles(true);
        const box = $('rph-rolelist');
        box.style.display = 'block';
        box.innerHTML = roleCache.length ? roleCache.map(r =>
          `<div><span>${r.active ? '★ ' : ''}${r.name.slice(0, 18)}<br>${r.messages >= 0 ? r.messages + ' 条' : '条数未知'}${r.branches ? ` · ${r.branches} 分支` : ''}</span><span>${r.uuid.slice(0, 8)}</span></div>`
        ).join('') : '<div>（未找到角色卡）</div>';
        const cur = roleCache.find(r => r.active);
        msg(cur ? `当前角色：${cur.name}\n对话：${cur.messages} 条（含 ${cur.branches} 个分支）` : '没有当前角色');
      } catch (e) { msg('读取失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    const resolveCurrent = async () => {
      if (!roleCache.length) roleCache = await listRolesLight();
      return roleCache.find(r => r.active) || null;
    };

    $('rph-trim').onclick = async () => {
      const cur = await resolveCurrent();
      if (!cur) { msg('没有找到当前角色。请在 RP-Hub 里先打开一个角色对话，再回来操作。', true); return; }
      const countHint = cur.messages >= 0 ? `当前 ${cur.messages} 条。` : '（条数未统计）';
      const raw = prompt(`裁剪「${cur.name}」的聊天记录。\n${countHint}\n保留最近多少条？（裁剪前会自动全量备份）`, '200');
      if (raw === null) return;
      const keep = parseInt(raw, 10);
      if (!Number.isInteger(keep) || keep < 1) { msg('保留条数必须是正整数', true); return; }
      if (!confirm(`确定把「${cur.name}」裁到最近 ${keep} 条？\n被裁掉的旧对话会单独存成裁剪存档（不参与轮转），之后可在“裁剪存档管理”里合并导出回味。`)) return;
      busy(true); msg('正在裁剪…');
      try {
        const r = await trimChat(cur.uuid, keep);
        const total = r.changes.reduce((a, c) => a + (c.before - c.after), 0);
        msg(r.archive
          ? `完成：删除 ${total} 条旧消息，涉及 ${r.changes.length} 个 scope。\n裁剪存档：${r.archive}\n完整备份：${r.pre.name}`
          : `没有需要裁剪的消息（当前均不超过 ${keep} 条）。`);
        invalidateRoles();
        roleCache = await listRolesLight();   // 轻量刷新，避免刚裁剪完又吞一遍大数组
      } catch (e) { msg('裁剪失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-cold').onclick = async () => {
      const cur = await resolveCurrent();
      if (!cur) { msg('没有找到当前角色。请在 RP-Hub 里先打开一个角色对话，再回来操作。', true); return; }
      if (!confirm(`冷存档「${cur.name}」？\n会导出该角色全部数据到独立文件，然后从主库移除。\n可从“恢复最近冷存档”导回。\n\n【重要】请先关闭 RP-Hub 正页、只留本 404 页操作，避免内存叠加导致崩溃。\n归档完成后可点面板顶部的“↩ RP-Hub 正页”，会自动关掉本 404 页。`)) return;
      busy(true); msg('正在归档…');
      try {
        const r = await coldArchive(cur.uuid);
        msg(`归档完成：${r.name}\n移除 ${r.removedKeys} 项数据。${r.replaced.length ? `\n已覆盖该角色的 ${r.replaced.length} 份旧冷存档。` : ''}\n完整备份：${r.pre.name}\n\n点上方“↩ RP-Hub 正页”可自动关掉 404 页继续玩。`);
        invalidateRoles();
        roleCache = await listRolesLight();   // 轻量刷新，避免刚归档完又吞一遍大数组
      } catch (e) { msg('归档失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-coldrs').onclick = async () => {
      if (!confirm('恢复最近的冷存档？角色卡会加回当前角色列表。\n大文件约需 10 秒，期间请稍候。')) return;
      busy(true); msg('正在恢复冷存档…');
      try {
        // 传 msg 作为进度回调，让用户看到「正在解析大记录」而不是以为页面死了
        const r = await restoreColdArchive({ onProgress: msg });
        msg(`恢复完成：${r.count} 项${r.failed ? `（失败 ${r.failed} 项）` : ''}，来自 ${r.name}\n请刷新页面确认。`);
        invalidateRoles();
        // 只做轻量刷新：listRoles(true) 会强制再读一遍几百 MB 的聊天数组，造成二次卡顿
        roleCache = await listRolesLight();
      } catch (e) { msg('恢复失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    // 冷存档列表：每一份都能单独恢复或删除，不再只能恢复最新一份
    $('rph-coldmgr').onclick = async () => {
      busy(true); msg('读取冷存档列表…');
      try {
        const dir = await getDirHandle();
        if (!dir) throw new Error('请先设置备份文件夹');
        const list = await listColdFiles(dir);
        const box = $('rph-archivelist');
        box.style.display = 'block';
        box.innerHTML = list.length ? list.map(f =>
          `<div><span>${f.name}<br>${(f.size / 1048576).toFixed(2)} MB</span><span>`
          + `<button class="go" data-restore="${f.name}">恢复</button>`
          + `<button class="danger" data-del="${f.name}">删除</button></span></div>`
        ).join('') : '<div>（没有冷存档）</div>';
        box.querySelectorAll('[data-restore]').forEach(b => {
          b.onclick = async () => {
            const n = b.getAttribute('data-restore');
            if (!confirm(`恢复冷存档「${n}」？\n会覆盖主库里同名角色的数据，建议先点一次“一键备份”。`)) return;
            busy(true); msg('正在恢复指定冷存档…');
            try {
              const f = list.find(x => x.name === n);
              const r = await restoreColdArchive({ handle: f.handle, name: n, onProgress: msg });
              msg(`恢复完成：${r.count} 项${r.failed ? `（失败 ${r.failed} 项）` : ''}，来自 ${r.name}\n请刷新页面确认。`);
              invalidateRoles();
              roleCache = await listRolesLight();
            } catch (e) { msg('恢复失败：' + e.message, true); }
            finally { busy(false); refreshStatus(); }
          };
        });
        box.querySelectorAll('[data-del]').forEach(b => {
          b.onclick = async () => {
            const n = b.getAttribute('data-del');
            if (!confirm(`删除冷存档「${n}」？\n此操作不可撤销，该角色之后将无法再恢复。`)) return;
            try { await deleteArchive(n); msg('已删除：' + n); b.closest('div').remove(); }
            catch (e) { msg('删除失败：' + e.message, true); }
            refreshStatus();
          };
        });
        msg(`共 ${list.length} 份冷存档。点“恢复”会覆盖同名角色数据。`);
      } catch (e) { msg('列出失败：' + e.message, true); }
      finally { busy(false); }
    };

    // 裁剪存档列表：按当前角色筛选，可整批合并导出或整批删除
    $('rph-trimmgr').onclick = async () => {
      const cur = await resolveCurrent();
      if (!cur) { msg('没有找到当前角色。请先在 RP-Hub 里打开一个角色对话。', true); return; }
      busy(true); msg('读取裁剪存档列表…');
      try {
        const dir = await getDirHandle();
        if (!dir) throw new Error('请先设置备份文件夹');
        const list = await listTrimFiles(dir, cur.uuid);
        const box = $('rph-archivelist');
        box.style.display = 'block';
        box.innerHTML = `<div style="border-bottom:1px solid #4a525a;padding-bottom:5px;margin-bottom:4px">`
          + `<button class="merge" data-cmd="mergeall">合并导出全部</button>`
          + `<button class="danger" data-cmd="delall">删除该角色全部</button></div>`
          + (list.length ? list.map(f =>
            `<div><span>${f.name}<br>${(f.size / 1048576).toFixed(2)} MB</span><span>`
            + `<button class="danger" data-del="${f.name}">删除</button></span></div>`
          ).join('') : '<div>（该角色暂无裁剪存档）</div>');
        box.querySelectorAll('[data-del]').forEach(b => {
          b.onclick = async () => {
            const n = b.getAttribute('data-del');
            if (!confirm(`删除裁剪存档「${n}」？\n这段旧对话会永久消失，此操作不可撤销。`)) return;
            try { await deleteArchive(n); msg('已删除：' + n); b.closest('div').remove(); }
            catch (e) { msg('删除失败：' + e.message, true); }
            refreshStatus();
          };
        });
        const batch = box.querySelector('[data-cmd="mergeall"]');
        batch.onclick = () => $('rph-merge').click();
        const delAll = box.querySelector('[data-cmd="delall"]');
        delAll.onclick = async () => {
          if (!list.length) { msg('没有可删除的裁剪存档'); return; }
          if (!confirm(`删除「${cur.name}」的全部 ${list.length} 份裁剪存档？\n这些旧对话将永久消失，此操作不可撤销。`)) return;
          busy(true); msg('正在删除…');
          try {
            const r = await deleteTrimsFor(cur.uuid);
            msg(`已删除 ${r.count} 份裁剪存档。`);
            $('rph-trimmgr').click();
          } catch (e) { msg('删除失败：' + e.message, true); }
          finally { busy(false); refreshStatus(); }
        };
        msg(`「${cur.name}」共 ${list.length} 份裁剪存档。合并导出不会写回主库。`);
      } catch (e) { msg('列出失败：' + e.message, true); }
      finally { busy(false); }
    };

    $('rph-merge').onclick = async () => {
      const cur = await resolveCurrent();
      if (!cur) { msg('没有找到当前角色。请先在 RP-Hub 里打开一个角色对话。', true); return; }
      busy(true); msg('正在检查裁剪存档…');
      try {
        const dir = await getDirHandle();
        if (!dir) throw new Error('请先设置备份文件夹');
        const trims = await listTrimFiles(dir, cur.uuid);
        if (!trims.length) { msg('该角色还没有裁剪存档，无需合并。', true); return; }
        if (!confirm(`把「${cur.name}」的 ${trims.length} 份裁剪存档 + 当前对话合并导出为文本？\n只导出不写回主库，可用于细细品味完整历史。`)) return;
        msg('正在合并导出…');
        const r = await mergeTrimHistory(cur.uuid, msg);
        msg(`完成：${r.written} 条消息${r.skipped ? `（去重跳过 ${r.skipped} 条）` : ''}\n文件：${r.name}`);
      } catch (e) { msg('合并失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-dl').onclick = async () => {
      busy(true); msg('正在导出…');
      try {
        const r = await backupToDownload();
        msg(`完成：${r.count} 条已下载到浏览器下载文件夹`);
      } catch (e) { msg('导出失败：' + e.message, true); }
      finally { busy(false); refreshStatus(); }
    };

    $('rph-auto').onclick = async () => {
      const cur = await new Promise((r) => chrome.storage.local.get(AUTO_KEY, (o) => r(!!o[AUTO_KEY])));
      await chrome.storage.local.set({ [AUTO_KEY]: !cur });
      msg(cur ? '自动备份已关闭' : '自动备份已开启（每 30 分钟，需文件夹权限）');
      refreshStatus();
    };

    refreshStatus();
    setInterval(() => { refreshStatus(); }, 60000);

    setInterval(async () => {
      try {
        const on = await new Promise((r) => chrome.storage.local.get(AUTO_KEY, (o) => r(!!o[AUTO_KEY])));
        if (!on) return;
        const dir = await getDirHandle();
        if (!dir) return;
        if (!(await ensurePermission(dir, 'readwrite', false))) return;
        const r = await backupToFolder({ silent: true });
        if (r.ok) console.log('[RP-Hub Vault] auto backup:', r.count, r.name, 'rotated:', r.removed.length);
      } catch (e) { console.warn('[RP-Hub Vault] auto backup skipped:', e.message); }
    }, AUTO_MS);
  }

  // ---------- messages from popup ----------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      try {
        switch (message && message.cmd) {
          case 'status': {
            const n = await countRecords().catch(() => -1);
            const dir = await getDirHandle().catch(() => null);
            const auto = await new Promise((r) => chrome.storage.local.get(AUTO_KEY, (o) => r(!!o[AUTO_KEY])));
            let backups = 0, cold = 0, trims = 0;
            if (dir) {
              const list = await listBackupFiles(dir).catch(() => []);
              backups = list.filter(f => BACKUP_RE.test(f.name)).length;
              cold = list.filter(f => COLD_RE.test(f.name)).length;
              trims = list.filter(f => TRIM_RE.test(f.name)).length;
            }
            sendResponse({ ok: true, count: n, folder: dir ? dir.name : null, auto, backups, cold, trims });
            break;
          }
          case 'rolesLight': {
            const roles = await listRolesLight();
            const cur = roles.find(r => r.active) || null;
            sendResponse({ ok: true, role: cur, roles });
            break;
          }
          case 'roles': {
            sendResponse({ ok: true, roles: await listRoles(true) });
            break;
          }
          case 'trim': {
            const r = await trimChat(message.uuid, message.keep);
            invalidateRoles();
            sendResponse({ ok: true, changes: r.changes, backup: r.pre.name });
            break;
          }
          case 'cold': {
            const r = await coldArchive(message.uuid);
            invalidateRoles();
            sendResponse({ ok: true, name: r.name, removed: r.removedKeys, replaced: r.replaced.length });
            break;
          }
          case 'coldRestore': {
            let handle = null, name = null;
            if (message.name) {
              const dir = await getDirHandle();
              if (!dir) throw new Error('请先设置备份文件夹');
              for await (const [n, h] of dir.entries()) {
                if (n === message.name) { handle = h; name = n; break; }
              }
              if (!handle) throw new Error('找不到冷存档：' + message.name);
            }
            const r = await restoreColdArchive({ handle, name });
            sendResponse({ ok: true, name: r.name, count: r.count, failed: r.failed });
            break;
          }
          case 'coldList': {
            const dir = await getDirHandle();
            if (!dir) throw new Error('请先设置备份文件夹');
            const list = await listColdFiles(dir);
            sendResponse({ ok: true, list: list.map(f => ({ name: f.name, size: f.size })) });
            break;
          }
          case 'trimList': {
            const dir = await getDirHandle();
            if (!dir) throw new Error('请先设置备份文件夹');
            const list = await listTrimFiles(dir, message.uuid);
            sendResponse({ ok: true, list: list.map(f => ({ name: f.name, size: f.size })) });
            break;
          }
          case 'archiveDelete': {
            const r = await deleteArchive(message.name);
            sendResponse(r);
            break;
          }
          case 'trimsDeleteAll': {
            const r = await deleteTrimsFor(message.uuid);
            sendResponse(r);
            break;
          }
          case 'mergeHistory': {
            const r = await mergeTrimHistory(message.uuid);
            sendResponse({ ok: true, ...r });
            break;
          }
          case 'backup': { sendResponse(await backupToFolder()); break; }
          case 'restore': { sendResponse(await restoreFromFolder()); break; }
          case 'setFolder': {
            const h = await window.showDirectoryPicker({ mode: 'readwrite' });
            await setDirHandle(h);
            sendResponse({ ok: true, folder: h.name });
            break;
          }
          case 'focus': {
            const el = document.getElementById(PANEL_ID);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            sendResponse({ ok: !!el });
            break;
          }
          default: sendResponse({ ok: false, msg: '未知命令' });
        }
      } catch (e) { sendResponse({ ok: false, msg: e.message }); }
    })();
    return true;
  });

  if (document.body) buildPanel();
  else document.addEventListener('DOMContentLoaded', buildPanel, { once: true });
})();
