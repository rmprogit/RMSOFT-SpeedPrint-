/* ───────────────────────────────────────────────
   RMSoftSpeed — Admin Login Logic
   login.js  (standalone — no admin.js dependency)
─────────────────────────────────────────────── */

(function () {
  'use strict';

  /* Clean up any legacy JWT stored in sessionStorage */
  try {
    sessionStorage.removeItem('sp_admin_jwt');
  } catch { /* ignore storage errors */ }

  function getSafeNextUrl() {
    const raw = new URLSearchParams(window.location.search).get('next') || '';
    if (
      raw &&
      raw.startsWith('/admin/') &&
      !raw.startsWith('//') &&
      !raw.includes('\\') &&
      !/[\x00-\x1f\x7f]/.test(raw) &&
      !raw.startsWith('/admin/login')
    ) {
      return raw;
    }
    return '/admin/index.html';
  }

  /* ── If already logged in via HttpOnly cookie, redirect to validated ?next= or dashboard ── */
  fetch('/api/auth/me', { credentials: 'same-origin' })
    .then((r) => {
      if (r.ok) window.location.replace(getSafeNextUrl());
    })
    .catch(() => { /* not signed in or offline – stay on login */ });

  /* ── DOM refs ── */
  const form      = document.getElementById('loginForm');
  const emailEl   = document.getElementById('loginEmail');
  const passEl    = document.getElementById('loginPassword');
  const alertEl   = document.getElementById('loginAlert');
  const submitBtn = document.getElementById('btnLoginSubmit');
  const showBtn   = document.getElementById('btnShowPassword');

  /* ── Show / Hide password toggle ── */
  if (showBtn && passEl) {
    showBtn.addEventListener('click', () => {
      const isHidden = passEl.type === 'password';
      passEl.type = isHidden ? 'text' : 'password';
      showBtn.textContent = isHidden ? 'Hide' : 'Show';
    });
  }

  /* ── Helpers ── */
  function showAlert(msg) {
    alertEl.textContent = msg;
    alertEl.classList.add('show');
  }

  function hideAlert() {
    alertEl.classList.remove('show');
  }

  function setLoading(loading) {
    submitBtn.disabled = loading;
    submitBtn.innerHTML = loading
      ? `<span class="login-spinner"></span> Signing in…`
      : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/>
            <polyline points="10 17 15 12 10 7"/>
            <line x1="15" y1="12" x2="3" y2="12"/>
          </svg>
          Sign In to Admin Panel`;
  }

  /* ── Form submit ── */
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideAlert();
    setLoading(true);

    try {
      const resp = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email:    emailEl.value.trim(),
          password: passEl.value,
        }),
      });

      const data = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        throw new Error(data.message || `Login failed (${resp.status})`);
      }

      /* Redirect to the validated same-origin page the user wanted, or dashboard */
      window.location.replace(getSafeNextUrl());

    } catch (err) {
      showAlert(err.message || 'Something went wrong. Please try again.');
      setLoading(false);
    }
  });

})();
