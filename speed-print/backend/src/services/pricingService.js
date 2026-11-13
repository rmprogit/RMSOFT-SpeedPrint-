const db = require('../config/database');
const { parsePageRange } = require('../utils/pageRange');
const {
  parseDecimalToPaise,
  paiseToDecimalString,
  applyPercentagePaise,
  multiplyPaise,
} = require('../utils/money');

const PRICING_CACHE_TTL_MS = 60000;
let matrixCache = { value: null, expiresAt: 0 };
let taxSettingsCache = { value: null, expiresAt: 0 };
const invalidateListeners = [];

function onPricingInvalidated(fn) {
  if (typeof fn === 'function') invalidateListeners.push(fn);
}

function invalidatePricingCache() {
  matrixCache = { value: null, expiresAt: 0 };
  taxSettingsCache = { value: null, expiresAt: 0 };
  for (const listener of invalidateListeners) {
    try {
      listener();
    } catch { }
  }
}

async function getActivePricingMatrix() {
  if (process.env.NODE_ENV !== 'test' && matrixCache.value && Date.now() < matrixCache.expiresAt) {
    return matrixCache.value;
  }
  const rows = await db.query(
    `SELECT id, color_mode, sides, paper_size, pricing_unit, unit_price, min_order_amount, discount_percent, is_active
     FROM print_pricing
     WHERE is_active = 1
     ORDER BY paper_size ASC, color_mode ASC, sides ASC`
  );
  if (process.env.NODE_ENV !== 'test') {
    matrixCache = { value: rows, expiresAt: Date.now() + PRICING_CACHE_TTL_MS };
  }
  return rows;
}

async function getTaxAndOrderSettings() {
  if (process.env.NODE_ENV !== 'test' && taxSettingsCache.value && Date.now() < taxSettingsCache.expiresAt) {
    return taxSettingsCache.value;
  }
  const rows = await db.query(
    `SELECT setting_key, setting_value
     FROM system_settings
     WHERE setting_key IN ('gst_enabled', 'gst_rate_percent', 'global_min_order_amount', 'global_discount_percent', 'max_copies')`
  );
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  const result = {
    gstEnabled: String(map.gst_enabled ?? 'true').toLowerCase() === 'true',
    gstRatePercent: map.gst_rate_percent ?? '18.00',
    globalMinOrderAmount: map.global_min_order_amount ?? '0.00',
    globalDiscountPercent: map.global_discount_percent ?? '0.00',
    maxCopies: Number(map.max_copies ?? 200),
  };
  if (process.env.NODE_ENV !== 'test') {
    taxSettingsCache = { value: result, expiresAt: Date.now() + PRICING_CACHE_TTL_MS };
  }
  return result;
}

/**
 * Pure deterministic price calculation (uses exact integer paise math).
 * Separates printable pages vs physical sheets cleanly:
 * - Single sided: physicalSheetsPerCopy = selectedPageCount
 * - Double sided: physicalSheetsPerCopy = ceil(selectedPageCount / 2)
 */
function computePriceBreakdown({
  totalPdfPages,
  pageRangeSpec = 'all',
  colorMode,
  paperSize,
  sides,
  copies,
  pricingRule,
  taxSettings,
  customUnitPrice = null,
  fixedAmount = null,
}) {
  if (!pricingRule || !pricingRule.is_active) {
    const err = new Error(`No active pricing rule configured for ${paperSize} / ${colorMode} / ${sides}`);
    err.statusCode = 400;
    err.code = 'PRICING_RULE_NOT_FOUND';
    throw err;
  }

  const maxCopies = Number(taxSettings?.maxCopies || 200);
  if (!Number.isInteger(copies) || copies < 1 || copies > maxCopies) {
    const err = new Error(`Copies must be an integer between 1 and ${maxCopies}`);
    err.statusCode = 400;
    err.code = 'INVALID_COPIES';
    throw err;
  }

  const rangeInfo = parsePageRange(pageRangeSpec, totalPdfPages);
  const selectedPageCount = rangeInfo.pageCount;

  const printablePagesPerCopy = selectedPageCount;
  const physicalSheetsPerCopy =
    sides === 'double' ? Math.ceil(selectedPageCount / 2) : selectedPageCount;

  const fullDuplexSheetsPerCopy =
    sides === 'double' ? Math.floor(selectedPageCount / 2) : 0;
  const trailingSingleSheetsPerCopy =
    sides === 'double' ? selectedPageCount % 2 : selectedPageCount;

  const totalPrintablePages = printablePagesPerCopy * copies;
  const totalPhysicalSheets = physicalSheetsPerCopy * copies;

  const pricingUnit = pricingRule.pricing_unit; // 'per_page' | 'per_sheet'
  const billableUnits = pricingUnit === 'per_sheet' ? totalPhysicalSheets : totalPrintablePages;

  const hasCustomUnit =
    customUnitPrice !== null && customUnitPrice !== undefined && customUnitPrice !== '';
  const effectiveUnitPrice = hasCustomUnit ? customUnitPrice : pricingRule.unit_price;

  const unitPricePaise = parseDecimalToPaise(effectiveUnitPrice);
  const gstEnabled = Boolean(taxSettings?.gstEnabled);
  const gstRatePercent = gstEnabled ? String(taxSettings?.gstRatePercent ?? '0.00') : '0.00';

  if (fixedAmount !== null && fixedAmount !== undefined && fixedAmount !== '' && Number(fixedAmount) > 0) {
    const totalPaise = parseDecimalToPaise(fixedAmount);
    const gstBps = gstEnabled ? Math.round(Number(gstRatePercent) * 100) : 0;
    const taxablePaise = gstBps > 0 ? Math.round((totalPaise * 10000) / (10000 + gstBps)) : totalPaise;
    const gstPaise = totalPaise - taxablePaise;

    return {
      totalPdfPages,
      pageRangeSpec: rangeInfo.normalizedSpec,
      selectedPages: rangeInfo.pages,
      selectedPageCount,
      colorMode,
      paperSize,
      sides,
      copies,
      printablePagesPerCopy,
      physicalSheetsPerCopy,
      fullDuplexSheetsPerCopy,
      trailingSingleSheetsPerCopy,
      totalPrintablePages,
      totalPhysicalSheets,
      pricingUnit,
      billableUnits,
      unitPricePaise,
      subtotalPaise: taxablePaise,
      effectiveDiscountPercent: '0.00',
      discountPaise: 0,
      minOrderAmountPaise: 0,
      minOrderAdjustmentPaise: 0,
      taxablePaise,
      gstEnabled,
      gstRatePercent: Number(gstRatePercent).toFixed(2),
      gstPaise,
      totalPaise,
      isFixedPrice: true,
      pricingOverride: 'fixed_barcode_amount',
      unitPrice: paiseToDecimalString(unitPricePaise),
      subtotalAmount: paiseToDecimalString(taxablePaise),
      discountAmount: '0.00',
      minOrderAdjustment: '0.00',
      taxableAmount: paiseToDecimalString(taxablePaise),
      gstAmount: paiseToDecimalString(gstPaise),
      totalAmount: paiseToDecimalString(totalPaise),
      currency: 'INR',
    };
  }

  const subtotalPaise = multiplyPaise(unitPricePaise, billableUnits);

  const ruleDiscountNum = Number(pricingRule.discount_percent || 0);
  const globalDiscountNum = Number(taxSettings?.globalDiscountPercent || 0);
  const effectiveDiscountPercent = Math.min(100, Math.max(0, ruleDiscountNum + globalDiscountNum)).toFixed(2);
  const discountPaise = applyPercentagePaise(subtotalPaise, effectiveDiscountPercent);
  const afterDiscountPaise = subtotalPaise - discountPaise;

  const ruleMinPaise = parseDecimalToPaise(pricingRule.min_order_amount || '0.00');
  const globalMinPaise = parseDecimalToPaise(taxSettings?.globalMinOrderAmount || '0.00');
  const effectiveMinOrderPaise = Math.max(ruleMinPaise, globalMinPaise);
  const minOrderAdjustmentPaise =
    afterDiscountPaise < effectiveMinOrderPaise ? effectiveMinOrderPaise - afterDiscountPaise : 0;

  const taxablePaise = afterDiscountPaise + minOrderAdjustmentPaise;
  const gstPaise = gstEnabled ? applyPercentagePaise(taxablePaise, gstRatePercent) : 0;
  const totalPaise = taxablePaise + gstPaise;

  return {
    totalPdfPages,
    pageRangeSpec: rangeInfo.normalizedSpec,
    selectedPages: rangeInfo.pages,
    selectedPageCount,
    colorMode,
    paperSize,
    sides,
    copies,
    printablePagesPerCopy,
    physicalSheetsPerCopy,
    fullDuplexSheetsPerCopy,
    trailingSingleSheetsPerCopy,
    totalPrintablePages,
    totalPhysicalSheets,
    pricingUnit,
    billableUnits,
    unitPricePaise,
    subtotalPaise,
    effectiveDiscountPercent,
    discountPaise,
    minOrderAmountPaise: effectiveMinOrderPaise,
    minOrderAdjustmentPaise,
    taxablePaise,
    gstEnabled,
    gstRatePercent: Number(gstRatePercent).toFixed(2),
    gstPaise,
    totalPaise,
    isFixedPrice: false,
    pricingOverride: hasCustomUnit ? 'custom_unit_price' : null,
    unitPrice: paiseToDecimalString(unitPricePaise),
    subtotalAmount: paiseToDecimalString(subtotalPaise),
    discountAmount: paiseToDecimalString(discountPaise),
    minOrderAdjustment: paiseToDecimalString(minOrderAdjustmentPaise),
    taxableAmount: paiseToDecimalString(taxablePaise),
    gstAmount: paiseToDecimalString(gstPaise),
    totalAmount: paiseToDecimalString(totalPaise),
    currency: 'INR',
  };
}

async function calculatePriceFromDb({
  totalPdfPages,
  pageRangeSpec,
  colorMode,
  paperSize,
  sides,
  copies,
  customUnitPrice = null,
  fixedAmount = null,
}) {
  const [rules, taxSettings] = await Promise.all([
    db.query(
      `SELECT id, color_mode, sides, paper_size, pricing_unit, unit_price, min_order_amount, discount_percent, is_active
       FROM print_pricing
       WHERE color_mode = ? AND sides = ? AND paper_size = ? AND is_active = 1
       LIMIT 1`,
      [colorMode, sides, paperSize]
    ),
    getTaxAndOrderSettings(),
  ]);

  return computePriceBreakdown({
    totalPdfPages,
    pageRangeSpec,
    colorMode,
    paperSize,
    sides,
    copies,
    pricingRule: rules[0],
    taxSettings,
    customUnitPrice,
    fixedAmount,
  });
}

module.exports = {
  invalidatePricingCache,
  onPricingInvalidated,
  getActivePricingMatrix,
  getTaxAndOrderSettings,
  computePriceBreakdown,
  calculatePriceFromDb,
};
