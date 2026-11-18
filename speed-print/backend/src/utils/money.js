/**
 * Exact integer-paise monetary arithmetic utility.
 * Never uses IEEE-754 floating-point math for currency calculations.
 */

function parseDecimalToPaise(input) {
  if (typeof input === 'bigint') {
    return Number(input);
  }
  const str = String(input ?? '0').trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid monetary value: "${input}"`);
  }
  const negative = str.startsWith('-');
  const unsigned = negative ? str.slice(1) : str;
  const [wholePart, fracPart = ''] = unsigned.split('.');
  const paddedFrac = (fracPart + '00').slice(0, 2);
  const extraDigit = fracPart.length > 2 ? Number(fracPart[2]) : 0;
  let paise = Number(wholePart) * 100 + Number(paddedFrac);
  if (extraDigit >= 5) {
    paise += 1;
  }
  return negative ? -paise : paise;
}

function paiseToDecimalString(paise) {
  const num = Number(paise);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Monetary integer overflow or non-integer paise: ${paise}`);
  }
  const negative = num < 0;
  const abs = Math.abs(num);
  const rupees = Math.floor(abs / 100);
  const remPaise = abs % 100;
  return `${negative ? '-' : ''}${rupees}.${String(remPaise).padStart(2, '0')}`;
}

/**
 * Computes roundHalfUp((amountPaise * percentBasisPoints) / 10000)
 * where percentString is e.g. "18.00" or "12.5" -> 1800 or 1250 basis points.
 */
function parsePercentToBasisPoints(percentInput) {
  const str = String(percentInput ?? '0').trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid percentage value: "${percentInput}"`);
  }
  const [whole, frac = ''] = str.split('.');
  const paddedFrac = (frac + '00').slice(0, 2);
  const extraDigit = frac.length > 2 ? Number(frac[2]) : 0;
  let bps = Number(whole) * 100 + Number(paddedFrac);
  if (extraDigit >= 5) {
    bps += 1;
  }
  return bps;
}

function applyPercentagePaise(amountPaise, percentInput) {
  const amt = BigInt(amountPaise);
  const bps = BigInt(parsePercentToBasisPoints(percentInput));
  const numerator = amt * bps;
  const divisor = 10000n;
  const quotient = numerator / divisor;
  const remainder = numerator % divisor;
  // Half-up rounding
  const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;
  return Number(rounded);
}

function multiplyPaise(unitPaise, quantity) {
  if (!Number.isInteger(quantity) || quantity < 0) {
    throw new Error(`Invalid integer quantity: ${quantity}`);
  }
  return Number(BigInt(unitPaise) * BigInt(quantity));
}

function formatINR(paise) {
  return `₹${paiseToDecimalString(paise)}`;
}

module.exports = {
  parseDecimalToPaise,
  paiseToDecimalString,
  parsePercentToBasisPoints,
  applyPercentagePaise,
  multiplyPaise,
  formatINR,
};

