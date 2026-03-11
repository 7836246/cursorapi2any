/* ═══════════════════════════════════════════════
 *  API → Cursor 管理面板 JS
 * ═══════════════════════════════════════════════ */

const API = '';
let authKey = '';
let editingName = null;
let confirmCallback = null;

// ─── 工具函数 ─────────────────────────────────────

function $(id) { return document.getElementById(id); }

function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function togglePwd(id) {
  const el = $(id);
  el.type = el.type === 'password' ? 'text' : 'password';
}

function toast(msg, ok = true) {
  const area = $('toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + (ok ? 'toast-ok' : 'toast-err');
  el.innerHTML = (ok
    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>'
    : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>'
  ) + '<span>' + esc(msg) + '</span>';
  area.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateX(40px)';
    el.style.transition = 'all .3s ease';
    setTimeout(() => el.remove(), 300);
  }, 3000);
}

function setBtnLoading(btnId, loading) {
  const btn = $(btnId);
  if (!btn) return;
  if (loading) {
    btn.disabled = true;
    btn._origHTML = btn.innerHTML;
    btn.innerHTML = '<span class="spinner"></span> 处理中...';
  } else {
    btn.disabled = false;
    if (btn._origHTML) btn.innerHTML = btn._origHTML;
  }
}

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (authKey) headers['Authorization'] = 'Bearer ' + authKey;
  const res = await fetch(API + path, { ...opts, headers });
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    const text = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + text.substring(0, 200));
    throw new Error('服务器返回了非 JSON 响应');
  }
  const data = await res.json();
  if (!res.ok) {
    const e = data.error;
    const msg = (typeof e === 'object' && e !== null)
      ? (e.message || JSON.stringify(e))
      : (e || data.message || 'HTTP ' + res.status);
    throw new Error(msg);
  }
  return data;
}

// ─── 确认弹窗 ─────────────────────────────────────

function showConfirm(title, message, btnText, callback) {
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  $('confirmBtn').textContent = btnText;
  confirmCallback = callback;
  $('confirmModal').classList.add('active');
}

function closeConfirm() {
  $('confirmModal').classList.remove('active');
  confirmCallback = null;
}

function doConfirm() {
  if (confirmCallback) confirmCallback();
  closeConfirm();
}

// ─── 登录 ─────────────────────────────────────────

async function doLogin() {
  const key = $('loginKey').value.trim();
  if (!key) { toast('请输入密钥', false); return; }
  setBtnLoading('loginBtn', true);
  try {
    await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ key }),
    });
    authKey = key;
    sessionStorage.setItem('_ak', key);
    $('login').style.display = 'none';
    $('dashboard').style.display = 'block';
    loadDashboard();
  } catch (e) {
    toast('密钥无效: ' + e.message, false);
  } finally {
    setBtnLoading('loginBtn', false);
  }
}

function doLogout() {
  authKey = '';
  sessionStorage.removeItem('_ak');
  $('dashboard').style.display = 'none';
  $('login').style.display = 'flex';
}

// ─── 仪表盘 ───────────────────────────────────────

async function loadDashboard() {
  // 显示服务地址
  $('serviceUrl').textContent = location.origin;

  try {
    const s = await api('/api/admin/settings');
    $('targetUrl').value = s.proxy_target_url || '';
    $('proxyKey').value = s.proxy_api_key || '';
    $('envUrl').textContent = s.env_target_url
      ? '环境变量: ' + s.env_target_url : '';
    $('envKey').textContent = s.env_api_key
      ? '环境变量: (已配置)' : '环境变量: (未设置)';
    await loadMappings();
    checkHealth();
  } catch (e) {
    toast('加载设置失败: ' + e.message, false);
  }
}

async function checkHealth() {
  const badge = $('statusBadge');
  const text = $('statusText');
  try {
    const r = await fetch(API + '/health');
    const d = await r.json();
    if (d.status === 'ok') {
      badge.className = 'status online';
      text.textContent = '运行中';
    } else {
      badge.className = 'status offline';
      text.textContent = '异常';
    }
  } catch {
    badge.className = 'status offline';
    text.textContent = '离线';
  }
}

function copyServiceUrl() {
  const url = location.origin;
  navigator.clipboard.writeText(url).then(() => {
    toast('已复制: ' + url);
  }).catch(() => {
    toast('复制失败', false);
  });
}

// ─── 全局设置 ─────────────────────────────────────

async function saveSettings() {
  setBtnLoading('saveSettingsBtn', true);
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        proxy_target_url: $('targetUrl').value.trim(),
        proxy_api_key: $('proxyKey').value.trim(),
      }),
    });
    toast('设置已保存');
  } catch (e) {
    toast('保存失败: ' + e.message, false);
  } finally {
    setBtnLoading('saveSettingsBtn', false);
  }
}

async function testConnection() {
  const result = $('testResult');
  setBtnLoading('testBtn', true);
  result.textContent = '';
  result.className = 'test-result';

  try {
    const data = await api('/api/admin/test', {
      method: 'POST',
      body: JSON.stringify({
        url: $('targetUrl').value.trim(),
        api_key: $('proxyKey').value.trim(),
      }),
    });
    if (data.ok) {
      result.textContent = '✓ ' + data.message;
      result.className = 'test-result ok';
    } else {
      result.textContent = '✗ ' + data.message;
      result.className = 'test-result err';
    }
  } catch (e) {
    result.textContent = '✗ ' + e.message;
    result.className = 'test-result err';
  } finally {
    setBtnLoading('testBtn', false);
  }
}

// ─── 模型映射 ─────────────────────────────────────

async function loadMappings() {
  const el = $('mappingList');
  try {
    const mappings = await api('/api/admin/mappings');
    const keys = Object.keys(mappings);
    $('modelCount').textContent = keys.length;

    if (!keys.length) {
      el.innerHTML = '<div class="empty">'
        + '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>'
        + '<br>暂无模型映射<br><span style="font-size:13px">点击「添加映射」开始配置</span></div>';
      return;
    }

    el.innerHTML = '<div class="mapping-list">' + keys.map(name => {
      const m = mappings[name];
      const backend = m.backend || 'auto';
      const tagClass = {
        anthropic: 'tag-anthropic',
        openai: 'tag-openai',
        responses: 'tag-responses',
      }[backend] || 'tag-auto';
      const tagLabel = {
        anthropic: 'anthropic',
        openai: 'openai',
        responses: 'responses',
        auto: '自动',
      }[backend] || backend;
      const hasOverride = m.target_url || m.api_key;

      return '<div class="mapping-item">'
        + '<div class="mapping-top">'
        + '<span class="mapping-name">' + esc(name) + '</span>'
        + '<span class="mapping-arrow">→</span>'
        + '<span class="mapping-upstream">' + esc(m.upstream_model || name) + '</span>'
        + '<div class="mapping-meta">'
        + '<span class="tag ' + tagClass + '">' + tagLabel + '</span>'
        + (hasOverride ? '<span class="tag tag-override">自定义</span>' : '')
        + '</div>'
        + '<div class="mapping-actions">'
        + '<button class="btn btn-ghost btn-sm" onclick="openEditModal(\'' + esc(name) + '\')">编辑</button>'
        + '<button class="btn btn-ghost btn-sm" style="color:var(--red)" onclick="deleteMapping(\'' + esc(name) + '\')">删除</button>'
        + '</div>'
        + '</div>'
        + '</div>';
    }).join('') + '</div>';
  } catch (e) {
    el.innerHTML = '<div class="empty" style="color:var(--red)">加载失败: ' + esc(e.message) + '</div>';
  }
}

// ─── 弹窗 ─────────────────────────────────────────

function openAddModal() {
  editingName = null;
  $('modalTitle').textContent = '添加模型映射';
  $('mName').value = '';
  $('mName').disabled = false;
  $('mUpstream').value = '';
  $('mBackend').value = 'auto';
  $('mUrl').value = '';
  $('mKey').value = '';
  $('modal').classList.add('active');
  setTimeout(() => $('mName').focus(), 100);
}

async function openEditModal(name) {
  editingName = name;
  $('modalTitle').textContent = '编辑模型映射';
  try {
    const mappings = await api('/api/admin/mappings');
    const m = mappings[name];
    if (!m) { toast('映射未找到', false); return; }
    $('mName').value = name;
    $('mName').disabled = false;
    $('mUpstream').value = m.upstream_model || '';
    $('mBackend').value = m.backend || 'auto';
    $('mUrl').value = m.target_url || '';
    $('mKey').value = m.api_key || '';
    $('modal').classList.add('active');
  } catch (e) {
    toast('加载映射失败: ' + e.message, false);
  }
}

function closeModal() {
  $('modal').classList.remove('active');
  editingName = null;
}

async function saveMapping() {
  const name = $('mName').value.trim();
  const upstream = $('mUpstream').value.trim();
  if (!name) { toast('请填写 Cursor 模型名', false); $('mName').focus(); return; }
  if (!upstream) { toast('请填写上游模型名', false); $('mUpstream').focus(); return; }

  const payload = {
    name,
    upstream_model: upstream,
    backend: $('mBackend').value,
    target_url: $('mUrl').value.trim(),
    api_key: $('mKey').value.trim(),
  };

  setBtnLoading('modalSaveBtn', true);
  try {
    if (editingName) {
      await api('/api/admin/mappings/' + encodeURIComponent(editingName), {
        method: 'PUT', body: JSON.stringify(payload),
      });
      toast('映射已更新');
    } else {
      await api('/api/admin/mappings', {
        method: 'POST', body: JSON.stringify(payload),
      });
      toast('映射已添加');
    }
    closeModal();
    await loadMappings();
  } catch (e) {
    toast('操作失败: ' + e.message, false);
  } finally {
    setBtnLoading('modalSaveBtn', false);
  }
}

async function deleteMapping(name) {
  showConfirm(
    '删除映射',
    '确定要删除模型映射「' + name + '」吗？此操作不可撤销。',
    '确认删除',
    async () => {
      try {
        await api('/api/admin/mappings/' + encodeURIComponent(name), { method: 'DELETE' });
        toast('映射已删除');
        await loadMappings();
      } catch (e) {
        toast('删除失败: ' + e.message, false);
      }
    }
  );
}

// ─── 初始化 ───────────────────────────────────────

(function init() {
  const saved = sessionStorage.getItem('_ak');
  if (saved) {
    authKey = saved;
    $('login').style.display = 'none';
    $('dashboard').style.display = 'block';
    loadDashboard();
  }
})();

$('modal').addEventListener('click', function(e) {
  if (e.target === this) closeModal();
});
$('confirmModal').addEventListener('click', function(e) {
  if (e.target === this) closeConfirm();
});
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    closeModal();
    closeConfirm();
  }
});
