try {
  sessionStorage.removeItem('sp_admin_jwt');
} catch { /* ignore storage errors */ }

const state = {
  csrfToken: '',
  user: null,
  activePage: document.body.dataset.page || 'overview',
  ordersPage: 1,
  ordersTotalPages: 1,
  reportType: 'summary',
  reportData: null,
  detailsPage: 1,
  auditType: new URLSearchParams(window.location.search).get('type') || 'admin',
  charts: { revenue: null, mode: null },
  printersById: new Map(),
  barcodesById: new Map(),
  barcodesList: [],
  staffList: [],
  auditLogsList: [],
  usersById: new Map(),
  paymentsById: new Map(),
  paymentsList: [],
  payChip: 'all',
  discoveredByKey: new Map(),
  pricingRules: [],
  shopName: 'RMSoftSpeed',
  currentStickerScanUrl: '',
  currentSpoolerPrinterId: null,
  autoRefreshTimer: null,
  modalOpenCount: 0,
  handledQueryScan: false,
};

function getCookie(name) {
  const prefix = `${name}=`;
  const parts = String(document.cookie || '').split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return trimmed.slice(prefix.length);
      }
    }
  }
  return '';
}

function getCsrfToken() {
  return getCookie('sp_csrf') || state.csrfToken || '';
}

const modalCache = new Map();
function getModal(id) {
  if (modalCache.has(id)) return modalCache.get(id);
  const el = document.getElementById(id);
  if (!el || !window.bootstrap) return null;
  const inst = new window.bootstrap.Modal(el);
  modalCache.set(id, inst);
  return inst;
}

function onEl(id, event, handler) {
  if (typeof event !== 'string' || typeof handler !== 'function') {
    console.error('[admin] Invalid onEl registration:', { id, event });
    return;
  }
  const el = document.getElementById(id);
  if (el) el.addEventListener(event, handler);
}

function debounce(fn, delay = 300) {
  let timer;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), delay);
  };
}

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatLocalYmd(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtDateOnly(val) {
  if (!val) return '-';
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) {
    const [y, m, d] = val.trim().slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
  }
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function fmtMonthOnly(val) {
  if (!val) return '-';
  const s = String(val).trim();
  if (/^\d{4}-\d{2}/.test(s)) {
    const [y, m] = s.slice(0, 7).split('-');
    return `${m}/${y}`;
  }
  return s;
}

function fmtDate(val, includeTime = true) {
  if (!val) return '-';
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const pad = (n) => String(n).padStart(2, '0');
  const day = pad(d.getDate());
  const month = pad(d.getMonth() + 1);
  const year = d.getFullYear();
  const dateStr = `${day}/${month}/${year}`;
  if (!includeTime) return dateStr;
  let hours = d.getHours();
  const minutes = pad(d.getMinutes());
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  const hoursStr = pad(hours ? hours : 12);
  return `${dateStr}, ${hoursStr}:${minutes} ${ampm}`;
}

function fmtTimeAgo(val) {
  if (!val) return '';
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return fmtDateOnly(val);
}

function fmtPaymentBadge(status) {
  const map = {
    paid: ['Paid', 'success'],
    captured: ['Paid / Captured', 'success'],
    authorized: ['Authorized', 'info text-dark'],
    pending: ['Pending', 'warning text-dark'],
    created: ['Waiting Approval', 'warning text-dark'],
    failed: ['Failed', 'danger'],
    refunded: ['Refunded', 'secondary'],
  };
  const [label, cls] = map[status] || [status || '-', 'secondary'];
  return `<span class="badge bg-${cls}">${esc(label)}</span>`;
}

function fmtOrderBadge(status) {
  const map = {
    completed: ['Completed', 'success'],
    printing: ['Printing', 'primary'],
    spooling: ['Sending to Printer', 'primary'],
    queued: ['Queued', 'info text-dark'],
    awaiting_payment: ['Awaiting Payment', 'warning text-dark'],
    failed: ['Failed', 'danger'],
    uncertain: ['Needs Check', 'danger'],
  };
  const [label, cls] = map[status] || [status || '-', 'secondary'];
  return `<span class="badge bg-${cls}">${esc(label)}</span>`;
}

function fmtRoleBadge(role) {
  const map = {
    super_admin: ['Super Admin', 'dark'],
    admin: ['Admin', 'primary'],
    operator: ['Operator', 'success'],
    auditor: ['Auditor', 'secondary'],
  };
  const [label, cls] = map[role] || [role || '-', 'dark'];
  return `<span class="badge bg-${cls}">${esc(label)}</span>`;
}

function can(perm) {
  if (!state.user) return false;
  if (state.user.role === 'super_admin') return true;
  return Array.isArray(state.user.permissions) && state.user.permissions.includes(perm);
}

function notifyToast(msg, type = 'success') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const bg =
    type === 'success'
      ? 'text-bg-success'
      : type === 'warning'
        ? 'text-bg-warning'
        : type === 'info'
          ? 'text-bg-primary'
          : 'text-bg-danger';
  const icon =
    type === 'success'
      ? '✓'
      : type === 'warning'
        ? '⚠'
        : type === 'info'
          ? 'ℹ'
          : '✕';
  const closeCls = type === 'warning' ? 'btn-close' : 'btn-close btn-close-white';
  const toastEl = document.createElement('div');
  toastEl.className = `toast align-items-center ${bg} border-0 mb-2`;
  toastEl.setAttribute('role', 'alert');
  toastEl.innerHTML = `
    <div class="d-flex align-items-center">
      <div class="toast-body fw-semibold d-flex align-items-center gap-2">
        <span aria-hidden="true">${icon}</span>
        <span>${esc(msg)}</span>
      </div>
      <button type="button" class="${closeCls} me-2 m-auto" data-bs-dismiss="toast" aria-label="Close"></button>
    </div>
  `;
  container.appendChild(toastEl);
  if (window.bootstrap?.Toast) {
    const inst = new window.bootstrap.Toast(toastEl, { delay: 4200 });
    toastEl.addEventListener('hidden.bs.toast', () => toastEl.remove());
    inst.show();
  } else {
    toastEl.classList.add('show');
    setTimeout(() => toastEl.remove(), 4200);
  }
}

let topLoadingDepth = 0;
function setTopLoading(active) {
  const bar = document.getElementById('adTopProgressBar');
  if (!bar) return;
  if (active) {
    topLoadingDepth += 1;
    bar.classList.add('active');
  } else {
    topLoadingDepth = Math.max(0, topLoadingDepth - 1);
    if (topLoadingDepth === 0) bar.classList.remove('active');
  }
}

function setButtonLoading(btn, isLoading, loadingText = 'Processing...') {
  if (!btn) return;
  if (isLoading) {
    if (btn.dataset.loading === '1') return;
    if (btn._flashTimer) {
      clearTimeout(btn._flashTimer);
      btn._flashTimer = null;
    }
    btn.dataset.origHtml = btn.innerHTML;
    btn.dataset.loading = '1';
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>${esc(loadingText)}`;
  } else {
    if (btn.dataset.origHtml !== undefined) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
    delete btn.dataset.loading;
    btn.disabled = false;
  }
}

async function withButtonLoading(btn, loadingText, fn) {
  if (btn && btn.dataset.loading === '1') return;
  setButtonLoading(btn, true, loadingText);
  setTopLoading(true);
  try {
    return await fn();
  } finally {
    setTopLoading(false);
    setButtonLoading(btn, false);
  }
}

function flashButtonSuccess(btn, doneText = 'Saved ✓', durationMs = 1800) {
  if (!btn || !btn.isConnected) return;
  if (btn._flashTimer) clearTimeout(btn._flashTimer);
  const origHtml = btn.dataset.flashOrigHtml || btn.innerHTML;
  btn.dataset.flashOrigHtml = origHtml;
  btn.innerHTML = esc(doneText);
  btn._flashTimer = setTimeout(() => {
    if (btn.isConnected && btn.dataset.loading !== '1') {
      btn.innerHTML = btn.dataset.flashOrigHtml || origHtml;
    }
    delete btn.dataset.flashOrigHtml;
    btn._flashTimer = null;
  }, durationMs);
}

function getSubmitBtn(form) {
  return form?.querySelector('button[type="submit"], input[type="submit"]') || null;
}

function loadingBlockHtml(text = 'Loading...') {
  return `<div class="ad-inline-loading py-3 justify-content-center w-100"><span class="spinner-border spinner-border-sm text-primary" role="status" aria-hidden="true"></span><span>${esc(text)}</span></div>`;
}

function askConfirm({ title = 'Confirm Action', message, confirmLabel = 'Confirm', confirmClass = 'btn-danger' }) {
  return new Promise((resolve) => {
    const cm = getModal('confirmModal');
    if (!cm) return resolve(false);

    document.getElementById('confirmModalTitle').textContent = title;
    document.getElementById('confirmModalBody').textContent = message;
    const okBtn = document.getElementById('confirmModalOk');
    okBtn.textContent = confirmLabel;
    okBtn.className = `btn fw-bold ${confirmClass}`;

    let resolved = false;
    const modalEl = document.getElementById('confirmModal');

    function cleanup() {
      okBtn.removeEventListener('click', onOk);
      modalEl.removeEventListener('hidden.bs.modal', onHide);
    }
    function onOk() {
      resolved = true;
      cleanup();
      cm.hide();
      resolve(true);
    }
    function onHide() {
      if (!resolved) {
        cleanup();
        resolve(false);
      }
    }

    okBtn.addEventListener('click', onOk);
    modalEl.addEventListener('hidden.bs.modal', onHide);
    cm.show();
  });
}

async function api(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = new Headers(opts.headers || {});
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const csrf = getCsrfToken();
    if (csrf) {
      headers.set('X-CSRF-Token', csrf);
    }
  }
  const resp = await fetch(url, { ...opts, method, headers, credentials: 'same-origin' });
  if (resp.status === 401 && url !== '/api/auth/login') {
    const err = new Error('Session expired. Please sign in again.');
    err.status = 401;
    logout({ skipRemote: true });
    throw err;
  }
  const ct = resp.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const data = await resp.json();
    if (!resp.ok) {
      const err = new Error(data.message || `Error ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    return data;
  }
  if (!resp.ok) {
    const err = new Error(`Request failed (${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return resp;
}

function applyRbacVisibility() {
  document.querySelectorAll('.ad-nav-btn[data-perm]').forEach((btn) => {
    btn.classList.toggle('d-none', !can(btn.dataset.perm));
  });
  document.querySelectorAll('.perm-write[data-req-perm], .perm-section[data-req-perm]').forEach((el) => {
    const ok = can(el.dataset.reqPerm);
    el.classList.toggle('d-none', !ok);
  });
  const agentsWrap = document.getElementById('agentsPanelWrap');
  if (agentsWrap) agentsWrap.classList.toggle('d-none', !can('agents:read'));
  const staffWrap = document.getElementById('staffUsersPanelWrap');
  if (staffWrap) staffWrap.classList.toggle('d-none', !can('users:read'));
  const auditPanel = document.getElementById('auditLogsPanel');
  if (auditPanel) auditPanel.classList.toggle('d-none', !can('audit:read'));
}

function initPageQueryFilters() {
  const qp = new URLSearchParams(window.location.search);
  if (state.activePage === 'orders') {
    const map = [
      ['search', 'filterSearch'],
      ['paymentStatus', 'filterPaymentStatus'],
      ['orderStatus', 'filterOrderStatus'],
      ['colorMode', 'filterColorMode'],
      ['fromDate', 'filterFromDate'],
      ['toDate', 'filterToDate'],
    ];
    for (const [param, id] of map) {
      const val = qp.get(param);
      const el = document.getElementById(id);
      if (val && el) el.value = val;
    }
    syncOrderQuickChips();
  }
}

function syncOrderQuickChips() {
  const ps = document.getElementById('filterPaymentStatus')?.value || '';
  const os = document.getElementById('filterOrderStatus')?.value || '';
  const cm = document.getElementById('filterColorMode')?.value || '';
  const s = document.getElementById('filterSearch')?.value.trim() || '';
  const fd = document.getElementById('filterFromDate')?.value || '';
  const td = document.getElementById('filterToDate')?.value || '';

  let activeChip = '';
  if (!ps && !os && !cm && !s && !fd && !td) activeChip = 'all';
  else if (ps === 'pending' && !os) activeChip = 'pending_pay';
  else if (os === 'queued' && !ps) activeChip = 'queued';
  else if (os === 'completed' && !ps) activeChip = 'completed';
  else if (os === 'uncertain' && !ps) activeChip = 'uncertain';

  document.querySelectorAll('.order-quick-chip').forEach((btn) => {
    const match = btn.dataset.chip === activeChip;
    const isDanger = btn.dataset.chip === 'uncertain';
    btn.className = `btn btn-sm ad-filter-chip order-quick-chip ${match
      ? isDanger
        ? 'btn-danger'
        : 'btn-primary'
      : isDanger
        ? 'btn-outline-danger'
        : 'btn-outline-secondary'
      }`;
  });
}

function showBootErrorBanner(message) {
  const loader = document.getElementById('adminBootLoader');
  if (!loader) return;
  loader.classList.remove('d-none');
  loader.innerHTML = `
    <div class="alert alert-danger shadow-sm text-center" style="max-width: 440px;">
      <div class="fw-bold mb-1">Unable to connect to Admin Server</div>
      <div class="small mb-3">${esc(message || 'Network or server error occurred.')}</div>
      <div class="d-flex justify-content-center gap-2">
        <button id="btnRetryBoot" type="button" class="btn btn-sm btn-primary fw-semibold">Retry</button>
        <a href="/admin/login.html" class="btn btn-sm btn-outline-secondary">Sign In Page</a>
      </div>
    </div>
  `;
  const retryBtn = document.getElementById('btnRetryBoot');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      loader.innerHTML = '<div class="spinner-border text-primary" role="status" aria-hidden="true"></div><div>Loading RMSoftSpeed Admin...</div>';
      checkAuthAndBoot();
    });
  }
}

async function checkAuthAndBoot() {
  try {
    const me = await api('/api/auth/me');
    state.user = me.user;
    if (me.csrfToken) state.csrfToken = me.csrfToken;
    document.getElementById('sidebarUserName').textContent = state.user.fullName;
    document.getElementById('sidebarUserRole').textContent = state.user.role.replace('_', ' ');
    document.getElementById('adminBootLoader')?.classList.add('d-none');
    document.getElementById('dashboardView').classList.remove('d-none');
    applyRbacVisibility();
    initPageQueryFilters();
    await loadActivePage();
    startAutoRefresh();

    const qp = new URLSearchParams(window.location.search);
    const autoScanRef = qp.get('barcode') || qp.get('scan') || qp.get('order');
    if (autoScanRef && !state.handledQueryScan) {
      state.handledQueryScan = true;
      await openOrderInspector(autoScanRef, !qp.get('order'));
    }
  } catch (err) {
    if (err && (err.status === 401 || err.status === 403)) {
      logout({ skipRemote: true });
      return;
    }
    showBootErrorBanner(err?.message || 'Temporary server or network error. Please retry.');
  }
}

async function logout({ skipRemote = false } = {}) {
  stopAutoRefresh();
  const csrf = getCsrfToken();
  state.user = null;
  state.csrfToken = '';
  try {
    sessionStorage.removeItem('sp_admin_jwt');
  } catch { /* ignore */ }
  if (!skipRemote) {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: csrf ? { 'X-CSRF-Token': csrf } : {},
    }).catch(() => {});
  }
  _redirectToLogin();
}

function _redirectToLogin() {
  const next = encodeURIComponent(window.location.pathname + window.location.search);
  window.location.replace('/admin/login.html?next=' + next);
}

function startAutoRefresh() {
  stopAutoRefresh();
  state.autoRefreshTimer = setInterval(() => {
    const enabled = document.getElementById('toggleAutoRefresh')?.checked;
    if (!enabled || state.modalOpenCount > 0 || !state.user) return;
    if (['overview', 'orders', 'payments'].includes(state.activePage)) {
      loadActivePage({ silent: true }).catch(() => { });
    } else {
      refreshShellAlerts().catch(() => { });
    }
  }, 15000);
}

function stopAutoRefresh() {
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
}

async function refreshShellAlerts() {
  if (!can('dashboard:read')) return;
  try {
    const data = await api('/api/admin/dashboard');
    renderAttentionBanners(data.alerts || {});
  } catch {
    // Ignore transient shell status poll failures
  }
}

async function loadActivePage({ silent = false } = {}) {
  const reqPerm = document.body.dataset.pagePerm;
  const guardEl = document.getElementById('pagePermissionGuard');
  const pageEl = document.getElementById('pageContent');
  if (reqPerm && !can(reqPerm)) {
    if (pageEl) pageEl.classList.add('d-none');
    if (guardEl) {
      guardEl.textContent = `Access denied: your role "${state.user?.role || '-'}" does not include permission "${reqPerm}".`;
      guardEl.classList.remove('d-none');
    }
    await refreshShellAlerts();
    return;
  }
  if (guardEl) guardEl.classList.add('d-none');

  const refreshBtn = document.getElementById('btnRefreshTab');
  if (refreshBtn && !silent) {
    setButtonLoading(refreshBtn, true, 'Refreshing...');
    setTopLoading(true);
  }

  try {
    if (state.activePage === 'overview') {
      await loadOverview({ silent });
    } else {
      if (!silent) refreshShellAlerts();
      if (state.activePage === 'orders') await loadOrders({ silent });
      else if (state.activePage === 'printers') await loadPrintersAndAgents();
      else if (state.activePage === 'print-setup') await loadPrintDiagnostics({ silent });
      else if (state.activePage === 'barcodes') await loadBarcodesPage();
      else if (state.activePage === 'pricing') await loadPricingPage();
      else if (state.activePage === 'gateway') await loadGatewayPage();
      else if (state.activePage === 'payments') await loadPayments({ silent });
      else if (state.activePage === 'reports') await loadReports();
      else if (state.activePage === 'settings') await loadSettingsPage();
      else if (state.activePage === 'staff') await loadStaffPage();
      else if (state.activePage === 'audit') await loadAuditPage();
    }
    const syncEl = document.getElementById('lastSyncText');
    if (syncEl) syncEl.textContent = `Synced ${fmtDate(new Date())}`;
  } catch (err) {
    if (!silent) notifyToast(err.message, 'danger');
  } finally {
    if (refreshBtn && !silent) {
      setTopLoading(false);
      setButtonLoading(refreshBtn, false);
    }
  }
}

function renderAttentionBanners(alerts = {}) {
  const pill = document.getElementById('sidebarGatewayPill');
  if (pill) {
    if (alerts.razorpayConfigured) {
      pill.textContent = `RZP ${String(alerts.razorpayMode || 'test').toUpperCase()}`;
      pill.className = `badge ${alerts.razorpayMode === 'live' ? 'bg-success' : 'bg-info text-dark'}`;
    } else {
      pill.textContent = 'CASH / SETUP';
      pill.className = 'badge bg-warning text-dark';
    }
  }

  const ordBadge = document.getElementById('navBadgeOrders');
  const issueCount = Number(alerts.uncertainJobs || 0) + Number(alerts.failedJobs || 0);
  if (ordBadge) {
    ordBadge.textContent = String(issueCount);
    ordBadge.classList.toggle('d-none', issueCount === 0);
  }

  const cntBadge = document.getElementById('navBadgeCounter');
  const pendingUpi = Number(alerts.pendingCounterApprovals || 0);
  if (cntBadge) {
    cntBadge.textContent = String(pendingUpi);
    cntBadge.classList.toggle('d-none', pendingUpi === 0);
  }

  // Keep all admin pages clean without raw stacked line-item alert stripes;
  // live badges in the sidebar & KPI cards already highlight pending actions cleanly.
  const bannersEl = document.getElementById('attentionBanners');
  if (bannersEl) {
    bannersEl.innerHTML = '';
    bannersEl.classList.add('d-none');
  }
}

// ============================================================================
// PAGE: OVERVIEW
// ============================================================================

async function loadOverview({ silent = false } = {}) {
  const kpiEl = document.getElementById('kpiGrid');
  if (!silent && kpiEl && !kpiEl.children.length) {
    kpiEl.innerHTML = `<div class="col-12">${loadingBlockHtml('Loading dashboard overview...')}</div>`;
  }
  const data = await api('/api/admin/dashboard');
  const s = data.stats || {};
  renderAttentionBanners(data.alerts || {});

  // Live real-time clock ticker
  if (!state.heroClockInterval) {
    const updateClock = () => {
      const el = document.getElementById('heroLiveClock');
      if (el) {
        const now = new Date();
        const dateStr = now.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' });
        const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
        el.textContent = `${dateStr} • ${timeStr}`;
      }
    };
    updateClock();
    state.heroClockInterval = setInterval(updateClock, 1000);
  }

  // Greeting
  const greetingEl = document.getElementById('heroGreeting');
  if (greetingEl) {
    const staffName = state.user?.fullName ? state.user.fullName.split(' ')[0] : 'Operator';
    greetingEl.textContent = `Kiosk Workstation — Hello, ${staffName}!`;
  }

  const onlinePrinters = (data.printers || []).filter((p) => p.status === 'online').length;
  const totalPrinters = (data.printers || []).length;
  const counterPending = Number(s.pendingCounterApprovals || 0);

  // Hero status badge & summary
  const heroSummaryPill = document.getElementById('heroSummaryPill');
  if (heroSummaryPill) {
    heroSummaryPill.innerHTML = `Fleet: <strong class="text-white">${onlinePrinters}/${totalPrinters} Online</strong> &bull; Queue: <strong class="text-white">${s.pendingJobs || 0}</strong>`;
  }

  const heroSystemStatus = document.getElementById('heroSystemStatus');
  if (heroSystemStatus) {
    if (onlinePrinters === 0 && totalPrinters > 0) {
      heroSystemStatus.className = 'badge bg-danger text-white border border-danger d-inline-flex align-items-center gap-1 px-2 py-1 shadow-sm';
      heroSystemStatus.innerHTML = '<span class="pulse-indicator pulse-white"></span><span id="heroStatusLabel">PRINTERS OFFLINE</span>';
    } else if (counterPending > 0) {
      heroSystemStatus.className = 'badge bg-warning text-dark border border-warning d-inline-flex align-items-center gap-1 px-2 py-1 shadow-sm';
      heroSystemStatus.innerHTML = `<span class="pulse-indicator pulse-amber"></span><span id="heroStatusLabel">${counterPending} CASH PENDING</span>`;
    } else {
      heroSystemStatus.className = 'badge bg-success text-white border border-success d-inline-flex align-items-center gap-1 px-2 py-1 shadow-sm';
      heroSystemStatus.innerHTML = '<span class="pulse-indicator pulse-white"></span><span id="heroStatusLabel">SYSTEM ONLINE</span>';
    }
  }

  // Clear overview attention wrap if present
  const attentionWrap = document.getElementById('overviewAttentionWrap');
  if (attentionWrap) {
    attentionWrap.innerHTML = '';
    attentionWrap.classList.add('d-none');
  }

  // Quick Counter Badge on Workstation Bar
  const quickCounterBadge = document.getElementById('quickBadgeCounter');
  if (quickCounterBadge) {
    quickCounterBadge.textContent = String(counterPending);
    quickCounterBadge.className = 'badge bg-danger text-white ms-1';
    quickCounterBadge.classList.toggle('d-none', counterPending === 0);
  }

  // Enhanced KPI Cards
  const cards = [
    {
      label: "Today's Revenue",
      val: `₹${s.todayRevenue}`,
      hint: `${s.todayOrders} paid today &bull; View ledger &rarr;`,
      href: '/admin/reports.html',
      accent: 'accent-emerald',
      iconClass: 'emerald',
      iconSvg: '<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    },
    {
      label: "Today's Orders",
      val: s.todayOrders,
      hint: 'Customer print jobs today',
      href: '/admin/orders.html',
      accent: 'accent-blue',
      iconClass: 'blue',
      iconSvg: '<path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/>',
    },
    {
      label: 'Active Print Queue',
      val: s.pendingJobs,
      hint: s.pendingJobs > 0 ? 'Spooling / printing now' : 'Queue idle & ready',
      href: '/admin/orders.html?orderStatus=queued',
      accent: s.pendingJobs > 0 ? 'accent-amber' : 'accent-slate',
      iconClass: s.pendingJobs > 0 ? 'amber' : 'slate',
      iconSvg: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
    },
    {
      label: 'Pending Cash / UPI',
      val: counterPending,
      hint: counterPending > 0 ? 'Needs counter approval &rarr;' : 'No pending approvals',
      href: '/admin/payments.html',
      accent: counterPending > 0 ? 'accent-amber' : 'accent-slate',
      iconClass: counterPending > 0 ? 'amber' : 'slate',
      iconSvg: '<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>',
    },
    {
      label: 'Total Revenue',
      val: `₹${s.totalRevenue}`,
      hint: 'All-time shop sales &rarr;',
      href: '/admin/reports.html',
      accent: 'accent-violet',
      iconClass: 'violet',
      iconSvg: '<path d="M23 6l-9.5 9.5-5-5L1 18"/><path d="M17 6h6v6"/>',
    },
    {
      label: 'Total Paid Orders',
      val: s.totalOrders,
      hint: 'All-time delivered orders',
      href: '/admin/orders.html?paymentStatus=paid',
      accent: 'accent-cyan',
      iconClass: 'cyan',
      iconSvg: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    },
    {
      label: 'Completed Prints',
      val: s.completedJobs,
      hint: s.failedJobs > 0 ? `${s.failedJobs} failed &bull; Check log` : 'All healthy prints',
      href: '/admin/orders.html?orderStatus=completed',
      accent: s.failedJobs > 0 ? 'accent-danger' : 'accent-emerald',
      iconClass: s.failedJobs > 0 ? 'danger' : 'emerald',
      iconSvg: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
    },
    {
      label: 'Printers & Barcodes',
      val: `${onlinePrinters}p / ${s.activeBarcodes || 0}bc`,
      hint: `${onlinePrinters}/${totalPrinters} online &bull; Fleet setup &rarr;`,
      href: '/admin/printers.html',
      accent: 'accent-slate',
      iconClass: 'slate',
      iconSvg: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/>',
    },
  ];

  document.getElementById('kpiGrid').innerHTML = cards
    .map(
      (c) => `<div class="col-6 col-md-4 col-xl-3">
        <a href="${c.href}" class="ad-kpi-card is-link ${c.accent}">
          <div>
            <div class="ad-kpi-header">
              <span class="ad-kpi-label">${esc(c.label)}</span>
              <span class="ad-kpi-icon-box ${c.iconClass}">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  ${c.iconSvg}
                </svg>
              </span>
            </div>
            <div class="ad-kpi-val">${esc(c.val)}</div>
          </div>
          <div class="ad-kpi-hint">${c.hint}</div>
        </a>
      </div>`
    )
    .join('');

  // Daily Chart Stats & Rendering
  state.overviewDailyChart = data.dailyChart || [];
  state.chartMetric = state.chartMetric || 'revenue';

  const total14Rev = (data.dailyChart || []).reduce((acc, d) => acc + Number(d.revenue || 0), 0);
  const total14Orders = (data.dailyChart || []).reduce((acc, d) => acc + Number(d.orders || 0), 0);
  const avg14Rev = data.dailyChart && data.dailyChart.length ? total14Rev / data.dailyChart.length : 0;
  let peakDay = '-';
  let peakRev = 0;
  (data.dailyChart || []).forEach((d) => {
    if (Number(d.revenue) > peakRev) {
      peakRev = Number(d.revenue);
      peakDay = fmtDateOnly(d.day);
    }
  });

  const chipTotalPeriodRevenue = document.getElementById('chipTotalPeriodRevenue');
  if (chipTotalPeriodRevenue) chipTotalPeriodRevenue.innerHTML = `14-Day Sales: <strong>₹${total14Rev.toFixed(2)}</strong>`;
  const chipDailyAverage = document.getElementById('chipDailyAverage');
  if (chipDailyAverage) chipDailyAverage.innerHTML = `Daily Avg: <strong>₹${avg14Rev.toFixed(2)}</strong>`;
  const chipPeriodOrders = document.getElementById('chipPeriodOrders');
  if (chipPeriodOrders) chipPeriodOrders.innerHTML = `Total Orders: <strong>${total14Orders}</strong>`;
  const chipPeakDay = document.getElementById('chipPeakDay');
  if (chipPeakDay) chipPeakDay.innerHTML = `Peak Day: <strong>${peakDay} (₹${peakRev.toFixed(2)})</strong>`;

  renderOverviewRevenueChart();

  // Mode Chart (B&W vs Color)
  const bwPages = Number(s.bwPages || 0);
  const colorPages = Number(s.colorPages || 0);
  const totalPages = bwPages + colorPages;
  const bwPct = totalPages > 0 ? Math.round((bwPages / totalPages) * 100) : 0;
  const colorPct = totalPages > 0 ? 100 - bwPct : 0;

  const summaryBwPages = document.getElementById('summaryBwPages');
  if (summaryBwPages) summaryBwPages.textContent = `${bwPages.toLocaleString()} pages`;
  const summaryBwPct = document.getElementById('summaryBwPct');
  if (summaryBwPct) summaryBwPct.textContent = `${bwPct}% of total`;

  const summaryColorPages = document.getElementById('summaryColorPages');
  if (summaryColorPages) summaryColorPages.textContent = `${colorPages.toLocaleString()} pages`;
  const summaryColorPct = document.getElementById('summaryColorPct');
  if (summaryColorPct) summaryColorPct.textContent = `${colorPct}% of total`;

  if (window.Chart && document.getElementById('modeChart')) {
    if (state.charts.mode) state.charts.mode.destroy();
    state.charts.mode = new window.Chart(document.getElementById('modeChart'), {
      type: 'doughnut',
      data: {
        labels: ['Black & White', 'Color Document'],
        datasets: [
          {
            data: [bwPages, colorPages],
            backgroundColor: ['#1e293b', '#2563eb'],
            borderWidth: 2,
            borderColor: '#ffffff',
          },
        ],
      },
      options: {
        responsive: true,
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 11 } } },
        },
        cutout: '68%',
      },
    });
  }

  // Printers List
  state.printersById = new Map((data.printers || []).map((p) => [p.id, p]));
  const printersContainer = document.getElementById('overviewPrinters');
  if (printersContainer) {
    if (!data.printers || data.printers.length === 0) {
      printersContainer.innerHTML = '<div class="text-muted small py-4 text-center">No printers configured yet. <a href="/admin/printers.html" class="fw-bold">Add printer now &rarr;</a></div>';
    } else {
      printersContainer.innerHTML = data.printers
        .map((p) => {
          const isOnline = p.status === 'online';
          const isPaused = p.status === 'paused' || p.status === 'unknown';
          const statusCls = isOnline ? 'success' : isPaused ? 'warning text-dark' : 'danger';
          const pulseCls = isOnline ? 'bg-success' : isPaused ? 'pulse-amber' : 'bg-danger';
          return `
            <div class="ad-printer-item d-flex justify-content-between align-items-center">
              <div class="min-w-0 pe-2">
                <div class="d-flex align-items-center gap-2">
                  <span class="pulse-indicator ${pulseCls}"></span>
                  <span class="fw-bold text-dark text-truncate">${esc(p.display_name)}</span>
                  ${p.is_default ? '<span class="badge bg-primary-subtle text-primary border border-primary-subtle" style="font-size: 0.65rem;">DEFAULT</span>' : ''}
                </div>
                <div class="small text-muted text-truncate mt-1" style="font-size: 0.74rem;">
                  ${esc(p.windows_printer_name || 'Standard Spooler')} &bull;
                  <span class="text-uppercase fw-semibold">${esc(p.printer_type || 'bw')}</span>
                </div>
              </div>
              <div class="d-flex align-items-center gap-2 flex-shrink-0">
                <span class="badge bg-${statusCls}">${esc(p.status)}</span>
                <a href="/admin/printers.html" class="btn btn-xs btn-outline-secondary" title="View in hardware settings">Manage</a>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  // Hardware agent status footer
  const agentStatusEl = document.getElementById('overviewAgentStatus');
  if (agentStatusEl) {
    const agents = data.agents || [];
    const connectedAgent = agents.find((a) => a.wsConnected || a.httpConnected);
    if (connectedAgent) {
      agentStatusEl.innerHTML = `<span class="pulse-indicator bg-success" style="width: 6px; height: 6px;"></span> <span>Print Agent: <strong>${esc(connectedAgent.agent_name || connectedAgent.hostname || 'Active')}</strong></span>`;
    } else if (data.alerts?.directSpoolerEnabled) {
      agentStatusEl.innerHTML = `<span class="pulse-indicator bg-primary" style="width: 6px; height: 6px;"></span> <span>Direct Windows Spooler Mode</span>`;
    } else {
      agentStatusEl.innerHTML = `<span class="pulse-indicator bg-secondary" style="width: 6px; height: 6px;"></span> <span>No Print Agent Connected</span>`;
    }
  }

  // Spooler Hardware Telemetry Widget
  const spoolerTel = document.getElementById('overviewSpoolerTelemetry');
  if (spoolerTel) {
    spoolerTel.innerHTML = `
      <div class="col-4">
        <div class="border rounded p-2 bg-light">
          <div class="small text-muted fw-bold" style="font-size: 0.68rem;">QUEUE</div>
          <div class="fw-bold text-dark fs-6">${s.pendingJobs || 0}</div>
          <div class="text-muted" style="font-size: 0.65rem;">Active Jobs</div>
        </div>
      </div>
      <div class="col-4">
        <div class="border rounded p-2 bg-light">
          <div class="small text-muted fw-bold" style="font-size: 0.68rem;">FLEET</div>
          <div class="fw-bold fs-6 ${onlinePrinters > 0 ? 'text-success' : 'text-danger'}">${onlinePrinters}/${totalPrinters}</div>
          <div class="text-muted" style="font-size: 0.65rem;">Online</div>
        </div>
      </div>
      <div class="col-4">
        <div class="border rounded p-2 bg-light">
          <div class="small text-muted fw-bold" style="font-size: 0.68rem;">COMPLETED</div>
          <div class="fw-bold text-dark fs-6">${s.completedJobs || 0}</div>
          <div class="text-muted" style="font-size: 0.65rem;">Total Prints</div>
        </div>
      </div>
    `;
  }

  // Recent Orders Table: Show maximum 5 recent active/paid orders
  const recentOrdersEl = document.getElementById('overviewRecentOrders');
  if (recentOrdersEl) {
    const rawOrders = data.recentOrders || [];
    // Prioritize active & completed orders over cancelled drafts
    const filtered = rawOrders.filter((o) => o.order_status !== 'cancelled');
    const recentList = (filtered.length ? filtered : rawOrders).slice(0, 5);

    if (recentList.length === 0) {
      recentOrdersEl.innerHTML = '<tr><td colspan="6" class="text-muted small text-center py-4">No recent kiosk orders yet.</td></tr>';
    } else {
      recentOrdersEl.innerHTML = recentList
        .map((o) => {
          const ref = o.order_number || o.order_uuid;
          const isCounterPending = ['upi_counter', 'cash_counter'].includes(o.payment_method) && o.payment_status === 'pending';
          const isFailed = ['uncertain', 'failed'].includes(o.order_status);

          let actionBtn = `<button type="button" class="btn btn-xs btn-outline-primary open-order-link" data-ref="${esc(ref)}">Inspect</button>`;
          if (isCounterPending) {
            const approveText = o.payment_method === 'upi_counter' ? 'Approve UPI' : 'Approve Cash';
            actionBtn = `<a href="/admin/payments.html" class="btn btn-xs btn-warning fw-bold text-dark">${approveText}</a>`;
          } else if (isFailed) {
            actionBtn = `<button type="button" class="btn btn-xs btn-danger fw-bold open-order-link" data-ref="${esc(ref)}">Recover</button>`;
          }

          return `
            <tr>
              <td>
                <a href="#" class="fw-bold open-order-link text-decoration-none" data-ref="${esc(ref)}">
                  ${esc(o.order_number || o.order_uuid.slice(0, 8))}
                </a>
                <div class="text-muted" style="font-size: 0.7rem;">${fmtTimeAgo(o.created_at)}</div>
              </td>
              <td class="small">
                <span class="badge bg-light text-dark border">
                  ${esc((o.color_mode || 'bw').toUpperCase())} &bull; ${esc(o.paper_size || 'A4')}
                </span>
                <span class="text-muted ms-1">${o.printable_pages || 1}p / ${o.copies || 1}x</span>
              </td>
              <td class="fw-bold text-dark">₹${esc(o.total_amount)}</td>
              <td>${fmtPaymentBadge(o.payment_status)}</td>
              <td>${fmtOrderBadge(o.order_status)}</td>
              <td class="text-end">${actionBtn}</td>
            </tr>
          `;
        })
        .join('');
    }
  }

  // Populate Counter Quick Rate Reference dynamically from live pricing rules
  const counterPricingEl = document.getElementById('counterPricingCards');
  if (counterPricingEl) {
    loadCounterQuickPricing(counterPricingEl);
  }
}

async function loadCounterQuickPricing(containerEl) {
  try {
    let rules = [];
    if (can('pricing:read')) {
      const pData = await api('/api/admin/pricing');
      rules = (pData.pricing || []).filter((r) => r.is_active);
    } else {
      const resp = await fetch('/api/customer/session', { credentials: 'same-origin' });
      if (resp.ok) {
        const sess = await resp.json();
        rules = (sess.pricing || []).filter((r) => r.is_active !== 0 && r.is_active !== false);
      }
    }

    if (!rules.length) {
      containerEl.innerHTML = '<div class="col-12 small text-muted py-2">No active pricing rules configured.</div>';
      return;
    }

    const grouped = new Map();
    for (const r of rules) {
      const key = `${r.paper_size}_${r.color_mode}`;
      if (!grouped.has(key)) {
        grouped.set(key, { paperSize: r.paper_size, colorMode: r.color_mode, single: null, double: null });
      }
      const g = grouped.get(key);
      if (r.sides === 'single') g.single = r;
      else if (r.sides === 'double') g.double = r;
    }

    const preferredOrder = ['A4_bw', 'A4_color', 'A3_bw', 'A3_color', 'Letter_bw', 'Letter_color'];
    const sorted = Array.from(grouped.entries())
      .sort(([a], [b]) => {
        const ia = preferredOrder.indexOf(a);
        const ib = preferredOrder.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      })
      .map(([, v]) => v)
      .slice(0, 4);

    containerEl.innerHTML = sorted
      .map((g) => {
        const isColor = g.colorMode === 'color';
        const title = `${g.paperSize} ${isColor ? 'Color Document' : 'Black & White'}`;
        const parts = [];
        if (g.single) {
          parts.push(`₹${esc(g.single.unit_price)} <span class="small fw-normal text-muted">/ single</span>`);
        }
        if (g.double) {
          parts.push(`₹${esc(g.double.unit_price)} <span class="small fw-normal text-muted">/ b2b</span>`);
        }
        return `<div class="col-6 col-md-3">
          <div class="p-2 border rounded bg-light h-100">
            <div class="small ${isColor ? 'text-primary' : 'text-muted'} fw-semibold">${esc(title)}</div>
            <div class="fw-bold ${isColor ? 'text-primary' : 'text-dark'} mt-1">${parts.join(' &bull; ') || '-'}</div>
          </div>
        </div>`;
      })
      .join('');
  } catch {
    containerEl.innerHTML = '<div class="col-12 small text-muted py-2">Live rates unavailable. <a href="/admin/pricing.html">View Pricing Rules</a></div>';
  }
}

function renderOverviewRevenueChart() {
  if (!window.Chart || !document.getElementById('revenueChart')) return;
  const isRev = state.chartMetric === 'revenue';
  const daily = state.overviewDailyChart || [];

  if (state.charts.revenue) state.charts.revenue.destroy();
  state.charts.revenue = new window.Chart(document.getElementById('revenueChart'), {
    type: 'bar',
    data: {
      labels: daily.map((d) => fmtDateOnly(d.day)),
      datasets: [
        {
          label: isRev ? 'Revenue (INR)' : 'Orders Count',
          data: daily.map((d) => (isRev ? Number(d.revenue) : Number(d.orders))),
          backgroundColor: isRev ? '#2563eb' : '#059669',
          borderRadius: 6,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => (isRev ? ` Revenue: ₹${Number(ctx.raw).toFixed(2)}` : ` Orders: ${ctx.raw}`),
          },
        },
      },
      scales: {
        y: {
          beginAtZero: true,
          ticks: {
            callback: (v) => (isRev ? `₹${v}` : v),
          },
        },
      },
    },
  });
}

// ============================================================================
// PAGE: ORDERS & BARCODE LOOKUP
// ============================================================================

async function loadOrders({ silent = false } = {}) {
  syncOrderQuickChips();
  const tbody = document.getElementById('ordersTableBody');
  if (!silent && tbody) {
    tbody.innerHTML = `<tr><td colspan="8" class="text-center py-4">${loadingBlockHtml('Loading orders...')}</td></tr>`;
  }
  const qs = new URLSearchParams({
    page: String(state.ordersPage),
    limit: '15',
    search: document.getElementById('filterSearch')?.value.trim() || '',
    paymentStatus: document.getElementById('filterPaymentStatus')?.value || '',
    orderStatus: document.getElementById('filterOrderStatus')?.value || '',
    colorMode: document.getElementById('filterColorMode')?.value || '',
    fromDate: document.getElementById('filterFromDate')?.value || '',
    toDate: document.getElementById('filterToDate')?.value || '',
  });
  const data = await api(`/api/admin/orders?${qs.toString()}`);

  document.getElementById('ordersTableBody').innerHTML =
    data.orders
      .map(
        (o) => `<tr>
          <td>
            <div class="fw-bold"><a href="#" class="text-decoration-none open-order-link" data-ref="${esc(o.order_number || o.order_uuid)}">${esc(o.order_number || 'AWAITING PAY')}</a></div>
            <div class="small text-muted">${esc(o.customer_name || 'Walk-in')}${o.customer_phone ? ` &bull; ${esc(o.customer_phone)}` : ''}</div>
            ${o.source_barcode_code ? `<div><span class="badge bg-info-subtle text-info-emphasis">Via ${esc(o.source_barcode_code)}</span></div>` : ''}
          </td>
          <td class="small">${esc(o.color_mode.toUpperCase())} &bull; ${esc(o.paper_size)} &bull; ${esc(o.sides)} &bull; ${o.copies}x</td>
          <td class="small">${o.printable_pages}p / ${o.physical_sheets}s</td>
          <td class="fw-bold">₹${esc(o.total_amount)}</td>
          <td>${fmtPaymentBadge(o.payment_status)}</td>
          <td>${fmtOrderBadge(o.order_status)}</td>
          <td class="small text-muted">${fmtDate(o.created_at)}</td>
          <td>
            <button type="button" class="btn btn-sm btn-outline-primary open-order-link" data-ref="${esc(o.order_number || o.order_uuid)}">Inspect</button>
          </td>
        </tr>`
      )
      .join('') || '<tr><td colspan="8" class="text-muted text-center py-4">No matching orders found. Try clearing filters above.</td></tr>';

  const p = data.pagination;
  state.ordersPage = Math.max(1, Number(p.page || 1));
  state.ordersTotalPages = Math.max(1, Number(p.totalPages || 1));
  document.getElementById('ordersPaginationInfo').textContent = `Page ${state.ordersPage} of ${state.ordersTotalPages} (${p.total} total orders)`;
  document.getElementById('btnOrdersPrev').disabled = state.ordersPage <= 1;
  document.getElementById('btnOrdersNext').disabled = state.ordersPage >= state.ordersTotalPages;
}

async function openOrderInspector(orderRef, isBarcodeScan = false) {
  const modal = getModal('orderModal');
  const body = document.getElementById('orderModalBody');
  const modalEl = document.getElementById('orderModal');
  const wasOpen = modalEl?.classList.contains('show');
  if (!isBarcodeScan && body && modal) {
    body.innerHTML = loadingBlockHtml('Loading order details...');
    if (!wasOpen) modal.show();
  }
  try {
    const endpoint = isBarcodeScan
      ? `/api/admin/orders/barcode/${encodeURIComponent(orderRef)}`
      : `/api/admin/orders/${encodeURIComponent(orderRef)}`;
    const data = await api(endpoint);

    if (data.kind === 'print_barcode' && data.printBarcode) {
      openStickerModal(data.printBarcode);
      if (data.printBarcode.order_uuid) {
        notifyToast(`Opened barcode ${data.printBarcode.barcode_code} (linked order ${data.printBarcode.order_number || data.printBarcode.order_uuid})`, 'info');
      }
      return;
    }

    const o = data.order;
    const barcodeVal = o.barcode_value || o.order_number;
    const items = Array.isArray(data.items) ? data.items : [];
    const itemsHtml =
      items.length > 1
        ? `<div class="mb-1">Files (<strong>${items.length}</strong>):
            <ul class="mb-1 ps-3">
              ${items
                .map(
                  (it, idx) =>
                    `<li><strong>${idx + 1}. ${esc(it.original_filename || 'document.pdf')}</strong> &mdash; ${Number(
                      it.selected_page_count || it.total_pages || 0
                    )}p &times; ${Number(it.copies || o.copies || 1)} copy(ies)</li>`
                )
                .join('')}
            </ul>
          </div>`
        : `<div>File: <strong>${esc(items[0]?.original_filename || '-')}</strong>${
            items[0]?.total_pages ? ` (${Number(items[0].total_pages)}p)` : ''
          }</div>`;

    const recoverableStatuses = ['uncertain', 'failed', 'printing', 'spooling', 'claimed', 'downloading'];
    const recoverableJobs = (data.jobs || []).filter((j) => recoverableStatuses.includes(j.status));
    const recoveryHtml =
      recoverableJobs.length > 0 && can('orders:recover')
        ? recoverableJobs
            .map(
              (job) => `<div class="alert alert-warning recover-job-card">
                <div class="fw-bold mb-1">Operator Recovery Console (Job ${esc(job.job_number)} – ${esc(job.status)})</div>
                <div class="small mb-2">${esc(job.error_message || 'Spooler outcome requires operator verification.')}</div>
                <input type="text" class="form-control form-control-sm mb-2 recover-note-input" placeholder="Optional operator note (e.g. verified 10 sheets on tray)" />
                <div class="d-flex gap-2 flex-wrap">
                  <button type="button" class="btn btn-sm btn-success recover-job-btn" data-job="${job.id}" data-action="confirm_printed">Confirm Printed</button>
                  <button type="button" class="btn btn-sm btn-warning recover-job-btn" data-job="${job.id}" data-action="retry_print">Authorize Retry Print</button>
                  <button type="button" class="btn btn-sm btn-danger recover-job-btn" data-job="${job.id}" data-action="mark_failed">Mark Failed</button>
                </div>
              </div>`
            )
            .join('')
        : '';

    body.innerHTML = `
      <div class="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-3">
        <div>
          <h4 class="fw-bold mb-0">${esc(o.order_number || o.order_uuid)}</h4>
          <small class="text-muted">Payment: <strong>${esc(o.payment_status)}</strong> &bull; Order Status: <strong>${esc(o.order_status)}</strong>${o.source_barcode_code ? ` &bull; Barcode: <code>${esc(o.source_barcode_code)}</code>` : ''}</small>
        </div>
        <button type="button" class="btn btn-sm btn-outline-primary download-invoice-btn" data-order="${esc(o.order_uuid)}">Download Invoice PDF</button>
      </div>

      ${barcodeVal ? `<div class="text-center p-2 bg-light border rounded mb-3"><svg id="modalBarcodeSvg"></svg></div>` : ''}

      <div class="row g-3 mb-3 small">
        <div class="col-md-6">
          <div class="border rounded p-2 h-100">
            <div class="fw-bold mb-1">Print Configuration</div>
            ${itemsHtml}
            <div>Mode: ${esc(o.color_mode.toUpperCase())} | Paper: ${esc(o.paper_size)} | Sides: ${esc(o.sides)}</div>
            <div>Copies: ${o.copies} | Printable Pages: ${o.printable_pages} | Sheets: ${o.physical_sheets}</div>
            <div>Printer: <strong>${esc(o.printer_name || '-')}</strong></div>
            <div>Total: <strong>₹${esc(o.total_amount)}</strong></div>
          </div>
        </div>
        <div class="col-md-6">
          <div class="border rounded p-2 h-100">
            <div class="fw-bold mb-1">Customer &amp; Gateway</div>
            <div>Customer: ${esc(o.customer_name || '-')} (${esc(o.customer_phone || '-')})</div>
            <div>Gateway Order: <code>${esc(o.razorpay_order_id || data.payments?.[0]?.razorpay_order_id || '-')}</code></div>
            <div>Gateway Payment: <code>${esc(o.razorpay_payment_id || data.payments?.[0]?.razorpay_payment_id || '-')}</code></div>
            <div>Paid At: ${fmtDate(o.paid_at)}</div>
          </div>
        </div>
        <div class="col-12 mt-2 pt-2 border-top text-center text-muted" style="font-size: 0.76rem;">
          Developed by: <strong class="text-dark">Rupam Mandal</strong>
        </div>
      </div>

      ${recoveryHtml}

      ${o.payment_status === 'paid' && can('orders:reprint')
        ? `<div class="border rounded p-3 mb-3 bg-light">
              <div class="fw-bold mb-2">Authorized Reprint (Logged in Audit Trail)</div>
              <div class="input-group">
                <input id="reprintReasonInput" type="text" class="form-control" placeholder="Reason (e.g. paper jam on page 3)" />
                <button id="btnConfirmReprint" type="button" data-order="${esc(o.order_number || o.order_uuid)}" class="btn btn-dark fw-semibold">Authorize Reprint</button>
              </div>
            </div>`
        : o.payment_status !== 'paid'
          ? `<div class="alert alert-danger small">Reprint blocked: Order payment is NOT verified paid.</div>`
          : ''
      }

      <h6 class="fw-bold">Print Jobs (${data.jobs.length})</h6>
      <ul class="list-group list-group-flush small mb-3">
        ${data.jobs.map((j) => `<li class="list-group-item d-flex justify-content-between"><span><strong>${esc(j.job_number)}</strong> (${esc(j.status)}) ${j.spooler_job_id ? `• Spool ID #${j.spooler_job_id}` : ''}</span><span class="text-muted">${esc(j.error_message || fmtDate(j.completed_at || j.created_at))}</span></li>`).join('') || '<li class="list-group-item text-muted">No jobs queued yet</li>'}
      </ul>

      <h6 class="fw-bold">Spooler &amp; Audit Events (${(data.logs || []).length})</h6>
      <ul class="list-group list-group-flush small mb-3" style="max-height:160px;overflow:auto;">
        ${(data.logs || []).map((l) => `<li class="list-group-item py-1"><span class="badge bg-${l.level === 'error' ? 'danger' : l.level === 'warn' ? 'warning text-dark' : 'secondary'} me-1">${esc(l.event_type)}</span> ${esc(l.message)}</li>`).join('') || '<li class="list-group-item text-muted">No events</li>'}
      </ul>

      <h6 class="fw-bold">Reprint History (${data.reprints.length})</h6>
      <ul class="list-group list-group-flush small">
        ${data.reprints.map((r) => `<li class="list-group-item">${esc(r.approved_by_name)}: "${esc(r.reason)}" (${esc(r.status)})</li>`).join('') || '<li class="list-group-item text-muted">No reprints</li>'}
      </ul>
    `;

    getModal('orderModal')?.show();
    if (barcodeVal && window.JsBarcode) {
      window.JsBarcode('#modalBarcodeSvg', barcodeVal, { format: 'CODE128', height: 50 });
    }
  } catch (err) {
    if (!isBarcodeScan && body) {
      body.innerHTML = `<div class="alert alert-danger mb-0">${esc(err.message || 'Failed to load order details.')}</div>`;
    }
    if (!isBarcodeScan && !wasOpen) {
      if (modalEl && !modalEl.classList.contains('show')) {
        modalEl.addEventListener('shown.bs.modal', () => modal?.hide(), { once: true });
      } else {
        modal?.hide();
      }
    }
    notifyToast(err.message, 'danger');
  }
}

// ============================================================================
// PAGES: PRINTERS & PRINT SETUP DIAGNOSTICS
// ============================================================================

async function loadPrintDiagnostics({ silent = false } = {}) {
  const gridEl = document.getElementById('printDiagGrid');
  if (!silent && gridEl && !gridEl.children.length) {
    gridEl.innerHTML = `<div class="col-12">${loadingBlockHtml('Checking print system readiness...')}</div>`;
  }
  const data = await api('/api/admin/printers/diagnostics');
  const d = data.diagnostics;
  const s = d.settings || {};

  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.value = v;
  };
  const mode = s.printExecutionMode || 'hybrid';
  setVal('psExecutionMode', mode);
  document.querySelectorAll('.ps-mode-card[data-pmode]').forEach((c) => {
    c.classList.toggle('active', c.dataset.pmode === mode);
  });

  setVal('psSumatraPath', s.sumatraPdfPath || '');
  setVal('psDefaultScaling', s.defaultScaling || 'fit');
  setVal('psSpoolTimeout', String(Math.round((s.spoolTimeoutMs || 120000) / 1000)));
  setVal('psDefaultOrientation', s.defaultOrientation || 'auto');
  setVal('psDefaultDuplexBinding', s.defaultDuplexBinding || 'duplexlong');

  const dsEl = document.getElementById('psDirectSpooler');
  if (dsEl) dsEl.checked = Boolean(s.directSpoolerEnabled);

  const localPrinterCount = Number(d.spooler?.localPrinterCount || 0);
  const agentCount = Number(data.connectedAgentCount || 0);
  const chips = [
    {
      label: 'Print Engine (SumatraPDF)',
      val: d.sumatra?.found ? 'Ready' : 'Not Found on This PC',
      sub: d.sumatra?.found ? 'Silent PDF printing ready' : 'Configure SUMATRA_PDF_PATH in server environment (.env)',
      ok: Boolean(d.sumatra?.found) || agentCount > 0,
      badge: d.sumatra?.found ? 'READY' : agentCount > 0 ? 'AGENT MODE' : 'CHECK',
    },
    {
      label: 'Windows Print Spooler',
      val: d.spooler?.accessible ? `${localPrinterCount} Local Printer(s)` : 'Spooler Not Reachable',
      sub: d.spooler?.accessible ? `Running on ${d.hostname || 'this PC'}` : d.spooler?.error || 'Use a Counter PC Agent',
      ok: Boolean(d.spooler?.accessible) || agentCount > 0,
      badge: d.spooler?.accessible ? 'ONLINE' : agentCount > 0 ? 'REMOTE' : 'CHECK',
    },
    {
      label: 'Counter PC Print Agents',
      val: agentCount > 0 ? `${agentCount} Agent(s) Online` : 'No Remote Agent Connected',
      sub: agentCount > 0 ? 'Remote shop PC ready to print' : 'Optional — only needed if server is in the cloud',
      ok: agentCount > 0 || Boolean(d.spooler?.accessible),
      badge: agentCount > 0 ? 'CONNECTED' : 'LOCAL MODE',
      neutral: agentCount === 0 && Boolean(d.spooler?.accessible),
    },
  ];

  if (gridEl) {
    gridEl.innerHTML = chips
      .map(
        (c) => `<div class="col-md-4">
          <div class="ad-diag-chip">
            <div class="d-flex justify-content-between align-items-center mb-1">
              <span class="small fw-bold text-muted">${esc(c.label)}</span>
              <span class="badge bg-${c.neutral ? 'secondary' : c.ok ? 'success' : 'warning text-dark'}">${esc(c.badge)}</span>
            </div>
            <div class="fw-bold">${esc(c.val)}</div>
            <div class="text-muted small text-truncate" title="${esc(c.sub)}">${esc(c.sub)}</div>
          </div>
        </div>`
      )
      .join('');
  }
}

async function runPrinterDiscovery() {
  const btn = document.getElementById('btnDiscoverPrinters');
  const wrap = document.getElementById('discoveryPanelWrap');
  const area = document.getElementById('discoveryResultArea');
  if (!area) return;
  wrap?.classList.remove('d-none');
  area.innerHTML = loadingBlockHtml('Scanning Windows printers & connected agents...');
  setButtonLoading(btn, true, 'Scanning...');
  setTopLoading(true);
  try {
    const data = await api('/api/admin/printers/discover', { method: 'POST' });
    state.discoveredByKey.clear();

    const sections = [];

    if (data.hostDiscovery) {
      const hd = data.hostDiscovery;
      const header = `<div class="fw-bold mb-1">This Windows PC (${esc(hd.hostname)})</div>`;
      if (hd.printers && hd.printers.length > 0) {
        sections.push(header + renderDiscoveredPrinterTable(hd.printers, 'host'));
      } else {
        sections.push(header + `<div class="alert alert-light border py-2 mb-2">${esc(hd.error || 'No Windows printers found on this PC.')}</div>`);
      }
    }

    for (const ag of data.agentDiscoveries || []) {
      const statusBadge = ag.wsConnected
        ? '<span class="badge bg-success ms-1">Online</span>'
        : ag.httpConnected
          ? '<span class="badge bg-success ms-1">Online (HTTP)</span>'
          : '<span class="badge bg-secondary ms-1">Offline</span>';
      const header = `<div class="fw-bold mb-1 mt-3">Counter PC: ${esc(ag.agentName)} ${statusBadge}</div>`;
      if (ag.printers && ag.printers.length > 0) {
        sections.push(header + renderDiscoveredPrinterTable(ag.printers, `agent_${ag.agentId}`));
      } else {
        sections.push(header + `<div class="alert alert-light border py-2 mb-2">${esc(ag.error || 'No printers reported by this Counter PC yet.')}</div>`);
      }
    }

    area.innerHTML = sections.join('') || '<div class="text-muted">No printers detected.</div>';
    notifyToast('Printer scan completed.', 'info');
  } catch (err) {
    area.innerHTML = `<div class="alert alert-danger py-2 mb-0">${esc(err.message)}</div>`;
    notifyToast(err.message, 'danger');
  } finally {
    setTopLoading(false);
    setButtonLoading(btn, false);
  }
}

function renderDiscoveredPrinterTable(list, sourceTag) {
  return `
    <div class="table-responsive mb-2">
      <table class="table table-sm table-hover align-middle mb-0 bg-white rounded">
        <thead>
          <tr>
            <th>Windows Printer</th>
            <th>Features</th>
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${list
      .map((p, idx) => {
        const key = `${sourceTag}_${idx}`;
        state.discoveredByKey.set(key, p);
        const badgeCls =
          p.status === 'online' ? 'success' : p.status === 'paused' ? 'warning text-dark' : 'danger';
        return `<tr>
                <td>
                  <div class="fw-bold">${esc(p.windowsPrinterName)} ${p.isOsDefault ? '<span class="badge bg-info text-dark">PC Default</span>' : ''}</div>
                  ${p.portName ? `<small class="text-muted">${esc(p.portName)}</small>` : ''}
                </td>
                <td class="small">${p.supportsColor ? 'Color' : 'B&amp;W'} &bull; ${p.supportsDuplex ? 'Double-Side' : 'Single-Side'} &bull; ${esc((p.supportedPaperSizes || ['A4']).join(', '))}</td>
                <td><span class="badge bg-${badgeCls}">${esc(p.status)}</span></td>
                <td>
                  ${p.alreadyConfigured
            ? `<button type="button" class="btn btn-sm btn-outline-success sync-discovered-btn" data-dkey="${key}" data-cid="${p.configuredPrinterId}">Already Added (Sync)</button>`
            : `<button type="button" class="btn btn-sm btn-primary fw-semibold import-discovered-btn" data-dkey="${key}">+ Add to Kiosk</button>`
          }
                </td>
              </tr>`;
      })
      .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function loadPrintersAndAgents() {
  const [pData, aData] = await Promise.all([
    api('/api/admin/printers'),
    can('agents:read') ? api('/api/admin/agents') : Promise.resolve({ agents: [] }),
  ]);

  const printers = pData.printers || [];
  const agents = aData.agents || [];
  state.printersById.clear();
  for (const p of printers) state.printersById.set(Number(p.id), p);

  const activeCount = printers.filter((p) => p.is_enabled).length;
  const countBadge = document.getElementById('printerCountBadge');
  if (countBadge) {
    countBadge.textContent = `${activeCount} Active${printers.length > activeCount ? ` • ${printers.length - activeCount} Disabled` : ''}`;
  }
  const agBadge = document.getElementById('agentCountBadge');
  if (agBadge) agBadge.textContent = String(agents.length);

  const printersListEl = document.getElementById('printersList');
  if (printersListEl) {
    printersListEl.innerHTML =
      printers
        .map((p) => {
          const isOnline = p.status === 'online';
          const statusCls = isOnline ? 'success' : p.status === 'unknown' ? 'warning text-dark' : 'danger';
          const statusLabel = isOnline ? 'Online' : p.status === 'unknown' ? 'Ready' : p.status;
          const showWarn = !isOnline && p.status_message;
          return `<div class="col-md-6">
            <div class="ad-printer-card d-flex flex-column justify-content-between">
              <div>
                <div class="d-flex justify-content-between align-items-start gap-2 mb-1">
                  <div class="min-w-0">
                    <h6 class="fw-bold mb-0">
                      ${esc(p.display_name)}
                      ${p.is_default ? '<span class="badge bg-primary-subtle text-primary ms-1">Default</span>' : ''}
                      ${!p.is_enabled ? '<span class="badge bg-secondary ms-1">Disabled</span>' : ''}
                    </h6>
                    <div class="small text-muted text-truncate">Windows: ${esc(p.windows_printer_name)}</div>
                  </div>
                  <span class="badge bg-${statusCls} text-uppercase">${esc(statusLabel)}</span>
                </div>

                <div class="d-flex flex-wrap gap-1 my-3">
                  <span class="badge bg-${p.printer_type === 'all' ? 'primary' : p.printer_type === 'color' ? 'info text-dark' : 'dark'}">${p.printer_type === 'all' ? 'All (B&amp;W + Color)' : p.printer_type === 'color' ? 'Color' : 'Black &amp; White'}</span>
                  <span class="badge bg-light text-dark border">${p.supports_duplex ? 'Double-Side' : 'Single-Side'}</span>
                  <span class="badge bg-light text-dark border">${esc((p.supported_paper_sizes || ['A4']).join(', '))}</span>
                  ${p.capabilities_json?.printProfile?.ignoreOfflineStatus ? '<span class="badge bg-success-subtle text-success border border-success-subtle">Force Online</span>' : ''}
                </div>

                ${showWarn ? `<div class="small text-danger mb-2">${esc(p.status_message)}</div>` : ''}
              </div>

              <div class="d-flex gap-2 flex-wrap pt-2 border-top">
                ${(p.status === 'offline' || p.status === 'paused') && can('printers:write') ? `<button type="button" class="btn btn-sm btn-success fw-semibold printer-bring-online-btn" data-id="${p.id}">Bring Online</button>` : ''}
                ${can('printers:test') ? `<button type="button" class="btn btn-sm btn-dark fw-semibold test-printer-btn" data-id="${p.id}">Test Print</button>` : ''}
                <button type="button" class="btn btn-sm btn-outline-secondary spooler-printer-btn" data-id="${p.id}">Queue</button>
                ${can('printers:write') ? `<button type="button" class="btn btn-sm btn-outline-primary edit-printer-btn" data-id="${p.id}">Edit</button>` : ''}
                ${can('printers:write') ? `<button type="button" class="btn btn-sm btn-outline-danger ms-auto delete-printer-btn" data-id="${p.id}">Delete</button>` : ''}
              </div>
            </div>
          </div>`;
        })
        .join('') || '<div class="col-12 text-muted small py-4 text-center">No printers added yet. Click <strong>Scan Windows Printers</strong> above to detect and add your printer.</div>';
  }

  const agentsBody = document.getElementById('agentsTableBody');
  if (agentsBody) {
    agentsBody.innerHTML =
      agents
        .map((a) => {
          const isOnline = Boolean(a.wsConnected || a.httpConnected);
          const connLabel = a.wsConnected ? 'Online' : a.httpConnected ? 'Online (HTTP)' : 'Offline';
          return `<tr>
            <td>
              <div class="fw-bold">${esc(a.agent_name)}</div>
              <small class="text-muted">${esc(a.agent_code)}</small>
            </td>
            <td class="small">
              <div>${esc(a.hostname || '-')}</div>
              ${Array.isArray(a.discovered_printers_json) && a.discovered_printers_json.length ? `<span class="badge bg-info-subtle text-info-emphasis">${a.discovered_printers_json.length} printer(s)</span>` : ''}
            </td>
            <td><span class="badge bg-${isOnline ? 'success' : 'secondary'}">${connLabel}</span></td>
            <td>
              <span class="badge bg-${a.status === 'active' ? 'success' : a.status === 'paused' ? 'warning text-dark' : 'danger'}">${esc(a.status)}</span>
              <div class="small text-muted">${fmtDate(a.last_heartbeat_at)}</div>
            </td>
            <td>
              ${a.status !== 'revoked' && can('agents:write')
              ? `<div class="d-flex gap-1"><button type="button" class="btn btn-sm btn-outline-warning agent-action-btn" data-id="${a.id}" data-action="${a.status === 'paused' ? 'resume' : 'pause'}">${a.status === 'paused' ? 'Resume' : 'Pause'}</button>
                 <button type="button" class="btn btn-sm btn-outline-danger agent-action-btn" data-id="${a.id}" data-action="revoke">Revoke</button></div>`
              : '<span class="text-muted small">Read-only</span>'
            }
            </td>
          </tr>`;
        })
        .join('') || '<tr><td colspan="5" class="text-muted text-center py-3">No remote Counter PC agents registered.</td></tr>';
  }
}

async function openSpoolerModal(printerId) {
  state.currentSpoolerPrinterId = Number(printerId);
  const body = document.getElementById('spoolerModalBody');
  const sm = getModal('spoolerModal');
  if (!body || !sm) return;

  body.innerHTML = '<div class="text-center py-4 text-muted">Querying Windows Print Spooler...</div>';
  sm.show();

  try {
    const data = await api(`/api/admin/printers/${printerId}/spooler`);
    const p = data.printer;
    const jobs = data.jobs || [];

    body.innerHTML = `
      <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
        <div>
          <h5 class="fw-bold mb-0">${esc(p.display_name)}</h5>
          <small class="text-muted">Queue: ${esc(p.windows_printer_name)} &bull; Source: <strong>${esc(data.source)}</strong></small>
        </div>
        ${data.health ? `<span class="badge bg-${data.health.status === 'online' ? 'success' : 'warning text-dark'} fs-6">${esc(data.health.status)}</span>` : ''}
      </div>

      ${data.error ? `<div class="alert alert-warning small">${esc(data.error)}</div>` : ''}

      <div class="d-flex gap-2 flex-wrap mb-3">
        <button type="button" class="btn btn-sm btn-outline-secondary spooler-refresh-btn" data-id="${p.id}">Refresh Queue</button>
        ${can('printers:write') ? `
          <button type="button" class="btn btn-sm btn-success spooler-ctrl-btn" data-id="${p.id}" data-action="set_online">Clear Offline / Bring Online</button>
          <button type="button" class="btn btn-sm btn-warning spooler-ctrl-btn" data-id="${p.id}" data-action="pause">Pause Spooler</button>
          <button type="button" class="btn btn-sm btn-outline-success spooler-ctrl-btn" data-id="${p.id}" data-action="resume">Resume Spooler</button>
          <button type="button" class="btn btn-sm btn-danger spooler-ctrl-btn" data-id="${p.id}" data-action="purge">Purge All OS Jobs</button>
          <button type="button" class="btn btn-sm btn-outline-dark spooler-defaults-btn" data-id="${p.id}">Sync Driver Defaults</button>
        ` : ''}
      </div>

      <h6 class="fw-bold">Active OS Spooler Jobs (${jobs.length})</h6>
      <div class="table-responsive">
        <table class="table table-sm align-middle mb-0">
          <thead><tr><th>Spool ID</th><th>Document</th><th>User</th><th>Status</th><th>Pages</th><th>Action</th></tr></thead>
          <tbody>
            ${jobs.map((j) => `
              <tr>
                <td>#${esc(j.Id)}</td>
                <td>${esc(j.DocumentName)}</td>
                <td>${esc(j.UserName)}</td>
                <td><span class="badge bg-info text-dark">${esc(j.JobStatus)}</span></td>
                <td>${esc(j.PagesPrinted ?? 0)} / ${esc(j.TotalPages ?? '-')}</td>
                <td>${can('printers:write') ? `<button type="button" class="btn btn-sm btn-outline-danger spooler-cancel-job-btn" data-id="${p.id}" data-jid="${esc(j.Id)}">Cancel</button>` : '-'}</td>
              </tr>
            `).join('') || '<tr><td colspan="6" class="text-muted text-center py-3">Windows Spooler queue is empty.</td></tr>'}
          </tbody>
        </table>
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<div class="alert alert-danger">${esc(err.message)}</div>`;
  }
}

function populatePrinterModal(printerObj = null) {
  const pm = getModal('printerModal');
  const form = document.getElementById('printerForm');
  if (!pm || !form) return;
  form.reset();
  const isEdit = Boolean(printerObj && printerObj.id);
  document.getElementById('printerModalTitle').textContent = isEdit
    ? `Edit Printer Setup — ${printerObj.display_name}`
    : 'Add Printer & Print Setup';

  document.getElementById('pId').value = isEdit ? String(printerObj.id) : '';
  document.getElementById('pCode').value = printerObj?.printer_code || '';
  document.getElementById('pDisplayName').value = printerObj?.display_name || '';
  document.getElementById('pWindowsName').value = printerObj?.windows_printer_name || '';
  document.getElementById('pDriverName').value = printerObj?.driver_name || '';
  document.getElementById('pPortName').value = printerObj?.port_name || '';
  document.getElementById('pType').value = printerObj?.printer_type || 'all';

  const papers = new Set(printerObj?.supported_paper_sizes || ['A4', 'Letter']);
  document.querySelectorAll('.p-paper-chk').forEach((chk) => {
    chk.checked = papers.has(chk.value);
  });

  document.getElementById('pSupportsColor').checked = Boolean(printerObj?.supports_color);
  document.getElementById('pSupportsDuplex').checked = Boolean(printerObj?.supports_duplex);
  document.getElementById('pIsDefault').checked = Boolean(printerObj?.is_default);
  document.getElementById('pIsEnabled').checked = printerObj ? Boolean(printerObj.is_enabled) : true;

  const prof = printerObj?.capabilities_json?.printProfile || {};
  document.getElementById('pProfScaling').value = prof.scaling || 'fit';
  document.getElementById('pProfOrientation').value = prof.orientation || 'auto';
  document.getElementById('pProfDuplexBinding').value = prof.duplexBinding || 'duplexlong';
  document.getElementById('pProfTray').value = prof.paperTray || '';
  document.getElementById('pProfDpi').value = prof.dpiQuality || '';
  document.getElementById('pProfCollate').checked = prof.collate !== false;
  document.getElementById('pProfNotes').value = prof.notes || '';
  const ignoreOfflineEl = document.getElementById('pIgnoreOffline');
  if (ignoreOfflineEl) ignoreOfflineEl.checked = Boolean(prof.ignoreOfflineStatus);
  pm.show();
}

// ============================================================================
// PAGE: BARCODE STUDIO
// ============================================================================

async function loadBarcodesPage() {
  const [pData, bData, printersData] = await Promise.all([
    api('/api/admin/pricing'),
    api('/api/admin/barcodes'),
    api('/api/admin/printers'),
  ]);

  state.pricingRules = pData.pricing || [];
  const shopRow = (pData.settings || []).find((x) => x.setting_key === 'shop_name');
  if (shopRow) state.shopName = shopRow.setting_value || 'RMSoftSpeed';

  state.printersById.clear();
  for (const p of printersData.printers || []) state.printersById.set(Number(p.id), p);

  const bcSelect = document.getElementById('bcPrinterSelect');
  if (bcSelect) {
    const prevVal = bcSelect.value;
    bcSelect.innerHTML =
      '<option value="">Auto-select compatible printer</option>' +
      (printersData.printers || [])
        .map(
          (p) => `<option value="${p.id}">${esc(p.display_name)} (${esc(p.printer_type.toUpperCase())}${p.is_enabled ? '' : ' - DISABLED'})</option>`
        )
        .join('');
    if (prevVal) bcSelect.value = prevVal;
  }

  state.barcodesList = bData.barcodes || [];
  renderBarcodesTable();
  updateBarcodeRateHint();
}

function renderBarcodesTable(barcodes = null) {
  if (Array.isArray(barcodes)) {
    state.barcodesList = barcodes;
  }

  const searchVal = (document.getElementById('barcodeSearchInput')?.value || '').trim().toLowerCase();
  const typeFilter = document.getElementById('filterBarcodeType')?.value || '';
  const statusFilter = document.getElementById('filterBarcodeStatus')?.value || '';

  const filtered = (state.barcodesList || []).filter((b) => {
    if (typeFilter && b.barcode_type !== typeFilter) return false;
    if (statusFilter === 'active' && !b.is_active) return false;
    if (statusFilter === 'inactive' && b.is_active) return false;
    if (searchVal) {
      const hay = [
        b.barcode_code,
        b.title,
        b.description,
        b.printer_name,
        b.original_filename,
        b.paper_size,
        b.color_mode,
        b.custom_unit_price,
        b.fixed_amount,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(searchVal)) return false;
    }
    return true;
  });

  state.barcodesById.clear();
  for (const b of state.barcodesList || []) state.barcodesById.set(Number(b.id), b);

  const body = document.getElementById('barcodesTableBody');
  if (!body) return;

  body.innerHTML =
    filtered
      .map((b) => {
        const rateText = b.fixed_amount
          ? `Fixed ₹${esc(b.fixed_amount)}`
          : `₹${esc(b.custom_unit_price || b.rule_unit_price || '-')} / ${b.rule_pricing_unit === 'per_sheet' ? 'sheet' : 'page'}`;
        const uses = b.max_uses ? `${b.use_count}/${b.max_uses}` : `${b.use_count}/∞`;
        return `<tr>
          <td><code class="fw-bold">${esc(b.barcode_code)}</code></td>
          <td>
            <div class="fw-bold">${esc(b.title)}</div>
            <small class="text-muted">${b.barcode_type === 'preloaded_job' ? `Preloaded PDF (${esc(b.original_filename || '-')}, ${b.total_pages || '?'}p)` : 'Pricing Preset Pass'}</small>
          </td>
          <td class="small">
            <div>${esc(b.paper_size)} &bull; ${esc(b.color_mode.toUpperCase())} &bull; ${esc(b.sides)} &bull; ${b.copies}x</div>
            <strong>${rateText}</strong> ${b.auto_print_on_pay ? '<span class="badge bg-success-subtle text-success">Auto-Print</span>' : ''}
          </td>
          <td class="small">${esc(b.printer_name || 'Auto-match')}</td>
          <td class="small">${b.scan_count} scans / <strong>${uses}</strong> paid</td>
          <td>
            <span class="badge bg-${b.is_active ? 'success' : 'secondary'}">${b.is_active ? 'Active' : 'Disabled'}</span>
          </td>
          <td>
            <div class="btn-group btn-group-sm">
              <button type="button" class="btn btn-outline-dark view-sticker-btn" data-id="${b.id}">Sticker / QR</button>
              ${can('barcodes:write') ? `
                <button type="button" class="btn btn-outline-secondary toggle-barcode-btn" data-id="${b.id}">${b.is_active ? 'Disable' : 'Enable'}</button>
                <button type="button" class="btn btn-outline-danger delete-barcode-btn" data-id="${b.id}">Delete</button>
              ` : ''}
            </div>
          </td>
        </tr>`;
      })
      .join('') || '<tr><td colspan="7" class="text-muted text-center py-3">No matching scan-to-print barcodes found.</td></tr>';
}

function updateBarcodeRateHint() {
  const hint = document.getElementById('bcRatePreviewHint');
  if (!hint) return;
  const paper = document.getElementById('bcPaperSize').value;
  const mode = document.getElementById('bcColorMode').value;
  const sides = document.getElementById('bcSides').value;
  const custom = document.getElementById('bcCustomUnitPrice').value.trim();
  const fixed = document.getElementById('bcFixedAmount').value.trim();
  if (fixed) {
    const mStr = mode === 'all' ? 'Any Color/BW' : mode.toUpperCase();
    const sStr = sides === 'all' ? 'Any Side' : sides;
    hint.textContent = `Customer pays fixed total: ₹${fixed} (incl. GST) -> Auto-prints on ${paper} ${mStr} (${sStr})`;
    return;
  }
  if (custom) {
    hint.textContent = `Custom unit override: ₹${custom} per page/sheet (+ GST if enabled)`;
    return;
  }
  if (mode === 'all' || sides === 'all') {
    hint.textContent = `Flexible mode: Standard shop rates apply based on customer choice (${paper} • ${mode === 'all' ? 'All Colors' : mode.toUpperCase()} • ${sides === 'all' ? 'All Sides' : sides})`;
    return;
  }
  const rule = state.pricingRules.find(
    (r) => r.paper_size === paper && r.color_mode === mode && r.sides === sides && r.is_active
  );
  if (rule) {
    hint.textContent = `Active pricing rule: ₹${rule.unit_price} / ${rule.pricing_unit === 'per_sheet' ? 'sheet' : 'page'} (${paper} ${mode.toUpperCase()} ${sides})`;
  } else {
    hint.textContent = `Warning: No active pricing rule found for ${paper} ${mode.toUpperCase()} (${sides})`;
  }
}

function openStickerModal(b) {
  const sm = getModal('stickerModal');
  if (!sm) return;
  const scanUrl = b.scanUrl || `${window.location.origin}/scan.html?code=${encodeURIComponent(b.barcode_code)}`;
  state.currentStickerScanUrl = scanUrl;

  document.getElementById('stShopBadge').textContent = state.shopName || 'RMSoftSpeed SELF-SERVICE';
  document.getElementById('stTitle').textContent = b.title;
  document.getElementById('stDesc').textContent =
    b.description ||
    (b.barcode_type === 'preloaded_job'
      ? `Document: ${b.original_filename || 'Ready PDF'} (${b.printable_pages || b.total_pages || '-'} pages)`
      : 'Upload PDF after scanning QR / Barcode');

  const colorDisplay = b.color_mode === 'all' ? 'Any Color/BW' : b.color_mode.toUpperCase();
  const sidesDisplay = b.sides === 'all' ? 'Single/Double' : b.sides;
  const priceLine = b.fixed_amount
    ? `Total Payable: ₹${b.fixed_amount} • ${b.paper_size} ${colorDisplay} (${sidesDisplay})`
    : `Rate: ₹${b.custom_unit_price || b.rule_unit_price || '-'} / ${b.rule_pricing_unit === 'per_sheet' ? 'sheet' : 'page'} • ${b.paper_size} ${colorDisplay} (${sidesDisplay})`;
  document.getElementById('stPriceBadge').textContent = priceLine;

  if (window.QRCode) {
    new window.QRCode(document.getElementById('stQrImgWrap'), { text: scanUrl, width: 170 });
  }
  document.getElementById('btnDownloadQrPng').href = `/api/qr.png?text=${encodeURIComponent(scanUrl)}&width=420`;
  document.getElementById('btnDownloadQrPng').download = `${b.barcode_code}-qr.png`;
  document.getElementById('btnOpenScanUrl').href = scanUrl;

  if (window.JsBarcode) {
    window.JsBarcode('#stBarcodeSvg', b.barcode_code, {
      format: 'CODE128',
      lineColor: '#0f172a',
      width: 2.2,
      height: 58,
      displayValue: true,
      fontSize: 15,
    });
  }

  sm.show();
}

// ============================================================================
// PAGE: PRICING RULES & LIVE SIMULATOR
// ============================================================================

async function loadPricingPage() {
  const pData = await api('/api/admin/pricing');
  state.pricingRules = pData.pricing || [];

  document.getElementById('pricingTableBody').innerHTML = pData.pricing
    .map(
      (r) => `<tr data-rule-id="${r.id}">
        <td class="fw-bold">${esc(r.paper_size)}</td>
        <td><span class="badge bg-${r.color_mode === 'color' ? 'info text-dark' : 'dark'}">${esc(r.color_mode.toUpperCase())}</span></td>
        <td class="text-capitalize">${esc(r.sides)}</td>
        <td>
          <select class="form-select form-select-sm pr-unit" style="min-width:105px">
            <option value="per_page" ${r.pricing_unit === 'per_page' ? 'selected' : ''}>Per Page</option>
            <option value="per_sheet" ${r.pricing_unit === 'per_sheet' ? 'selected' : ''}>Per Sheet</option>
          </select>
        </td>
        <td><input type="text" class="form-control form-control-sm pr-price" value="${esc(r.unit_price)}" style="width:86px" /></td>
        <td><input type="text" class="form-control form-control-sm pr-min" value="${esc(r.min_order_amount)}" style="width:80px" /></td>
        <td><input type="text" class="form-control form-control-sm pr-disc" value="${esc(r.discount_percent)}" style="width:70px" /></td>
        <td><input type="checkbox" class="form-check-input pr-active" ${r.is_active ? 'checked' : ''} /></td>
        <td>${can('pricing:write') ? '<button type="button" class="btn btn-sm btn-primary save-pricing-btn text-nowrap">Save</button>' : '-'}</td>
      </tr>`
    )
    .join('');

  runPriceSimulation().catch(() => { });
}

async function runPriceSimulation() {
  const box = document.getElementById('simResultBox');
  if (!box) return;
  box.innerHTML = loadingBlockHtml('Calculating...');
  try {
    const data = await api('/api/print/calculate-price', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        totalPdfPages: Number(document.getElementById('simPages').value || 1),
        copies: Number(document.getElementById('simCopies').value || 1),
        paperSize: document.getElementById('simPaper').value,
        colorMode: document.getElementById('simMode').value,
        sides: document.getElementById('simSides').value,
        pageRangeSpec: 'all',
      }),
    });
    const b = data.breakdown;
    const compat = data.printerCompatibility;
    box.innerHTML = `
      <div class="d-flex justify-content-between mb-1">
        <span class="text-muted">Subtotal (${b.billableUnits} units @ ₹${esc(b.unitPrice)})</span>
        <span class="fw-semibold">₹${esc(b.subtotalAmount)}</span>
      </div>
      ${Number(b.discountAmount || 0) > 0 ? `<div class="d-flex justify-content-between mb-1 text-success"><span>Discount</span><span>-₹${esc(b.discountAmount)}</span></div>` : ''}
      ${Number(b.minOrderAdjustment || 0) > 0 ? `<div class="d-flex justify-content-between mb-1 text-muted"><span>Minimum Order Adjustment</span><span>+₹${esc(b.minOrderAdjustment)}</span></div>` : ''}
      <div class="d-flex justify-content-between mb-2">
        <span class="text-muted">GST (${esc(b.gstRatePercent)}%)</span>
        <span class="fw-semibold">₹${esc(b.gstAmount)}</span>
      </div>
      <div class="d-flex justify-content-between align-items-center pt-2 border-top">
        <span class="fw-bold">Customer Pays</span>
        <span class="fs-5 fw-bold text-primary">₹${esc(b.totalAmount)}</span>
      </div>
      <div class="mt-2 small fw-semibold ${compat.available ? 'text-success' : 'text-danger'}">${compat.available ? `✓ Ready Printer: ${esc(compat.printer?.displayName)}` : `⚠ ${esc(compat.message)}`}</div>
    `;
  } catch (err) {
    box.innerHTML = `<span class="text-danger">${esc(err.message)}</span>`;
  }
}

// ============================================================================
// PAGE: PAYMENT GATEWAY SETUP (RAZORPAY & COUNTER UPI)
// ============================================================================

async function loadGatewayPage() {
  const gwData = await api('/api/admin/settings/payment');
  if (!gwData) return;
  const r = gwData.razorpay;
  const u = gwData.upi;
  document.getElementById('gwKeyId').value = r.keyId || '';
  document.getElementById('gwKeySecret').value = '';
  document.getElementById('gwKeySecret').placeholder = r.hasKeySecret ? 'Configured (leave blank to keep)' : 'Enter Razorpay Key Secret';
  document.getElementById('gwWebhookSecret').value = '';
  document.getElementById('gwWebhookSecret').placeholder = r.hasWebhookSecret ? 'Configured (leave blank to keep)' : 'Enter Webhook Secret';
  document.getElementById('gwWebhookUrl').value = r.webhookUrl || `${window.location.origin}/api/payment/webhook`;
  const badge = document.getElementById('gwModeBadge');
  badge.textContent = r.configured ? `${String(r.mode).toUpperCase()} (${r.source})` : 'CASH ONLY / KEYS NOT SET';
  badge.className = `badge ${r.mode === 'live' ? 'bg-success' : r.configured ? 'bg-primary' : 'bg-warning text-dark'}`;

  const cashEl = document.getElementById('gwCashEnabled');
  if (cashEl) cashEl.checked = gwData.cash?.enabled !== false;
  document.getElementById('gwUpiEnabled').checked = Boolean(u.enabled);
  document.getElementById('gwUpiVpa').value = u.vpa || '';
  document.getElementById('gwUpiMerchant').value = u.merchantName || 'RMSoftSpeed';
}

// ============================================================================
// PAGE: SHOP, TAX & RETENTION SETTINGS
// ============================================================================

async function loadSettingsPage() {
  const formEl = document.getElementById('settingsForm');
  if (formEl && !formEl.children.length) {
    formEl.innerHTML = `<div class="col-12">${loadingBlockHtml('Loading shop & GST settings...')}</div>`;
  }
  const pData = await api('/api/admin/pricing');
  const settingsMap = new Map((pData.settings || []).map((s) => [s.setting_key, s]));
  const shopRow = settingsMap.get('shop_name');
  if (shopRow) state.shopName = shopRow.setting_value || 'RMSoftSpeed';

  const groups = [
    {
      num: '1',
      title: 'Shop Identity & Invoice Header',
      subtitle: 'Printed on customer GST invoices, barcode stickers, and kiosk welcome screens',
      keys: [
        { key: 'shop_name', label: 'Shop Display Name', hint: 'Shown across kiosk, scan UI & invoices' },
        { key: 'shop_tagline', label: 'Shop Tagline', hint: 'Short subtitle on receipts' },
        { key: 'shop_address', label: 'Shop Address', hint: 'Printed on PDF tax invoices' },
        { key: 'shop_gstin', label: 'GSTIN (Optional)', hint: 'Leave empty if unregistered' },
      ],
    },
    {
      num: '2',
      title: 'Tax (GST) & Global Discounts',
      subtitle: 'Applied automatically to kiosk uploads and scan-to-print bills (set 0 to disable)',
      keys: [
        { key: 'gst_enabled', label: 'Charge GST on Print Orders', hint: 'Enable/disable GST line on customer bill' },
        { key: 'gst_rate_percent', label: 'GST Rate (%)', hint: 'e.g. 18 or 12 or 0' },
        { key: 'global_min_order_amount', label: 'Minimum Order Bill (₹)', hint: 'Set 0.00 for no minimum order' },
        { key: 'global_discount_percent', label: 'Global Discount (%)', hint: 'Set 0.00 for standard rates' },
      ],
    },
    {
      num: '3',
      title: 'Kiosk Safety Limits & Automatic Cleanup',
      subtitle: 'Keeps kiosk ready for the next customer and removes old PDF uploads automatically',
      keys: [
        { key: 'kiosk_idle_timeout_seconds', label: 'Kiosk Auto-Reset Timer (sec)', hint: 'Resets screen if customer walks away (e.g. 90)' },
        { key: 'max_pdf_size_mb', label: 'Max PDF Upload Size (MB)', hint: 'Maximum file size allowed per upload' },
        { key: 'max_copies', label: 'Max Copies Per Order', hint: 'Safety cap per single print order' },
        { key: 'unpaid_retention_minutes', label: 'Delete Unpaid Files After (min)', hint: 'Abandoned uploads cleanup timer' },
        { key: 'paid_retention_hours', label: 'Keep Paid PDFs for Reprint (hours)', hint: 'How long staff can reprint a paid order' },
      ],
    },
  ];

  const canWrite = can('settings:write');
  const renderField = (item) => {
    const s = settingsMap.get(item.key);
    if (!s) return '';
    const helpText = item.hint || s.description || s.setting_key;
    if (s.value_type === 'boolean') {
      const checked = String(s.setting_value).toLowerCase() === 'true';
      return `<div class="col-md-4 d-flex align-items-center">
        <div class="form-check form-switch mt-2">
          <input id="set_${esc(s.setting_key)}" type="checkbox" class="form-check-input setting-input" data-key="${esc(s.setting_key)}" data-type="boolean" ${checked ? 'checked' : ''} ${canWrite ? '' : 'disabled'} />
          <label class="form-check-label small fw-bold" for="set_${esc(s.setting_key)}">${esc(item.label)}</label>
          <div class="form-text">${esc(helpText)}</div>
        </div>
      </div>`;
    }
    return `<div class="col-md-4">
      <label class="form-label small fw-bold" for="set_${esc(s.setting_key)}">${esc(item.label)}</label>
      <input id="set_${esc(s.setting_key)}" type="text" class="form-control setting-input" data-key="${esc(s.setting_key)}" value="${esc(s.setting_value)}" ${canWrite ? '' : 'readonly'} />
      <div class="form-text">${esc(helpText)}</div>
    </div>`;
  };

  document.getElementById('settingsForm').innerHTML =
    groups
      .map(
        (g) => `<div class="col-12">
          <div class="ad-panel">
            <div class="ad-step-header">
              <span class="ad-step-num">${esc(g.num)}</span>
              <div>
                <h5 class="fw-bold mb-0">${esc(g.title)}</h5>
                <small class="text-muted">${esc(g.subtitle)}</small>
              </div>
            </div>
            <div class="row g-3">${g.keys.map(renderField).join('')}</div>
          </div>
        </div>`
      )
      .join('') +
    (canWrite
      ? `<div class="col-12 d-flex justify-content-end"><button type="submit" class="btn btn-primary btn-lg fw-bold px-4">Save Shop, GST &amp; Retention Settings</button></div>`
      : '');
}

// ============================================================================
// PAGE: PAYMENTS, COUNTER UPI APPROVALS & WEBHOOKS
// ============================================================================

async function loadPayments({ silent = false } = {}) {
  const payTbody = document.getElementById('paymentsTableBody');
  if (!silent && payTbody && !payTbody.children.length) {
    payTbody.innerHTML = `<tr><td colspan="6" class="text-center py-4">${loadingBlockHtml('Loading payments...')}</td></tr>`;
  }
  const data = await api('/api/admin/payments');
  state.paymentsList = data.payments || [];

  state.paymentsById.clear();
  const pendingCounter = [];
  let paidCount = 0;
  let paidPaise = 0;
  for (const p of state.paymentsList) {
    state.paymentsById.set(Number(p.id), p);
    let raw = p.raw_payload_json;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = {}; }
    }
    const isUnconfirmedCash =
      p.method === 'cash_counter' && p.status === 'captured' && raw?.counterCashConfirmed === false;
    if (['upi_counter', 'cash_counter'].includes(p.method) && (p.status === 'created' || isUnconfirmedCash)) {
      pendingCounter.push(p);
    }
    if (p.status === 'captured') {
      paidCount += 1;
      paidPaise += Math.round(Number(p.amount || 0) * 100);
    }
  }

  const summaryBadge = document.getElementById('paySummaryBadge');
  if (summaryBadge) {
    summaryBadge.textContent = `${paidCount} Paid • ₹${(paidPaise / 100).toFixed(2)}`;
  }

  const cpPanel = document.getElementById('counterApprovalsPanel');
  const cpEmpty = document.getElementById('counterEmptyNotice');
  const cpList = document.getElementById('counterApprovalsList');
  if (pendingCounter.length > 0) {
    cpPanel?.classList.remove('d-none');
    cpEmpty?.classList.add('d-none');
    cpList.innerHTML = pendingCounter
      .map((p) => {
        let raw = p.raw_payload_json;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch { raw = {}; }
        }
        const isCash = p.method === 'cash_counter';
        const isAutoPrinted = raw?.autoPrinted === true;
        const modeBadge = isCash
          ? `<span class="badge bg-success">CASH AT COUNTER</span>${isAutoPrinted ? ' <span class="badge bg-info text-dark">AUTO-PRINTED</span>' : ''}`
          : '<span class="badge bg-primary">UPI QR COUNTER</span>';
        const tokenDisplay = p.order_number || raw?.cashCode || '-';
        const refLine = isCash
          ? `Token: <span class="badge bg-dark fs-6 font-monospace-sm ms-1">${esc(tokenDisplay)}</span>${isAutoPrinted ? ' <span class="badge bg-success-subtle text-success border border-success-subtle ms-1">Auto-Printing</span>' : ''}`
          : `Token: <span class="badge bg-dark fs-6 font-monospace-sm ms-1">${esc(tokenDisplay)}</span> &bull; Claimed UTR: <code class="fs-6">${esc(raw?.utr || 'Awaiting UTR')}</code>`;
        const approveLabel = isCash
          ? (isAutoPrinted ? 'Confirm Cash Received' : 'Confirm Cash Received &amp; Print')
          : 'Approve UPI &amp; Print';
        const orderRef = p.order_number || p.order_uuid;
        return `<div class="col-md-6">
          <div class="ad-counter-card h-100 d-flex flex-column justify-content-between">
            <div>
              <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
                <div class="d-flex align-items-center gap-2 flex-wrap">
                  ${modeBadge}
                  <a href="#" class="fw-bold text-decoration-none open-order-link" data-ref="${esc(orderRef)}">${esc(p.order_number || `Order ${p.order_uuid.slice(0, 8)}`)}</a>
                </div>
                <span class="badge bg-dark fs-5">₹${esc(p.amount)}</span>
              </div>
              <div class="small mb-3">
                <div class="mb-1">Customer: <strong>${esc(p.customer_name || 'Walk-in Customer')}</strong>${p.customer_phone ? ` (${esc(p.customer_phone)})` : ''}</div>
                <div>${refLine}</div>
              </div>
            </div>
            <div class="d-flex gap-2 flex-wrap">
              ${can('payments:approve')
            ? `<button type="button" class="btn btn-success fw-bold flex-fill approve-counter-btn" data-id="${p.id}">${approveLabel}</button>`
            : '<span class="small text-muted">Requires Admin / Super Admin approval</span>'}
              <button type="button" class="btn btn-outline-secondary open-order-link" data-ref="${esc(orderRef)}">Inspect Order</button>
            </div>
          </div>
        </div>`;
      })
      .join('');
  } else {
    cpPanel?.classList.add('d-none');
    cpEmpty?.classList.remove('d-none');
    if (cpList) cpList.innerHTML = '';
  }

  renderPaymentsTable();

  const whBadge = document.getElementById('webhookCountBadge');
  const webhooks = data.webhooks || [];
  if (whBadge) whBadge.textContent = String(webhooks.length);

  document.getElementById('webhooksTableBody').innerHTML =
    webhooks
      .map(
        (w) => `<tr>
          <td><code class="small">${esc(w.event_id)}</code></td>
          <td class="small">${esc(w.event_type)}</td>
          <td><code class="small">${esc(w.razorpay_order_id || '-')}</code></td>
          <td><span class="badge bg-${w.signature_valid ? 'success' : 'danger'}">${w.signature_valid ? 'Valid' : 'Invalid'}</span></td>
          <td class="small">${esc(w.processing_status)}</td>
          <td class="small text-danger">${esc(w.error_message || '')}</td>
          <td class="small text-muted">${fmtDate(w.processed_at)}</td>
        </tr>`
      )
      .join('') || '<tr><td colspan="7" class="text-muted text-center py-3">No Razorpay webhook events recorded yet.</td></tr>';
}

function renderPaymentsTable() {
  const statusFilter = document.getElementById('filterPayTxStatus')?.value || '';
  const searchVal = (document.getElementById('paySearchInput')?.value || '').trim().toLowerCase();
  const chip = state.payChip || 'all';

  document.querySelectorAll('.pay-quick-chip').forEach((btn) => {
    const active = btn.dataset.chip === chip;
    const c = btn.dataset.chip;
    if (c === 'pending') {
      btn.className = `btn btn-sm ad-filter-chip pay-quick-chip ${active ? 'btn-warning text-dark fw-bold' : 'btn-outline-warning text-dark'}`;
    } else if (c === 'failed') {
      btn.className = `btn btn-sm ad-filter-chip pay-quick-chip ${active ? 'btn-danger' : 'btn-outline-danger'}`;
    } else {
      btn.className = `btn btn-sm ad-filter-chip pay-quick-chip ${active ? 'btn-primary' : 'btn-outline-secondary'}`;
    }
  });

  const filtered = state.paymentsList.filter((p) => {
    let raw = p.raw_payload_json;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = {}; }
    }
    const isCounterPending =
      ['upi_counter', 'cash_counter'].includes(p.method) &&
      (p.status === 'created' || (p.method === 'cash_counter' && p.status === 'captured' && raw?.counterCashConfirmed === false));

    if (statusFilter) {
      if (statusFilter === 'created') {
        if (!isCounterPending && p.status !== 'created') return false;
      } else if (p.status !== statusFilter) {
        return false;
      }
    }

    if (chip === 'pending' && !isCounterPending && p.status !== 'created') return false;
    if (chip === 'captured' && p.status !== 'captured') return false;
    if (chip === 'failed' && p.status !== 'failed') return false;
    if (chip === 'cash' && p.method !== 'cash_counter') return false;
    if (chip === 'online' && ['cash_counter', 'upi_counter'].includes(p.method)) return false;

    if (searchVal) {
      const methodStr = p.method === 'cash_counter' ? 'cash counter' : p.method === 'upi_counter' ? 'upi counter' : 'razorpay online';
      const hay = [
        p.order_number,
        p.order_uuid,
        p.customer_name,
        p.customer_phone,
        p.razorpay_payment_id,
        p.razorpay_order_id,
        p.amount != null ? String(p.amount) : '',
        p.status,
        methodStr,
        raw?.cashCode,
        raw?.utr,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(searchVal)) return false;
    }
    return true;
  });

  document.getElementById('paymentsTableBody').innerHTML =
    filtered
      .map((p) => {
        let raw = p.raw_payload_json;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch { raw = {}; }
        }
        const tokenRef = p.order_number || raw?.cashCode || '';
        const extraRef = raw?.utr
          ? `UTR: ${raw.utr}`
          : p.razorpay_payment_id && !String(p.razorpay_payment_id).startsWith('counter_')
            ? p.razorpay_payment_id
            : '';
        const shortRef = [tokenRef ? `Token: ${tokenRef}` : '', extraRef].filter(Boolean).join(' • ');
        const methodBadge =
          p.method === 'cash_counter'
            ? '<span class="badge bg-success-subtle text-success-emphasis">Cash Counter</span>'
            : p.method === 'upi_counter'
              ? '<span class="badge bg-primary-subtle text-primary-emphasis">UPI Counter</span>'
              : '<span class="badge bg-light text-dark border">Razorpay</span>';
        const isCounterPending = ['upi_counter', 'cash_counter'].includes(p.method) && (p.status === 'created' || (p.method === 'cash_counter' && p.status === 'captured' && raw?.counterCashConfirmed === false));
        const isCounterRecord = ['upi_counter', 'cash_counter'].includes(p.method);
        const isRzpPending = !isCounterRecord && ['created', 'authorized'].includes(p.status);
        const timeStr = fmtDate(p.verified_at || p.created_at);
        const cashDueBadge = p.method === 'cash_counter' && p.status === 'captured' && raw?.counterCashConfirmed === false
          ? ' <span class="badge bg-warning text-dark ms-1">Cash Due</span>'
          : p.method === 'cash_counter' && p.status === 'captured' && raw?.counterCashConfirmed === true
            ? ' <span class="badge bg-success-subtle text-success ms-1">Received</span>'
            : '';
        return `<tr>
          <td>
            <a href="#" class="fw-bold open-order-link text-decoration-none" data-ref="${esc(p.order_number || p.order_uuid)}">${esc(p.order_number || p.order_uuid.slice(0, 8))}</a>
            <div class="small text-muted">${esc(p.customer_name || 'Walk-in')}${p.customer_phone ? ` &bull; ${esc(p.customer_phone)}` : ''}</div>
          </td>
          <td>
            <div>${methodBadge}</div>
            ${shortRef ? `<code class="small text-dark">${esc(shortRef)}</code>` : ''}
          </td>
          <td class="fw-bold">₹${esc(p.amount)}</td>
          <td>${fmtPaymentBadge(p.status)}${cashDueBadge}</td>
          <td class="small text-muted text-nowrap">${timeStr}</td>
          <td>
            ${isCounterPending && can('payments:approve')
            ? `<button type="button" class="btn btn-sm btn-success fw-semibold approve-counter-btn text-nowrap" data-id="${p.id}">${p.method === 'cash_counter' ? (raw?.autoPrinted ? 'Confirm Cash' : 'Confirm &amp; Print') : 'Approve UPI'}</button>`
            : isRzpPending && can('payments:approve')
              ? `<button type="button" class="btn btn-sm btn-outline-primary reconcile-btn text-nowrap" data-id="${p.id}">Check Status</button>`
              : p.status === 'captured' && p.razorpay_payment_id && !String(p.razorpay_payment_id).startsWith('counter_') && can('payments:refund')
                ? `<button type="button" class="btn btn-sm btn-outline-danger refund-btn" data-id="${p.id}">Refund</button>`
                : '<span class="text-muted small">-</span>'}
          </td>
        </tr>`;
      })
      .join('') || '<tr><td colspan="6" class="text-muted text-center py-4">No payments match your search or filter.</td></tr>';
}

// ============================================================================
// PAGE: REPORTS & EXPORTS (SUMMARY + DETAILS)
// ============================================================================

function setActiveReportType(type) {
  state.reportType = type === 'details' ? 'details' : 'summary';
  document.querySelectorAll('.rep-type-tab').forEach((tab) => {
    const isMatch = tab.dataset.reportType === state.reportType;
    tab.classList.toggle('active', isMatch);
    tab.classList.toggle('btn-primary', isMatch);
    tab.classList.toggle('btn-outline-primary', !isMatch);
  });
  document.getElementById('reportSummaryView')?.classList.toggle('d-none', state.reportType !== 'summary');
  document.getElementById('reportDetailsView')?.classList.toggle('d-none', state.reportType !== 'details');
}

function renderReportSummary(data) {
  const sum = data.summary || {};
  const pmRows = data.paymentMethodWise || [];
  const monRows = data.monthlySales || [];

  document.getElementById('reportSummaryContent').innerHTML = `
    <div class="col-12">
      <div class="row g-3">
        <div class="col-6 col-lg-3">
          <div class="ad-kpi-card">
            <div class="ad-kpi-label">Paid Orders</div>
            <div class="ad-kpi-val">${esc(sum.orders_count || 0)}</div>
          </div>
        </div>
        <div class="col-6 col-lg-3">
          <div class="ad-kpi-card accent-slate">
            <div class="ad-kpi-label">Pages / Sheets</div>
            <div class="ad-kpi-val">${esc(sum.total_pages || 0)}p / ${esc(sum.total_sheets || 0)}s</div>
          </div>
        </div>
        <div class="col-6 col-lg-3">
          <div class="ad-kpi-card accent-amber">
            <div class="ad-kpi-label">Taxable / GST</div>
            <div class="ad-kpi-val" style="font-size:1.2rem;">₹${esc(sum.total_taxable || '0.00')} <span class="fs-6 text-muted fw-semibold">+ ₹${esc(sum.total_gst || '0.00')}</span></div>
          </div>
        </div>
        <div class="col-6 col-lg-3">
          <div class="ad-kpi-card accent-emerald">
            <div class="ad-kpi-label">Total Revenue</div>
            <div class="ad-kpi-val">₹${esc(sum.total_revenue || '0.00')}</div>
          </div>
        </div>
      </div>
    </div>

    <div class="col-md-4">
      <div class="ad-panel h-100">
        <h6 class="fw-bold mb-3">Payment Method Summary</h6>
        <div class="table-responsive">
          <table class="table table-sm table-hover mb-0">
            <thead><tr><th>Method</th><th class="text-end">Orders</th><th class="text-end">Revenue</th></tr></thead>
            <tbody>${pmRows.map((r) => `<tr><td class="fw-semibold">${esc(r.method_label || r.payment_method)}</td><td class="text-end">${r.orders_count}</td><td class="text-end fw-bold">₹${esc(r.revenue_total)}</td></tr>`).join('') || '<tr><td colspan="3" class="text-muted text-center py-3">No sales data</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="col-md-4">
      <div class="ad-panel h-100">
        <h6 class="fw-bold mb-3">Printer-Wise Sales</h6>
        <div class="table-responsive">
          <table class="table table-sm table-hover mb-0">
            <thead><tr><th>Printer</th><th class="text-end">Orders</th><th class="text-end">Pages</th><th class="text-end">Revenue</th></tr></thead>
            <tbody>${(data.printerWise || []).map((r) => `<tr><td class="fw-semibold">${esc(r.printer_name)}</td><td class="text-end">${r.orders_count}</td><td class="text-end">${r.pages_printed}</td><td class="text-end fw-bold">₹${esc(r.revenue_total)}</td></tr>`).join('') || '<tr><td colspan="4" class="text-muted text-center py-3">No sales data</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="col-md-4">
      <div class="ad-panel h-100">
        <h6 class="fw-bold mb-3">Color vs B&amp;W Summary</h6>
        <div class="table-responsive">
          <table class="table table-sm table-hover mb-0">
            <thead><tr><th>Mode</th><th class="text-end">Orders</th><th class="text-end">Pages</th><th class="text-end">Revenue</th></tr></thead>
            <tbody>${(data.colorVsBw || []).map((r) => `<tr><td><span class="badge bg-${r.color_mode === 'color' ? 'info text-dark' : 'dark'}">${esc(String(r.color_mode || '').toUpperCase())}</span></td><td class="text-end">${r.orders_count}</td><td class="text-end">${r.pages_printed}</td><td class="text-end fw-bold">₹${esc(r.revenue_total)}</td></tr>`).join('') || '<tr><td colspan="4" class="text-muted text-center py-3">No sales data</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    </div>

    ${monRows.length > 0 ? `
    <div class="col-12">
      <div class="ad-panel">
        <h6 class="fw-bold mb-3">Monthly Sales Summary</h6>
        <div class="table-responsive">
          <table class="table table-sm table-hover mb-0">
            <thead><tr><th>Month</th><th class="text-end">Orders</th><th class="text-end">Pages</th><th class="text-end">Sheets</th><th class="text-end">Taxable</th><th class="text-end">GST</th><th class="text-end">Total Revenue</th></tr></thead>
            <tbody>${monRows.map((r) => `<tr><td class="fw-semibold">${esc(fmtMonthOnly(r.sale_month))}</td><td class="text-end">${r.orders_count}</td><td class="text-end">${r.pages_printed}</td><td class="text-end">${r.sheets_used || 0}</td><td class="text-end">₹${esc(r.taxable_total || '0.00')}</td><td class="text-end">₹${esc(r.gst_total || '0.00')}</td><td class="text-end fw-bold text-primary">₹${esc(r.revenue_total)}</td></tr>`).join('')}</tbody>
          </table>
        </div>
      </div>
    </div>` : ''}

    <div class="col-12">
      <div class="ad-panel">
        <h6 class="fw-bold mb-3">Daily Sales Ledger</h6>
        <div class="table-responsive">
          <table class="table table-sm table-hover mb-0">
            <thead><tr><th>Date</th><th class="text-end">Orders</th><th class="text-end">Pages</th><th class="text-end">Sheets</th><th class="text-end">Taxable</th><th class="text-end">GST</th><th class="text-end">Total Revenue</th></tr></thead>
            <tbody>${(data.dailySales || []).map((r) => `<tr><td>${esc(fmtDateOnly(r.sale_date))}</td><td class="text-end">${r.orders_count}</td><td class="text-end">${r.pages_printed}</td><td class="text-end">${r.sheets_used || 0}</td><td class="text-end">₹${esc(r.taxable_total)}</td><td class="text-end">₹${esc(r.gst_total)}</td><td class="text-end fw-bold text-primary">₹${esc(r.revenue_total)}</td></tr>`).join('') || '<tr><td colspan="7" class="text-muted text-center py-3">No sales in selected date range</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderReportDetails() {
  const orders = state.reportData?.detailedOrders || [];
  const search = (document.getElementById('detailsSearchInput')?.value || '').trim().toLowerCase();
  const methodFilter = document.getElementById('detailsMethodFilter')?.value || '';
  const colorFilter = document.getElementById('detailsColorFilter')?.value || '';

  const filtered = orders.filter((o) => {
    if (colorFilter && o.color_mode !== colorFilter) return false;
    if (methodFilter) {
      if (methodFilter === 'razorpay') {
        if (['cash_counter', 'upi_counter'].includes(o.payment_method)) return false;
      } else if (o.payment_method !== methodFilter) {
        return false;
      }
    }
    if (search) {
      const hay = [
        o.order_number,
        o.order_uuid,
        o.customer_name,
        o.customer_phone,
        o.original_filename,
        o.printer_name,
        o.payment_ref,
        o.gateway_order_id,
        o.source_barcode_code,
        o.total_amount != null ? String(o.total_amount) : '',
        o.color_mode,
        o.paper_size,
        o.sides,
        o.order_status,
        o.payment_method,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const totPages = filtered.reduce((a, o) => a + Number(o.printable_pages || 0), 0);
  const totSheets = filtered.reduce((a, o) => a + Number(o.physical_sheets || 0), 0);
  const totTaxable = filtered.reduce((a, o) => a + Number(o.taxable_amount || 0), 0);
  const totGst = filtered.reduce((a, o) => a + Number(o.gst_amount || 0), 0);
  const totRev = filtered.reduce((a, o) => a + Number(o.total_amount || 0), 0);

  const statsEl = document.getElementById('reportDetailsStatsBar');
  if (statsEl) {
    statsEl.innerHTML = `
      <div class="col-6 col-lg-3">
        <div class="ad-kpi-card">
          <div class="ad-kpi-label">Matching Orders</div>
          <div class="ad-kpi-val">${filtered.length}</div>
        </div>
      </div>
      <div class="col-6 col-lg-3">
        <div class="ad-kpi-card accent-slate">
          <div class="ad-kpi-label">Pages / Sheets</div>
          <div class="ad-kpi-val">${totPages}p / ${totSheets}s</div>
        </div>
      </div>
      <div class="col-6 col-lg-3">
        <div class="ad-kpi-card accent-amber">
          <div class="ad-kpi-label">Taxable / GST</div>
          <div class="ad-kpi-val" style="font-size:1.2rem;">₹${totTaxable.toFixed(2)} <span class="fs-6 text-muted fw-semibold">+ ₹${totGst.toFixed(2)}</span></div>
        </div>
      </div>
      <div class="col-6 col-lg-3">
        <div class="ad-kpi-card accent-emerald">
          <div class="ad-kpi-label">Filtered Total</div>
          <div class="ad-kpi-val">₹${totRev.toFixed(2)}</div>
        </div>
      </div>
    `;
  }

  const pageSize = 50;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  state.detailsPage = Math.min(Math.max(1, state.detailsPage), totalPages);
  const start = (state.detailsPage - 1) * pageSize;
  const slice = filtered.slice(start, start + pageSize);

  const tbody = document.getElementById('reportDetailsTableBody');
  if (tbody) {
    tbody.innerHTML =
      slice
        .map((o) => {
          const payBadge =
            o.payment_method === 'cash_counter'
              ? '<span class="badge bg-success-subtle text-success-emphasis">Cash Counter</span>'
              : o.payment_method === 'upi_counter'
                ? '<span class="badge bg-primary-subtle text-primary-emphasis">UPI Counter</span>'
                : `<span class="badge bg-light text-dark border">${esc(o.payment_method_label || 'Razorpay')}</span>`;
          const modeBadge =
            o.color_mode === 'color'
              ? '<span class="badge bg-info text-dark">COLOR</span>'
              : '<span class="badge bg-dark">B&amp;W</span>';
          const orderRef = o.order_number || o.order_uuid;
          return `<tr>
            <td class="small text-muted text-nowrap">${fmtDate(o.paid_at || o.created_at)}</td>
            <td>
              <a href="#" class="fw-bold text-decoration-none open-order-link" data-ref="${esc(orderRef)}">${esc(o.order_number || o.order_uuid.slice(0, 8))}</a>
              <div>${fmtOrderBadge(o.order_status)}</div>
            </td>
            <td class="small">
              <div class="fw-semibold">${esc(o.customer_name || 'Walk-in')}</div>
              ${o.customer_phone ? `<div class="text-muted">${esc(o.customer_phone)}</div>` : ''}
            </td>
            <td class="small">
              <div class="fw-semibold text-truncate" style="max-width:220px;" title="${esc(o.original_filename || '-')}">${esc(o.original_filename || '-')}</div>
              <div class="text-muted">${modeBadge} ${esc(o.paper_size)} &bull; ${esc(o.sides)} &bull; ${o.copies}x &bull; pg:${esc(o.page_range_spec || 'all')}</div>
            </td>
            <td class="small">${esc(o.printer_name || 'Unassigned')}</td>
            <td class="small text-end text-nowrap">${o.printable_pages}p / ${o.physical_sheets}s</td>
            <td class="small">
              <div>${payBadge}</div>
              ${o.payment_ref ? `<code class="small text-muted">${esc(o.payment_ref)}</code>` : ''}
            </td>
            <td class="small text-end">₹${esc(o.taxable_amount)}</td>
            <td class="small text-end">₹${esc(o.gst_amount)}</td>
            <td class="fw-bold text-end text-primary text-nowrap">₹${esc(o.total_amount)}</td>
          </tr>`;
        })
        .join('') || '<tr><td colspan="10" class="text-muted text-center py-4">No matching paid orders found for selected filters.</td></tr>';
  }

  const infoEl = document.getElementById('detailsPaginationInfo');
  if (infoEl) {
    infoEl.textContent = `Page ${state.detailsPage} of ${totalPages} (${filtered.length} matching orders)`;
  }
  const prevBtn = document.getElementById('btnDetailsPrev');
  const nextBtn = document.getElementById('btnDetailsNext');
  if (prevBtn) prevBtn.disabled = state.detailsPage <= 1;
  if (nextBtn) nextBtn.disabled = state.detailsPage >= totalPages;
}

async function loadReports() {
  const summaryEl = document.getElementById('reportSummaryContent');
  if (summaryEl) {
    summaryEl.innerHTML = `<div class="col-12">${loadingBlockHtml('Generating summary & details reports...')}</div>`;
  }
  const fromVal = document.getElementById('repFromDate')?.value || '';
  const toVal = document.getElementById('repToDate')?.value || '';
  const from = fromVal || '2000-01-01';
  const to = toVal || formatLocalYmd(new Date());

  const periodBadge = document.getElementById('repPeriodBadge');
  if (periodBadge) {
    periodBadge.textContent = fromVal || toVal ? `${fromVal || '...'} to ${toVal || '...'}` : 'All Time';
  }

  const data = await api(`/api/admin/reports?type=all&fromDate=${encodeURIComponent(from)}&toDate=${encodeURIComponent(to)}`);
  state.reportData = data;
  state.detailsPage = 1;

  const badge = document.getElementById('detailsCountBadge');
  if (badge) badge.textContent = String((data.detailedOrders || []).length);

  renderReportSummary(data);
  renderReportDetails();
  setActiveReportType(state.reportType);
}

// ============================================================================
// PAGES: STAFF & AUDIT LOGS
// ============================================================================

async function loadStaffPage() {
  if (!can('users:read')) return;
  try {
    const uData = await api('/api/admin/users');
    state.staffList = uData.users || [];
    state.usersById.clear();
    for (const u of state.staffList) state.usersById.set(Number(u.id), u);
    renderStaffTable();
  } catch {
    // Ignore if unauthorized
  }
}

function renderStaffTable() {
  const searchVal = (document.getElementById('staffSearchInput')?.value || '').trim().toLowerCase();
  const roleFilter = document.getElementById('staffRoleFilter')?.value || '';

  const users = (state.staffList || []).filter((u) => {
    if (roleFilter && u.role !== roleFilter) return false;
    if (searchVal) {
      const hay = [u.full_name, u.email, u.role].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(searchVal)) return false;
    }
    return true;
  });

  const body = document.getElementById('usersTableBody');
  if (!body) return;

  body.innerHTML =
    users
      .map((u) => {
        const locked = u.locked_until && new Date(u.locked_until) > new Date();
        return `<tr>
          <td class="fw-bold">${esc(u.full_name)}</td>
          <td class="small">${esc(u.email)}</td>
          <td>${fmtRoleBadge(u.role)}</td>
          <td>
            <span class="badge bg-${u.is_active ? 'success' : 'secondary'}">${u.is_active ? 'Active' : 'Disabled'}</span>
            ${locked ? '<span class="badge bg-danger ms-1">Locked</span>' : ''}
          </td>
          <td class="small text-muted">${fmtDate(u.last_login_at)}</td>
          <td>${can('users:write') ? `<button type="button" class="btn btn-sm btn-outline-primary edit-user-btn" data-id="${u.id}">Edit</button>` : '<span class="text-muted small">-</span>'}</td>
        </tr>`;
      })
      .join('') || '<tr><td colspan="6" class="text-muted text-center py-3">No matching staff accounts found.</td></tr>';
}

function formatAuditCell(col, val) {
  if (val === null || val === undefined || val === '') return '<span class="text-muted">-</span>';
  if (['created_at', 'verified_at'].includes(col)) return `<span class="text-nowrap text-muted">${esc(fmtDate(val))}</span>`;
  if (col === 'amount') return `<strong>₹${esc(val)}</strong>`;
  if (col === 'level') {
    const cls = val === 'error' ? 'danger' : val === 'warn' ? 'warning text-dark' : 'secondary';
    return `<span class="badge bg-${cls}">${esc(val.toUpperCase())}</span>`;
  }
  if (col === 'status') {
    const ok = ['success', 'captured', 'completed', 'active'].includes(String(val).toLowerCase());
    const bad = ['failed', 'error', 'revoked'].includes(String(val).toLowerCase());
    const cls = ok ? 'success' : bad ? 'danger' : 'secondary';
    return `<span class="badge bg-${cls}">${esc(val)}</span>`;
  }
  if (col === 'action' || col === 'event_type') {
    return `<span class="badge bg-light text-dark border font-monospace-sm">${esc(String(val).replace(/_/g, ' '))}</span>`;
  }
  if (col === 'order_number') {
    return `<a href="#" class="fw-semibold text-decoration-none open-order-link" data-ref="${esc(val)}">${esc(val)}</a>`;
  }
  if (col === 'details_json' || col === 'raw_payload_json' || typeof val === 'object') {
    let obj = val;
    if (typeof val === 'string') {
      try { obj = JSON.parse(val); } catch { return esc(val); }
    }
    if (!obj || typeof obj !== 'object') return esc(String(val));
    const entries = Object.entries(obj).slice(0, 4);
    if (entries.length === 0) return '<span class="text-muted">-</span>';
    return entries.map(([k, v]) => `<span class="badge bg-light text-dark border me-1 fw-normal"><strong>${esc(k)}:</strong> ${esc(typeof v === 'object' ? JSON.stringify(v) : String(v))}</span>`).join('');
  }
  return esc(String(val));
}

async function loadAuditPage() {
  if (!can('audit:read')) return;
  document.querySelectorAll('.audit-sub-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.audit === state.auditType);
  });

  const clearBtn = document.getElementById('btnClearAuditLogs');
  if (clearBtn) clearBtn.classList.toggle('d-none', !can('audit:clear'));

  const tableEl = document.getElementById('auditTable');
  if (tableEl) {
    tableEl.innerHTML = `<tbody><tr><td class="text-center py-4">${loadingBlockHtml('Loading audit records...')}</td></tr></tbody>`;
  }

  const data = await api(`/api/admin/audit-logs?type=${encodeURIComponent(state.auditType)}`);
  state.auditLogsList = data.logs || [];
  renderAuditTable();
}

function renderAuditTable() {
  const tableEl = document.getElementById('auditTable');
  if (!tableEl) return;

  const searchVal = (document.getElementById('auditSearchInput')?.value || '').trim().toLowerCase();
  const allRows = state.auditLogsList || [];

  const rows = searchVal
    ? allRows.filter((r) => {
      const hay = Object.values(r)
        .map((v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '')))
        .join(' ')
        .toLowerCase();
      return hay.includes(searchVal);
    })
    : allRows;

  if (rows.length === 0) {
    tableEl.innerHTML = `<tbody><tr><td class="text-muted text-center py-4">No log records found${searchVal ? ' matching search' : ' for this category'}.</td></tr></tbody>`;
    return;
  }

  const COLUMN_PRESETS = {
    admin: ['created_at', 'full_name', 'action', 'entity_type', 'status', 'details_json'],
    login: ['created_at', 'full_name', 'email', 'action', 'status', 'ip_address'],
    reprint: ['created_at', 'order_number', 'approved_by_name', 'reason', 'status'],
    payment: ['created_at', 'order_number', 'method', 'amount', 'status', 'verification_source'],
    print_failures: ['created_at', 'order_number', 'printer_name', 'event_type', 'level', 'message'],
  };

  const LABELS = {
    created_at: 'Time',
    full_name: 'Staff Member',
    email: 'Email',
    action: 'Action',
    entity_type: 'Target',
    status: 'Status',
    details_json: 'Details',
    ip_address: 'IP Address',
    order_number: 'Order #',
    approved_by_name: 'Approved By',
    reason: 'Reason',
    method: 'Method',
    amount: 'Amount',
    verification_source: 'Verified By',
    printer_name: 'Printer',
    event_type: 'Event',
    level: 'Severity',
    message: 'Message',
  };

  const presetCols = (COLUMN_PRESETS[state.auditType] || []).filter((c) => Object.prototype.hasOwnProperty.call(rows[0], c));
  const cols = presetCols.length > 0 ? presetCols : Object.keys(rows[0]).slice(0, 7);

  tableEl.innerHTML = `
    <thead><tr>${cols.map((c) => `<th>${esc(LABELS[c] || c.replace(/_/g, ' '))}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td class="small">${formatAuditCell(c, r[c])}</td>`).join('')}</tr>`).join('')}</tbody>
  `;
}

// ============================================================================
// EVENT BINDINGS (GUARDED PER PAGE)
// ============================================================================

document.querySelectorAll('.modal').forEach((m) => {
  m.addEventListener('shown.bs.modal', () => { state.modalOpenCount += 1; });
  m.addEventListener('hidden.bs.modal', () => { state.modalOpenCount = Math.max(0, state.modalOpenCount - 1); });
});

onEl('btnMobileMenuToggle', 'click', () => {
  const nav = document.getElementById('adSidebarNav');
  const btn = document.getElementById('btnMobileMenuToggle');
  if (!nav || !btn) return;
  const opened = nav.classList.toggle('open');
  btn.setAttribute('aria-expanded', String(opened));
});

// Auto-close mobile sidebar when clicking outside or pressing Escape
document.addEventListener('click', (e) => {
  const nav = document.getElementById('adSidebarNav');
  const btn = document.getElementById('btnMobileMenuToggle');
  const sidebar = document.getElementById('adSidebar') || document.querySelector('.ad-sidebar');
  if (nav && nav.classList.contains('open')) {
    if (!sidebar?.contains(e.target) && !btn?.contains(e.target)) {
      nav.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const nav = document.getElementById('adSidebarNav');
    const btn = document.getElementById('btnMobileMenuToggle');
    if (nav && nav.classList.contains('open')) {
      nav.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }
  }
});

document.querySelectorAll('.ad-nav-btn').forEach((link) => {
  link.addEventListener('click', () => {
    const nav = document.getElementById('adSidebarNav');
    const btn = document.getElementById('btnMobileMenuToggle');
    if (nav) nav.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  });
});

// Login form is now handled in /admin/login.html + /admin/js/login.js


onEl('btnLogout', 'click', () => logout());
onEl('btnLogoutMobile', 'click', () => logout());
onEl('btnRefreshTab', 'click', () => loadActivePage());

onEl('btnRefreshOverview', 'click', () => {
  const icon = document.getElementById('heroRefreshIcon');
  if (icon) icon.classList.add('spin-animation');
  setTopLoading(true);
  loadOverview().catch((err) => notifyToast(err.message, 'danger')).finally(() => {
    setTopLoading(false);
    if (icon) icon.classList.remove('spin-animation');
  });
});

onEl('btnChartMetricRev', 'click', () => {
  state.chartMetric = 'revenue';
  document.getElementById('btnChartMetricRev')?.classList.add('active');
  document.getElementById('btnChartMetricOrders')?.classList.remove('active');
  renderOverviewRevenueChart();
});

onEl('btnChartMetricOrders', 'click', () => {
  state.chartMetric = 'orders';
  document.getElementById('btnChartMetricOrders')?.classList.add('active');
  document.getElementById('btnChartMetricRev')?.classList.remove('active');
  renderOverviewRevenueChart();
});

// Topbar Barcode Lookup
onEl('btnQuickScan', 'click', async () => {
  const code = (document.getElementById('quickBarcodeInput')?.value || '').trim();
  const btn = document.getElementById('btnQuickScan');
  if (!code) return;
  try {
    await withButtonLoading(btn, 'Finding...', () => openOrderInspector(code, true));
  } catch (err) {
    notifyToast(err.message || 'Lookup failed', 'danger');
  }
});
onEl('quickBarcodeInput', 'keydown', async (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const code = e.target.value.trim();
    const btn = document.getElementById('btnQuickScan');
    if (!code) return;
    try {
      await withButtonLoading(btn, 'Finding...', () => openOrderInspector(code, true));
    } catch (err) {
      notifyToast(err.message || 'Lookup failed', 'danger');
    }
  }
});

// Counter Workstation Barcode Lookup (Overview Page)
onEl('btnCounterScan', 'click', async () => {
  const code = (document.getElementById('counterBarcodeInput')?.value || '').trim();
  const btn = document.getElementById('btnCounterScan');
  if (!code) return;
  try {
    await withButtonLoading(btn, 'Finding...', () => openOrderInspector(code, true));
  } catch (err) {
    notifyToast(err.message || 'Lookup failed', 'danger');
  }
});
onEl('counterBarcodeInput', 'keydown', async (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const code = e.target.value.trim();
    const btn = document.getElementById('btnCounterScan');
    if (!code) return;
    try {
      await withButtonLoading(btn, 'Finding...', () => openOrderInspector(code, true));
    } catch (err) {
      notifyToast(err.message || 'Lookup failed', 'danger');
    }
  }
});

// Orders page events
document.querySelectorAll('.order-quick-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const mode = chip.dataset.chip;
    const s = document.getElementById('filterSearch');
    const cm = document.getElementById('filterColorMode');
    const fd = document.getElementById('filterFromDate');
    const td = document.getElementById('filterToDate');
    const ps = document.getElementById('filterPaymentStatus');
    const os = document.getElementById('filterOrderStatus');
    if (s) s.value = '';
    if (cm) cm.value = '';
    if (fd) fd.value = '';
    if (td) td.value = '';
    if (ps) ps.value = mode === 'pending_pay' ? 'pending' : '';
    if (os) os.value = mode === 'queued' || mode === 'completed' || mode === 'uncertain' ? mode : '';
    state.ordersPage = 1;
    setTopLoading(true);
    loadOrders().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
  });
});

const debouncedOrderSearch = debounce(() => {
  state.ordersPage = 1;
  loadOrders({ silent: true }).catch(() => { });
}, 300);

onEl('filterSearch', 'input', debouncedOrderSearch);
onEl('filterSearch', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    state.ordersPage = 1;
    const btn = document.getElementById('btnApplyOrderFilters');
    withButtonLoading(btn, 'Searching...', () => loadOrders()).catch((err) => notifyToast(err.message, 'danger'));
  }
});
['filterPaymentStatus', 'filterOrderStatus', 'filterColorMode', 'filterFromDate', 'filterToDate'].forEach((id) => {
  onEl(id, 'change', () => {
    state.ordersPage = 1;
    setTopLoading(true);
    loadOrders().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
  });
});
onEl('btnApplyOrderFilters', 'click', () => {
  state.ordersPage = 1;
  const btn = document.getElementById('btnApplyOrderFilters');
  withButtonLoading(btn, 'Applying...', () => loadOrders()).catch((err) => notifyToast(err.message, 'danger'));
});
onEl('btnClearOrderFilters', 'click', () => {
  const s = document.getElementById('filterSearch');
  const ps = document.getElementById('filterPaymentStatus');
  const os = document.getElementById('filterOrderStatus');
  const cm = document.getElementById('filterColorMode');
  const fd = document.getElementById('filterFromDate');
  const td = document.getElementById('filterToDate');
  if (s) s.value = '';
  if (ps) ps.value = '';
  if (os) os.value = '';
  if (cm) cm.value = '';
  if (fd) fd.value = '';
  if (td) td.value = '';
  state.ordersPage = 1;
  const btn = document.getElementById('btnClearOrderFilters');
  withButtonLoading(btn, 'Resetting...', () => loadOrders()).catch((err) => notifyToast(err.message, 'danger'));
});
onEl('btnOrdersPrev', 'click', async () => {
  if (state.ordersPage <= 1) return;
  state.ordersPage = Math.max(1, state.ordersPage - 1);
  const btn = document.getElementById('btnOrdersPrev');
  try {
    await withButtonLoading(btn, 'Loading...', () => loadOrders());
  } catch (err) {
    notifyToast(err.message, 'danger');
  } finally {
    const prevBtn = document.getElementById('btnOrdersPrev');
    const nextBtn = document.getElementById('btnOrdersNext');
    if (prevBtn) prevBtn.disabled = state.ordersPage <= 1;
    if (nextBtn) nextBtn.disabled = state.ordersPage >= state.ordersTotalPages;
  }
});
onEl('btnOrdersNext', 'click', async () => {
  if (state.ordersPage >= state.ordersTotalPages) return;
  state.ordersPage += 1;
  const btn = document.getElementById('btnOrdersNext');
  try {
    await withButtonLoading(btn, 'Loading...', () => loadOrders());
  } catch (err) {
    notifyToast(err.message, 'danger');
  } finally {
    const prevBtn = document.getElementById('btnOrdersPrev');
    const nextBtn = document.getElementById('btnOrdersNext');
    if (prevBtn) prevBtn.disabled = state.ordersPage <= 1;
    if (nextBtn) nextBtn.disabled = state.ordersPage >= state.ordersTotalPages;
  }
});

// Print Setup page events
onEl('btnRefreshDiagnostics', 'click', async () => {
  const btn = document.getElementById('btnRefreshDiagnostics');
  const gridEl = document.getElementById('printDiagGrid');
  if (gridEl) gridEl.innerHTML = `<div class="col-12">${loadingBlockHtml('Re-checking printer & spooler health...')}</div>`;
  try {
    await withButtonLoading(btn, 'Checking...', () => loadPrintDiagnostics({ silent: true }));
    notifyToast('System readiness check updated.', 'info');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});
document.querySelectorAll('.ps-mode-card[data-pmode]').forEach((card) => {
  const activatePsCard = () => {
    const mode = card.dataset.pmode;
    document.querySelectorAll('.ps-mode-card[data-pmode]').forEach((c) => c.classList.remove('active'));
    card.classList.add('active');
    const sel = document.getElementById('psExecutionMode');
    if (sel) sel.value = mode;
    const ds = document.getElementById('psDirectSpooler');
    if (ds) ds.checked = mode !== 'agent_only';
  };
  card.addEventListener('click', activatePsCard);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activatePsCard();
    }
  });
});
onEl('printSetupForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  try {
    await withButtonLoading(submitBtn, 'Saving Setup...', async () => {
      await api('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          print_execution_mode: document.getElementById('psExecutionMode').value,
          default_print_scaling: document.getElementById('psDefaultScaling').value,
          spool_timeout_seconds: String(Math.max(30, Number(document.getElementById('psSpoolTimeout').value || 120))),
          default_print_orientation: document.getElementById('psDefaultOrientation').value,
          default_duplex_binding: document.getElementById('psDefaultDuplexBinding').value,
          direct_spooler_enabled: String(document.getElementById('psDirectSpooler').checked),
        }),
      });
      await loadPrintDiagnostics({ silent: true });
    });
    flashButtonSuccess(submitBtn, 'Saved ✓');
    notifyToast('Print setup saved.', 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

// Printers & Agents page events
onEl('btnDiscoverPrinters', 'click', runPrinterDiscovery);
onEl('btnCloseDiscovery', 'click', () => {
  document.getElementById('discoveryPanelWrap')?.classList.add('d-none');
});
onEl('btnOpenAddPrinter', 'click', () => populatePrinterModal(null));
onEl('pType', 'change', (e) => {
  const sc = document.getElementById('pSupportsColor');
  if (sc && (e.target.value === 'color' || e.target.value === 'all')) sc.checked = true;
});

onEl('printerForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  const id = document.getElementById('pId').value;
  const paperSizes = Array.from(document.querySelectorAll('.p-paper-chk:checked')).map((c) => c.value);
  if (paperSizes.length === 0) {
    notifyToast('Select at least one supported paper size.', 'warning');
    return;
  }
  const payload = {
    printerCode: document.getElementById('pCode').value.trim(),
    displayName: document.getElementById('pDisplayName').value.trim(),
    windowsPrinterName: document.getElementById('pWindowsName').value.trim(),
    driverName: document.getElementById('pDriverName').value.trim() || null,
    portName: document.getElementById('pPortName').value.trim() || null,
    printerType: document.getElementById('pType').value,
    supportedPaperSizes: paperSizes,
    supportsColor:
      document.getElementById('pSupportsColor').checked ||
      document.getElementById('pType').value === 'color' ||
      document.getElementById('pType').value === 'all',
    supportsDuplex: document.getElementById('pSupportsDuplex').checked,
    isDefault: document.getElementById('pIsDefault').checked,
    isEnabled: document.getElementById('pIsEnabled').checked,
    printProfile: {
      scaling: document.getElementById('pProfScaling').value,
      orientation: document.getElementById('pProfOrientation').value,
      duplexBinding: document.getElementById('pProfDuplexBinding').value,
      paperTray: document.getElementById('pProfTray').value.trim(),
      dpiQuality: document.getElementById('pProfDpi').value.trim(),
      collate: document.getElementById('pProfCollate').checked,
      ignoreOfflineStatus: Boolean(document.getElementById('pIgnoreOffline')?.checked),
      notes: document.getElementById('pProfNotes').value.trim(),
    },
  };
  try {
    await withButtonLoading(submitBtn, 'Saving Printer...', async () => {
      await api(id ? `/api/admin/printers/${id}` : '/api/admin/printers', {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await loadPrintersAndAgents();
    });
    getModal('printerModal')?.hide();
    notifyToast('Printer setup saved.', 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('testPrintForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  try {
    const res = await withButtonLoading(submitBtn, 'Sending Test Print...', () =>
      api('/api/admin/printers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          printerId: Number(document.getElementById('tpPrinterId').value),
          paperSize: document.getElementById('tpPaperSize').value,
          colorMode: document.getElementById('tpColorMode').value,
          sides: document.getElementById('tpSides').value,
          scaling: document.getElementById('tpScaling').value,
        }),
      })
    );
    getModal('testPrintModal')?.hide();
    notifyToast(res.message, 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

function downloadOneClickAgentBat({ backendUrl, agentCode = '', agentToken = '' }) {
  const rawUrl = String(backendUrl || window.location.origin).trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    notifyToast('Invalid backend URL for installer generation.', 'danger');
    return false;
  }

  const isAllowedOrigin =
    parsedUrl.protocol === 'https:' ||
    (parsedUrl.protocol === 'http:' &&
      (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1'));
  if (
    !isAllowedOrigin ||
    parsedUrl.username ||
    parsedUrl.password ||
    /[^A-Za-z0-9:./-]/.test(parsedUrl.origin)
  ) {
    notifyToast('Backend URL must be a valid https:// URL (or http://localhost / http://127.0.0.1).', 'danger');
    return false;
  }
  const cleanUrl = parsedUrl.origin;

  const cleanCode = String(agentCode || '').trim();
  if (cleanCode && !/^[A-Za-z0-9._-]{2,64}$/.test(cleanCode)) {
    notifyToast('Invalid Agent Code format. Use 2–64 alphanumeric, dot, underscore, or hyphen characters.', 'danger');
    return false;
  }

  const cleanToken = String(agentToken || '').trim();
  if (cleanToken && !/^[A-Za-z0-9._-]{16,256}$/.test(cleanToken)) {
    notifyToast('Invalid Agent Token format. Cannot generate installer.', 'danger');
    return false;
  }

  const batLines = [
    '@echo off',
    'setlocal',
    'title RMSoftSpeed Print Agent - 1-Click Installer',
    'echo Starting RMSoftSpeed 1-Click Print Agent Setup...',
    `set "BACKEND_URL=${cleanUrl}"`,
    ...(cleanCode ? [`set "AGENT_CODE=${cleanCode}"`] : ['set "AGENT_CODE="']),
    ...(cleanToken ? [`set "AGENT_TOKEN=${cleanToken}"`] : ['set "AGENT_TOKEN="']),
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $ps = Join-Path $env:TEMP \'rmsoftspeed-install-agent.ps1\'; Invoke-WebRequest -UseBasicParsing -Uri ($env:BACKEND_URL + \'/downloads/install-print-agent.ps1\') -OutFile $ps; $params = @{ BackendUrl = $env:BACKEND_URL }; if ($env:AGENT_CODE) { $params.AgentCode = $env:AGENT_CODE }; if ($env:AGENT_TOKEN) { $params.AgentToken = $env:AGENT_TOKEN }; & $ps @params"',
    'echo.',
    'pause',
    'endlocal',
  ];

  const blob = new Blob([batLines.join('\r\n') + '\r\n'], { type: 'application/x-bat' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = cleanCode
    ? `RMSoftSpeed-Install-${cleanCode}.bat`
    : 'RMSoftSpeed-Install-PrintAgent.bat';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  return true;
}

onEl('btnDownloadGenericInstaller', 'click', () => {
  const last = state.lastCreatedAgentCreds;
  const ok = downloadOneClickAgentBat({
    backendUrl: window.location.origin,
    agentCode: last?.agentCode || '',
    agentToken: last?.agentToken || '',
  });
  if (ok) {
    notifyToast('Downloaded 1-Click Windows Installer (.bat). Double-click it on the shop PC!', 'success');
  }
});

onEl('btnOpenRegisterAgent', 'click', () => {
  document.getElementById('agentForm')?.reset();
  getModal('agentModal')?.show();
});

onEl('agentForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  try {
    const res = await withButtonLoading(submitBtn, 'Generating Token...', () =>
      api('/api/admin/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentCode: document.getElementById('aCode').value.trim(),
          agentName: document.getElementById('aName').value.trim(),
        }),
      })
    );
    getModal('agentModal')?.hide();
    state.lastCreatedAgentCreds = {
      backendUrl: window.location.origin,
      agentCode: res.agentCode,
      agentToken: res.agentToken,
    };
    const banner = document.getElementById('newAgentTokenBanner');
    banner.innerHTML = `
      <div class="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-2">
        <div>
          <div class="fw-bold">1-Click Setup Ready for ${esc(res.agentCode)}</div>
          <div class="small">Click <strong>Download 1-Click Installer (.bat)</strong>, then double-click that file on the shop Windows PC. It installs Node.js, SumatraPDF, and auto-start automatically!</div>
        </div>
        <div class="d-flex gap-2 flex-wrap">
          <button type="button" class="btn btn-sm btn-success fw-bold download-agent-bat-btn">Download 1-Click Installer (.bat)</button>
          <button type="button" class="btn btn-sm btn-dark fw-semibold copy-agent-env-btn">Copy .env Config</button>
        </div>
      </div>
      <pre id="agentEnvBlock" class="bg-dark text-light p-2 rounded small mb-0">AGENT_BACKEND_URL=${esc(window.location.origin)}
AGENT_WS_URL=${esc(window.location.origin.replace(/^http/i, 'ws'))}/ws/print-agent
AGENT_CODE=${esc(res.agentCode)}
AGENT_TOKEN=${esc(res.agentToken)}</pre>
    `;
    banner.classList.remove('d-none');
    const det = document.getElementById('agentsPanelDetails');
    if (det) det.open = true;
    notifyToast(`Print Agent ${res.agentCode} registered!`, 'success');
    loadPrintersAndAgents();
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

// Barcodes Studio page events
document.querySelectorAll('.ad-mode-card[data-bmode]').forEach((card) => {
  const activateBcCard = () => {
    document.querySelectorAll('.ad-mode-card[data-bmode]').forEach((c) => c.classList.remove('active'));
    card.classList.add('active');
    const mode = card.dataset.bmode;
    document.getElementById('bcTypeInput').value = mode;
    const isPre = mode === 'preloaded_job';
    document.getElementById('bcPdfUploadGroup').classList.toggle('d-none', !isPre);
    document.getElementById('bcPageRangeGroup').classList.toggle('d-none', !isPre);
    document.getElementById('bcPdfFile').required = isPre;
  };
  card.addEventListener('click', activateBcCard);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activateBcCard();
    }
  });
});

['bcPaperSize', 'bcColorMode', 'bcSides', 'bcCustomUnitPrice', 'bcFixedAmount'].forEach((id) => {
  onEl(id, 'input', updateBarcodeRateHint);
  onEl(id, 'change', updateBarcodeRateHint);
});

onEl('barcodeCreateForm', 'submit', async (e) => {
  e.preventDefault();
  const mode = document.getElementById('bcTypeInput').value;
  const fd = new FormData();
  fd.append('title', document.getElementById('bcTitle').value.trim());
  fd.append('description', document.getElementById('bcDescription').value.trim());
  fd.append('barcodeType', mode);
  fd.append('paperSize', document.getElementById('bcPaperSize').value);
  fd.append('colorMode', document.getElementById('bcColorMode').value);
  fd.append('sides', document.getElementById('bcSides').value);
  fd.append('copies', document.getElementById('bcCopies').value || '1');
  fd.append('assignedPrinterId', document.getElementById('bcPrinterSelect').value);
  fd.append('customUnitPrice', document.getElementById('bcCustomUnitPrice').value.trim());
  fd.append('fixedAmount', document.getElementById('bcFixedAmount').value.trim());
  fd.append('maxUses', document.getElementById('bcMaxUses').value.trim());
  fd.append('allowCustomerConfig', String(document.getElementById('bcAllowCustomerConfig').checked));
  fd.append('autoPrintOnPay', String(document.getElementById('bcAutoPrint').checked));
  fd.append(
    'printOptions',
    JSON.stringify({
      scaling: document.getElementById('bcOptScaling').value,
      orientation: document.getElementById('bcOptOrientation').value,
    })
  );

  if (mode === 'preloaded_job') {
    const file = document.getElementById('bcPdfFile').files[0];
    if (!file) {
      notifyToast('Please attach a PDF file for a Pre-Loaded Payment Barcode.', 'warning');
      return;
    }
    fd.append('pageRangeSpec', document.getElementById('bcPageRange').value.trim() || 'all');
    fd.append('pdf', file);
  }

  const btn = document.getElementById('btnGenerateBarcode');
  try {
    const res = await withButtonLoading(btn, 'Generating Barcode...', async () => {
      const created = await api('/api/admin/barcodes', { method: 'POST', body: fd });
      const bList = await api('/api/admin/barcodes');
      renderBarcodesTable(bList.barcodes || []);
      return created;
    });
    notifyToast(`Barcode ${res.barcode.barcode_code} created!`, 'success');
    document.getElementById('barcodeCreateForm').reset();
    document.getElementById('bcAutoPrint').checked = true;
    document.getElementById('bcTypeInput').value = mode;
    updateBarcodeRateHint();
    const fullBarcode = state.barcodesById.get(Number(res.barcode.id)) || res.barcode;
    openStickerModal(fullBarcode);
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('btnPrintSticker', 'click', () => window.print());
onEl('btnCopyScanUrl', 'click', async () => {
  if (!state.currentStickerScanUrl) return;
  const btn = document.getElementById('btnCopyScanUrl');
  try {
    await navigator.clipboard.writeText(state.currentStickerScanUrl);
    flashButtonSuccess(btn, 'Copied ✓');
    notifyToast('Scan URL copied to clipboard.', 'success');
  } catch {
    notifyToast(state.currentStickerScanUrl, 'info');
  }
});

// Barcodes Studio search & filter events
onEl('barcodeSearchInput', 'input', debounce(() => renderBarcodesTable(), 250));
onEl('filterBarcodeType', 'change', () => renderBarcodesTable());
onEl('filterBarcodeStatus', 'change', () => renderBarcodesTable());
onEl('btnClearBarcodeFilters', 'click', () => {
  const s = document.getElementById('barcodeSearchInput');
  const t = document.getElementById('filterBarcodeType');
  const st = document.getElementById('filterBarcodeStatus');
  if (s) s.value = '';
  if (t) t.value = '';
  if (st) st.value = '';
  renderBarcodesTable();
});

// Pricing page events
onEl('btnOpenAddPricing', 'click', () => {
  document.getElementById('pricingAddForm')?.reset();
  getModal('pricingAddModal')?.show();
});

onEl('pricingAddForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  try {
    await withButtonLoading(submitBtn, 'Creating...', async () => {
      await api('/api/admin/pricing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paperSize: document.getElementById('npPaper').value,
          colorMode: document.getElementById('npMode').value,
          sides: document.getElementById('npSides').value,
          pricingUnit: document.getElementById('npUnit').value,
          unitPrice: document.getElementById('npPrice').value.trim(),
          minOrderAmount: document.getElementById('npMin').value.trim(),
          discountPercent: document.getElementById('npDisc').value.trim(),
          isActive: true,
        }),
      });
      await loadPricingPage();
    });
    getModal('pricingAddModal')?.hide();
    notifyToast('New pricing rule created.', 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('btnSaveAllPricing', 'click', async () => {
  const btn = document.getElementById('btnSaveAllPricing');
  const rules = Array.from(document.querySelectorAll('#pricingTableBody tr[data-rule-id]')).map((row) => ({
    id: Number(row.dataset.ruleId),
    pricingUnit: row.querySelector('.pr-unit').value,
    unitPrice: row.querySelector('.pr-price').value.trim(),
    minOrderAmount: row.querySelector('.pr-min').value.trim(),
    discountPercent: row.querySelector('.pr-disc').value.trim(),
    isActive: row.querySelector('.pr-active').checked,
  }));
  try {
    await withButtonLoading(btn, 'Saving All...', async () => {
      await api('/api/admin/pricing/bulk', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules }),
      });
      await loadPricingPage();
    });
    flashButtonSuccess(btn, 'All Saved ✓');
    notifyToast(`Saved all ${rules.length} pricing rules.`, 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('btnRunPriceSim', 'click', () => {
  const btn = document.getElementById('btnRunPriceSim');
  withButtonLoading(btn, 'Calculating...', () => runPriceSimulation()).catch(() => { });
});

const pricingBodyEl = document.getElementById('pricingTableBody');
if (pricingBodyEl) {
  const markPricingDirty = (e) => {
    const row = e.target.closest('tr[data-rule-id]');
    if (!row) return;
    row.classList.add('ad-row-dirty');
    const btn = row.querySelector('.save-pricing-btn');
    if (btn) btn.textContent = 'Save*';
  };
  pricingBodyEl.addEventListener('input', markPricingDirty);
  pricingBodyEl.addEventListener('change', markPricingDirty);
}

// Gateway page events
onEl('paymentGatewayForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  try {
    await withButtonLoading(submitBtn, 'Saving Settings...', async () => {
      const payload = {
        keyId: document.getElementById('gwKeyId').value.trim(),
        keySecret: document.getElementById('gwKeySecret').value.trim(),
        webhookSecret: document.getElementById('gwWebhookSecret').value.trim(),
        cashCounterEnabled: Boolean(document.getElementById('gwCashEnabled')?.checked),
        upiFallbackEnabled: document.getElementById('gwUpiEnabled').checked,
        upiVpa: document.getElementById('gwUpiVpa').value.trim(),
        upiMerchantName: document.getElementById('gwUpiMerchant').value.trim() || 'RMSoftSpeed',
      };
      await api('/api/admin/settings/payment', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await loadGatewayPage();
      refreshShellAlerts();
    });
    flashButtonSuccess(submitBtn, 'Saved ✓');
    notifyToast('Payment Gateway configuration encrypted & saved.', 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('btnTestGateway', 'click', async () => {
  const btn = document.getElementById('btnTestGateway');
  try {
    const res = await withButtonLoading(btn, 'Testing...', () =>
      api('/api/admin/settings/payment/test', { method: 'POST' })
    );
    notifyToast(res.message, 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('btnCopyWebhookUrl', 'click', async () => {
  const btn = document.getElementById('btnCopyWebhookUrl');
  const val = document.getElementById('gwWebhookUrl').value;
  try {
    await navigator.clipboard.writeText(val);
    flashButtonSuccess(btn, 'Copied ✓');
    notifyToast('Webhook URL copied.', 'success');
  } catch {
    notifyToast(val, 'info');
  }
});

// Settings page events
onEl('settingsForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  const body = {};
  document.querySelectorAll('#settingsForm .setting-input').forEach((inp) => {
    body[inp.dataset.key] = inp.dataset.type === 'boolean' ? String(inp.checked) : inp.value;
  });
  try {
    await withButtonLoading(submitBtn, 'Saving Settings...', async () => {
      await api('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      await loadSettingsPage();
    });
    notifyToast('Shop, GST & Retention settings saved.', 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

// Payments page events
onEl('filterPayTxStatus', 'change', () => {
  state.payChip = 'all';
  renderPaymentsTable();
});
onEl('paySearchInput', 'input', debounce(renderPaymentsTable, 200));
onEl('paySearchInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    renderPaymentsTable();
  }
});
document.querySelectorAll('.pay-quick-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.payChip = btn.dataset.chip;
    const sel = document.getElementById('filterPayTxStatus');
    if (sel) sel.value = '';
    renderPaymentsTable();
  });
});

// Reports page events
onEl('repFromDate', 'change', () => {
  document.querySelectorAll('.rep-preset-btn').forEach((x) => {
    x.classList.remove('btn-primary', 'active');
    x.classList.add('btn-outline-secondary');
  });
  setTopLoading(true);
  loadReports().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
});
onEl('repToDate', 'change', () => {
  document.querySelectorAll('.rep-preset-btn').forEach((x) => {
    x.classList.remove('btn-primary', 'active');
    x.classList.add('btn-outline-secondary');
  });
  setTopLoading(true);
  loadReports().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
});
onEl('btnRunReport', 'click', () => {
  document.querySelectorAll('.rep-preset-btn').forEach((x) => {
    x.classList.remove('btn-primary', 'active');
    x.classList.add('btn-outline-secondary');
  });
  const btn = document.getElementById('btnRunReport');
  withButtonLoading(btn, 'Loading...', () => loadReports()).catch((err) => notifyToast(err.message, 'danger'));
});
document.querySelectorAll('.rep-preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.rep-preset-btn').forEach((x) => {
      x.classList.remove('btn-primary', 'active');
      x.classList.add('btn-outline-secondary');
    });
    btn.classList.remove('btn-outline-secondary');
    btn.classList.add('btn-primary', 'active');
    const now = new Date();
    const today = formatLocalYmd(now);
    const p = btn.dataset.preset;
    let from = '2020-01-01';
    if (p === 'today') from = today;
    else if (p === '7d') {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
      from = formatLocalYmd(d);
    } else if (p === '30d') {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
      from = formatLocalYmd(d);
    }
    document.getElementById('repFromDate').value = p === 'all' ? '' : from;
    document.getElementById('repToDate').value = p === 'all' ? '' : today;
    setTopLoading(true);
    loadReports().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
  });
});

async function downloadReport(type, format, btn) {
  if (typeof format === 'object' && format && format instanceof HTMLElement) {
    btn = format;
    format = type;
    type = state.reportType || 'summary';
  }
  type = type === 'details' ? 'details' : 'summary';
  format = String(format || 'xlsx').trim().toLowerCase() === 'pdf' ? 'pdf' : 'xlsx';

  const fromVal = document.getElementById('repFromDate')?.value || '';
  const toVal = document.getElementById('repToDate')?.value || '';
  const from = fromVal || '2000-01-01';
  const to = toVal || formatLocalYmd(new Date());

  const label = `${type === 'details' ? 'Details' : 'Summary'} ${format.toUpperCase()}`;

  try {
    await withButtonLoading(btn, `Exporting ${label}...`, async () => {
      const qs = new URLSearchParams({
        format,
        type,
        fromDate: from,
        toDate: to,
      });
      const resp = await fetch(`/api/admin/reports/export?${qs.toString()}`, {
        credentials: 'same-origin',
      });

      if (resp.status === 401) {
        logout({ skipRemote: true });
        throw new Error('Session expired. Please sign in again.');
      }

      if (!resp.ok) {
        let msg = `Report export failed (${resp.status})`;
        try {
          const errData = await resp.json();
          if (errData?.message) msg = errData.message;
        } catch { }
        throw new Error(msg);
      }

      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;
      a.download = `speed-print-${type}-report.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
    notifyToast(`${label} report downloaded successfully.`, 'success');
  } catch (err) {
    notifyToast(err.message || 'Report export failed', 'danger');
  }
}

// Summary Report Export Buttons
onEl('btnExportSummaryExcel', 'click', (e) => downloadReport('summary', 'xlsx', e.currentTarget));
onEl('btnExportSummaryPdf', 'click', (e) => downloadReport('summary', 'pdf', e.currentTarget));

// Details Report Export Buttons (top bar and inline)
onEl('btnExportDetailsExcel', 'click', (e) => downloadReport('details', 'xlsx', e.currentTarget));
onEl('btnExportDetailsPdf', 'click', (e) => downloadReport('details', 'pdf', e.currentTarget));
onEl('btnExportDetailsExcelInline', 'click', (e) => downloadReport('details', 'xlsx', e.currentTarget));
onEl('btnExportDetailsPdfInline', 'click', (e) => downloadReport('details', 'pdf', e.currentTarget));

// Fallback generic export buttons
onEl('btnExportExcel', 'click', (e) => downloadReport(state.reportType || 'summary', 'xlsx', e.currentTarget));
onEl('btnExportPdf', 'click', (e) => downloadReport(state.reportType || 'summary', 'pdf', e.currentTarget));

// Report View Tabs (Summary vs Details)
document.querySelectorAll('.rep-type-tab').forEach((tab) => {
  tab.addEventListener('click', (e) => {
    setActiveReportType(e.currentTarget.dataset.reportType || 'summary');
  });
});

// Details View Filters & Pagination
onEl('detailsSearchInput', 'input', debounce(() => {
  state.detailsPage = 1;
  renderReportDetails();
}, 200));
onEl('detailsMethodFilter', 'change', () => {
  state.detailsPage = 1;
  renderReportDetails();
});
onEl('detailsColorFilter', 'change', () => {
  state.detailsPage = 1;
  renderReportDetails();
});
onEl('btnClearDetailsFilter', 'click', () => {
  const s = document.getElementById('detailsSearchInput');
  const m = document.getElementById('detailsMethodFilter');
  const c = document.getElementById('detailsColorFilter');
  if (s) s.value = '';
  if (m) m.value = '';
  if (c) c.value = '';
  state.detailsPage = 1;
  renderReportDetails();
});
onEl('btnDetailsPrev', 'click', () => {
  if (state.detailsPage > 1) {
    state.detailsPage--;
    renderReportDetails();
  }
});
onEl('btnDetailsNext', 'click', () => {
  state.detailsPage++;
  renderReportDetails();
});

// Staff page events
onEl('changePasswordForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  try {
    await withButtonLoading(submitBtn, 'Updating...', () =>
      api('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: document.getElementById('cpCurrent').value,
          newPassword: document.getElementById('cpNew').value,
        }),
      })
    );
    document.getElementById('changePasswordForm').reset();
    flashButtonSuccess(submitBtn, 'Updated ✓');
    notifyToast('Your password has been updated.', 'success');
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('btnOpenAddUser', 'click', () => {
  document.getElementById('userForm').reset();
  document.getElementById('uId').value = '';
  document.getElementById('userModalTitle').textContent = 'Add Staff Account';
  document.getElementById('uEmail').disabled = false;
  document.getElementById('uPasswordLabel').textContent = 'Password (min 8 chars) *';
  document.getElementById('uPassword').required = true;
  document.getElementById('uIsActive').checked = true;
  document.getElementById('uUnlockWrap').classList.add('d-none');
  getModal('userModal')?.show();
});

onEl('userForm', 'submit', async (e) => {
  e.preventDefault();
  const submitBtn = getSubmitBtn(e.currentTarget);
  const id = document.getElementById('uId').value;
  try {
    await withButtonLoading(submitBtn, id ? 'Updating...' : 'Creating...', async () => {
      if (id) {
        await api(`/api/admin/users/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: document.getElementById('uFullName').value.trim(),
            role: document.getElementById('uRole').value,
            isActive: document.getElementById('uIsActive').checked,
            unlock: document.getElementById('uUnlock').checked,
            newPassword: document.getElementById('uPassword').value || '',
          }),
        });
      } else {
        await api('/api/admin/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: document.getElementById('uFullName').value.trim(),
            email: document.getElementById('uEmail').value.trim(),
            role: document.getElementById('uRole').value,
            password: document.getElementById('uPassword').value,
            isActive: document.getElementById('uIsActive').checked,
          }),
        });
      }
      await loadStaffPage();
    });
    notifyToast(id ? 'Staff account updated.' : 'New staff account created.', 'success');
    getModal('userModal')?.hide();
  } catch (err) {
    notifyToast(err.message, 'danger');
  }
});

onEl('staffSearchInput', 'input', debounce(() => renderStaffTable(), 200));
onEl('staffRoleFilter', 'change', () => renderStaffTable());

// Audit page events
onEl('auditSearchInput', 'input', debounce(() => renderAuditTable(), 200));
onEl('btnRefreshAuditLogs', 'click', () => {
  setTopLoading(true);
  loadAuditPage().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
});

const AUDIT_TAB_NAMES = {
  admin: 'Admin Activity',
  login: 'Login History',
  reprint: 'Reprint History',
  payment: 'Payment History',
  print_failures: 'Print Failures',
};

onEl('btnClearAuditLogs', 'click', () => {
  if (!can('audit:clear')) {
    notifyToast('Permission denied. Admin role required to clear logs.', 'danger');
    return;
  }
  const curName = AUDIT_TAB_NAMES[state.auditType] || state.auditType;
  const curOpt = document.querySelector('#clearAuditTarget option[value="current"]');
  if (curOpt) curOpt.textContent = `Current Tab (${curName})`;
  const selTarget = document.getElementById('clearAuditTarget');
  if (selTarget) selTarget.value = 'current';
  const selTime = document.getElementById('clearAuditTimeframe');
  if (selTime) selTime.value = 'all';
  getModal('clearAuditModal')?.show();
});

onEl('clearAuditForm', 'submit', async (e) => {
  e.preventDefault();
  let target = document.getElementById('clearAuditTarget')?.value || 'current';
  if (target === 'current') {
    target = state.auditType || 'admin';
  }
  const timeframe = document.getElementById('clearAuditTimeframe')?.value || 'all';

  const btnConfirm = document.getElementById('btnConfirmClearAudit');
  const originalText = btnConfirm ? btnConfirm.innerHTML : 'Confirm &amp; Clear Log';
  if (btnConfirm) {
    btnConfirm.disabled = true;
    btnConfirm.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span> Clearing...';
  }

  try {
    const res = await api('/api/admin/audit-logs/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: target, timeframe }),
    });
    getModal('clearAuditModal')?.hide();
    notifyToast(res.message || 'Audit logs cleared successfully.', 'success');
    await loadAuditPage();
  } catch (err) {
    notifyToast(err.message || 'Failed to clear audit logs.', 'danger');
  } finally {
    if (btnConfirm) {
      btnConfirm.disabled = false;
      btnConfirm.innerHTML = originalText;
    }
  }
});

document.querySelectorAll('.audit-sub-btn').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.audit-sub-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    state.auditType = b.dataset.audit;
    const searchEl = document.getElementById('auditSearchInput');
    if (searchEl) searchEl.value = '';
    setTopLoading(true);
    loadAuditPage().catch((err) => notifyToast(err.message, 'danger')).finally(() => setTopLoading(false));
  });
});

// Delegated dynamic actions across tables, cards & modals
document.body.addEventListener('click', async (e) => {
  const pwdToggleBtn = e.target.closest('.toggle-pwd-btn');
  if (pwdToggleBtn) {
    const inp = document.getElementById(pwdToggleBtn.dataset.target);
    if (inp) {
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      pwdToggleBtn.textContent = show ? 'Hide' : 'Show';
    }
    return;
  }

  const downloadAgentBatBtn = e.target.closest('.download-agent-bat-btn');
  if (downloadAgentBatBtn) {
    const creds = state.lastCreatedAgentCreds;
    if (creds && creds.agentToken) {
      if (downloadOneClickAgentBat(creds)) {
        notifyToast('1-Click Windows Installer (.bat) downloaded! Double-click it on the shop PC.', 'success');
      }
    } else {
      notifyToast('Credentials expired from memory. Register a new agent to embed the token.', 'warning');
    }
    return;
  }

  const copyAgentBtn = e.target.closest('.copy-agent-env-btn');
  if (copyAgentBtn) {
    const txt = document.getElementById('agentEnvBlock')?.textContent || '';
    if (txt) {
      try {
        await navigator.clipboard.writeText(txt);
        flashButtonSuccess(copyAgentBtn, 'Copied ✓');
        notifyToast('Agent .env configuration copied to clipboard.', 'success');
      } catch {
        notifyToast('Select and copy the .env block manually.', 'info');
      }
    }
    return;
  }

  const orderLink = e.target.closest('.open-order-link');
  if (orderLink) {
    e.preventDefault();
    if (orderLink.classList.contains('btn')) {
      withButtonLoading(orderLink, 'Opening...', () => openOrderInspector(orderLink.dataset.ref, false)).catch(() => { });
    } else {
      setTopLoading(true);
      openOrderInspector(orderLink.dataset.ref, false).finally(() => setTopLoading(false));
    }
    return;
  }

  const invBtn = e.target.closest('.download-invoice-btn');
  if (invBtn) {
    try {
      await withButtonLoading(invBtn, 'Downloading...', async () => {
        const resp = await fetch(`/api/orders/${encodeURIComponent(invBtn.dataset.order)}/invoice`, {
          credentials: 'same-origin',
        });
        if (resp.status === 401) {
          logout({ skipRemote: true });
          throw new Error('Session expired. Please sign in again.');
        }
        if (!resp.ok) throw new Error('Invoice download failed');
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.style.display = 'none';
        a.href = url;
        a.download = `RMSoftSpeed-Invoice-${invBtn.dataset.order}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      });
      notifyToast('Invoice PDF downloaded.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const reprintBtn = e.target.closest('#btnConfirmReprint');
  if (reprintBtn) {
    const reason = (document.getElementById('reprintReasonInput')?.value || '').trim();
    if (reason.length < 3) {
      notifyToast('Please enter a reprint reason (at least 3 characters).', 'warning');
      document.getElementById('reprintReasonInput')?.focus();
      return;
    }
    try {
      await withButtonLoading(reprintBtn, 'Queueing...', async () => {
        await api(`/api/admin/orders/${encodeURIComponent(reprintBtn.dataset.order)}/reprint`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason }),
        });
        await openOrderInspector(reprintBtn.dataset.order, false);
      });
      notifyToast('Authorized reprint queued.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const recBtn = e.target.closest('.recover-job-btn');
  if (recBtn) {
    const card = recBtn.closest('.recover-job-card');
    const note =
      card?.querySelector('.recover-note-input')?.value?.trim() ||
      document.getElementById('recoverNoteInput')?.value?.trim() ||
      'Operator recovery via Admin UI';
    const siblingBtns = Array.from((card || document).querySelectorAll('.recover-job-btn')).filter((b) => b !== recBtn);
    siblingBtns.forEach((b) => { b.disabled = true; });
    try {
      await withButtonLoading(recBtn, 'Applying...', async () => {
        await api(`/api/admin/jobs/${recBtn.dataset.job}/recover`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: recBtn.dataset.action, note }),
        });
        getModal('orderModal')?.hide();
        await loadActivePage();
      });
      notifyToast('Job recovery applied.', 'success');
    } catch (err) {
      siblingBtns.forEach((b) => { b.disabled = false; });
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const importBtn = e.target.closest('.import-discovered-btn');
  if (importBtn) {
    const dp = state.discoveredByKey.get(importBtn.dataset.dkey);
    if (!dp) return;
    const code = dp.windowsPrinterName.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 16).toUpperCase() || 'PRN-1';
    populatePrinterModal({
      printer_code: code,
      display_name: dp.windowsPrinterName,
      windows_printer_name: dp.windowsPrinterName,
      driver_name: dp.driverName,
      port_name: dp.portName,
      printer_type: dp.supportsColor ? 'color' : 'bw',
      supports_color: dp.supportsColor,
      supports_duplex: dp.supportsDuplex,
      supported_paper_sizes: dp.supportedPaperSizes || ['A4'],
      is_enabled: true,
      is_default: Boolean(dp.isOsDefault),
      capabilities_json: { printProfile: { scaling: 'fit', orientation: 'auto', duplexBinding: 'duplexlong', collate: true } },
    });
    return;
  }

  const syncBtn = e.target.closest('.sync-discovered-btn');
  if (syncBtn) {
    const dp = state.discoveredByKey.get(syncBtn.dataset.dkey);
    const cid = Number(syncBtn.dataset.cid);
    if (!dp || !cid) return;
    try {
      await withButtonLoading(syncBtn, 'Syncing...', async () => {
        await api(`/api/admin/printers/${cid}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            driverName: dp.driverName || null,
            portName: dp.portName || null,
            supportsColor: Boolean(dp.supportsColor),
            supportsDuplex: Boolean(dp.supportsDuplex),
            supportedPaperSizes: (() => {
              const valid = (dp.supportedPaperSizes || []).filter((s) => ['A4', 'A3', 'Letter'].includes(s));
              return valid.length ? valid : ['A4'];
            })(),
          }),
        });
        await loadPrintersAndAgents();
      });
      flashButtonSuccess(syncBtn, 'Synced ✓');
      notifyToast(`Synced driver & capabilities for ${dp.windowsPrinterName}.`, 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const editP = e.target.closest('.edit-printer-btn');
  if (editP) {
    const p = state.printersById.get(Number(editP.dataset.id));
    if (p) populatePrinterModal(p);
    return;
  }

  const spoolP = e.target.closest('.spooler-printer-btn');
  if (spoolP) {
    openSpoolerModal(Number(spoolP.dataset.id));
    return;
  }

  const spoolRef = e.target.closest('.spooler-refresh-btn');
  if (spoolRef) {
    withButtonLoading(spoolRef, 'Refreshing...', () => openSpoolerModal(Number(spoolRef.dataset.id))).catch(() => { });
    return;
  }

  const bringOnlineBtn = e.target.closest('.printer-bring-online-btn');
  if (bringOnlineBtn) {
    const pid = Number(bringOnlineBtn.dataset.id);
    try {
      await withButtonLoading(bringOnlineBtn, 'Bringing Online...', async () => {
        await api(`/api/admin/printers/${pid}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            printProfile: { ignoreOfflineStatus: true },
          }),
        });
        await api(`/api/admin/printers/${pid}/spooler/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'set_online' }),
        }).catch(() => { });
        await loadPrintersAndAgents();
      });
      notifyToast('Printer brought online & Windows Work-Offline bypass enabled.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const spoolCtrl = e.target.closest('.spooler-ctrl-btn');
  if (spoolCtrl) {
    const act = spoolCtrl.dataset.action;
    if (act === 'purge') {
      const ok = await askConfirm({
        title: 'Purge Windows Print Queue',
        message: 'Remove ALL pending spooler jobs from this Windows printer queue?',
        confirmLabel: 'Purge Queue',
      });
      if (!ok) return;
    }
    try {
      await withButtonLoading(spoolCtrl, 'Running...', async () => {
        await api(`/api/admin/printers/${spoolCtrl.dataset.id}/spooler/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: act }),
        });
        await openSpoolerModal(Number(spoolCtrl.dataset.id));
        await loadPrintersAndAgents();
      });
      notifyToast(`Spooler command "${act}" executed.`, 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const spoolDef = e.target.closest('.spooler-defaults-btn');
  if (spoolDef) {
    const p = state.printersById.get(Number(spoolDef.dataset.id));
    if (!p) return;
    try {
      await withButtonLoading(spoolDef, 'Syncing...', async () => {
        await api(`/api/admin/printers/${p.id}/spooler/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'set_defaults',
            defaults: {
              color: Boolean(p.supports_color || p.printer_type === 'color' || p.printer_type === 'all'),
              duplexingMode: p.supports_duplex
                ? p.capabilities_json?.printProfile?.duplexBinding === 'duplexshort'
                  ? 'TwoSidedShortEdge'
                  : 'TwoSidedLongEdge'
                : 'OneSided',
              paperSize: p.supported_paper_sizes?.[0] || 'A4',
            },
          }),
        });
        await openSpoolerModal(p.id);
      });
      notifyToast('Synced kiosk defaults into Windows Printer Driver Configuration.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const spoolCancel = e.target.closest('.spooler-cancel-job-btn');
  if (spoolCancel) {
    try {
      await withButtonLoading(spoolCancel, 'Cancelling...', async () => {
        await api(`/api/admin/printers/${spoolCancel.dataset.id}/spooler/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'cancel_job', spoolerJobId: Number(spoolCancel.dataset.jid) }),
        });
        await openSpoolerModal(Number(spoolCancel.dataset.id));
      });
      notifyToast(`Cancelled spooler job #${spoolCancel.dataset.jid}`, 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const testP = e.target.closest('.test-printer-btn');
  if (testP) {
    const p = state.printersById.get(Number(testP.dataset.id));
    if (!p) return;
    document.getElementById('tpPrinterId').value = String(p.id);
    document.getElementById('tpPrinterLabel').textContent = `Target Queue: ${p.display_name} (${p.windows_printer_name})`;
    const tpPaper = document.getElementById('tpPaperSize');
    if (tpPaper) tpPaper.value = p.supported_paper_sizes?.[0] || 'A4';
    document.getElementById('tpColorMode').value = p.printer_type === 'color' ? 'color' : 'bw';
    document.getElementById('tpSides').value = 'single';
    document.getElementById('tpScaling').value = p.capabilities_json?.printProfile?.scaling || 'fit';
    getModal('testPrintModal')?.show();
    return;
  }

  const delP = e.target.closest('.delete-printer-btn');
  if (delP) {
    const p = state.printersById.get(Number(delP.dataset.id));
    const ok = await askConfirm({
      title: 'Delete Printer',
      message: `Remove "${p?.display_name || 'this printer'}" from RMSoftSpeed?`,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    try {
      await withButtonLoading(delP, 'Deleting...', async () => {
        await api(`/api/admin/printers/${delP.dataset.id}`, { method: 'DELETE' });
        await loadPrintersAndAgents();
      });
      notifyToast('Printer removed.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const agentBtn = e.target.closest('.agent-action-btn');
  if (agentBtn) {
    const act = agentBtn.dataset.action;
    if (act === 'revoke') {
      const ok = await askConfirm({
        title: 'Revoke Print Agent Token',
        message: 'Revoking disconnects this Windows Print Agent permanently and blocks its token. Continue?',
        confirmLabel: 'Revoke Permanently',
      });
      if (!ok) return;
    }
    try {
      await withButtonLoading(agentBtn, 'Updating...', async () => {
        await api(`/api/admin/agents/${agentBtn.dataset.id}/${act}`, { method: 'POST' });
        await loadPrintersAndAgents();
      });
      notifyToast(`Agent ${act} completed.`, 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const stickerBtn = e.target.closest('.view-sticker-btn');
  if (stickerBtn) {
    const b = state.barcodesById.get(Number(stickerBtn.dataset.id));
    if (b) openStickerModal(b);
    return;
  }

  const toggleBc = e.target.closest('.toggle-barcode-btn');
  if (toggleBc) {
    const b = state.barcodesById.get(Number(toggleBc.dataset.id));
    if (!b) return;
    try {
      await withButtonLoading(toggleBc, 'Updating...', async () => {
        await api(`/api/admin/barcodes/${b.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: !b.is_active }),
        });
        const list = await api('/api/admin/barcodes');
        renderBarcodesTable(list.barcodes || []);
      });
      notifyToast(`Barcode ${b.barcode_code} ${!b.is_active ? 'enabled' : 'disabled'}.`, 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const delBc = e.target.closest('.delete-barcode-btn');
  if (delBc) {
    const b = state.barcodesById.get(Number(delBc.dataset.id));
    const ok = await askConfirm({
      title: 'Delete Barcode',
      message: `Delete barcode ${b?.barcode_code || ''}? Scans to this code will stop working.`,
      confirmLabel: 'Delete Barcode',
    });
    if (!ok) return;
    try {
      await withButtonLoading(delBc, 'Deleting...', async () => {
        await api(`/api/admin/barcodes/${delBc.dataset.id}`, { method: 'DELETE' });
        const list = await api('/api/admin/barcodes');
        renderBarcodesTable(list.barcodes || []);
      });
      notifyToast('Barcode deleted.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const savePriceBtn = e.target.closest('.save-pricing-btn');
  if (savePriceBtn) {
    const row = savePriceBtn.closest('tr');
    try {
      await withButtonLoading(savePriceBtn, 'Saving...', () =>
        api(`/api/admin/pricing/${row.dataset.ruleId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pricingUnit: row.querySelector('.pr-unit').value,
            unitPrice: row.querySelector('.pr-price').value.trim(),
            minOrderAmount: row.querySelector('.pr-min').value.trim(),
            discountPercent: row.querySelector('.pr-disc').value.trim(),
            isActive: row.querySelector('.pr-active').checked,
          }),
        })
      );
      row.classList.remove('ad-row-dirty');
      savePriceBtn.textContent = 'Save';
      flashButtonSuccess(savePriceBtn, 'Saved ✓');
      notifyToast('Pricing rule updated.', 'success');
      runPriceSimulation().catch(() => { });
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const approveBtn = e.target.closest('.approve-counter-btn');
  if (approveBtn) {
    const payRow = state.paymentsById.get(Number(approveBtn.dataset.id));
    const isCash = payRow?.method === 'cash_counter';
    let raw = payRow?.raw_payload_json;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = {}; }
    }
    const isAutoPrinted = raw?.autoPrinted === true;

    const ok = await askConfirm({
      title: isAutoPrinted ? 'Confirm Cash Received' : 'Confirm Counter Payment & Auto-Print',
      message: isAutoPrinted
        ? 'Confirm that you have received the cash payment from the customer at the counter.'
        : isCash
          ? 'Confirm you have received the Cash payment at the counter. Approving immediately sends the PDF job to print!'
          : 'Confirm you have received this Cash / UPI payment at the counter. Approving immediately sends the PDF job to print!',
      confirmLabel: isAutoPrinted ? 'Confirm Received' : 'Approve & Auto-Print',
      confirmClass: 'btn-success',
    });
    if (!ok) return;
    try {
      const res = await withButtonLoading(approveBtn, 'Confirming...', async () => {
        const result = await api(`/api/admin/payments/${approveBtn.dataset.id}/approve-counter`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: 'Verified at shop counter' }),
        });
        await loadPayments({ silent: true });
        refreshShellAlerts();
        return result;
      });
      notifyToast(
        isAutoPrinted
          ? `Cash received confirmed for order ${res.orderNumber || ''}.`
          : `Payment approved! Order ${res.orderNumber || ''} sent to printer.`,
        'success'
      );
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const recPayBtn = e.target.closest('.reconcile-btn');
  if (recPayBtn) {
    try {
      const res = await withButtonLoading(recPayBtn, 'Checking...', async () => {
        const result = await api(`/api/admin/payments/${recPayBtn.dataset.id}/reconcile`, { method: 'POST' });
        await loadPayments({ silent: true });
        return result;
      });
      notifyToast(res.resolved ? 'Payment confirmed & queued!' : 'Gateway reports payment still pending.', res.resolved ? 'success' : 'info');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const refundBtn = e.target.closest('.refund-btn');
  if (refundBtn) {
    const ok = await askConfirm({
      title: 'Refund Captured Payment',
      message: 'Initiate full Razorpay refund for this captured transaction? This action cannot be undone.',
      confirmLabel: 'Process Refund',
    });
    if (!ok) return;
    try {
      await withButtonLoading(refundBtn, 'Refunding...', async () => {
        await api(`/api/admin/payments/${refundBtn.dataset.id}/refund`, { method: 'POST' });
        await loadPayments({ silent: true });
      });
      notifyToast('Refund processed via Razorpay.', 'success');
    } catch (err) {
      notifyToast(err.message, 'danger');
    }
    return;
  }

  const editUserBtn = e.target.closest('.edit-user-btn');
  if (editUserBtn) {
    const u = state.usersById.get(Number(editUserBtn.dataset.id));
    if (!u) return;
    document.getElementById('userForm').reset();
    document.getElementById('uId').value = String(u.id);
    document.getElementById('userModalTitle').textContent = `Edit Staff — ${u.email}`;
    document.getElementById('uFullName').value = u.full_name;
    document.getElementById('uEmail').value = u.email;
    document.getElementById('uEmail').disabled = true;
    document.getElementById('uRole').value = u.role;
    document.getElementById('uPasswordLabel').textContent = 'Reset Password (optional, min 8 chars)';
    document.getElementById('uPassword').required = false;
    document.getElementById('uIsActive').checked = Boolean(u.is_active);
    document.getElementById('uUnlockWrap').classList.remove('d-none');
    document.getElementById('uUnlock').checked = false;
    getModal('userModal')?.show();
  }
});

checkAuthAndBoot();
