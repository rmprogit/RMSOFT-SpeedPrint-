/* ───────────────────────────────────────────────
   RMSoftSpeed — Admin Login Logic
   login.js  (standalone — no admin.js dependency)
─────────────────────────────────────────────── */

(function () {
  'use strict';

  /* ── If already logged in, redirect straight to dashboard ── */
  const existingToken = sessionStorage.getItem('sp_admin_jwt');
  if (existingToken) {
    // Quick verify before redirecting
    fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${existingToken}` },
    })
      .then((r) => { if (r.ok) window.location.replace('/admin/index.html'); })
      .catch(() => { /* token invalid – stay on login */ });
  }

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

      sessionStorage.setItem('sp_admin_jwt', data.token);

      /* Redirect to the page the user originally wanted, or dashboard */
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.replace(next && next.startsWith('/admin/') ? next : '/admin/index.html');

    } catch (err) {
      showAlert(err.message || 'Something went wrong. Please try again.');
      setLoading(false);
    }
  });

})();
