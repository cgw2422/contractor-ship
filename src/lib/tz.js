'use strict';
// Time-zone helpers for sending windows (business time zone, DST-safe without extra libraries).
const { TZ } = require('./reports');

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
    }));
  }
  return fmtCache.get(tz);
}

// Wall-clock parts of `date` in `tz`.
function zonedParts(date, tz = TZ) {
  const out = {};
  for (const p of fmt(tz).formatToParts(date)) out[p.type] = p.value;
  return {
    year: Number(out.year), month: Number(out.month), day: Number(out.day),
    hour: Number(out.hour) % 24, minute: Number(out.minute), second: Number(out.second),
    weekday: WEEKDAYS.indexOf(out.weekday),
  };
}

function tzOffsetMs(date, tz) {
  const p = zonedParts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

// UTC Date for a wall-clock time in `tz`.
function zonedToUtc(year, month, day, hour = 0, minute = 0, tz = TZ) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let ts = guess - tzOffsetMs(new Date(guess), tz);
  ts = guess - tzOffsetMs(new Date(ts), tz); // second pass handles DST boundaries
  return new Date(ts);
}

function localYmd(date, tz = TZ) {
  const p = zonedParts(date, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

// Start of today (local) as a UTC Date.
function startOfLocalDay(date = new Date(), tz = TZ) {
  const p = zonedParts(date, tz);
  return zonedToUtc(p.year, p.month, p.day, 0, 0, tz);
}

function inWindow(date, win, tz = TZ) {
  if (!win || !win.days || !win.days.length || win.end <= win.start) return false;
  const p = zonedParts(date, tz);
  return win.days.includes(p.weekday) && p.hour >= win.start && p.hour < win.end;
}

/**
 * Earliest moment >= `from` inside the sending window { days:[0-6], start:hour, end:hour } (local time).
 * Returns null if the window can never be satisfied.
 */
function nextWindowStart(from, win, tz = TZ) {
  if (!win || !win.days || !win.days.length || win.end <= win.start) return null;
  if (inWindow(from, win, tz)) return from;
  const p = zonedParts(from, tz);
  for (let i = 0; i <= 8; i++) {
    const base = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
    const y = base.getUTCFullYear(); const m = base.getUTCMonth() + 1; const d = base.getUTCDate();
    const candidate = zonedToUtc(y, m, d, win.start, 0, tz);
    if (candidate.getTime() < from.getTime()) continue;
    if (win.days.includes(zonedParts(candidate, tz).weekday)) return candidate;
  }
  return null;
}

// Intersection of two windows (e.g. a campaign's window and its sending account's schedule).
function intersectWindows(a, b) {
  return {
    days: a.days.filter((d) => b.days.includes(d)),
    start: Math.max(a.start, b.start),
    end: Math.min(a.end, b.end),
  };
}

function describeWindow(win) {
  if (!win || !win.days.length || win.end <= win.start) return 'No valid sending window';
  const h = (x) => (x === 0 || x === 24 ? '12am' : x === 12 ? '12pm' : x < 12 ? `${x}am` : `${x - 12}pm`);
  return `${win.days.map((d) => WEEKDAYS[d]).join(', ')} · ${h(win.start)}–${h(win.end)} (${TZ})`;
}

module.exports = { zonedParts, zonedToUtc, localYmd, startOfLocalDay, inWindow, nextWindowStart, intersectWindows, describeWindow, WEEKDAYS, TZ };
