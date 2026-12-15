// Calendar math for recurring invoices. All dates are plain 'YYYY-MM-DD'
// strings in America/Jamaica business time (UTC-05:00, no DST), so no
// timezone drift can move an invoice to another day.

const BUSINESS_TIMEZONE = 'America/Jamaica';
const MONTHS_PER_PERIOD = { monthly: 1, quarterly: 3, yearly: 12 };
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];

function businessToday(now = new Date()) {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: BUSINESS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(now);
}

function isIsoDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const { y, m, d } = parseIso(value);
    return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

function parseIso(iso) {
    const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
    return { y, m, d };
}

function toIso(y, m, d) {
    return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
}

/** The `day` of the month that is `monthOffset` months after (y, m), clamped to month end. */
function clampedDate(y, m, monthOffset, day) {
    const index = (y * 12 + (m - 1)) + monthOffset;
    const year = Math.floor(index / 12);
    const month = (index % 12) + 1;
    return toIso(year, month, Math.min(day, daysInMonth(year, month)));
}

function addDays(iso, days) {
    const { y, m, d } = parseIso(iso);
    const date = new Date(Date.UTC(y, m - 1, d + days));
    return date.toISOString().slice(0, 10);
}

/** Whole days from a to b (b - a). */
function diffDays(a, b) {
    const pa = parseIso(a), pb = parseIso(b);
    return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

function monthsPerPeriod(frequency) {
    const months = MONTHS_PER_PERIOD[frequency];
    if (!months) throw new Error(`Unsupported frequency: ${frequency}`);
    return months;
}

/**
 * The scheduled issue date one period after `currentIso`. The issue day is
 * re-applied from the schedule each time, so the 31st becomes Feb 28/29 and then
 * returns to Mar 31 instead of drifting to the 28th forever.
 */
function nextIssueDate(currentIso, frequency, issueDay) {
    const { y, m } = parseIso(currentIso);
    return clampedDate(y, m, monthsPerPeriod(frequency), issueDay);
}

/** First scheduled issue date on or after `startIso`. */
function firstIssueDate(startIso, issueDay) {
    const { y, m, d } = parseIso(startIso);
    const sameMonth = clampedDate(y, m, 0, issueDay);
    return parseIso(sameMonth).d >= d ? sameMonth : clampedDate(y, m, 1, issueDay);
}

function dueDateFor(issueIso, { due_rule: dueRule = 'same_day_next_month', due_days: dueDays = 30 } = {}) {
    if (dueRule === 'days_after_issue') return addDays(issueIso, Number(dueDays));
    const { y, m, d } = parseIso(issueIso);
    return clampedDate(y, m, 1, d);
}

/** Billing period covered by an invoice issued on `issueIso`. */
function billingPeriod(issueIso, frequency) {
    const { y, m } = parseIso(issueIso);
    const span = monthsPerPeriod(frequency);
    const start = toIso(y, m, 1);
    if (span === 1) return { start, label: `${MONTH_NAMES[m - 1]} ${y}` };
    if (span === 12) return { start, label: `${MONTH_NAMES[m - 1]} ${y} – ${MONTH_NAMES[(m + 10) % 12]} ${m === 1 ? y : y + 1}` };
    const end = parseIso(clampedDate(y, m, span - 1, 1));
    return { start, label: `${MONTH_NAMES[m - 1]} – ${MONTH_NAMES[end.m - 1]} ${end.y}` };
}

/**
 * Decide what a run on `todayIso` should invoice for a schedule whose
 * next_run_date is `nextRunIso`. If runs were missed, only the most recent
 * scheduled date that has arrived is invoiced (no backlog); the earlier ones
 * are reported as skipped so the owner can decide.
 */
function resolveRun({ nextRunIso, todayIso, frequency, issueDay, endDate = null }) {
    if (!nextRunIso || nextRunIso > todayIso) return { runDate: null, skipped: [], following: nextRunIso, ended: false };
    let runDate = nextRunIso;
    const skipped = [];
    let following = nextIssueDate(runDate, frequency, issueDay);
    while (following <= todayIso) {
        skipped.push(runDate);
        runDate = following;
        following = nextIssueDate(runDate, frequency, issueDay);
    }
    if (endDate && runDate > endDate) {
        // Everything due is beyond the end date: nothing to bill.
        return { runDate: null, skipped, following: null, ended: true };
    }
    return { runDate, skipped, following, ended: Boolean(endDate && following > endDate) };
}

module.exports = {
    BUSINESS_TIMEZONE,
    MONTHS_PER_PERIOD,
    MONTH_NAMES,
    businessToday,
    isIsoDate,
    parseIso,
    toIso,
    daysInMonth,
    clampedDate,
    addDays,
    diffDays,
    nextIssueDate,
    firstIssueDate,
    dueDateFor,
    billingPeriod,
    resolveRun
};
