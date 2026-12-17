// Field validation shared by the Family Finance routes and the first-run
// questionnaire. Every rule returns the clean value or throws a readable 400.

const m = require('./money');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FREQUENCIES = ['once', 'weekly', 'fortnightly', 'semi_monthly', 'monthly'];

function bad(message, status = 400) {
    const e = new Error(message);
    e.status = status;
    return e;
}

// Field rules for the simple record types. Each rule returns the clean value
// or throws a readable 400.
const F = {
    text: (max = 200, required = false) => (v, label) => {
        const s = v === undefined || v === null ? '' : String(v).trim().slice(0, max);
        if (required && !s) throw bad(`${label} is required.`);
        return s || null;
    },
    money: ({ min = 0, nullable = true, positive = false } = {}) => (v, label) => {
        if (v === undefined || v === null || v === '') {
            if (nullable) return null;
            throw bad(`${label} is required.`);
        }
        const n = Number(String(v).replace(/[,\sJ$]/gi, ''));
        if (!Number.isFinite(n) || n < min || (positive && n <= 0)) throw bad(`${label} must be a valid amount${positive ? ' above zero' : ''}.`);
        return Math.round(n * 100) / 100;
    },
    qty: (nullable = false) => (v, label) => {
        if ((v === undefined || v === null || v === '') && nullable) return null;
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) throw bad(`${label} must be above zero.`);
        return Math.round(n * 100) / 100;
    },
    bool: () => v => v === true || v === 'true' || v === 'on' || v === 1 || v === '1',
    oneOf: (values, nullable = false) => (v, label) => {
        if ((v === undefined || v === null || v === '') && nullable) return null;
        if (!values.includes(v)) throw bad(`${label} must be one of: ${values.join(', ')}.`);
        return v;
    },
    date: () => (v, label) => {
        if (v === undefined || v === null || v === '') return null;
        if (!m.isIsoDate(String(v))) throw bad(`${label} must be a date (YYYY-MM-DD).`);
        return String(v);
    },
    int: (min, max) => (v, label) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < min || n > max) throw bad(`${label} must be ${min}–${max}.`);
        return n;
    },
    uuid: () => (v, label) => {
        if (v === undefined || v === null || v === '') return null;
        if (!UUID.test(String(v))) throw bad(`${label} is not valid.`);
        return String(v);
    },
    list: () => v => (Array.isArray(v) ? v : String(v || '').split(','))
        .map(x => String(x).trim()).filter(Boolean).slice(0, 10).map(x => x.slice(0, 60))
};

const RESOURCES = {
    accounts: {
        table: 'ff_accounts', required: ['name'], touch: true,
        fields: { name: F.text(80, true), kind: F.oneOf(['cash', 'bank', 'savings', 'mobile_wallet', 'other']), balance: F.money({ min: -1e9, nullable: false }), balance_confirmed: F.bool(), balance_as_of: F.date(), reserved_for_goal_id: F.uuid(), active: F.bool() }
    },
    income: {
        table: 'ff_income_sources', required: ['name', 'amount'], touch: true, order: 'next_date',
        fields: { name: F.text(80, true), amount: F.money({ nullable: false }), amount_confirmed: F.bool(), frequency: F.oneOf(FREQUENCIES), next_date: F.date(), reliability: F.oneOf(['confirmed', 'expected', 'uncertain']), tithe_applies: F.bool(), active: F.bool(), notes: F.text(300) }
    },
    obligations: {
        table: 'ff_obligations', required: ['name', 'amount'], touch: true, order: 'next_due_date',
        fields: {
            name: F.text(80, true), category: F.oneOf(['bill', 'loan', 'medical', 'tithe', 'commitment', 'flexible_debt', 'savings', 'other']),
            tier: F.int(1, 7), essential: F.bool(), amount: F.money({ nullable: false }), amount_confirmed: F.bool(), minimum_payment: F.money(), balance_owed: F.money(),
            frequency: F.oneOf(FREQUENCIES), next_due_date: F.date(), consequence: F.text(200), active: F.bool(), notes: F.text(300)
        }
    },
    goals: {
        table: 'ff_goals', required: ['name', 'target_amount'], touch: true,
        fields: {
            kind: F.oneOf(['hospital', 'baby', 'emergency', 'other']), name: F.text(80, true), target_amount: F.money({ nullable: false, positive: true }),
            saved_amount: F.money(), deadline: F.date(), window_start: F.date(), window_end: F.date(),
            priority: F.oneOf(['critical', 'high', 'medium', 'low']), status: F.oneOf(['active', 'reached', 'paused', 'archived']), notes: F.text(500)
        }
    },
    'grocery-items': {
        table: 'ff_grocery_items', required: ['name'], order: 'name',
        fields: { name: F.text(80, true), unit: F.text(30), usual_quantity: F.qty(), minimum_quantity: F.qty(true), essential: F.bool(), category: F.oneOf(['food', 'baby', 'hygiene', 'household', 'other']), substitutes: F.list(), active: F.bool() }
    },
    'baby-items': {
        table: 'ff_baby_items', required: ['name'], touch: true,
        fields: {
            name: F.text(80, true), item_group: F.oneOf(['clothing', 'diapers', 'hygiene', 'sleeping', 'transportation', 'feeding', 'other']),
            stage: F.oneOf(['essential_before', 'needed_after', 'postponable', 'optional']), quantity: F.qty(),
            estimated_unit_price: F.money({ positive: true }), price_source: F.oneOf(['receipt', 'user', 'verified'], true),
            status: F.oneOf(['needed', 'owned', 'gifted', 'borrowed', 'purchased']), actual_cost: F.money(), notes: F.text(300)
        }
    }
};

const LABEL = key => key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

function clean(spec, body = {}, creating = false) {
    const out = {};
    for (const [key, rule] of Object.entries(spec.fields)) {
        if (key in body) out[key] = rule(body[key], LABEL(key));
    }
    if (creating) for (const key of spec.required || []) if (out[key] === undefined || out[key] === null) throw bad(`${LABEL(key)} is required.`);
    if (spec.table === 'ff_baby_items' && 'estimated_unit_price' in out && out.estimated_unit_price !== null && !out.price_source) out.price_source = 'user';
    if (spec.table === 'ff_accounts' && 'balance' in out && !('balance_as_of' in out)) out.balance_as_of = m.jamaicaToday();
    if (spec.touch && !creating) out.updated_at = new Date().toISOString();
    return out;
}

function cleanSettings(body = {}) {
    const out = {};
    const amount = (v, label) => (v === null || v === '' ? null : F.money({ positive: true })(v, label));
    if ('weekly_food_minimum' in body) out.weekly_food_minimum = amount(body.weekly_food_minimum, 'Weekly food minimum');
    if ('weekly_food_target' in body) out.weekly_food_target = amount(body.weekly_food_target, 'Weekly food target');
    if ('no_income_horizon_days' in body) out.no_income_horizon_days = F.int(3, 45)(body.no_income_horizon_days, 'Days to plan without income');
    if ('tithe' in body) {
        const t = body.tithe || {};
        const enabled = F.bool()(t.enabled);
        const percent = t.percent === '' || t.percent === null || t.percent === undefined ? null : Number(t.percent);
        if (enabled && !(percent > 0 && percent <= 100)) throw bad('Tithe percent must be between 0 and 100.');
        out.tithe = { enabled, percent, order: t.order === 'first' ? 'first' : 'after_bills' };
    }
    if (out.weekly_food_minimum && out.weekly_food_target && out.weekly_food_target < out.weekly_food_minimum) throw bad('The comfortable food target cannot be below the minimum.');
    return out;
}

module.exports = { UUID, FREQUENCIES, bad, F, RESOURCES, LABEL, clean, cleanSettings };
