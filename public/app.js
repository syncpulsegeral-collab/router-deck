const authScreen = document.getElementById('authScreen');
const authForm = document.getElementById('authForm');
const authPassword = document.getElementById('authPassword');
const authError = document.getElementById('authError');
const appShell = document.getElementById('appShell');
const btnLogout = document.getElementById('btnLogout');

const routerSelect = document.getElementById('routerSelect');
const btnConnect = document.getElementById('btnConnect');
const btnBack = document.getElementById('btnBack');
const btnReload = document.getElementById('btnReload');
const btnAutoLogin = document.getElementById('btnAutoLogin');
const btnManage = document.getElementById('btnManage');
const btnEmptyAdd = document.getElementById('btnEmptyAdd');

const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const emptyState = document.getElementById('emptyState');
const vncFrame = document.getElementById('vncFrame');

const manageModal = document.getElementById('manageModal');
const btnCloseModal = document.getElementById('btnCloseModal');
const btnNewRouter = document.getElementById('btnNewRouter');
const routerListEl = document.getElementById('routerList');
const routerForm = document.getElementById('routerForm');
const btnDeleteRouter = document.getElementById('btnDeleteRouter');

let routers = [];
let editingId = '';
let frameLoaded = false;

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  if (res.status === 401) {
    location.reload();
    throw new Error('Sessão expirada');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro no pedido');
  return data;
}

async function init() {
  const auth = await fetch('/api/auth/status').then(r => r.json());
  if (auth.authRequired && !auth.authenticated) {
    authScreen.classList.remove('hidden');
    return;
  }
  if (auth.authRequired) btnLogout.classList.remove('hidden');

  appShell.classList.remove('hidden');
  await refreshRouters();
  await refreshStatus();

  setInterval(refreshStatus, 4000);
  setInterval(() => {
    if (!document.hidden && frameLoaded) {
      fetch('/api/heartbeat', { method: 'POST' }).catch(() => {});
    }
  }, 45000);
}

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  authError.classList.add('hidden');
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: authPassword.value })
  });
  if (res.ok) {
    location.reload();
  } else {
    authError.textContent = 'Password incorreta';
    authError.classList.remove('hidden');
  }
});

btnLogout.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  location.reload();
});

async function refreshRouters() {
  routers = await api('/api/routers');
  const current = routerSelect.value;
  routerSelect.innerHTML = '<option value="">-- Selecionar Router --</option>';
  for (const r of routers) {
    const opt = document.createElement('option');
    opt.value = r.id;
    opt.textContent = `${r.name} (${r.url})`;
    routerSelect.appendChild(opt);
  }
  if (current && routers.some(r => r.id === current)) {
    routerSelect.value = current;
  } else if (routers.length > 0 && !routerSelect.value) {
    routerSelect.value = routers[0].id;
  }
  renderRouterList();
}

async function refreshStatus() {
  try {
    const st = await api('/api/status');
    statusDot.className = `dot ${st.status}`;
    statusText.textContent = st.message;
    if (st.activeRouterId && !routerSelect.value) {
      routerSelect.value = st.activeRouterId;
    }
    if (st.status === 'connected' || st.status === 'authenticating') {
      showVncFrame();
    }
  } catch {}
}

function showVncFrame() {
  emptyState.classList.add('hidden');
  vncFrame.classList.remove('hidden');
  if (!frameLoaded) {
    vncFrame.src = '/vnc-frame.html';
    frameLoaded = true;
  }
}

async function connectSelected() {
  const id = routerSelect.value;
  if (!id) return openManageModal();
  statusDot.className = 'dot starting';
  statusText.textContent = 'A iniciar ligação...';
  showVncFrame();
  try {
    const res = await api(`/api/connect/${id}`, { method: 'POST' });
    statusDot.className = `dot ${res.status}`;
    statusText.textContent = res.message;
  } catch (err) {
    statusDot.className = 'dot error';
    statusText.textContent = err.message;
  }
}

btnConnect.addEventListener('click', connectSelected);
routerSelect.addEventListener('change', () => {
  if (routerSelect.value) connectSelected();
});

btnBack.addEventListener('click', () => api('/api/back', { method: 'POST' }).catch(() => {}));
btnReload.addEventListener('click', () => api('/api/reload', { method: 'POST' }).catch(() => {}));
btnAutoLogin.addEventListener('click', () => api('/api/autologin', { method: 'POST' }).catch(() => {}));

// --- Modal de Gestão ---
function openManageModal() {
  manageModal.classList.remove('hidden');
  if (routers.length > 0 && !editingId) {
    loadIntoForm(routers[0]);
  } else if (routers.length === 0) {
    resetForm();
  }
}

function closeManageModal() {
  manageModal.classList.add('hidden');
}

function renderRouterList() {
  routerListEl.innerHTML = '';
  for (const r of routers) {
    const li = document.createElement('li');
    if (r.id === editingId) li.classList.add('active');
    li.innerHTML = `<div class="r-name"></div><div class="r-url"></div>`;
    li.querySelector('.r-name').textContent = r.name;
    li.querySelector('.r-url').textContent = r.url;
    li.addEventListener('click', () => loadIntoForm(r));
    routerListEl.appendChild(li);
  }
}

function resetForm() {
  editingId = '';
  document.getElementById('editId').value = '';
  document.getElementById('fieldName').value = '';
  document.getElementById('fieldUrl').value = 'http://192.168.1.';
  document.getElementById('fieldUser').value = '';
  document.getElementById('fieldPass').value = '';
  document.getElementById('fieldPass').placeholder = 'Password';
  document.getElementById('fieldAutoLogin').checked = true;
  document.getElementById('fieldIgnoreSsl').checked = true;
  document.getElementById('fieldSelUser').value = '';
  document.getElementById('fieldSelPass').value = '';
  document.getElementById('fieldSelSubmit').value = '';
  btnDeleteRouter.classList.add('hidden');
  renderRouterList();
}

function loadIntoForm(r) {
  editingId = r.id;
  document.getElementById('editId').value = r.id;
  document.getElementById('fieldName').value = r.name;
  document.getElementById('fieldUrl').value = r.url;
  document.getElementById('fieldUser').value = r.username || '';
  document.getElementById('fieldPass').value = '';
  document.getElementById('fieldPass').placeholder = r.hasPassword ? '•••••••• (deixar vazio para manter)' : 'Sem password';
  document.getElementById('fieldAutoLogin').checked = r.autoLogin;
  document.getElementById('fieldIgnoreSsl').checked = r.ignoreHttpsErrors;
  document.getElementById('fieldSelUser').value = r.customSelectors?.user || '';
  document.getElementById('fieldSelPass').value = r.customSelectors?.pass || '';
  document.getElementById('fieldSelSubmit').value = r.customSelectors?.submit || '';
  btnDeleteRouter.classList.remove('hidden');
  renderRouterList();
}

btnManage.addEventListener('click', openManageModal);
btnEmptyAdd.addEventListener('click', openManageModal);
btnCloseModal.addEventListener('click', closeManageModal);
btnNewRouter.addEventListener('click', resetForm);

routerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('editId').value;
  const payload = {
    name: document.getElementById('fieldName').value,
    url: document.getElementById('fieldUrl').value,
    username: document.getElementById('fieldUser').value,
    password: document.getElementById('fieldPass').value,
    autoLogin: document.getElementById('fieldAutoLogin').checked,
    ignoreHttpsErrors: document.getElementById('fieldIgnoreSsl').checked,
    customSelectors: {
      user: document.getElementById('fieldSelUser').value,
      pass: document.getElementById('fieldSelPass').value,
      submit: document.getElementById('fieldSelSubmit').value
    }
  };

  let saved;
  if (id) {
    saved = await api(`/api/routers/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
  } else {
    saved = await api('/api/routers', { method: 'POST', body: JSON.stringify(payload) });
  }

  await refreshRouters();
  routerSelect.value = saved.id;
  closeManageModal();
  connectSelected();
});

btnDeleteRouter.addEventListener('click', async () => {
  const id = document.getElementById('editId').value;
  if (!id || !confirm('Eliminar este router?')) return;
  await api(`/api/routers/${id}`, { method: 'DELETE' });
  resetForm();
  await refreshRouters();
});

init();