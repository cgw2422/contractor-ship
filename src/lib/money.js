'use strict';
// Money helpers. All amounts are integer cents. No floating-point arithmetic on money.

// Parse a user-entered dollar string ("$1,234.5", "249", "0.99") into integer cents.
// Returns null for empty input, NaN for invalid input.
function parseCents(input) {
  if (input === undefined || input === null) return null;
  let s = String(input).trim();
  if (s === '') return null;
  s = s.replace(/[$,\s]/g, '');
  let negative = false;
  if (s.startsWith('-')) { negative = true; s = s.slice(1); }
  if (!/^\d+(\.\d{0,2})?$/.test(s) && !/^\.\d{1,2}$/.test(s)) return NaN;
  const [whole, frac = ''] = s.split('.');
  const cents = BigInt(whole || '0') * 100n + BigInt((frac + '00').slice(0, 2));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return NaN;
  const n = Number(cents);
  return negative ? -n : n;
}

// Format cents as "$1,234.56" (or "$1,234" when whole and opts.trim).
function formatCents(cents, opts = {}) {
  if (cents === null || cents === undefined || Number.isNaN(cents)) return opts.empty ?? '—';
  const n = Math.trunc(Number(cents));
  const neg = n < 0;
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  const d = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = opts.trim && rem === 0 ? `$${d}` : `$${d}.${String(rem).padStart(2, '0')}`;
  return neg ? `-${body}` : body;
}

// Plain decimal string for form inputs ("1234.56")
function centsToInput(cents) {
  if (cents === null || cents === undefined) return '';
  const n = Math.trunc(Number(cents));
  const neg = n < 0;
  const abs = Math.abs(n);
  return `${neg ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

// Percentage with one decimal using integer math: (part / whole) * 100
function percent(part, whole) {
  if (!whole) return null;
  // round half away from zero to 1 decimal place
  const scaled = Math.round((Number(part) * 1000) / Number(whole));
  return scaled / 10;
}

function sum(list) {
  return list.reduce((a, b) => a + (Number(b) || 0), 0);
}

module.exports = { parseCents, formatCents, centsToInput, percent, sum };
