/**
 * Strict parser and normalizer for PDF page ranges.
 * Supports: "all", "1", "1-5", "1-3, 5, 8-10".
 */

function parsePageRange(rangeSpec, totalPages) {
  if (!Number.isInteger(totalPages) || totalPages < 1) {
    throw new Error('Total PDF pages must be a positive integer');
  }

  const raw = String(rangeSpec ?? 'all').trim();
  if (!raw || raw.toLowerCase() === 'all') {
    const pages = Array.from({ length: totalPages }, (_, i) => i + 1);
    return {
      normalizedSpec: `1-${totalPages}`,
      isAll: true,
      pages,
      pageCount: pages.length,
    };
  }

  if (raw.length > 120) {
    const err = new Error('Page range specification is too long');
    err.statusCode = 400;
    throw err;
  }

  const tokens = raw.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) {
    const err = new Error('Page range cannot be empty');
    err.statusCode = 400;
    throw err;
  }

  const selectedSet = new Set();

  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const page = Number(token);
      if (page < 1 || page > totalPages) {
        const err = new Error(`Page ${page} is out of bounds (PDF has ${totalPages} pages)`);
        err.statusCode = 400;
        throw err;
      }
      selectedSet.add(page);
    } else if (/^\d+\s*-\s*\d+$/.test(token)) {
      const [startStr, endStr] = token.split('-').map((s) => s.trim());
      const start = Number(startStr);
      const end = Number(endStr);
      if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
        const err = new Error(`Page range "${token}" exceeds PDF page count (1-${totalPages})`);
        err.statusCode = 400;
        throw err;
      }
      if (start > end) {
        const err = new Error(`Invalid descending page range "${token}" (start must be <= end)`);
        err.statusCode = 400;
        throw err;
      }
      for (let p = start; p <= end; p += 1) {
        selectedSet.add(p);
      }
    } else {
      const err = new Error(`Invalid page range token "${token}". Use formats like "all", "1-5", or "1-3, 6, 8-10"`);
      err.statusCode = 400;
      throw err;
    }
  }

  const pages = Array.from(selectedSet).sort((a, b) => a - b);
  return {
    normalizedSpec: compressPageList(pages),
    isAll: pages.length === totalPages,
    pages,
    pageCount: pages.length,
  };
}

function compressPageList(sortedPages) {
  if (!sortedPages.length) return '';
  const ranges = [];
  let start = sortedPages[0];
  let prev = sortedPages[0];
  for (let i = 1; i < sortedPages.length; i += 1) {
    const curr = sortedPages[i];
    if (curr === prev + 1) {
      prev = curr;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = curr;
      prev = curr;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}

module.exports = {
  parsePageRange,
  compressPageList,
};

