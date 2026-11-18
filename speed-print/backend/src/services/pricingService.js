const db = require('../config/database');
const { parsePageRange } = require('../utils/pageRange');
const {
  parseDecimalToPaise,
  paiseToDecimalString,
  parsePercentToBasisPoints,
  applyPercentagePaise,
  multiplyPaise,
} = require('../utils/money');

function backCalculateTaxablePaise(totalPaise, gstRatePercent, gstEnabled) {
  if (!gstEnabled) return { taxablePaise: totalPaise, gstPaise: 0 };
  const gstBps = BigInt(parsePercentToBasisPoints(gstRatePercent));
  if (gstBps <= 0n) return { taxablePaise: totalPaise, gstPaise: 0 };
  const num = BigInt(totalPaise) * 10000n;
  const den = 10000n + gstBps;
  const q = num / den;
  const r = num % den;
  const taxablePaise = Number(r * 2n >= den ? q + 1n : q);
  return { taxablePaise, gstPaise: totalPaise - taxablePaise };
}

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
  const safePercent = (raw, fallback) => {
    const s = String(raw ?? fallback).trim();
    return /^\d+(\.\d+)?$/.test(s) && Number(s) >= 0 && Number(s) <= 100 ? s : fallback;
  };
  const safeDecimal = (raw, fallback) => {
    const s = String(raw ?? fallback).trim();
    return /^\d+(\.\d+)?$/.test(s) && Number(s) >= 0 ? s : fallback;
  };
  const parsedMaxCopies = Number(map.max_copies ?? 200);
  const result = {
    gstEnabled: String(map.gst_enabled ?? 'true').toLowerCase() === 'true',
    gstRatePercent: safePercent(map.gst_rate_percent, '18.00'),
    globalMinOrderAmount: safeDecimal(map.global_min_order_amount, '0.00'),
    globalDiscountPercent: safePercent(map.global_discount_percent, '0.00'),
    maxCopies: Number.isInteger(parsedMaxCopies) && parsedMaxCopies >= 1 && parsedMaxCopies <= 1000 ? parsedMaxCopies : 200,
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
  const hasCustomUnit =
    customUnitPrice !== null && customUnitPrice !== undefined && customUnitPrice !== '' && Number(customUnitPrice) > 0;
  const hasFixedAmount =
    fixedAmount !== null && fixedAmount !== undefined && fixedAmount !== '' && Number(fixedAmount) > 0;

  if ((!pricingRule || !pricingRule.is_active) && !hasCustomUnit && !hasFixedAmount) {
    const err = new Error(`No active pricing rule configured for ${paperSize} / ${colorMode} / ${sides}`);
    err.statusCode = 400;
    err.code = 'PRICING_RULE_NOT_FOUND';
    throw err;
  }
  const effectiveRule = pricingRule && pricingRule.is_active
    ? pricingRule
    : { pricing_unit: 'per_page', unit_price: hasCustomUnit ? customUnitPrice : '0.00', discount_percent: 0, min_order_amount: '0.00' };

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

  const pricingUnit = effectiveRule.pricing_unit; // 'per_page' | 'per_sheet'
  const billableUnits = pricingUnit === 'per_sheet' ? totalPhysicalSheets : totalPrintablePages;

  const effectiveUnitPrice = hasCustomUnit ? customUnitPrice : effectiveRule.unit_price;

  const unitPricePaise = parseDecimalToPaise(effectiveUnitPrice);
  const gstEnabled = Boolean(taxSettings?.gstEnabled);
  const gstRatePercent = gstEnabled ? String(taxSettings?.gstRatePercent ?? '0.00') : '0.00';

  if (hasFixedAmount) {
    const perCopyFixedPaise = parseDecimalToPaise(fixedAmount);
    const totalPaise = multiplyPaise(perCopyFixedPaise, copies);
    const { taxablePaise, gstPaise } = backCalculateTaxablePaise(totalPaise, gstRatePercent, gstEnabled);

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

  const ruleDiscountNum = Number(effectiveRule.discount_percent || 0);
  const globalDiscountNum = Number(taxSettings?.globalDiscountPercent || 0);
  const effectiveDiscountPercent = Math.min(100, Math.max(0, ruleDiscountNum + globalDiscountNum)).toFixed(2);
  const discountPaise = applyPercentagePaise(subtotalPaise, effectiveDiscountPercent);
  const afterDiscountPaise = subtotalPaise - discountPaise;

  const ruleMinPaise = parseDecimalToPaise(effectiveRule.min_order_amount || '0.00');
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

/**
 * Computes exact deterministic price breakdown across 1..N files (order items) sharing print config.
 * For double-sided printing, each file prints as its own job so physical sheets are ceil(itemPages / 2)
 * per file (preventing file N+1 page 1 from printing on the back of file N's last odd page).
 */
function computeMultiItemPriceBreakdown({
  items,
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
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('At least one document is required to calculate price');
    err.statusCode = 400;
    err.code = 'ORDER_ITEM_MISSING';
    throw err;
  }

  // Single-item fast path: delegate directly to computePriceBreakdown for 100% identical behavior
  if (items.length === 1) {
    const item = items[0];
    const single = computePriceBreakdown({
      totalPdfPages: Number(item.total_pages ?? item.totalPages ?? 1),
      pageRangeSpec,
      colorMode,
      paperSize,
      sides,
      copies,
      pricingRule,
      taxSettings,
      customUnitPrice,
      fixedAmount,
    });
    return {
      ...single,
      fileCount: 1,
      itemBreakdowns: [
        {
          id: item.id ?? null,
          documentToken: item.document_token ?? item.documentToken ?? null,
          originalFilename: item.original_filename ?? item.originalFilename ?? 'document.pdf',
          totalPages: Number(item.total_pages ?? item.totalPages ?? 1),
          pageRangeSpec: single.pageRangeSpec,
          selectedPages: single.selectedPages,
          selectedPageCount: single.selectedPageCount,
          printablePages: single.totalPrintablePages,
          physicalSheets: single.totalPhysicalSheets,
          billableUnits: single.billableUnits,
          unitPrice: single.unitPrice,
          lineSubtotalPaise: single.subtotalPaise,
          lineSubtotal: single.subtotalAmount,
        },
      ],
    };
  }

  const normalizedRangeInput = String(pageRangeSpec || 'all').trim().toLowerCase();
  if (normalizedRangeInput && normalizedRangeInput !== 'all') {
    const err = new Error(
      'Custom page range is only supported when printing a single file. Select "All Pages" for multi-file orders.'
    );
    err.statusCode = 400;
    err.code = 'CUSTOM_RANGE_MULTI_FILE_UNSUPPORTED';
    throw err;
  }

  const hasCustomUnit =
    customUnitPrice !== null && customUnitPrice !== undefined && customUnitPrice !== '' && Number(customUnitPrice) > 0;
  const hasFixedAmount =
    fixedAmount !== null && fixedAmount !== undefined && fixedAmount !== '' && Number(fixedAmount) > 0;

  if ((!pricingRule || !pricingRule.is_active) && !hasCustomUnit && !hasFixedAmount) {
    const err = new Error(`No active pricing rule configured for ${paperSize} / ${colorMode} / ${sides}`);
    err.statusCode = 400;
    err.code = 'PRICING_RULE_NOT_FOUND';
    throw err;
  }
  const effectiveRule = pricingRule && pricingRule.is_active
    ? pricingRule
    : { pricing_unit: 'per_page', unit_price: hasCustomUnit ? customUnitPrice : '0.00', discount_percent: 0, min_order_amount: '0.00' };

  const maxCopies = Number(taxSettings?.maxCopies || 200);
  if (!Number.isInteger(copies) || copies < 1 || copies > maxCopies) {
    const err = new Error(`Copies must be an integer between 1 and ${maxCopies}`);
    err.statusCode = 400;
    err.code = 'INVALID_COPIES';
    throw err;
  }

  const pricingUnit = effectiveRule.pricing_unit; // 'per_page' | 'per_sheet'
  const effectiveUnitPrice = hasCustomUnit ? customUnitPrice : effectiveRule.unit_price;
  const unitPricePaise = parseDecimalToPaise(effectiveUnitPrice);
  const unitPriceStr = paiseToDecimalString(unitPricePaise);

  let totalPdfPages = 0;
  let selectedPageCount = 0;
  let printablePagesPerCopy = 0;
  let physicalSheetsPerCopy = 0;
  let fullDuplexSheetsPerCopy = 0;
  let trailingSingleSheetsPerCopy = 0;
  let totalPrintablePages = 0;
  let totalPhysicalSheets = 0;
  let totalBillableUnits = 0;
  let subtotalPaise = 0;

  const itemBreakdowns = items.map((item) => {
    const pages = Number(item.total_pages ?? item.totalPages ?? 1);
    const rangeInfo = parsePageRange('all', pages);
    const itemSheetsPerCopy = sides === 'double' ? Math.ceil(pages / 2) : pages;
    const itemFullDuplex = sides === 'double' ? Math.floor(pages / 2) : 0;
    const itemTrailingSingle = sides === 'double' ? pages % 2 : pages;
    const itemPrintable = pages * copies;
    const itemSheets = itemSheetsPerCopy * copies;
    const itemUnits = pricingUnit === 'per_sheet' ? itemSheets : itemPrintable;
    const itemSubtotalPaise = multiplyPaise(unitPricePaise, itemUnits);

    totalPdfPages += pages;
    selectedPageCount += pages;
    printablePagesPerCopy += pages;
    physicalSheetsPerCopy += itemSheetsPerCopy;
    fullDuplexSheetsPerCopy += itemFullDuplex;
    trailingSingleSheetsPerCopy += itemTrailingSingle;
    totalPrintablePages += itemPrintable;
    totalPhysicalSheets += itemSheets;
    totalBillableUnits += itemUnits;
    subtotalPaise += itemSubtotalPaise;

    return {
      id: item.id ?? null,
      documentToken: item.document_token ?? item.documentToken ?? null,
      originalFilename: item.original_filename ?? item.originalFilename ?? 'document.pdf',
      totalPages: pages,
      pageRangeSpec: rangeInfo.normalizedSpec,
      selectedPages: rangeInfo.pages,
      selectedPageCount: pages,
      printablePages: itemPrintable,
      physicalSheets: itemSheets,
      billableUnits: itemUnits,
      unitPrice: unitPriceStr,
      lineSubtotalPaise: itemSubtotalPaise,
      lineSubtotal: paiseToDecimalString(itemSubtotalPaise),
    };
  });

  const gstEnabled = Boolean(taxSettings?.gstEnabled);
  const gstRatePercent = gstEnabled ? String(taxSettings?.gstRatePercent ?? '0.00') : '0.00';

  if (hasFixedAmount) {
    const perCopyFixedPaise = parseDecimalToPaise(fixedAmount);
    const totalPaise = multiplyPaise(perCopyFixedPaise, copies);
    const { taxablePaise, gstPaise } = backCalculateTaxablePaise(totalPaise, gstRatePercent, gstEnabled);

    // Cumulative rounding guarantees every item share >= 0 and exact sum === taxablePaise
    let allocated = 0;
    let cumUnits = 0;
    const reconciledBreakdowns = itemBreakdowns.map((ib, idx) => {
      cumUnits += ib.billableUnits;
      const targetCum =
        idx === itemBreakdowns.length - 1
          ? taxablePaise
          : totalBillableUnits > 0
            ? Math.round((taxablePaise * cumUnits) / totalBillableUnits)
            : 0;
      const share = Math.max(0, targetCum - allocated);
      allocated += share;
      return {
        ...ib,
        lineSubtotalPaise: share,
        lineSubtotal: paiseToDecimalString(share),
      };
    });

    return {
      fileCount: items.length,
      itemBreakdowns: reconciledBreakdowns,
      totalPdfPages,
      pageRangeSpec: 'all',
      selectedPages: [],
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
      billableUnits: totalBillableUnits,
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
      unitPrice: unitPriceStr,
      subtotalAmount: paiseToDecimalString(taxablePaise),
      discountAmount: '0.00',
      minOrderAdjustment: '0.00',
      taxableAmount: paiseToDecimalString(taxablePaise),
      gstAmount: paiseToDecimalString(gstPaise),
      totalAmount: paiseToDecimalString(totalPaise),
      currency: 'INR',
    };
  }

  const ruleDiscountNum = Number(effectiveRule.discount_percent || 0);
  const globalDiscountNum = Number(taxSettings?.globalDiscountPercent || 0);
  const effectiveDiscountPercent = Math.min(100, Math.max(0, ruleDiscountNum + globalDiscountNum)).toFixed(2);
  const discountPaise = applyPercentagePaise(subtotalPaise, effectiveDiscountPercent);
  const afterDiscountPaise = subtotalPaise - discountPaise;

  const ruleMinPaise = parseDecimalToPaise(effectiveRule.min_order_amount || '0.00');
  const globalMinPaise = parseDecimalToPaise(taxSettings?.globalMinOrderAmount || '0.00');
  const effectiveMinOrderPaise = Math.max(ruleMinPaise, globalMinPaise);
  const minOrderAdjustmentPaise =
    afterDiscountPaise < effectiveMinOrderPaise ? effectiveMinOrderPaise - afterDiscountPaise : 0;

  const taxablePaise = afterDiscountPaise + minOrderAdjustmentPaise;
  const gstPaise = gstEnabled ? applyPercentagePaise(taxablePaise, gstRatePercent) : 0;
  const totalPaise = taxablePaise + gstPaise;

  return {
    fileCount: items.length,
    itemBreakdowns,
    totalPdfPages,
    pageRangeSpec: 'all',
    selectedPages: [],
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
    billableUnits: totalBillableUnits,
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
    unitPrice: unitPriceStr,
    subtotalAmount: paiseToDecimalString(subtotalPaise),
    discountAmount: paiseToDecimalString(discountPaise),
    minOrderAdjustment: paiseToDecimalString(minOrderAdjustmentPaise),
    taxableAmount: paiseToDecimalString(taxablePaise),
    gstAmount: paiseToDecimalString(gstPaise),
    totalAmount: paiseToDecimalString(totalPaise),
    currency: 'INR',
  };
}

async function calculateOrderPriceFromDb({
  items,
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

  return computeMultiItemPriceBreakdown({
    items,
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
  computeMultiItemPriceBreakdown,
  calculatePriceFromDb,
  calculateOrderPriceFromDb,
};
