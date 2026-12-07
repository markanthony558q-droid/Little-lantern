'use strict';

/**
 * Customer-care hours.
 *
 * Stored in the settings table so it survives restarts and needs no
 * migration. Everything is computed server-side with Intl, so the public
 * page can show "Online now" or "Back Monday 09:00" without shipping any
 * client-side JavaScript.
 */

const { getSetting, setSetting } = require('./db');

const KEY = 'support_hours';
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const DEFAULT = {
  mode: 'auto', // auto | on | off
  timezone: 'Europe/London',
  days: {
    mon: [{ open: '09:00', close: '18:00' }],
    tue: [{ open: '09:00', close: '18:00' }],
    wed: [{ open: '09:00', close: '18:00' }],
    thu: [{ open: '09:00', close: '18:00' }],
    fri: [{ open: '09:00', close: '18:00' }],
    sat: [{ open: '10:00', close: '14:00' }],
    sun: []
  },
  note: ''
};

function isTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function normalise(input) {
  const src = input && typeof input === 'object' ? input : {};
  const days = {};

  for (const day of DAYS) {
    const raw = Array.isArray(src.days?.[day]) ? src.days[day] : [];
    const windows = [];
    for (const w of raw.slice(0, 3)) {
      const open = minutesOf(w?.open);
      const close = minutesOf(w?.close);
      if (open === null || close === null) continue;
      if (close <= open) continue;
      windows.push({ open: String(w.open), close: String(w.close) });
    }
    days[day] = windows;
  }

  return {
    mode: ['auto', 'on', 'off'].includes(src.mode) ? src.mode : DEFAULT.mode,
    timezone: isTimezone(src.timezone) ? src.timezone : DEFAULT.timezone,
    days,
    note: String(src.note || '').slice(0, 300)
  };
}

function getSchedule() {
  const raw = getSetting(KEY, null);
  if (!raw) return { ...DEFAULT, days: { ...DEFAULT.days } };
  try {
    return normalise(JSON.parse(raw));
  } catch {
    return { ...DEFAULT, days: { ...DEFAULT.days } };
  }
}

function saveSchedule(input) {
  const schedule = normalise(input);
  setSetting(KEY, JSON.stringify(schedule));
  return schedule;
}

/* ------------------------------------------------------------------ *
 * Timezone maths
 * ------------------------------------------------------------------ */

const WEEKDAY_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function partsIn(date, tz) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });

  const out = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }

  return {
    weekday: WEEKDAY_INDEX[out.weekday] ?? 0,
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute)
  };
}

function offsetMs(date, tz) {
  const p = partsIn(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  // Zero out seconds so a 30-second difference doesn't wobble the offset.
  return asUtc - (date.getTime() - (date.getTime() % 60000));
}

/** The UTC instant for a wall-clock time in a specific timezone. */
function zonedToUtc(year, month, day, hour, minute, tz) {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  let guess = new Date(naive);
  for (let i = 0; i < 2; i++) {
    const off = offsetMs(guess, tz);
    guess = new Date(naive - off);
  }
  return guess;
}

function dayLabel(date, tz) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

function clock(date, tz) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

/* ------------------------------------------------------------------ *
 * Status
 * ------------------------------------------------------------------ */

function status(now = new Date(), visitorTz = null) {
  const schedule = getSchedule();
  const tz = schedule.timezone;
  const today = partsIn(now, tz);
  const dayKey = DAYS[today.weekday];
  const nowMinutes = today.hour * 60 + today.minute;

  const base = {
    schedule,
    state: 'offline',
    officeTime: clock(now, tz),
    visitorTime: visitorTz && isTimezone(visitorTz) ? clock(now, visitorTz) : null,
    next: null,
    note: schedule.note || ''
  };

  if (schedule.mode === 'on') return { ...base, state: 'online' };
  if (schedule.mode === 'off') return { ...base, state: 'offline' };

  // Inside a window right now?
  for (const w of schedule.days[dayKey] || []) {
    const open = minutesOf(w.open);
    const close = minutesOf(w.close);
    if (open === null || close === null) continue;
    if (nowMinutes >= open && nowMinutes < close) {
      return {
        ...base,
        state: 'online',
        closesAt: w.close,
        next: null
      };
    }
  }

  // Otherwise find the next opening, searching today and the next 7 days.
  for (let offset = 0; offset <= 7; offset++) {
    const probe = new Date(now.getTime() + offset * 24 * 60 * 60 * 1000);
    const p = partsIn(probe, tz);
    const windows = [...(schedule.days[DAYS[p.weekday]] || [])].sort(
      (a, b) => minutesOf(a.open) - minutesOf(b.open)
    );

    for (const w of windows) {
      const open = minutesOf(w.open);
      if (offset === 0 && open <= nowMinutes) continue;

      const at = zonedToUtc(p.year, p.month, p.day, Math.floor(open / 60), open % 60, tz);
      if (at.getTime() <= now.getTime()) continue;

      return {
        ...base,
        state: 'away',
        next: {
          at,
          officeLabel: dayLabel(at, tz),
          visitorLabel:
            visitorTz && isTimezone(visitorTz) ? dayLabel(at, visitorTz) : null,
          minutesAway: Math.round((at.getTime() - now.getTime()) / 60000)
        }
      };
    }
  }

  return base;
}

module.exports = {
  DAYS,
  DEFAULT,
  getSchedule,
  saveSchedule,
  normalise,
  status,
  isTimezone,
  minutesOf
};
