// Money and date helpers for ICSS Family Finance.
// All arithmetic is done in whole cents so totals never drift; rounding is
// half-up to the cent, the same rule the invoicing side uses.

const TZ = 'America/Jamaica';

function toCents(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100 + (n >= 0 ? 1e-7 : -1e-7));
}

function fromCents(cents) {
    return cents === null || cents === undefined ? null : Math.round(cents) / 100;
}

/** Divide cents, rounding half-up (used for per-week / per-month figures). */
function divideCents(cents, by) {
    if (!by || by <= 0) return cents;
    return Math.floor(cents / by + 0.5);
}

/** Divide cents rounding UP — for "you need to save at least" figures. */
function divideCentsUp(cents, by) {
    if (!by || by <= 0) return cents;
    return Math.ceil(cents / by - 1e-9);
}

function formatJmd(cents) {
    if (cents === null || cents === undefined) return 'unknown';
    const negative = cents < 0;
    const abs = Math.abs(cents);
    const dollars = Math.floor(abs / 100);
    const rest = abs % 100;
    const body = dollars.toLocaleString('en-US') + (rest ? `.${String(rest).padStart(2, '0')}` : '');
    return `${negative ? '-' : ''}J$${body}`;
}

function jamaicaToday(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function parseIso(iso) {
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    return Date.UTC(y, m - 1, d);
}

function toIso(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}

function addDays(iso, days) {
    return toIso(parseIso(iso) + days * 86400000);
}

function daysBetween(fromIso, toIsoDate) {
    return Math.round((parseIso(toIsoDate) - parseIso(fromIso)) / 86400000);
}

function addMonths(iso, months, anchorDay) {
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    const day = anchorDay || d;
    const totalMonths = (y * 12 + (m - 1)) + months;
    const ny = Math.floor(totalMonths / 12);
    const nm = totalMonths % 12;
    const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
    return toIso(Date.UTC(ny, nm, Math.min(day, lastDay)));
}

function isIsoDate(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(parseIso(value));
}

function longDate(iso) {
    if (!iso) return 'not set';
    return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/**
 * Dates on which a recurring item falls in [from, to) (to exclusive).
 * A stale next date (in the past) is rolled forward; for 'once' a past date
 * is reported as overdue by the caller, not here.
 */
function occurrences({ next_date: nextDate, frequency = 'monthly' }, from, to, limit = 60) {
    if (!isIsoDate(nextDate)) return [];
    if (frequency === 'once') return nextDate >= from && nextDate < to ? [nextDate] : [];
    if (frequency === 'semi_monthly') {
        // Twice a month: the given day and 15 days later, each repeating monthly.
        return [...occurrences({ next_date: nextDate, frequency: 'monthly' }, from, to, limit),
            ...occurrences({ next_date: addDays(nextDate, 15), frequency: 'monthly' }, from, to, limit)]
            .sort().slice(0, limit);
    }
    const out = [];
    const anchorDay = Number(nextDate.slice(8, 10));
    let current = nextDate;
    for (let i = 1; current < to && out.length < limit && i < 1000; i += 1) {
        if (current >= from) out.push(current);
        current = frequency === 'weekly' ? addDays(nextDate, 7 * i)
            : frequency === 'fortnightly' ? addDays(nextDate, 14 * i)
                : addMonths(nextDate, i, anchorDay);
    }
    return out;
}

/** How many times per month an item recurs (for monthly averages). */
const PER_MONTH = { once: 0, weekly: 52 / 12, fortnightly: 26 / 12, semi_monthly: 2, monthly: 1 };

module.exports = {
    TZ, toCents, fromCents, divideCents, divideCentsUp, formatJmd, jamaicaToday,
    addDays, addMonths, daysBetween, isIsoDate, longDate, occurrences, PER_MONTH
};
