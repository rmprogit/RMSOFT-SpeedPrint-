(function initAdminShell() {
  const PAGE_META = {
    overview: {
      title: 'Dashboard Overview',
      subtitle: 'Live shop snapshot: today’s revenue, print queue, active printers & quick actions',
    },
    orders: {
      title: 'Orders & Barcode Lookup',
      subtitle: 'Search orders, check print & payment status, inspect receipts or trigger reprints',
    },
    payments: {
      title: 'Payments & Cash Approvals',
      subtitle: 'Approve customer Cash / UPI requests and review payment history',
    },
    printers: {
      title: 'Printers & Agents',
      subtitle: 'Add Windows printers, run test sheets & manage print queues',
    },
    'print-setup': {
      title: 'Print Setup',
      subtitle: 'Check printer health and choose whether jobs print on this PC or a Counter PC',
    },
    barcodes: {
      title: 'Barcode Studio',
      subtitle: 'Create printable QR & Code 128 counter stickers so customers can scan, pay & auto-print',
    },
    pricing: {
      title: 'Print Pricing Rules',
      subtitle: 'Set per-page / per-sheet rates and preview exact customer totals with GST',
    },
    gateway: {
      title: 'Payment Methods & Gateway',
      subtitle: 'Turn Cash at Counter ON/OFF, configure Razorpay online checkout & optional UPI QR fallback',
    },
    reports: {
      title: 'Sales & Printer Reports',
      subtitle: 'View daily revenue, B&W vs Color breakdown, printer totals & export Excel/PDF ledgers',
    },
    settings: {
      title: 'Shop, GST & File Retention',
      subtitle: 'Edit shop name on receipts, GST percentage, upload size limits & auto-cleanup timers',
    },
    staff: {
      title: 'Staff Accounts & Security',
      subtitle: 'Change your admin password or manage Operator, Admin & Auditor staff accounts',
    },
    audit: {
      title: 'Audit & Failure Logs',
      subtitle: 'Track staff actions, login history, reprints, payment events & hardware print errors',
    },
  };

  const ICONS = {
    overview: '<path d="M3 9.5L12 3l9 6.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1V9.5z"/>',
    orders: '<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 12h6M9 16h4"/>',
    payments: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
    printers: '<path d="M6 9V3h12v6"/><rect x="6" y="14" width="12" height="7" rx="1"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>',
    'print-setup': '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    barcodes: '<path d="M3 5v14M7 5v14M10 5v14M14 5v14M17 5v14M21 5v14"/>',
    pricing: '<path d="M6 4h11M6 9h11M6 14l7 6M6 14h4a4 4 0 0 0 0-8"/>',
    gateway: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/>',
    reports: '<path d="M3 3v18h18"/><path d="M7 16v-5M12 16V8M17 16v-3"/>',
    settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    staff: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    audit: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/>',
  };

  const activePage = document.body.dataset.page || 'overview';
  const meta = PAGE_META[activePage] || { title: 'Admin Console', subtitle: '' };
  const pageContent = document.getElementById('pageContent');

  const navLink = (page, href, label, extraHtml = '', perm = '') => {
    const isActive = activePage === page ? ' active' : '';
    const permAttr = perm ? ` data-perm="${perm}"` : '';
    const svgPath = ICONS[page] || ICONS.overview;
    return `<a class="ad-nav-btn${isActive}" href="${href}" data-nav="${page}"${permAttr}>
      <span class="ad-nav-btn-main">
        <svg class="ad-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${svgPath}</svg>
        <span>${label}</span>
      </span>
      ${extraHtml}
    </a>`;
  };

  const shellHtml = `
    <!-- LOGIN VIEW -->
    <div id="loginView" class="ad-login-wrap">
      <div class="ad-login-card">
        <div class="mb-4 text-center">
          <span class="badge bg-primary-subtle text-primary border border-primary-subtle mb-2 px-3 py-2 fw-bold">ADMIN PORTAL</span>
          <h3 class="fw-bold mb-1">RMSoftSpeed</h3>
          <p class="text-muted small mb-0">Sign in to manage orders, counter cash approvals, printers &amp; pricing</p>
        </div>
        <div id="loginAlert" class="alert alert-danger d-none small"></div>
        <form id="loginForm">
          <div class="mb-3">
            <label class="form-label fw-semibold" for="loginEmail">Admin Email</label>
            <input id="loginEmail" type="email" class="form-control form-control-lg" placeholder="admin@example.com" required autocomplete="username" />
          </div>
          <div class="mb-4">
            <label class="form-label fw-semibold" for="loginPassword">Password</label>
            <div class="input-group input-group-lg">
              <input id="loginPassword" type="password" class="form-control" placeholder="Enter your password" required autocomplete="current-password" />
              <button id="btnToggleLoginPwd" type="button" class="btn btn-outline-secondary fs-6">Show</button>
            </div>
          </div>
          <button id="btnLoginSubmit" type="submit" class="btn btn-primary btn-lg w-100 fw-bold">
            Sign In to Admin Panel
          </button>
        </form>
        <div class="text-center text-muted mt-3" style="font-size: 0.78rem;">
          Need help? Check your backend <code>.env</code> for default admin credentials.
        </div>
        <div class="d-flex justify-content-between mt-3 pt-3 border-top small">
          <a href="/" class="text-decoration-none fw-semibold">&larr; Customer Kiosk</a>
          <a href="/scan.html" class="text-decoration-none fw-semibold">Scan-to-Print Page &rarr;</a>
        </div>
      </div>
    </div>

    <!-- DASHBOARD SHELL -->
    <div id="dashboardView" class="ad-shell d-none">
      <aside class="ad-sidebar">
        <div class="ad-brand">
          <div class="d-flex justify-content-between align-items-center gap-2">
            <div>
              <div class="d-flex align-items-center gap-2">
                <span>RMSoftSpeed</span>
                <span id="sidebarGatewayPill" class="badge bg-secondary" style="font-size: 0.65rem;">CHECKING</span>
              </div>
              <div class="fw-normal text-secondary mt-1" style="font-size: 0.72rem;">Shop Kiosk Control</div>
            </div>
            <button id="btnMobileMenuToggle" type="button" class="ad-mobile-menu-btn d-lg-none" aria-expanded="false" aria-controls="adSidebarNav">
              <span>&#9776; Menu</span>
            </button>
          </div>
        </div>

        <div id="adSidebarNav" class="ad-nav-collapse">
          <div class="ad-nav-section">Daily Operations</div>
          ${navLink('overview', '/admin/index.html', 'Overview')}
          ${navLink('orders', '/admin/orders.html', 'Orders &amp; Scan', '<span id="navBadgeOrders" class="badge bg-danger d-none">0</span>')}
          ${navLink('payments', '/admin/payments.html', 'Payments &amp; Cash/UPI', '<span id="navBadgeCounter" class="badge bg-warning text-dark d-none">0</span>')}

          <div class="ad-nav-section">Printers &amp; Hardware</div>
          ${navLink('printers', '/admin/printers.html', 'Printers &amp; Agents')}
          ${navLink('print-setup', '/admin/print-setup.html', 'Print Setup')}

          <div class="ad-nav-section">Pricing, Barcodes &amp; Pay</div>
          ${navLink('barcodes', '/admin/barcodes.html', 'Barcode Studio')}
          ${navLink('pricing', '/admin/pricing.html', 'Pricing Rules')}
          ${navLink('gateway', '/admin/gateway.html', 'Payment Methods')}

          <div class="ad-nav-section">Reports &amp; Settings</div>
          ${navLink('reports', '/admin/reports.html', 'Reports &amp; Exports', '', 'reports:read')}
          ${navLink('settings', '/admin/settings.html', 'Shop &amp; GST Settings')}
          ${navLink('staff', '/admin/staff.html', 'Staff &amp; Security')}
          ${navLink('audit', '/admin/audit.html', 'Audit &amp; Failure Logs', '', 'audit:read')}

          <div class="ad-sidebar-footer">
            <div class="ad-user-chip">
              <div class="small text-light fw-semibold text-truncate" id="sidebarUserName">-</div>
              <div class="text-secondary text-uppercase" style="font-size: 0.7rem;" id="sidebarUserRole">-</div>
            </div>
            <div class="d-grid gap-2">
              <a href="/" target="_blank" class="btn btn-outline-secondary text-light btn-sm">Open Customer Kiosk</a>
              <a href="/scan.html" target="_blank" class="btn btn-outline-info btn-sm">Open Customer Scan UI</a>
              <button id="btnLogout" type="button" class="btn btn-outline-light btn-sm">Sign Out</button>
            </div>
          </div>
        </div>
      </aside>

      <div class="ad-main">
        <header class="ad-topbar">
          <div>
            <div class="d-flex align-items-center gap-2 flex-wrap">
              <h4 class="fw-bold mb-0" id="pageTitle">${meta.title}</h4>
              <span id="lastSyncText" class="badge bg-light text-secondary border fw-normal d-none d-md-inline-block"></span>
            </div>
            <div id="pageSubtitle" class="ad-page-subtitle">${meta.subtitle}</div>
          </div>
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <div class="form-check form-switch mb-0 me-1 d-none d-sm-flex align-items-center gap-2" title="Automatically refresh every 15 seconds">
              <input class="form-check-input" type="checkbox" id="toggleAutoRefresh" checked />
              <label class="form-check-label small fw-semibold text-muted" for="toggleAutoRefresh">Auto 15s</label>
            </div>
            <div class="input-group input-group-sm ad-quick-scan-group">
              <input id="quickBarcodeInput" type="text" class="form-control" placeholder="Scan or type Order # / SPK- / SPP-..." />
              <button id="btnQuickScan" class="btn btn-primary fw-semibold" type="button">Find</button>
            </div>
            <button id="btnRefreshTab" type="button" class="btn btn-outline-secondary btn-sm fw-semibold">Refresh</button>
            <button id="btnLogoutMobile" type="button" class="btn btn-outline-danger btn-sm d-lg-none">Logout</button>
          </div>
        </header>

        <div id="adContentMount" class="ad-content">
          <div id="attentionBanners" class="mb-3"></div>
          <div id="adminAlert" class="alert d-none"></div>
          <div id="pagePermissionGuard" class="alert alert-danger d-none"></div>
        </div>
      </div>
    </div>

    <!-- TOAST STACK -->
    <div id="toastContainer" class="ad-toast-wrap toast-container"></div>

    <!-- ORDER DETAIL & BARCODE MODAL -->
    <div class="modal fade" id="orderModal" tabindex="-1">
      <div class="modal-dialog modal-lg modal-dialog-scrollable">
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title fw-bold">Order Details &amp; Print Control</h5>
            <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
          </div>
          <div class="modal-body" id="orderModalBody"></div>
        </div>
      </div>
    </div>

    <!-- BARCODE STICKER & POSTER MODAL -->
    <div class="modal fade" id="stickerModal" tabindex="-1">
      <div class="modal-dialog modal-lg">
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title fw-bold">Printable Scan-Pay-Print Barcode Sticker</h5>
            <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
          </div>
          <div class="modal-body">
            <div id="stickerPrintArea" class="ad-sticker-sheet mb-3">
              <div class="badge bg-dark mb-2" id="stShopBadge">RMSoftSpeed SELF-SERVICE</div>
              <h4 class="fw-bold mb-1" id="stTitle">-</h4>
              <div class="small text-muted mb-2" id="stDesc"></div>
              <div class="p-2 rounded bg-light border mb-3 small fw-semibold" id="stPriceBadge"></div>
              <div id="stQrImgWrap" class="d-inline-block p-2 border rounded bg-white mb-2"></div>
              <div class="mt-2">
                <svg id="stBarcodeSvg" class="w-100"></svg>
              </div>
              <div class="small text-muted mt-2">
                1. Scan QR or Barcode &bull; 2. Verify PDF &amp; Pay &bull; 3. Automatic Print Starts!
              </div>
            </div>
            <div class="d-flex justify-content-center gap-2 flex-wrap">
              <button id="btnPrintSticker" type="button" class="btn btn-dark fw-bold">Print Counter Sticker</button>
              <a id="btnDownloadQrPng" href="#" download="rmsoftspeed-qr.png" class="btn btn-outline-primary fw-semibold">Download QR PNG</a>
              <button id="btnCopyScanUrl" type="button" class="btn btn-outline-secondary fw-semibold">Copy Scan Link</button>
              <a id="btnOpenScanUrl" href="#" target="_blank" class="btn btn-success fw-semibold">Open Customer Scan Page</a>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- REUSABLE CONFIRMATION MODAL -->
    <div class="modal fade" id="confirmModal" tabindex="-1">
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title fw-bold" id="confirmModalTitle">Confirm Action</h5>
            <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
          </div>
          <div class="modal-body" id="confirmModalBody"></div>
          <div class="modal-footer">
            <button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">Cancel</button>
            <button type="button" id="confirmModalOk" class="btn btn-danger fw-bold">Confirm</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const shellHost = document.createElement('div');
  shellHost.id = 'adminShellRoot';
  shellHost.innerHTML = shellHtml;
  document.body.prepend(shellHost);

  const mount = document.getElementById('adContentMount');
  if (mount && pageContent) {
    pageContent.classList.remove('d-none');
    mount.appendChild(pageContent);
  }
})();
