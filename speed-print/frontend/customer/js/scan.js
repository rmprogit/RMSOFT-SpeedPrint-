let pdfjsLibInstance = null;
let pdfjsLoadPromise = null;

function getPdfJs() {
  if (pdfjsLibInstance) return Promise.resolve(pdfjsLibInstance);
  if (!pdfjsLoadPromise) {
    pdfjsLoadPromise = import('/vendor/pdfjs/pdf.min.mjs')
      .then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
        pdfjsLibInstance = lib;
        return lib;
      })
      .catch((err) => {
        pdfjsLoadPromise = null;
        throw err;
      });
  }
  return pdfjsLoadPromise;
}

// Silently pre-warm PDF.js in background during idle time so it is instantly ready when user selects a file
if (typeof window !== 'undefined') {
  const schedulePrewarm = () => {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => getPdfJs().catch(() => { }), { timeout: 3500 });
    } else {
      setTimeout(() => getPdfJs().catch(() => { }), 2000);
    }
  };
  if (document.readyState === 'complete') schedulePrewarm();
  else window.addEventListener('load', schedulePrewarm, { once: true });
}

const state = {
  csrfToken: '',
  settings: {},
  pricing: [],
  printers: [],
  latestCalculation: null,
  paymentCapabilities: {
    razorpayConfigured: false,
    razorpayMode: 'unconfigured',
    cashCounterEnabled: true,
    upiFallbackEnabled: false,
    upiVpa: '',
    upiMerchantName: 'RMSoftSpeed',
  },
  barcode: null,
  preloadedOrder: null,
  orderUuid: null,
  trackingToken: null,
  uploadedItems: [],
  activeItemIndex: 0,
  maxFilesPerOrder: 10,
  totalPages: 0,
  pdfDocProxy: null,
  previewRenderTask: null,
  currentPreviewPage: 1,
  previewReqSeq: 0,
  config: {
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pageRangeSpec: 'all',
    isCustomRange: false,
  },
  latestCanPay: false,
  cashOrder: null,
  cashPollTimer: null,
  upiOrder: null,
  upiPollTimer: null,
  pollTimer: null,
  pendingCapturePollTimer: null,
  completedOrderId: null,
  isPolling: false,
  isCashPolling: false,
  isUpiPolling: false,
  lastRenderedBarcodeVal: null,
  lastRenderedQrPayload: null,
  idleSecondsLeft: 90,
  idleTimer: null,
  razorpayLoaded: false,
  cameraStream: null,
  cameraRafId: null,
  detector: null,
  priceReqSeq: 0,
  isPaymentBusy: false,
  isUploading: false,
  isRenderingPreview: false,
};

let sessionInitPromise = null;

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

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setBtnLoading(btn, isLoading, loadingText = 'Please wait...') {
  if (!btn) return;
  if (isLoading) {
    if (!btn.dataset.origHtml) {
      btn.dataset.origHtml = btn.innerHTML;
    }
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span><span>${esc(loadingText)}</span>`;
  } else {
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
    btn.removeAttribute('aria-busy');
  }
}

function clearAllPayBtnLoading() {
  [
    document.getElementById('btnScanPayRazorpay'),
    document.getElementById('btnScanPayCash'),
    document.getElementById('btnScanPayUpi'),
  ].forEach((b) => setBtnLoading(b, false));
}

function showAlert(message, type = 'danger') {
  const el = document.getElementById('scanAlert');
  if (!el) return;
  el.textContent = message;
  el.className = `alert alert-${type}`;
  el.classList.remove('d-none');
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideAlert() {
  document.getElementById('scanAlert').classList.add('d-none');
}

function setActiveStep(stepNum) {
  document.querySelectorAll('.sp-step-pill').forEach((pill) => {
    const n = Number(pill.dataset.step);
    pill.classList.remove('active', 'done');
    if (n < stepNum) pill.classList.add('done');
    else if (n === stepNum) pill.classList.add('active');
  });
  document.getElementById('scanEntrySection').classList.toggle('d-none', stepNum !== 1);
  document
    .getElementById('barcodeWorkspaceSection')
    .classList.toggle('d-none', stepNum !== 2 && stepNum !== 3);
  document.getElementById('scanCompletedSection').classList.toggle('d-none', stepNum !== 4);
}

async function apiFetch(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  if (method !== 'GET' && !getCsrfToken() && sessionInitPromise && url !== '/api/customer/session') {
    await sessionInitPromise.catch(() => { });
  }
  const headers = new Headers(opts.headers || {});
  const csrf = getCsrfToken();
  if (csrf && method !== 'GET') {
    headers.set('X-CSRF-Token', csrf);
  }
  const resp = await fetch(url, { ...opts, method, headers, credentials: 'same-origin' });
  const contentType = resp.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await resp.json() : await resp.text();
  if (!resp.ok) {
    const err = new Error(data?.message || `Request failed (${resp.status})`);
    err.code = data?.error;
    err.status = resp.status;
    throw err;
  }
  return data;
}

function extractBarcodeCode(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) return '';
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const u = new URL(trimmed);
      const code = u.searchParams.get('code');
      const token = u.searchParams.get('token');
      if (
        u.origin === window.location.origin &&
        u.pathname.endsWith('/track.html') &&
        code &&
        token
      ) {
        window.location.href = `/track.html?code=${encodeURIComponent(code)}&token=${encodeURIComponent(token)}`;
        return '';
      }
      if (code) return code.trim();
    }
  } catch {
    // fallback to trimmed string
  }
  return trimmed;
}

function renderStandardRates() {
  const a4Rules = state.pricing.filter((r) => r.paper_size === 'A4');
  const html = a4Rules
    .map((r) => {
      const mode = r.color_mode === 'color' ? 'Color' : 'B&W';
      const side = r.sides === 'double' ? 'Double' : 'Single';
      const unit = r.pricing_unit === 'per_sheet' ? 'sheet' : 'page';
      return `<div class="d-flex justify-content-between py-1 border-bottom">
        <span>${mode} (${side})</span>
        <strong>&#8377;${esc(r.unit_price)}/${unit}</strong>
      </div>`;
    })
    .join('');
  document.getElementById('scanRatePreview').innerHTML =
    html || '<div class="text-muted">Rates loaded from server.</div>';
}

function updateCameraAvailabilityHint() {
  const card = document.getElementById('cameraScannerCard');
  const statusEl = document.getElementById('cameraStatusText');
  const btn = document.getElementById('btnToggleCamera');
  const supported =
    Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) &&
    'BarcodeDetector' in window;

  if (!supported) {
    if (card) card.classList.add('d-none');
    btn.disabled = true;
    return;
  }

  if (card) card.classList.remove('d-none');
  statusEl.textContent = 'Ready to scan QR codes and barcode stickers.';
  btn.disabled = false;
}

function stopCameraScanner() {
  if (state.cameraRafId) {
    cancelAnimationFrame(state.cameraRafId);
    state.cameraRafId = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  const video = document.getElementById('cameraVideo');
  if (video) video.srcObject = null;
  document.getElementById('cameraPreviewWrap').classList.add('d-none');
  const toggleBtn = document.getElementById('btnToggleCamera');
  setBtnLoading(toggleBtn, false);
  if (toggleBtn) {
    toggleBtn.disabled = false;
    toggleBtn.textContent = 'Start Camera Scan';
  }
}

async function startCameraScanner() {
  hideAlert();
  if (state.cameraStream) {
    stopCameraScanner();
    return;
  }
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) {
    showAlert('Camera BarcodeDetector is not supported on this browser.', 'warning');
    return;
  }

  const toggleBtn = document.getElementById('btnToggleCamera');
  setBtnLoading(toggleBtn, true, 'Starting Camera...');
  try {
    let formats = ['qr_code', 'code_128', 'code_39', 'ean_13'];
    if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const filtered = formats.filter((f) => supported.includes(f));
      if (filtered.length > 0) formats = filtered;
    }
    state.detector = new window.BarcodeDetector({ formats });
    state.cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    const video = document.getElementById('cameraVideo');
    video.srcObject = state.cameraStream;
    await video.play();
    document.getElementById('cameraPreviewWrap').classList.remove('d-none');
    setBtnLoading(toggleBtn, false);
    toggleBtn.disabled = false;
    toggleBtn.textContent = 'Stop Camera';

    const scanFrame = async () => {
      if (!state.cameraStream) return;
      try {
        if (video.readyState >= 2) {
          const hits = await state.detector.detect(video);
          if (hits && hits.length > 0) {
            const raw = hits[0].rawValue;
            const code = extractBarcodeCode(raw);
            if (code) {
              stopCameraScanner();
              document.getElementById('barcodeCodeInput').value = code;
              await lookupBarcode(code);
              return;
            }
          }
        }
      } catch {
        // Ignore transient frame decode error
      }
      state.cameraRafId = requestAnimationFrame(scanFrame);
    };
    state.cameraRafId = requestAnimationFrame(scanFrame);
  } catch (err) {
    stopCameraScanner();
    showAlert(`Unable to start camera scanner: ${err.message}`, 'warning');
  }
}

async function initSession() {
  const data = await apiFetch('/api/customer/session');
  state.csrfToken = data.csrfToken || getCookie('sp_csrf') || '';
  state.settings = data.settings || {};
  state.pricing = data.pricing || [];
  state.printers = data.printers || [];
  state.paymentCapabilities = data.paymentCapabilities || state.paymentCapabilities;

  document.getElementById('scanShopTitle').textContent = state.settings.shop_name || 'RMSoftSpeed';
  document.getElementById('scanMaxSizeLabel').textContent = state.settings.max_pdf_size_mb || 50;
  state.maxFilesPerOrder = Number(state.settings.max_files_per_order || 10);
  const scanMaxFilesLabel = document.getElementById('scanMaxFilesLabel');
  const scanUploadedFilesMax = document.getElementById('scanUploadedFilesMax');
  if (scanMaxFilesLabel) scanMaxFilesLabel.textContent = String(state.maxFilesPerOrder);
  if (scanUploadedFilesMax) scanUploadedFilesMax.textContent = String(state.maxFilesPerOrder);

  renderStandardRates();
  updateCameraAvailabilityHint();
  if (state.paymentCapabilities?.razorpayConfigured) {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => loadRazorpayScript().catch(() => { }), { timeout: 4000 });
    } else {
      setTimeout(() => loadRazorpayScript().catch(() => { }), 2000);
    }
  }

  resetIdleTimer();

  const urlParams = new URLSearchParams(window.location.search);
  const codeParam = urlParams.get('code');
  if (codeParam) {
    document.getElementById('barcodeCodeInput').value = codeParam.trim();
    await lookupBarcode(codeParam.trim());
  }
}

function updatePaymentButtonsState(canPay) {
  const rzpBtn = document.getElementById('btnScanPayRazorpay');
  const cashBtn = document.getElementById('btnScanPayCash');
  const upiBtn = document.getElementById('btnScanPayUpi');
  const caps = state.paymentCapabilities || {};
  const razorpayEnabled = false; // Razorpay is currently on hold in customer UI
  const cashEnabled = caps.cashCounterEnabled !== false;
  const upiEnabled = Boolean(caps.upiFallbackEnabled);

  if (rzpBtn) {
    rzpBtn.classList.remove('d-none');
    rzpBtn.className =
      'btn btn-outline-secondary sp-btn-xl d-flex align-items-center justify-content-between opacity-75';
    rzpBtn.style.cursor = 'not-allowed';
    rzpBtn.innerHTML =
      '<span>&#128274; Razorpay Online Payment</span><span class="badge bg-warning text-dark rounded-pill px-2 py-1" style="font-size: 0.72rem;">ON HOLD</span>';
    rzpBtn.disabled = true;
    rzpBtn.setAttribute('aria-disabled', 'true');
  }

  const rzpNotice = document.getElementById('scanRzpOfflineNotice');
  if (rzpNotice) {
    const anyMethodEnabled = razorpayEnabled || cashEnabled || upiEnabled;
    if (!anyMethodEnabled) {
      rzpNotice.textContent = 'No payment methods are currently enabled. Please contact the shop counter.';
      rzpNotice.classList.remove('d-none');
    } else {
      rzpNotice.classList.add('d-none');
    }
  }

  if (cashBtn) {
    if (cashEnabled) {
      cashBtn.classList.remove('d-none');
      cashBtn.className = razorpayEnabled
        ? 'btn btn-outline-success sp-btn-xl fw-bold'
        : 'btn btn-success sp-btn-xl';
      cashBtn.disabled = !canPay;
    } else {
      cashBtn.classList.add('d-none');
      cashBtn.disabled = true;
    }
  }

  if (upiBtn) {
    if (upiEnabled) {
      upiBtn.classList.remove('d-none');
      upiBtn.disabled = !canPay;
    } else {
      upiBtn.classList.add('d-none');
      upiBtn.disabled = true;
    }
  }
}

function openScanCashConfirmModal() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  const calc = state.latestCalculation;
  const b = calc?.breakdown;
  const totalAmount = b?.totalAmount || '';

  const modalEl = document.getElementById('scanCashConfirmModal');
  if (modalEl) {
    const amountEl = document.getElementById('scanModalCashAmount');
    const summaryEl = document.getElementById('scanModalCashSummary');
    if (amountEl && totalAmount) {
      amountEl.textContent = `\u20B9${totalAmount}`;
    }
    if (summaryEl && b) {
      const fileCount = b.fileCount || state.uploadedItems?.length || 1;
      const pages = b.totalPrintablePages || b.printablePages || 1;
      const copies = b.copies || 1;
      const color = b.colorMode === 'color' ? 'Full Color' : 'Black & White';
      const sides = b.sides === 'double' ? 'Double Side' : 'Single Side';
      const filesPrefix = fileCount > 1 ? `${fileCount} Files \u2022 ` : '';
      summaryEl.textContent = `${filesPrefix}${pages} Page(s) \u2022 ${copies} Cop${copies > 1 ? 'ies' : 'y'} \u2022 ${color} \u2022 ${sides}`;
    }

    if (window.bootstrap?.Modal) {
      try {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
        return;
      } catch (e) {
        console.warn('Bootstrap modal failed to show, falling back to confirm', e);
      }
    }
  }

  const promptMsg = totalAmount
    ? `Request Cash Token to pay \u20B9${totalAmount} at the shop counter?`
    : `Request Cash Token to pay at the shop counter?`;
  if (confirm(promptMsg)) {
    startCashCounterPayment();
  }
}

function applyBarcodeConfigLocks() {
  const b = state.barcode;
  if (!b) return;
  const allowEdit = Boolean(b.allowCustomerConfig);
  const isPreloaded = b.barcodeType === 'preloaded_job';

  const hasFlexibleOptions = b.colorMode === 'all' || b.sides === 'all';
  const lockBadge = document.getElementById('configLockBadge');
  if (allowEdit || hasFlexibleOptions) {
    lockBadge.className = 'badge bg-primary';
    lockBadge.textContent = 'Customer Selectable Options';
  } else if (isPreloaded) {
    lockBadge.className = 'badge bg-dark';
    lockBadge.textContent = 'Pre-Loaded Fixed Job';
  } else {
    lockBadge.className = 'badge bg-secondary';
    lockBadge.textContent = 'Color / Paper / Sides Locked by Barcode';
  }

  document.querySelectorAll('.scan-opt-btn').forEach((btn) => {
    const group = btn.dataset.group;
    const val = btn.dataset.value;
    btn.classList.toggle('selected', state.config[group] === val);
    const isGroupEditable =
      allowEdit ||
      (group === 'colorMode' && b.colorMode === 'all') ||
      (group === 'sides' && b.sides === 'all');
    btn.disabled = !isGroupEditable;
  });

  const isMultiFile = state.uploadedItems.length > 1;
  const lockCopiesAndRange = isPreloaded && !allowEdit;
  const lockCustomRange = lockCopiesAndRange || isMultiFile;
  const maxCopies = Math.max(1, Number(state.settings.max_copies || 200));
  const copiesInput = document.getElementById('scanCopiesInput');
  if (copiesInput) {
    copiesInput.max = String(maxCopies);
    copiesInput.value = String(state.config.copies);
    copiesInput.disabled = lockCopiesAndRange;
  }
  document.getElementById('btnScanCopiesMinus').disabled = lockCopiesAndRange;
  document.getElementById('btnScanCopiesPlus').disabled = lockCopiesAndRange;
  document.getElementById('btnScanRangeAll').disabled = lockCopiesAndRange;
  document.getElementById('btnScanRangeCustom').disabled = lockCustomRange;
  document.getElementById('scanPageRangeInput').disabled = lockCustomRange;
  if (isMultiFile) {
    state.config.isCustomRange = false;
    document.getElementById('scanPageRangeInput').classList.add('d-none');
    document.getElementById('scanPageRangeInput').value = '';
    document.getElementById('btnScanRangeAll').className = 'btn btn-sm btn-primary fw-semibold flex-fill py-2';
    document.getElementById('btnScanRangeCustom').className =
      'btn btn-sm btn-outline-secondary fw-semibold flex-fill py-2';
  } else {
    document.getElementById('btnScanRangeAll').className = state.config.isCustomRange
      ? 'btn btn-sm btn-outline-primary fw-semibold flex-fill py-2'
      : 'btn btn-sm btn-primary fw-semibold flex-fill py-2';
    document.getElementById('btnScanRangeCustom').className = state.config.isCustomRange
      ? 'btn btn-sm btn-primary fw-semibold flex-fill py-2'
      : 'btn btn-sm btn-outline-primary fw-semibold flex-fill py-2';
  }
}

async function lookupBarcode(rawCode) {
  hideAlert();
  stopCashPolling();
  stopUpiPolling();
  const code = extractBarcodeCode(rawCode);
  if (!code) return;

  const btn = document.getElementById('btnLookupBarcode');
  setBtnLoading(btn, true, 'Loading Pass...');
  try {
    const res = await apiFetch(`/api/customer/barcodes/${encodeURIComponent(code)}`);
    if (res.kind === 'order_receipt') {
      state.barcode = null;
      state.preloadedOrder = null;
      const targetRef = res.orderUuid || res.orderNumber || res.barcodeCode;
      if (res.requiresTrackingToken && !res.trackingToken) {
        // Probe once in case this browser still holds the original kiosk session cookie
        try {
          const ownedOrder = await apiFetch(`/api/orders/${encodeURIComponent(targetRef)}`);
          state.orderUuid = ownedOrder.orderUuid || targetRef;
          state.trackingToken = null;
          await showCompletedOrder(state.orderUuid);
          return;
        } catch (probeErr) {
          if (probeErr && (probeErr.status === 401 || probeErr.status === 403)) {
            const ordNum = res.orderNumber || res.barcodeCode || code;
            const statusText = res.orderStatus ? ` (${String(res.orderStatus).toUpperCase()})` : '';
            showAlert(
              `Order ${ordNum}${statusText} found. For privacy, scan the QR code on your receipt (which includes your private tracking link) or ask at the counter to view full details & invoice.`,
              'info'
            );
            return;
          }
          throw probeErr;
        }
      }
      state.orderUuid = res.orderUuid || targetRef;
      state.trackingToken = res.trackingToken || null;
      await showCompletedOrder(state.orderUuid);
      return;
    }

    const b = res.barcode;
    state.barcode = b;
    state.preloadedOrder = res.preloadedOrder || null;
    state.orderUuid = res.preloadedOrder ? res.preloadedOrder.orderUuid : null;
    state.trackingToken = null;
    state.cashOrder = null;
    state.upiOrder = null;
    document.getElementById('scanCashBox').classList.add('d-none');
    document.getElementById('scanUpiBox').classList.add('d-none');
    document.getElementById('scanUpiStatusBox').classList.add('d-none');

    state.config = {
      colorMode: b.colorMode && b.colorMode !== 'all' ? b.colorMode : 'bw',
      paperSize: b.paperSize && b.paperSize !== 'all' ? b.paperSize : 'A4',
      sides: b.sides && b.sides !== 'all' ? b.sides : 'single',
      copies: Number(b.copies || 1),
      pageRangeSpec: res.preloadedOrder?.pageRangeSpec || 'all',
      isCustomRange:
        Boolean(res.preloadedOrder?.pageRangeSpec) && res.preloadedOrder.pageRangeSpec !== 'all',
    };

    document.getElementById('activeBarcodeCode').textContent = b.code;
    document.getElementById('activeBarcodeTitle').textContent = b.title || 'Print Pass';
    document.getElementById('activeBarcodeDesc').textContent =
      b.description ||
      (b.barcodeType === 'preloaded_job'
        ? 'Counter pre-loaded PDF print order ready for instant payment and automatic printing.'
        : 'Upload your PDF below to automatically apply these print & rate settings.');

    const typeBadge = document.getElementById('activeBarcodeTypeBadge');
    if (b.barcodeType === 'preloaded_job') {
      typeBadge.className = 'badge bg-success';
      typeBadge.textContent = 'Pre-Loaded PDF Order';
    } else {
      typeBadge.className = 'badge bg-primary';
      typeBadge.textContent = 'Pricing Pass • Upload PDF';
    }

    const priceBadge = document.getElementById('activePriceRuleBadge');
    if (b.fixedAmount) {
      priceBadge.textContent = `Fixed Total: \u20B9${b.fixedAmount}`;
    } else {
      const u = b.pricingUnit === 'per_sheet' ? 'sheet' : 'page';
      const cStr = b.colorMode === 'all' ? 'Any Color/BW' : b.colorMode.toUpperCase();
      const sStr = b.sides === 'all' ? 'Single/Double' : b.sides;
      priceBadge.textContent = b.effectiveUnitPrice
        ? `\u20B9${b.effectiveUnitPrice} / ${u} (${b.paperSize} ${cStr} ${sStr})`
        : `Standard Rates (${b.paperSize} ${cStr} ${sStr})`;
    }

    const autoBadge = document.getElementById('activeAutoPrintBadge');
    autoBadge.textContent = b.autoPrintOnPay ? 'Auto-Print Immediately on Pay' : 'Queued on Pay';

    if (b.barcodeType === 'preloaded_job' && res.preloadedOrder) {
      document.getElementById('scanUploadCard').classList.add('d-none');
      document.getElementById('scanPreviewCard').classList.remove('d-none');
      document.getElementById('btnScanChangePdf').classList.add('d-none');
      const addMoreBtn = document.getElementById('btnScanAddMoreFiles');
      if (addMoreBtn) addMoreBtn.classList.add('d-none');
      const stripEl = document.getElementById('scanUploadedFilesStrip');
      if (stripEl) stripEl.classList.add('d-none');
      state.uploadedItems = [];
      state.activeItemIndex = 0;

      const po = res.preloadedOrder;
      state.totalPages = Number(po.totalPages || 1);
      state.currentPreviewPage = 1;
      document.getElementById('scanDocFilename').textContent = po.filename || 'document.pdf';
      document.getElementById('scanDocMetaSummary').textContent = `${po.totalPages} page(s) • Range: ${po.pageRangeSpec || 'all'
        } • ${po.copies || b.copies} copy(ies)`;
      document.getElementById('scanPreviewTotalPages').textContent = String(state.totalPages);
      document.getElementById('scanPageRangeInput').value =
        po.pageRangeSpec && po.pageRangeSpec !== 'all' ? po.pageRangeSpec : '';
      document.getElementById('scanPageRangeInput').classList.toggle('d-none', !state.config.isCustomRange);

      applyBarcodeConfigLocks();
      setActiveStep(2);
      if (window.innerWidth < 992) window.scrollTo({ top: 0, behavior: 'smooth' });

      if (po.breakdown) {
        renderPriceBreakdown({
          breakdown: po.breakdown,
          printerCompatibility: b.printerCompatibility || { available: true },
        });
      }
      await loadPdfPreview(po.previewUrl);
      if (!po.breakdown) {
        await refreshPrice();
      }
    } else {
      state.uploadedItems = [];
      state.activeItemIndex = 0;
      document.getElementById('scanUploadCard').classList.remove('d-none');
      document.getElementById('scanPreviewCard').classList.add('d-none');
      document.getElementById('btnScanChangePdf').classList.remove('d-none');
      const addMoreBtn = document.getElementById('btnScanAddMoreFiles');
      if (addMoreBtn) addMoreBtn.classList.remove('d-none');
      const stripEl = document.getElementById('scanUploadedFilesStrip');
      if (stripEl) stripEl.classList.add('d-none');
      document.getElementById('scanPageRangeInput').value = '';
      document.getElementById('scanPageRangeInput').classList.add('d-none');
      document.getElementById('scanPageRangeHint').textContent = 'Printing all pages';
      document.getElementById('scanPriceBreakdown').innerHTML =
        '<div class="text-muted">Upload your PDF document on the left to calculate exact total &amp; pay.</div>';
      document.getElementById('scanPrinterWarning').classList.add('d-none');
      state.latestCanPay = false;
      updatePaymentButtonsState(false);
      applyBarcodeConfigLocks();
      setActiveStep(2);
      if (window.innerWidth < 992) window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    // Reflect scanned code cleanly in URL without reloading
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('code', b.code);
    window.history.replaceState({}, '', nextUrl.toString());
  } catch (err) {
    showAlert(err.message, 'danger');
  } finally {
    setBtnLoading(btn, false);
    btn.disabled = false;
  }
}

async function uploadPdfWithProgress(file, onProgress, orderUuid = null) {
  if (!getCsrfToken() && sessionInitPromise) {
    await sessionInitPromise.catch(() => { });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/customer/barcodes/${encodeURIComponent(state.barcode.code)}/upload-pdf`, true);
    xhr.withCredentials = true;
    const csrf = getCsrfToken() || document.querySelector('meta[name="csrf-token"]')?.getAttribute('content');
    if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && onProgress) {
        const pct = Math.min(99, Math.round((evt.loaded / evt.total) * 100));
        onProgress(pct);
      }
    };
    xhr.onload = () => {
      let data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = xhr.responseText;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const err = new Error(data?.message || `Upload failed (${xhr.status})`);
        err.code = data?.error;
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('Network connection failed during upload'));
    xhr.ontimeout = () => reject(new Error('Upload timed out. Please try again.'));
    xhr.timeout = 120000;
    const fd = new FormData();
    fd.append('pdf', file);
    if (orderUuid) {
      fd.append('orderUuid', orderUuid);
    }
    xhr.send(fd);
  });
}

async function ensureCompatibleImage(file, onStatusUpdate = null) {
  if (!file) return file;
  const ext = (file.name || '').split('.').pop().toLowerCase();

  // PDF and Word documents are preserved as-is
  if (
    ['pdf', 'doc', 'docx'].includes(ext) ||
    file.type === 'application/pdf' ||
    file.type.includes('word') ||
    file.type.includes('officedocument')
  ) {
    return file;
  }

  const isImage =
    file.type.startsWith('image/') ||
    ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'svg', 'heic', 'heif'].includes(ext);

  if (!isImage) {
    return file;
  }

  if (typeof onStatusUpdate === 'function') {
    onStatusUpdate('Optimizing image for fast printing...');
  }

  try {
    return await new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const naturalW = img.naturalWidth || img.width;
        const naturalH = img.naturalHeight || img.height;

        if (!naturalW || !naturalH) {
          return resolve(file);
        }

        // Limit maximum dimension to 2400px (standard A4 at ~250 DPI for crisp print quality)
        // This drops massive 10MB-15MB camera photos down to ~350KB-600KB in ~100ms
        const MAX_DIM = 2400;
        let targetW = naturalW;
        let targetH = naturalH;
        if (targetW > MAX_DIM || targetH > MAX_DIM) {
          if (targetW > targetH) {
            targetH = Math.round((targetH * MAX_DIM) / targetW);
            targetW = MAX_DIM;
          } else {
            targetW = Math.round((targetW * MAX_DIM) / targetH);
            targetH = MAX_DIM;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d', { alpha: false });

        // Clean white background (prevents transparent PNGs from printing as black blocks)
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        canvas.toBlob(
          (blob) => {
            if (blob && (blob.size < file.size || ext !== 'jpg')) {
              const baseName = file.name.replace(/\.[^/.]+$/, '');
              const converted = new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
              resolve(converted);
            } else {
              resolve(file);
            }
          },
          'image/jpeg',
          0.88
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(file);
      };
      img.src = url;
    });
  } catch {
    return file;
  }
}

function validateClientFiles(files) {
  const allowedExts = ['pdf', 'doc', 'docx', 'jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'heic', 'heif'];
  const maxMb = Number(state.settings.max_pdf_size_mb || 50);
  const maxBytes = maxMb * 1024 * 1024;
  for (const f of files) {
    const ext = (f.name || '').split('.').pop().toLowerCase();
    const isAllowed =
      allowedExts.includes(ext) ||
      f.type === 'application/pdf' ||
      f.type.startsWith('image/') ||
      f.type.includes('word') ||
      f.type.includes('officedocument');
    if (!isAllowed) {
      return `"${f.name}" is not supported. Only PDF, Word (.doc, .docx), and Image files are accepted.`;
    }
    if (f.size > maxBytes) {
      return `"${f.name}" exceeds ${maxMb} MB limit.`;
    }
  }
  return null;
}

function renderScanUploadedFilesUi() {
  const items = state.uploadedItems || [];
  const maxFiles = state.maxFilesPerOrder || 10;
  const isPreloaded = state.barcode?.barcodeType === 'preloaded_job';
  const countEl = document.getElementById('scanUploadedFilesCount');
  const maxEl = document.getElementById('scanUploadedFilesMax');
  const stripEl = document.getElementById('scanUploadedFilesStrip');
  const listEl = document.getElementById('scanUploadedFilesList');
  const addMoreBtn = document.getElementById('btnScanAddMoreFiles');

  if (countEl) countEl.textContent = String(items.length);
  if (maxEl) maxEl.textContent = String(maxFiles);

  if (addMoreBtn) {
    const hideAdd = isPreloaded || items.length >= maxFiles || items.length === 0;
    addMoreBtn.classList.toggle('d-none', hideAdd);
    addMoreBtn.disabled = state.isUploading || hideAdd;
    addMoreBtn.textContent = `+ Add Files (${items.length}/${maxFiles})`;
  }

  if (stripEl) {
    stripEl.classList.toggle('d-none', isPreloaded || items.length <= 1);
  }

  if (listEl) {
    listEl.innerHTML = items
      .map((item, idx) => {
        const isActive = idx === state.activeItemIndex;
        return `
          <div class="sp-file-item ${isActive ? 'active' : ''}" data-action="select-file" data-index="${idx}" role="button" tabindex="0">
            <div class="sp-file-item-info">
              <span class="sp-file-index">${idx + 1}</span>
              <span class="sp-file-name" title="${esc(item.originalFilename)}">${esc(item.originalFilename)}</span>
            </div>
            <div class="sp-file-meta">
              <span class="sp-file-pages">${item.totalPages}p</span>
              <button type="button" class="sp-file-remove" data-action="remove-file" data-token="${esc(item.documentToken)}" aria-label="Remove ${esc(item.originalFilename)}" title="Remove file">&times;</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  const active = items[state.activeItemIndex] || items[0];
  if (active) {
    const kb = Math.round((active.fileSizeBytes || 0) / 1024);
    if (items.length > 1) {
      document.getElementById('scanDocFilename').textContent = `${active.originalFilename} (${state.activeItemIndex + 1} of ${items.length})`;
      document.getElementById('scanDocMetaSummary').textContent = `${active.totalPages} page(s) • ${kb} KB • Total: ${items.length} files (${state.totalPages} pages)`;
    } else {
      document.getElementById('scanDocFilename').textContent = active.originalFilename;
      document.getElementById('scanDocMetaSummary').textContent = `${active.totalPages} page(s) • ${kb} KB • Detected: ${active.detectedPaperSize || 'A4'}`;
    }
    document.getElementById('scanPreviewTotalPages').textContent = String(active.totalPages || 1);
  }
}

async function selectScanPreviewItem(index) {
  const items = state.uploadedItems || [];
  if (index < 0 || index >= items.length) return;
  state.activeItemIndex = index;
  const item = items[index];
  state.currentPreviewPage = 1;
  renderScanUploadedFilesUi();
  await loadPdfPreview(item.previewUrl, item.localFile || null);
}

async function removeScanUploadedItem(documentToken) {
  if (!state.orderUuid || !documentToken || state.isUploading || state.isPaymentBusy) return;
  hideAlert();
  try {
    const res = await apiFetch(
      `/api/customer/orders/${encodeURIComponent(state.orderUuid)}/items/${encodeURIComponent(documentToken)}`,
      { method: 'DELETE' }
    );

    stopCashPolling();
    stopUpiPolling();
    state.cashOrder = null;
    state.upiOrder = null;
    document.getElementById('scanCashBox')?.classList.add('d-none');
    document.getElementById('scanUpiBox')?.classList.add('d-none');
    document.getElementById('scanUpiStatusBox')?.classList.add('d-none');

    if (!res.items || res.items.length === 0) {
      if (state.previewRenderTask) {
        try {
          state.previewRenderTask.cancel();
        } catch { }
        state.previewRenderTask = null;
      }
      if (state.pdfDocProxy) {
        try {
          state.pdfDocProxy.destroy();
        } catch { }
        state.pdfDocProxy = null;
      }
      state.orderUuid = null;
      state.uploadedItems = [];
      state.activeItemIndex = 0;
      state.totalPages = 0;
      state.latestCalculation = null;
      state.latestCanPay = false;
      updatePaymentButtonsState(false);
      document.getElementById('scanPriceBreakdown').innerHTML =
        '<div class="text-muted">Upload your PDF document on the left to calculate exact total &amp; pay.</div>';
      document.getElementById('scanUploadCard').classList.remove('d-none');
      document.getElementById('scanPreviewCard').classList.add('d-none');
      applyBarcodeConfigLocks();
      return;
    }

    const prevLocalFiles = new Map(
      (state.uploadedItems || []).map((it) => [it.documentToken, it.localFile || null])
    );
    const wasActiveRemoved =
      state.uploadedItems[state.activeItemIndex]?.documentToken === documentToken;

    state.uploadedItems = res.items.map((it) => ({
      ...it,
      localFile: prevLocalFiles.get(it.documentToken) || null,
    }));
    state.totalPages = Number(res.totalPages || 0);
    state.activeItemIndex = Math.min(state.activeItemIndex, state.uploadedItems.length - 1);
    const currentItem = state.uploadedItems[state.activeItemIndex];

    applyBarcodeConfigLocks();
    renderScanUploadedFilesUi();

    const tasks = [refreshPrice()];
    if (wasActiveRemoved && currentItem) {
      tasks.push(loadPdfPreview(currentItem.previewUrl, currentItem.localFile || null));
    }
    await Promise.all(tasks);
  } catch (err) {
    showAlert(err.message, 'danger');
  }
}

async function handleFilesSelected(fileList, { append = false } = {}) {
  hideAlert();
  const files = Array.from(fileList || []).filter(Boolean);
  if (!state.barcode || files.length === 0 || state.isUploading) return;

  const maxFiles = state.maxFilesPerOrder || 10;
  const existingCount = append && state.orderUuid ? state.uploadedItems.length : 0;
  const remainingSlots = maxFiles - existingCount;

  if (remainingSlots <= 0) {
    showAlert(`Maximum ${maxFiles} files allowed per order. Remove a file to add another.`, 'warning');
    return;
  }
  if (files.length > remainingSlots) {
    showAlert(
      append
        ? `Maximum ${maxFiles} files allowed per order. You can add up to ${remainingSlots} more file(s).`
        : `Maximum ${maxFiles} files can be uploaded at once. You selected ${files.length} files.`,
      'warning'
    );
    return;
  }

  const validationError = validateClientFiles(files);
  if (validationError) {
    showAlert(validationError, 'danger');
    return;
  }

  state.isUploading = true;
  const scanDropzone = document.getElementById('scanDropzone');
  const addMoreBtn = document.getElementById('btnScanAddMoreFiles');
  if (addMoreBtn) addMoreBtn.disabled = true;

  const spinner = append
    ? document.getElementById('scanAddMoreSpinner')
    : document.getElementById('scanUploadSpinner');
  const progressBar = append
    ? document.getElementById('scanAddMoreProgressBar')
    : document.getElementById('scanUploadProgressBar');
  const statusLabel = append
    ? document.getElementById('scanAddMoreStatusText')
    : document.getElementById('scanUploadStatusLabel');

  if (!append) scanDropzone.classList.add('is-uploading');
  if (spinner) spinner.classList.remove('d-none');
  if (progressBar) progressBar.style.width = '0%';
  if (statusLabel) {
    statusLabel.textContent = files.length > 1 ? `Preparing ${files.length} files...` : 'Preparing file...';
  }

  const localFilesByToken = new Map(
    (append ? state.uploadedItems : []).map((it) => [it.documentToken, it.localFile || null])
  );
  let targetOrderUuid = append && state.orderUuid ? state.orderUuid : null;
  let lastUploaded = null;
  let firstError = null;

  try {
    for (let i = 0; i < files.length; i += 1) {
      const originalFile = files[i];
      const fileLabel = files.length > 1 ? `file ${i + 1} of ${files.length}` : 'file';
      if (statusLabel) {
        statusLabel.textContent = `Preparing ${fileLabel} (${originalFile.name})...`;
      }

      try {
        const processedFile = await ensureCompatibleImage(originalFile, (msg) => {
          if (statusLabel) {
            statusLabel.textContent = files.length > 1 ? `[${i + 1}/${files.length}] ${msg}` : msg;
          }
        });

        const uploaded = await uploadPdfWithProgress(
          processedFile,
          (pct) => {
            const overallPct = Math.min(99, Math.round(((i + pct / 100) / files.length) * 100));
            if (progressBar) progressBar.style.width = `${overallPct}%`;
            if (statusLabel) {
              statusLabel.textContent =
                pct >= 95
                  ? `Processing ${fileLabel} & analyzing pages...`
                  : `Uploading ${fileLabel} (${pct}%)...`;
            }
          },
          targetOrderUuid
        );

        targetOrderUuid = uploaded.orderUuid;
        localFilesByToken.set(uploaded.documentToken, processedFile);
        lastUploaded = uploaded;
      } catch (fileErr) {
        firstError = new Error(`${originalFile.name}: ${fileErr.message}`);
        break;
      }
    }

    if (lastUploaded) {
      state.orderUuid = lastUploaded.orderUuid;
      state.maxFilesPerOrder = Number(lastUploaded.maxFilesPerOrder || state.maxFilesPerOrder || 10);
      const serverItems =
        Array.isArray(lastUploaded.items) && lastUploaded.items.length > 0
          ? lastUploaded.items
          : [
            {
              documentToken: lastUploaded.documentToken,
              originalFilename: lastUploaded.originalFilename,
              fileSizeBytes: lastUploaded.fileSizeBytes,
              totalPages: lastUploaded.itemPages || lastUploaded.totalPages,
              detectedPaperSize: lastUploaded.detectedPaperSize,
              previewUrl: lastUploaded.previewUrl,
            },
          ];

      state.uploadedItems = serverItems.map((it) => ({
        ...it,
        localFile: localFilesByToken.get(it.documentToken) || null,
      }));
      state.totalPages = Number(lastUploaded.orderTotalPages || lastUploaded.totalPages || 0);
      state.activeItemIndex = append ? state.uploadedItems.length - 1 : 0;
      const activeItem = state.uploadedItems[state.activeItemIndex];
      state.currentPreviewPage = 1;
      state.cashOrder = null;
      state.upiOrder = null;
      stopCashPolling();
      stopUpiPolling();
      document.getElementById('scanCashBox').classList.add('d-none');
      document.getElementById('scanUpiBox').classList.add('d-none');
      document.getElementById('scanUpiStatusBox').classList.add('d-none');

      document.getElementById('scanUploadCard').classList.add('d-none');
      document.getElementById('scanPreviewCard').classList.remove('d-none');

      applyBarcodeConfigLocks();
      renderScanUploadedFilesUi();
      await Promise.all([loadPdfPreview(activeItem.previewUrl, activeItem.localFile || null), refreshPrice()]);
    }

    if (firstError) {
      showAlert(firstError.message, lastUploaded ? 'warning' : 'danger');
    }
  } catch (err) {
    showAlert(err.message, 'danger');
  } finally {
    state.isUploading = false;
    document.getElementById('scanPdfFileInput').value = '';
    const addMoreInp = document.getElementById('scanAddMoreFileInput');
    if (addMoreInp) addMoreInp.value = '';
    scanDropzone.classList.remove('is-uploading');
    if (spinner) spinner.classList.add('d-none');
    if (progressBar) progressBar.style.width = '0%';
    renderScanUploadedFilesUi();
  }
}

async function handleFileSelected(originalFile) {
  if (!originalFile) return;
  return handleFilesSelected([originalFile], { append: false });
}

function setPreviewLoading(isLoading) {
  state.isRenderingPreview = isLoading;
  const overlay = document.getElementById('scanPreviewLoading');
  if (overlay) overlay.classList.toggle('d-none', !isLoading);
  const total = state.pdfDocProxy?.numPages || state.totalPages || 1;
  const prevBtn = document.getElementById('btnScanPrevPage');
  const nextBtn = document.getElementById('btnScanNextPage');
  if (prevBtn) prevBtn.disabled = isLoading || state.currentPreviewPage <= 1;
  if (nextBtn) nextBtn.disabled = isLoading || state.currentPreviewPage >= total;
}

async function loadPdfPreview(previewUrl, localFile = null) {
  const reqSeq = ++state.previewReqSeq;
  if (state.previewRenderTask) {
    try {
      state.previewRenderTask.cancel();
    } catch { }
    state.previewRenderTask = null;
  }
  if (state.pdfDocProxy) {
    try {
      state.pdfDocProxy.destroy();
    } catch { }
    state.pdfDocProxy = null;
  }
  setPreviewLoading(true);
  try {
    let source = { url: previewUrl, withCredentials: true };
    if (
      localFile &&
      typeof localFile.arrayBuffer === 'function' &&
      localFile.name &&
      localFile.name.toLowerCase().endsWith('.pdf')
    ) {
      try {
        const buf = await localFile.arrayBuffer();
        source = { data: new Uint8Array(buf) };
      } catch {
        // Fall back to remote preview URL if local File buffer cannot be read
      }
    }
    const pdfjsLib = await getPdfJs();
    const loadingTask = pdfjsLib.getDocument(source);
    const doc = await loadingTask.promise;
    if (reqSeq !== state.previewReqSeq) {
      try {
        doc.destroy();
      } catch { }
      return;
    }
    state.pdfDocProxy = doc;
    document.getElementById('scanPreviewTotalPages').textContent = String(doc.numPages || 1);
    await renderPreviewPage(1);
  } catch (err) {
    if (reqSeq !== state.previewReqSeq) return;
    setPreviewLoading(false);
    showAlert(`Unable to load preview: ${err.message}`, 'warning');
  }
}

async function renderPreviewPage(pageNum) {
  if (!state.pdfDocProxy) return;
  if (state.previewRenderTask) {
    try {
      state.previewRenderTask.cancel();
    } catch { }
    state.previewRenderTask = null;
  }
  const clamped = Math.max(1, Math.min(pageNum, state.pdfDocProxy.numPages));
  state.currentPreviewPage = clamped;
  document.getElementById('scanPreviewPageNum').textContent = String(clamped);
  setPreviewLoading(true);

  let renderTask = null;
  try {
    const page = await state.pdfDocProxy.getPage(clamped);
    const viewport = page.getViewport({ scale: 1.25 });
    const canvas = document.getElementById('scanPdfCanvas');
    const ctx = canvas.getContext('2d');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    renderTask = page.render({ canvasContext: ctx, viewport });
    state.previewRenderTask = renderTask;
    await renderTask.promise;
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') {
      throw err;
    }
  } finally {
    if (state.previewRenderTask === renderTask) {
      state.previewRenderTask = null;
      setPreviewLoading(false);
    }
  }
}

let scanRefreshPriceTimer = null;
function debouncedRefreshPrice(delay = 250) {
  clearTimeout(scanRefreshPriceTimer);
  scanRefreshPriceTimer = setTimeout(() => refreshPrice(), delay);
}

function setScanPriceCalcStatus(isCalculating) {
  const el = document.getElementById('scanPriceCalcStatus');
  if (!el) return;
  el.classList.toggle('d-none', !isCalculating);
  el.classList.toggle('d-flex', isCalculating);
}

async function refreshPrice() {
  if (!state.orderUuid || !state.barcode) return;
  const reqSeq = ++state.priceReqSeq;
  hideAlert();
  if (state.cashPollTimer || state.upiPollTimer) {
    stopCashPolling();
    stopUpiPolling();
    document.getElementById('scanCashBox').classList.add('d-none');
    document.getElementById('scanUpiBox').classList.add('d-none');
    document.getElementById('scanUpiStatusBox').classList.add('d-none');
    setActiveStep(2);
  }
  const rangeSpec = state.config.isCustomRange
    ? document.getElementById('scanPageRangeInput').value.trim() || 'all'
    : 'all';

  setScanPriceCalcStatus(true);
  if (!state.isPaymentBusy) {
    updatePaymentButtonsState(false);
  }

  try {
    const data = await apiFetch('/api/print/calculate-price', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.orderUuid,
        barcodeCode: state.barcode.code,
        pageRangeSpec: rangeSpec,
        colorMode: state.config.colorMode,
        paperSize: state.config.paperSize,
        sides: state.config.sides,
        copies: state.config.copies,
      }),
    });
    if (reqSeq !== state.priceReqSeq) return;
    renderPriceBreakdown(data);
  } catch (err) {
    if (reqSeq !== state.priceReqSeq) return;
    document.getElementById('scanPriceBreakdown').innerHTML = `<div class="text-danger fw-semibold">${esc(
      err.message
    )}</div>`;
    state.latestCanPay = false;
    if (!state.isPaymentBusy) updatePaymentButtonsState(false);
  } finally {
    if (reqSeq === state.priceReqSeq) {
      setScanPriceCalcStatus(false);
    }
  }
}

function renderPriceBreakdown(data) {
  state.latestCalculation = data;
  const b = data.breakdown;
  const compat = data.printerCompatibility || { available: true };
  const warnEl = document.getElementById('scanPrinterWarning');
  const fileCount = b.fileCount || state.uploadedItems?.length || 1;

  document.getElementById('scanPageRangeHint').textContent =
    fileCount > 1
      ? `Printing all ${b.selectedPageCount} page(s) across ${fileCount} files`
      : `Selected: ${b.selectedPageCount} page(s) (${b.pageRangeSpec})`;

  if (!compat.available) {
    warnEl.textContent = compat.message || 'Target printer unavailable for selected configuration.';
    warnEl.classList.remove('d-none');
    state.latestCanPay = false;
    updatePaymentButtonsState(false);
  } else {
    warnEl.classList.add('d-none');
    state.latestCanPay = true;
    updatePaymentButtonsState(true);
  }

  const unitLabel = b.pricingUnit === 'per_sheet' ? 'sheet' : 'page';
  const filesRowHtml =
    fileCount > 1
      ? `<div class="sp-price-row"><span>Documents Uploaded</span><strong>${fileCount} files</strong></div>`
      : '';
  let html = `
    <div class="sp-price-row"><span>Assigned Printer</span><strong>${esc(compat.printer?.displayName || '-')}</strong></div>
    ${filesRowHtml}
    <div class="sp-price-row"><span>Pages &times; Copies</span><span>${b.selectedPageCount} &times; ${b.copies} = <strong>${b.totalPrintablePages} pages</strong></span></div>
    <div class="sp-price-row"><span>Physical Sheets</span><strong>${b.totalPhysicalSheets} sheet(s)</strong></div>
    <div class="sp-price-row"><span>Rate (${esc(b.paperSize)} ${esc(b.colorMode.toUpperCase())} ${esc(b.sides)})</span><span>&#8377;${esc(b.unitPrice)} / ${unitLabel}</span></div>
    <div class="sp-price-row"><span>Subtotal (${b.billableUnits} ${unitLabel}s)</span><span>&#8377;${esc(b.subtotalAmount)}</span></div>
  `;
  if (b.pricingOverride === 'fixed_barcode_amount') {
    html += `<div class="sp-price-row text-primary"><span>Barcode Pass Override</span><strong>Fixed Package Total</strong></div>`;
  }
  if (Number(b.discountAmount) > 0) {
    html += `<div class="sp-price-row text-success"><span>Discount (${b.effectiveDiscountPercent}%)</span><span>-&#8377;${esc(b.discountAmount)}</span></div>`;
  }
  if (Number(b.minOrderAdjustment) > 0) {
    html += `<div class="sp-price-row"><span>Min Order Adjustment</span><span>&#8377;${esc(b.minOrderAdjustment)}</span></div>`;
  }
  if (b.gstEnabled) {
    html += `<div class="sp-price-row"><span>Taxable Value</span><span>&#8377;${esc(b.taxableAmount)}</span></div>`;
    html += `<div class="sp-price-row"><span>GST (${b.gstRatePercent}%)</span><span>&#8377;${esc(b.gstAmount)}</span></div>`;
  }
  html += `<div class="sp-price-row total"><span>Total Payable</span><span>&#8377;${esc(b.totalAmount)}</span></div>`;

  document.getElementById('scanPriceBreakdown').innerHTML = html;
}

function loadRazorpayScript() {
  if (state.razorpayLoaded || window.Razorpay) {
    state.razorpayLoaded = true;
    return Promise.resolve();
  }
  if (state.razorpayLoadPromise) {
    return state.razorpayLoadPromise;
  }
  state.razorpayLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => {
      state.razorpayLoaded = true;
      resolve();
    };
    s.onerror = () => {
      state.razorpayLoadPromise = null;
      reject(new Error('Failed to load Razorpay Checkout script.'));
    };
    document.body.appendChild(s);
  });
  return state.razorpayLoadPromise;
}

function getOrderPayload() {
  const rangeSpec = state.config.isCustomRange
    ? document.getElementById('scanPageRangeInput').value.trim() || 'all'
    : 'all';
  return {
    orderUuid: state.orderUuid,
    barcodeCode: state.barcode?.code || null,
    colorMode: state.config.colorMode,
    paperSize: state.config.paperSize,
    sides: state.config.sides,
    copies: state.config.copies,
    pageRangeSpec: rangeSpec,
    customerName: document.getElementById('scanCustomerName').value.trim(),
    customerPhone: document.getElementById('scanCustomerPhone').value.trim(),
  };
}

async function startRazorpayPayment() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  state.isPaymentBusy = true;
  hideAlert();
  stopCashPolling();
  stopUpiPolling();
  document.getElementById('scanCashBox').classList.add('d-none');
  document.getElementById('scanUpiBox').classList.add('d-none');
  document.getElementById('scanUpiStatusBox').classList.add('d-none');
  clearAllPayBtnLoading();
  updatePaymentButtonsState(false);
  const rzpBtn = document.getElementById('btnScanPayRazorpay');
  setBtnLoading(rzpBtn, true, 'Connecting to Razorpay...');

  const restorePayBtns = () => {
    state.isPaymentBusy = false;
    clearAllPayBtnLoading();
    updatePaymentButtonsState(state.latestCanPay);
  };

  try {
    const orderData = await apiFetch('/api/payment/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(getOrderPayload()),
    });

    setActiveStep(3);
    setBtnLoading(rzpBtn, true, 'Opening Checkout...');
    await loadRazorpayScript();

    const targetOrderUuid = orderData.orderUuid || state.orderUuid;
    let paymentFailed = false;

    const pollPendingCapture = (orderId) => {
      if (state.pendingCapturePollTimer) {
        clearInterval(state.pendingCapturePollTimer);
        state.pendingCapturePollTimer = null;
      }
      let attempts = 0;
      const maxAttempts = 24;
      setBtnLoading(rzpBtn, true, 'Waiting for Bank Capture...');
      showAlert(
        'Payment authorized by your bank — waiting for final capture confirmation. Please do not pay again.',
        'info'
      );
      state.pendingCapturePollTimer = setInterval(async () => {
        attempts += 1;
        try {
          const data = await apiFetch(`/api/orders/${encodeURIComponent(orderId)}`);
          if (data?.order?.paymentStatus === 'paid') {
            clearInterval(state.pendingCapturePollTimer);
            state.pendingCapturePollTimer = null;
            hideAlert();
            await showCompletedOrder(orderId);
            return;
          }
          if (data?.order?.paymentStatus === 'failed' || data?.order?.orderStatus === 'cancelled') {
            clearInterval(state.pendingCapturePollTimer);
            state.pendingCapturePollTimer = null;
            showAlert('Bank declined or cancelled the authorized payment. Please try again.', 'danger');
            setActiveStep(2);
            restorePayBtns();
            return;
          }
        } catch {
          // Ignore transient poll errors
        }
        if (attempts >= maxAttempts) {
          clearInterval(state.pendingCapturePollTimer);
          state.pendingCapturePollTimer = null;
          showAlert(
            'Payment is still awaiting bank confirmation. Please check with the shop counter before paying again.',
            'warning'
          );
          setActiveStep(2);
          restorePayBtns();
        }
      }, 2500);
    };

    const rzp = new window.Razorpay({
      key: orderData.keyId,
      amount: orderData.amountPaise,
      currency: orderData.currency,
      name: state.settings.shop_name || 'RMSoftSpeed',
      description: `Print Pass ${state.barcode?.code || ''} (${orderData.breakdown.totalPrintablePages} pages)`,
      order_id: orderData.razorpayOrderId,
      theme: { color: '#1d4ed8' },
      modal: {
        ondismiss: async () => {
          if (!paymentFailed) {
            await apiFetch('/api/payment/failed', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: orderData.razorpayOrderId,
                error_code: 'CHECKOUT_DISMISSED',
                error_description: 'Customer closed checkout window',
              }),
            }).catch(() => { });
            showAlert('Payment cancelled. You can retry whenever ready.', 'warning');
          }
          setActiveStep(2);
          restorePayBtns();
        },
      },
      handler: async (response) => {
        setBtnLoading(rzpBtn, true, 'Verifying Payment & Starting Print...');
        showAlert('Payment received! Verifying and sending your PDF to the printer...', 'info');
        try {
          const verifyRes = await apiFetch('/api/payment/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            }),
          });
          if (verifyRes?.status === 'authorized' || verifyRes?.error === 'PAYMENT_PENDING_CAPTURE') {
            pollPendingCapture(targetOrderUuid);
            return;
          }
          hideAlert();
          await showCompletedOrder(targetOrderUuid);
        } catch (verifyErr) {
          showAlert(`Payment verification notice: ${verifyErr.message}`, 'warning');
          setActiveStep(2);
          restorePayBtns();
        }
      },
    });

    rzp.on('payment.failed', async (resp) => {
      paymentFailed = true;
      await apiFetch('/api/payment/failed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: orderData.razorpayOrderId,
          razorpay_payment_id: resp?.error?.metadata?.payment_id,
          error_code: resp?.error?.code || 'PAYMENT_FAILED',
          error_description: resp?.error?.description || 'Payment failed',
        }),
      }).catch(() => { });
      showAlert(`Payment failed: ${resp?.error?.description || 'Transaction declined'}.`, 'danger');
    });

    setBtnLoading(rzpBtn, true, 'Waiting for Razorpay Payment...');
    rzp.open();
  } catch (err) {
    showAlert(err.message, 'danger');
    setActiveStep(2);
    restorePayBtns();
  }
}

function stopCashPolling() {
  if (state.cashPollTimer) {
    clearInterval(state.cashPollTimer);
    state.cashPollTimer = null;
  }
}

function cancelScanCashSelection() {
  stopCashPolling();
  state.cashOrder = null;
  document.getElementById('scanCashBox').classList.add('d-none');
  setActiveStep(2);
  updatePaymentButtonsState(state.latestCanPay);
}

async function startCashCounterPayment() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  state.isPaymentBusy = true;
  hideAlert();
  stopCashPolling();
  stopUpiPolling();
  document.getElementById('scanUpiBox').classList.add('d-none');
  document.getElementById('scanUpiStatusBox').classList.add('d-none');
  clearAllPayBtnLoading();
  updatePaymentButtonsState(false);
  const cashBtn = document.getElementById('btnScanPayCash');
  setBtnLoading(cashBtn, true, 'Generating Cash Token...');

  try {
    const res = await apiFetch('/api/payment/create-cash-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(getOrderPayload()),
    });
    state.cashOrder = res;

    // If order was auto-printed, immediately advance to receipt & real-time print progress!
    if (res.autoPrinted || res.paymentStatus === 'paid') {
      stopCashPolling();
      await showCompletedOrder(state.orderUuid);
      showAlert(`Order confirmed & printing now! Please pay \u20B9${res.amount} (Cash Token: ${res.cashCode}) at the counter.`, 'success');
      return;
    }

    setActiveStep(3);
    state.idleSecondsLeft = Math.max(300, Number(state.settings.kiosk_idle_timeout_seconds || 90));
    document.getElementById('scanIdleCountdownBadge')?.classList.add('d-none');

    document.getElementById('scanCashCode').textContent = res.cashCode || 'CASH';
    document.getElementById('scanCashAmount').textContent = `\u20B9${res.amount}`;
    const statusBox = document.getElementById('scanCashStatusBox');
    statusBox.className = 'alert alert-info mb-2 py-2 small d-flex align-items-center';
    statusBox.innerHTML = `<span class="spinner-border spinner-border-sm me-2 flex-shrink-0" role="status" aria-hidden="true"></span><span>Show Cash Token "<strong>${esc(res.cashCode)}</strong>" at the counter and pay &#8377;${esc(res.amount)}. Auto-printing starts right after staff confirms.</span>`;
    const scanCashBox = document.getElementById('scanCashBox');
    scanCashBox.classList.remove('d-none');
    scanCashBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    state.cashPollTimer = setInterval(async () => {
      if (state.isCashPolling || !state.orderUuid) return;
      state.isCashPolling = true;
      try {
        const order = await apiFetch(`/api/orders/${encodeURIComponent(state.orderUuid)}`);
        if (order.paymentStatus === 'paid') {
          stopCashPolling();
          await showCompletedOrder(state.orderUuid);
        }
      } catch {
        // Ignore transient poll error
      } finally {
        state.isCashPolling = false;
      }
    }, 1500);
  } catch (err) {
    showAlert(err.message, 'danger');
    setActiveStep(2);
  } finally {
    state.isPaymentBusy = false;
    clearAllPayBtnLoading();
    updatePaymentButtonsState(state.latestCanPay);
  }
}

function stopUpiPolling() {
  if (state.upiPollTimer) {
    clearInterval(state.upiPollTimer);
    state.upiPollTimer = null;
  }
}

async function startUpiCounterPayment() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  state.isPaymentBusy = true;
  hideAlert();
  stopCashPolling();
  stopUpiPolling();
  document.getElementById('scanCashBox').classList.add('d-none');
  clearAllPayBtnLoading();
  updatePaymentButtonsState(false);
  const upiBtn = document.getElementById('btnScanPayUpi');
  setBtnLoading(upiBtn, true, 'Generating UPI QR...');

  try {
    const res = await apiFetch('/api/payment/create-upi-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(getOrderPayload()),
    });
    state.upiOrder = res;
    setActiveStep(3);
    state.idleSecondsLeft = Math.max(300, Number(state.settings.kiosk_idle_timeout_seconds || 90));
    document.getElementById('scanIdleCountdownBadge')?.classList.add('d-none');

    const scanUpiBox = document.getElementById('scanUpiBox');
    scanUpiBox.classList.remove('d-none');
    scanUpiBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('scanUpiVpa').textContent = res.upiVpa;
    document.getElementById('scanUpiAmount').textContent = `\u20B9${res.amount}`;
    const safeUpiUri = typeof res.upiUri === 'string' && /^upi:\/\//i.test(res.upiUri.trim()) ? res.upiUri.trim() : '';
    const deepLinkEl = document.getElementById('scanUpiDeepLink');
    deepLinkEl.href = safeUpiUri || '#';
    deepLinkEl.classList.toggle('d-none', !safeUpiUri);
    document.getElementById('scanUpiUtrInput').value = '';
    new window.QRCode(document.getElementById('scanUpiQr'), {
      text: safeUpiUri || '',
      width: 170,
    });

    const statusBox = document.getElementById('scanUpiStatusBox');
    statusBox.className = 'alert alert-info mt-3 mb-0 py-2 small d-flex align-items-center';
    statusBox.innerHTML = `<span class="spinner-border spinner-border-sm me-2 flex-shrink-0" role="status" aria-hidden="true"></span><span>Scan this QR with any UPI app, pay exact amount, then enter your UTR/Ref ID and click Notify Counter.</span>`;
    statusBox.classList.remove('d-none');

    // Start polling order status in case admin approves from Payments tab
    state.upiPollTimer = setInterval(async () => {
      if (state.isUpiPolling || !state.orderUuid) return;
      state.isUpiPolling = true;
      try {
        const order = await apiFetch(`/api/orders/${encodeURIComponent(state.orderUuid)}`);
        if (order.paymentStatus === 'paid') {
          stopUpiPolling();
          await showCompletedOrder(state.orderUuid);
        }
      } catch {
        // Ignore transient poll error
      } finally {
        state.isUpiPolling = false;
      }
    }, 1500);
  } catch (err) {
    showAlert(err.message, 'danger');
    setActiveStep(2);
  } finally {
    state.isPaymentBusy = false;
    clearAllPayBtnLoading();
    updatePaymentButtonsState(state.latestCanPay);
  }
}

async function submitUpiUtr(e) {
  e.preventDefault();
  if (!state.upiOrder) return;
  const utr = document.getElementById('scanUpiUtrInput').value.trim();
  const btn = document.getElementById('btnScanSubmitUtr');
  setBtnLoading(btn, true, 'Notifying...');
  try {
    await apiFetch('/api/payment/upi-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.upiOrder.orderUuid,
        gatewayOrderId: state.upiOrder.gatewayOrderId,
        utr,
      }),
    });
    const statusBox = document.getElementById('scanUpiStatusBox');
    statusBox.className = 'alert alert-warning mt-3 mb-0 py-2 small d-flex align-items-center';
    statusBox.innerHTML = `<span class="spinner-border spinner-border-sm me-2 flex-shrink-0" role="status" aria-hidden="true"></span><span>UTR "<strong>${esc(utr)}</strong>" submitted to counter! Waiting for staff approval &mdash; printing will start automatically.</span>`;
    statusBox.classList.remove('d-none');
  } catch (err) {
    showAlert(err.message, 'danger');
  } finally {
    setBtnLoading(btn, false);
    btn.disabled = false;
  }
}

async function showCompletedOrder(orderIdentifier) {
  state.isPaymentBusy = false;
  clearAllPayBtnLoading();
  stopCashPolling();
  stopUpiPolling();
  stopCameraScanner();
  state.idleSecondsLeft = Number(state.settings.kiosk_idle_timeout_seconds || 90);
  document.getElementById('scanIdleCountdownBadge')?.classList.add('d-none');
  state.completedOrderId = orderIdentifier;
  state.lastRenderedBarcodeVal = null;
  state.lastRenderedQrPayload = null;
  setActiveStep(4);
  if (window.innerWidth < 992) window.scrollTo({ top: 0, behavior: 'smooth' });
  await pollCompletedOrderStatus();
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollCompletedOrderStatus, 1500);
}

async function pollCompletedOrderStatus() {
  if (!state.completedOrderId || state.isPolling) return;
  state.isPolling = true;
  try {
    const tokenQs = state.trackingToken ? `?token=${encodeURIComponent(state.trackingToken)}` : '';
    const order = await apiFetch(`/api/orders/${encodeURIComponent(state.completedOrderId)}${tokenQs}`);
    const payRefDisplay =
      order.paymentMethod === 'cash_counter'
        ? `Cash at Counter (${order.razorpayPaymentId || '-'})`
        : order.paymentMethod === 'upi_counter'
          ? `UPI at Counter (${order.razorpayPaymentId || '-'})`
          : order.razorpayPaymentId || '-';
    document.getElementById('scanReceiptOrderNumber').textContent = order.orderNumber || order.orderUuid;
    document.getElementById('scanReceiptPaymentId').textContent = payRefDisplay;
    document.getElementById('scanLivePrinterName').textContent = order.printerName || '-';
    document.getElementById('scanReceiptInvoiceBtn').href = `/api/orders/${encodeURIComponent(
      order.orderUuid
    )}/invoice${tokenQs}`;

    if (order.barcode?.value && order.barcode.value !== state.lastRenderedBarcodeVal) {
      state.lastRenderedBarcodeVal = order.barcode.value;
      if (window.JsBarcode) {
        window.JsBarcode('#scanReceiptBarcodeSvg', order.barcode.value, {
          format: 'CODE128',
          lineColor: '#0f172a',
          width: 2,
          height: 64,
          displayValue: true,
        });
      }
    }
    if (order.barcode?.qrPayload && order.barcode.qrPayload !== state.lastRenderedQrPayload) {
      state.lastRenderedQrPayload = order.barcode.qrPayload;
      if (window.QRCode) {
        new window.QRCode(document.getElementById('scanReceiptQrContainer'), {
          text: order.barcode.qrPayload,
          width: 130,
        });
      }
    }

    const fileCount = Array.isArray(order.items) && order.items.length > 0 ? order.items.length : 1;
    const filesSummaryRow =
      fileCount > 1
        ? `<div class="sp-price-row"><span>Documents</span><strong>${Number(fileCount)} files</strong></div>`
        : '';
    document.getElementById('scanReceiptSummaryRows').innerHTML = `
      ${filesSummaryRow}
      <div class="sp-price-row"><span>Mode / Paper / Sides</span><strong>${esc(
      String(order.colorMode || '').toUpperCase()
    )} &bull; ${esc(order.paperSize)} &bull; ${esc(order.sides)}</strong></div>
      <div class="sp-price-row"><span>Pages &times; Copies</span><strong>${Number(order.selectedPageCount || 0)} &times; ${Number(order.copies || 1)
      } (${Number(order.physicalSheets || 0)} sheets)</strong></div>
      <div class="sp-price-row"><span>Total Paid (incl. GST)</span><strong>&#8377;${esc(order.totalAmount)}</strong></div>
      <div class="mt-3 pt-2 border-top text-center text-muted" style="font-size: 0.78rem;">
        Developed by: <strong class="text-dark">Rupam Mandal</strong>
      </div>
    `;

    renderPrintProgress(order);

    if (['completed', 'failed', 'cancelled'].includes(order.orderStatus)) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  } catch (err) {
    if (err && err.status >= 400 && err.status < 500) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      showAlert(err.message || 'Unable to view order details.', 'warning');
    }
  } finally {
    state.isPolling = false;
  }
}

function renderPrintProgress(order) {
  const jobs = Array.isArray(order.jobs) ? order.jobs : [];
  const totalJobs = Math.max(order.items?.length || 0, jobs.length, 1);
  const completedJobs = jobs.filter((j) => j.status === 'completed').length;
  const failedJob = jobs.find((j) => j.status === 'failed' || j.status === 'uncertain');
  const activeJob = jobs.find((j) => ['claimed', 'downloading', 'spooling', 'printing'].includes(j.status));
  const aggregateStatus =
    totalJobs > 1
      ? order.orderStatus === 'completed'
        ? 'completed'
        : order.orderStatus === 'failed' || order.orderStatus === 'uncertain'
          ? order.orderStatus
          : activeJob?.status || (completedJobs > 0 ? 'printing' : order.orderStatus)
      : jobs[0]?.status || order.orderStatus;

  const progressSuffix = totalJobs > 1 ? ` (${completedJobs}/${totalJobs} files printed)` : '';
  const steps = [
    { label: 'Payment Verified & Order Barcode Issued' },
    { label: totalJobs > 1 ? `${totalJobs} Files Queued for Assigned Printer` : 'Job Queued for Assigned Printer' },
    { label: 'Claimed by Print Spooler Worker' },
    { label: `Spooling PDF & Printing Pages${progressSuffix}` },
    { label: 'Printing Completed — Collect Your Pages!' },
  ];

  const rankMap = {
    paid: 1,
    pending: 2,
    queued: 2,
    claimed: 3,
    downloading: 3,
    spooling: 4,
    printing: 4,
    completed: 5,
    failed: 4,
    uncertain: 4,
    cancelled: 2,
  };
  const rank = rankMap[aggregateStatus] || 1;
  const isErr = aggregateStatus === 'failed' || aggregateStatus === 'uncertain';
  const isCancelled = aggregateStatus === 'cancelled';

  document.getElementById('scanProgressSteps').innerHTML = steps
    .map((s, idx) => {
      const stepRank = idx + 1;
      let cls = '';
      let iconHtml = '<span class="text-muted flex-shrink-0">&bull;</span>';
      if (isErr && stepRank === 4) {
        cls = 'failed';
        iconHtml = '<span class="fw-bold flex-shrink-0">&#10005;</span>';
      } else if (isCancelled && stepRank === 2) {
        cls = 'failed';
        iconHtml = '<span class="fw-bold flex-shrink-0">&#10005;</span>';
      } else if (stepRank < rank || (aggregateStatus === 'completed' && stepRank === 5)) {
        cls = 'done';
        iconHtml = '<span class="fw-bold flex-shrink-0">&#10003;</span>';
      } else if (stepRank === rank && !isErr && !isCancelled) {
        cls = 'active';
        iconHtml = '<span class="spinner-border spinner-border-sm text-primary flex-shrink-0" role="status" aria-hidden="true"></span>';
      }
      return `<li class="${cls}">${iconHtml}<span>${esc(s.label)}</span></li>`;
    })
    .join('');

  const errBox = document.getElementById('scanLiveErrorBox');
  if (isErr) {
    errBox.textContent =
      failedJob?.error_message ||
      'Printer reported an issue. Please show your Order Barcode at the counter.';
    errBox.classList.remove('d-none');
  } else if (isCancelled) {
    errBox.textContent =
      'This print order was cancelled or refunded. Please check with the shop counter if you need assistance.';
    errBox.classList.remove('d-none');
  } else {
    errBox.classList.add('d-none');
  }
}

async function resetToScanEntry() {
  stopCameraScanner();
  stopCashPolling();
  stopUpiPolling();
  if (state.pendingCapturePollTimer) {
    clearInterval(state.pendingCapturePollTimer);
    state.pendingCapturePollTimer = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  state.isPaymentBusy = false;
  state.isPolling = false;
  clearAllPayBtnLoading();
  state.barcode = null;
  state.preloadedOrder = null;
  state.orderUuid = null;
  state.trackingToken = null;
  state.uploadedItems = [];
  state.activeItemIndex = 0;
  state.totalPages = 0;
  state.config = {
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pageRangeSpec: 'all',
    isCustomRange: false,
  };
  const scanRangeInp = document.getElementById('scanPageRangeInput');
  if (scanRangeInp) {
    scanRangeInp.value = '';
    scanRangeInp.classList.add('d-none');
  }
  const btnScanRangeAll = document.getElementById('btnScanRangeAll');
  const btnScanRangeCustom = document.getElementById('btnScanRangeCustom');
  if (btnScanRangeAll) btnScanRangeAll.className = 'btn btn-sm btn-primary fw-semibold flex-fill py-2';
  if (btnScanRangeCustom) btnScanRangeCustom.className = 'btn btn-sm btn-outline-primary fw-semibold flex-fill py-2';
  state.latestCalculation = null;
  state.lastRenderedBarcodeVal = null;
  state.lastRenderedQrPayload = null;
  if (state.previewRenderTask) {
    try {
      state.previewRenderTask.cancel();
    } catch { }
    state.previewRenderTask = null;
  }
  if (state.pdfDocProxy) {
    try {
      state.pdfDocProxy.destroy();
    } catch { }
    state.pdfDocProxy = null;
  }
  state.latestCanPay = false;
  state.cashOrder = null;
  state.upiOrder = null;
  state.completedOrderId = null;

  document.getElementById('barcodeCodeInput').value = '';
  document.getElementById('scanPdfFileInput').value = '';
  const addMoreInp = document.getElementById('scanAddMoreFileInput');
  if (addMoreInp) addMoreInp.value = '';
  const custName = document.getElementById('scanCustomerName');
  if (custName) custName.value = '';
  const custPhone = document.getElementById('scanCustomerPhone');
  if (custPhone) custPhone.value = '';
  const canvas = document.getElementById('scanPdfCanvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
  }
  const stripEl = document.getElementById('scanUploadedFilesStrip');
  if (stripEl) stripEl.classList.add('d-none');
  const listEl = document.getElementById('scanUploadedFilesList');
  if (listEl) listEl.innerHTML = '';
  document.getElementById('scanCashBox').classList.add('d-none');
  document.getElementById('scanUpiBox').classList.add('d-none');
  document.getElementById('scanUpiStatusBox').classList.add('d-none');

  // Clear Step 4 receipt & progress DOM to protect customer privacy
  const rOrderNum = document.getElementById('scanReceiptOrderNumber');
  if (rOrderNum) rOrderNum.textContent = 'SP...';
  const rPayId = document.getElementById('scanReceiptPaymentId');
  if (rPayId) rPayId.textContent = '-';
  const rPrinter = document.getElementById('scanLivePrinterName');
  if (rPrinter) rPrinter.textContent = '-';
  const rSummary = document.getElementById('scanReceiptSummaryRows');
  if (rSummary) rSummary.innerHTML = '';
  const rInvBtn = document.getElementById('scanReceiptInvoiceBtn');
  if (rInvBtn) rInvBtn.href = '#';
  const rBarcode = document.getElementById('scanReceiptBarcodeSvg');
  if (rBarcode) rBarcode.innerHTML = '';
  const rQr = document.getElementById('scanReceiptQrContainer');
  if (rQr) rQr.innerHTML = '';
  const rSteps = document.getElementById('scanProgressSteps');
  if (rSteps) rSteps.innerHTML = '';
  const rErr = document.getElementById('scanLiveErrorBox');
  if (rErr) {
    rErr.textContent = '';
    rErr.classList.add('d-none');
  }

  hideAlert();

  try {
    const res = await apiFetch('/api/customer/session/reset', { method: 'POST' });
    state.csrfToken = res.csrfToken || getCookie('sp_csrf') || '';
  } catch {
    // Ignore reset failure transiently
  }

  setActiveStep(1);
  resetIdleTimer();

  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.delete('code');
  window.history.replaceState({}, '', nextUrl.toString());
  document.getElementById('barcodeCodeInput').focus();
}

function resetIdleTimer() {
  const timeoutSec = Number(state.settings.kiosk_idle_timeout_seconds || 90);
  state.idleSecondsLeft = timeoutSec;
  const badge = document.getElementById('scanIdleCountdownBadge');
  const secEl = document.getElementById('scanIdleCountdownSec');
  if (badge) badge.classList.add('d-none');
  if (state.idleTimer) clearInterval(state.idleTimer);
  state.idleTimer = setInterval(() => {
    if (state.isUploading || state.isPaymentBusy) return;
    if (!state.barcode && !state.orderUuid && !state.completedOrderId) return;
    state.idleSecondsLeft -= 1;
    if (state.idleSecondsLeft <= 20) {
      if (badge) badge.classList.remove('d-none');
      if (secEl) secEl.textContent = String(Math.max(0, state.idleSecondsLeft));
    }
    if (state.idleSecondsLeft <= 0) {
      resetToScanEntry();
    }
  }, 1000);
}

function bindEvents() {
  ['click', 'keydown', 'touchstart', 'input'].forEach((evt) => {
    document.addEventListener(evt, () => {
      const timeoutSec = Number(state.settings.kiosk_idle_timeout_seconds || 90);
      if (state.idleSecondsLeft < timeoutSec) {
        state.idleSecondsLeft = timeoutSec;
        document.getElementById('scanIdleCountdownBadge')?.classList.add('d-none');
      }
    });
  });
  document.getElementById('barcodeLookupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await lookupBarcode(document.getElementById('barcodeCodeInput').value);
  });

  document.getElementById('btnToggleCamera').addEventListener('click', startCameraScanner);
  document.getElementById('btnResetScan').addEventListener('click', resetToScanEntry);
  document.getElementById('btnSwitchBarcode').addEventListener('click', resetToScanEntry);
  document.getElementById('btnScanDoneAnother').addEventListener('click', resetToScanEntry);

  const dropzone = document.getElementById('scanDropzone');
  const fileInput = document.getElementById('scanPdfFileInput');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') fileInput.click();
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    handleFilesSelected(e.dataTransfer.files, { append: false });
  });
  fileInput.addEventListener('change', (e) => handleFilesSelected(e.target.files, { append: false }));

  const addMoreBtn = document.getElementById('btnScanAddMoreFiles');
  const addMoreInput = document.getElementById('scanAddMoreFileInput');
  if (addMoreBtn && addMoreInput) {
    addMoreBtn.addEventListener('click', () => {
      if (!state.isUploading) addMoreInput.click();
    });
    addMoreInput.addEventListener('change', (e) => handleFilesSelected(e.target.files, { append: true }));
  }

  const scanFilesList = document.getElementById('scanUploadedFilesList');
  if (scanFilesList) {
    scanFilesList.addEventListener('click', (e) => {
      const removeBtn = e.target.closest('[data-action="remove-file"]');
      if (removeBtn) {
        e.stopPropagation();
        removeScanUploadedItem(removeBtn.dataset.token);
        return;
      }
      const itemEl = e.target.closest('[data-action="select-file"]');
      if (itemEl) {
        const idx = Number(itemEl.dataset.index);
        if (Number.isInteger(idx)) selectScanPreviewItem(idx);
      }
    });
    scanFilesList.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const itemEl = e.target.closest('[data-action="select-file"]');
      if (itemEl && !e.target.closest('[data-action="remove-file"]')) {
        e.preventDefault();
        const idx = Number(itemEl.dataset.index);
        if (Number.isInteger(idx)) selectScanPreviewItem(idx);
      }
    });
  }

  document.getElementById('btnScanChangePdf').addEventListener('click', () => {
    stopCashPolling();
    stopUpiPolling();
    if (state.pendingCapturePollTimer) {
      clearInterval(state.pendingCapturePollTimer);
      state.pendingCapturePollTimer = null;
    }
    state.cashOrder = null;
    state.upiOrder = null;
    state.orderUuid = null;
    state.uploadedItems = [];
    state.activeItemIndex = 0;
    state.totalPages = 0;
    state.latestCalculation = null;
    state.latestCanPay = false;
    if (state.previewRenderTask) {
      try {
        state.previewRenderTask.cancel();
      } catch { }
      state.previewRenderTask = null;
    }
    if (state.pdfDocProxy) {
      try {
        state.pdfDocProxy.destroy();
      } catch { }
      state.pdfDocProxy = null;
    }
    const stripEl = document.getElementById('scanUploadedFilesStrip');
    if (stripEl) stripEl.classList.add('d-none');
    const listEl = document.getElementById('scanUploadedFilesList');
    if (listEl) listEl.innerHTML = '';
    document.getElementById('scanCashBox').classList.add('d-none');
    document.getElementById('scanUpiBox').classList.add('d-none');
    document.getElementById('scanUpiStatusBox').classList.add('d-none');
    document.getElementById('scanPriceBreakdown').innerHTML =
      '<div class="text-muted">Upload your PDF document on the left to calculate exact total &amp; pay.</div>';
    document.getElementById('scanPrinterWarning').classList.add('d-none');
    document.getElementById('scanUploadCard').classList.remove('d-none');
    document.getElementById('scanPreviewCard').classList.add('d-none');
    updatePaymentButtonsState(false);
    applyBarcodeConfigLocks();
  });

  document.getElementById('btnScanPrevPage').addEventListener('click', () =>
    renderPreviewPage(state.currentPreviewPage - 1)
  );
  document.getElementById('btnScanNextPage').addEventListener('click', () =>
    renderPreviewPage(state.currentPreviewPage + 1)
  );

  document.querySelectorAll('.scan-opt-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      state.config[btn.dataset.group] = btn.dataset.value;
      applyBarcodeConfigLocks();
      refreshPrice();
    });
  });

  document.getElementById('btnScanCopiesMinus').addEventListener('click', () => {
    state.config.copies = Math.max(1, state.config.copies - 1);
    document.getElementById('scanCopiesInput').value = String(state.config.copies);
    refreshPrice();
  });
  document.getElementById('btnScanCopiesPlus').addEventListener('click', () => {
    const maxCopies = Math.max(1, Number(state.settings.max_copies || 200));
    state.config.copies = Math.min(maxCopies, state.config.copies + 1);
    document.getElementById('scanCopiesInput').value = String(state.config.copies);
    refreshPrice();
  });
  document.getElementById('scanCopiesInput').addEventListener('input', (e) => {
    const maxCopies = Math.max(1, Number(state.settings.max_copies || 200));
    const parsed = Math.trunc(Number(e.target.value || 1));
    const val = Math.max(1, Math.min(maxCopies, Number.isFinite(parsed) ? parsed : 1));
    state.config.copies = val;
    if (e.target.value !== '' && String(val) !== e.target.value) {
      e.target.value = String(val);
    }
    debouncedRefreshPrice(250);
  });

  document.getElementById('btnScanRangeAll').addEventListener('click', () => {
    state.config.isCustomRange = false;
    document.getElementById('scanPageRangeInput').classList.add('d-none');
    document.getElementById('btnScanRangeAll').className = 'btn btn-sm btn-primary fw-semibold flex-fill py-2';
    document.getElementById('btnScanRangeCustom').className =
      'btn btn-sm btn-outline-primary fw-semibold flex-fill py-2';
    refreshPrice();
  });

  document.getElementById('btnScanRangeCustom').addEventListener('click', () => {
    if (state.uploadedItems.length > 1) return;
    state.config.isCustomRange = true;
    const inp = document.getElementById('scanPageRangeInput');
    inp.classList.remove('d-none');
    inp.focus();
    document.getElementById('btnScanRangeCustom').className = 'btn btn-sm btn-primary fw-semibold flex-fill py-2';
    document.getElementById('btnScanRangeAll').className =
      'btn btn-sm btn-outline-primary fw-semibold flex-fill py-2';
  });

  document.getElementById('scanPageRangeInput').addEventListener('input', () => debouncedRefreshPrice(300));
  document.getElementById('btnScanPayRazorpay').addEventListener('click', startRazorpayPayment);
  const btnScanPayCash = document.getElementById('btnScanPayCash');
  if (btnScanPayCash) btnScanPayCash.addEventListener('click', openScanCashConfirmModal);
  const btnConfirmScanCash = document.getElementById('btnConfirmScanCash');
  if (btnConfirmScanCash) {
    btnConfirmScanCash.addEventListener('click', () => {
      const modalEl = document.getElementById('scanCashConfirmModal');
      if (modalEl && window.bootstrap?.Modal) {
        try {
          const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
          modal.hide();
        } catch { }
      }
      startCashCounterPayment();
    });
  }
  const btnScanCashCancel = document.getElementById('btnScanCashCancel');
  if (btnScanCashCancel) btnScanCashCancel.addEventListener('click', cancelScanCashSelection);
  document.getElementById('btnScanPayUpi').addEventListener('click', startUpiCounterPayment);
  document.getElementById('scanUtrForm').addEventListener('submit', submitUpiUtr);
}

bindEvents();
sessionInitPromise = initSession().catch((err) => showAlert(`Failed to initialize scanner page: ${err.message}`));

