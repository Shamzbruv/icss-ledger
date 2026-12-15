// Payment reminder schedule. Pure functions: given an invoice's due date, today,
// and which reminders were already sent, pick at most ONE reminder to send.

const { diffDays } = require('./dates');

const DEFAULT_REMINDER_CONFIG = Object.freeze({
    before_due_days: 7,
    on_due_date: true,
    after_due_days: [3, 7],
    repeat_every_days: 7,
    max_overdue_reminders: 4,
    cc_admin_from_days_overdue: 7
});

const REMINDABLE_STATUSES = new Set(['UNPAID', 'PARTIAL']);

function normalizeConfig(config = {}) {
    const merged = { ...DEFAULT_REMINDER_CONFIG, ...(config || {}) };
    const clampInt = (value, min, max, fallback) => {
        const n = Number(value);
        return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
    };
    const after = (Array.isArray(merged.after_due_days) ? merged.after_due_days : [])
        .map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 365);
    return {
        before_due_days: merged.before_due_days === null ? null : clampInt(merged.before_due_days, 1, 60, 7),
        on_due_date: merged.on_due_date !== false,
        after_due_days: [...new Set(after)].sort((a, b) => a - b),
        repeat_every_days: clampInt(merged.repeat_every_days, 0, 90, 7),
        max_overdue_reminders: clampInt(merged.max_overdue_reminders, 0, 12, 4),
        cc_admin_from_days_overdue: clampInt(merged.cc_admin_from_days_overdue, 1, 365, 7)
    };
}

/**
 * Ordered milestones relative to the due date (offset = days past due).
 * Defaults: -7 upcoming, 0 due today, +3, +7, then every 7 days (+14, +21)
 * until max_overdue_reminders (4) overdue notices have been planned.
 */
function buildMilestones(config) {
    const cfg = normalizeConfig(config);
    const milestones = [];
    if (cfg.before_due_days) milestones.push({ kind: `upcoming_${cfg.before_due_days}d`, offset: -cfg.before_due_days, stage: 'upcoming' });
    if (cfg.on_due_date) milestones.push({ kind: 'due_today', offset: 0, stage: 'due' });
    const overdueOffsets = cfg.after_due_days.slice(0, cfg.max_overdue_reminders);
    let last = overdueOffsets[overdueOffsets.length - 1] || 0;
    while (overdueOffsets.length < cfg.max_overdue_reminders && cfg.repeat_every_days > 0) {
        last += cfg.repeat_every_days;
        overdueOffsets.push(last);
    }
    overdueOffsets.forEach((offset, index) => milestones.push({
        kind: `overdue_${offset}d`,
        offset,
        stage: 'overdue',
        sequence: index + 1,
        ccAdmin: offset >= cfg.cc_admin_from_days_overdue,
        firm: offset >= cfg.cc_admin_from_days_overdue
    }));
    return milestones.sort((a, b) => a.offset - b.offset);
}

/**
 * Which reminder (if any) should go out today.
 * Each milestone is valid from its offset until the next milestone's offset
 * (the "due today" notice only on the due date itself). If the job missed
 * days, only the latest applicable reminder is sent, never a backlog; and once
 * a later reminder has been sent, earlier ones are never sent.
 */
function selectReminder({ invoice, todayIso, sentKinds = [], config, enabled = true }) {
    if (!enabled || !invoice || invoice.reminders_paused) return null;
    const status = String(invoice.payment_status || '').toUpperCase();
    if (!REMINDABLE_STATUSES.has(status)) return null;
    if (!invoice.due_date) return null;
    const issued = invoice.issue_date ? String(invoice.issue_date).slice(0, 10) : null;
    if (issued && issued >= todayIso) return null; // the invoice email itself went out today

    const daysPastDue = diffDays(String(invoice.due_date).slice(0, 10), todayIso);
    const milestones = buildMilestones(config);
    let current = null, currentIndex = -1;
    milestones.forEach((m, i) => { if (m.offset <= daysPastDue) { current = m; currentIndex = i; } });
    if (!current) return null;
    if (current.stage === 'due' && daysPastDue !== 0) return null;
    if (current.stage === 'upcoming' && daysPastDue >= 0) return null;

    const sent = new Set(sentKinds);
    const laterAlreadySent = milestones.slice(currentIndex).some(m => sent.has(m.kind));
    if (laterAlreadySent) return null;
    return { ...current, daysPastDue, daysOverdue: Math.max(0, daysPastDue) };
}

module.exports = { DEFAULT_REMINDER_CONFIG, REMINDABLE_STATUSES, normalizeConfig, buildMilestones, selectReminder };
