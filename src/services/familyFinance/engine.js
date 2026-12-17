// ICSS Family Finance — deterministic planning engine.
//
// Every number the assistant says comes from here. Nothing in this file calls
// an AI model, reads the network or guesses a price: it works only from what
// the household recorded (balances, income, bills, goals, recorded prices).
// Each figure carries a `basis` so the UI and the assistant can say whether it
// is confirmed, an estimate, or still to be confirmed.
//
// Priority order (tiers):
//   1 immediate essentials — food minimum, necessary medical care, and any bill
//     the household marked essential (e.g. rent with eviction risk)
//   2 time-sensitive hospital and baby costs
//   3 required bills and loans
//   4 tithes and commitments (per the household's rules)
//   5 flexible repayments (e.g. family rent arrears)
//   6 emergency savings and other goals
//   7 optional purchases
// Context rule (deadlines): a required bill that falls due before the next
// reliable income is paid before this period's hospital/baby SAVINGS when the
// hospital payment itself is due after that income — the bill has a hard date
// now, the savings can be topped up from the next income. When the hospital
// payment falls before the next income, the hospital comes first. Essentials
// (tier 1) are never pushed down for anything.

const m = require('./money');

const DEFAULT_NO_INCOME_HORIZON_DAYS = 14;
const DAYS_PER_MONTH = 365.25 / 12;

const TIER_LABEL = {
    1: 'Immediate essentials',
    2: 'Hospital & baby (time-sensitive)',
    3: 'Required bills & loans',
    4: 'Tithes & commitments',
    4.5: 'Food above the minimum',
    5: 'Flexible repayments',
    6: 'Emergency savings & other goals',
    7: 'Optional'
};

const BABY_STAGES = {
    essential_before: 'Essential before delivery',
    needed_after: 'Needed shortly after delivery',
    postponable: 'Useful but can wait',
    optional: 'Optional'
};
const BABY_COVERED = new Set(['owned', 'gifted', 'borrowed', 'purchased']);

function normalizeSettings(settings = {}) {
    const tithe = settings.tithe || {};
    return {
        weekly_food_minimum: settings.weekly_food_minimum ?? null,
        weekly_food_target: settings.weekly_food_target ?? null,
        no_income_horizon_days: Number(settings.no_income_horizon_days) || DEFAULT_NO_INCOME_HORIZON_DAYS,
        tithe: {
            enabled: tithe.enabled === true,
            percent: tithe.percent === undefined || tithe.percent === null ? null : Number(tithe.percent),
            order: tithe.order === 'first' ? 'first' : 'after_bills',
            configured: tithe.enabled === true || tithe.enabled === false
        }
    };
}

// ─── Funds on hand ──────────────────────────────────────────────────────────
function fundsPosition(snap) {
    const reservedByGoal = {};
    let confirmed = 0;
    let unconfirmed = 0;
    const accounts = [];
    const stale = [];
    for (const a of (snap.accounts || []).filter(x => x.active !== false)) {
        const cents = m.toCents(a.balance) || 0;
        if (a.reserved_for_goal_id) {
            reservedByGoal[a.reserved_for_goal_id] = (reservedByGoal[a.reserved_for_goal_id] || 0) + cents;
            accounts.push({ name: a.name, cents, reserved: true, confirmed: a.balance_confirmed !== false });
            continue;
        }
        if (a.balance_confirmed === false) unconfirmed += cents; else confirmed += cents;
        if (a.balance_as_of && m.daysBetween(String(a.balance_as_of).slice(0, 10), snap.today) > 7) stale.push(a.name);
        accounts.push({ name: a.name, cents, reserved: false, confirmed: a.balance_confirmed !== false, as_of: a.balance_as_of });
    }
    return {
        spendableCents: confirmed + unconfirmed,
        confirmedCents: confirmed,
        unconfirmedCents: unconfirmed,
        reservedByGoal,
        accounts,
        hasAccounts: accounts.length > 0,
        staleAccounts: stale
    };
}

// ─── Income ─────────────────────────────────────────────────────────────────
function incomeOutlook(snap, settings = normalizeSettings(snap.settings)) {
    const today = snap.today;
    const far = m.addDays(today, 400);
    const upcoming = [];
    for (const inc of (snap.incomes || []).filter(x => x.active !== false)) {
        const dates = m.occurrences({ next_date: inc.next_date, frequency: inc.frequency }, today, far, 3);
        for (const date of dates.slice(0, 1)) {
            upcoming.push({
                id: inc.id, name: inc.name, date,
                amountCents: m.toCents(inc.amount) || 0,
                reliability: inc.reliability || 'confirmed',
                amountConfirmed: inc.amount_confirmed !== false,
                frequency: inc.frequency,
                titheApplies: inc.tithe_applies !== false
            });
        }
    }
    upcoming.sort((a, b) => a.date.localeCompare(b.date));
    const next = upcoming.find(i => i.reliability === 'confirmed') || null;
    const horizonEnd = next ? next.date : m.addDays(today, settings.no_income_horizon_days);
    const days = Math.max(1, m.daysBetween(today, horizonEnd));
    return {
        next,
        notReliable: upcoming.filter(i => i.reliability !== 'confirmed'),
        upcoming,
        horizonEnd,
        days,
        weeks: days / 7,
        // Weeks of food the period has to cover (a partial week still needs food).
        foodWeeks: Math.max(1, Math.ceil(days / 7)),
        assumedHorizon: !next
    };
}

// ─── Food ───────────────────────────────────────────────────────────────────
function latestPriceCents(item) {
    return item?.latest_price ? m.toCents(item.latest_price.unit_price) : null;
}

function foodMinimum(snap, settings = normalizeSettings(snap.settings)) {
    if (settings.weekly_food_minimum !== null && settings.weekly_food_minimum !== undefined && settings.weekly_food_minimum !== '') {
        return {
            weeklyCents: m.toCents(settings.weekly_food_minimum),
            basis: 'confirmed',
            source: 'household_setting',
            unpriced: []
        };
    }
    // Fall back to the household's own essential list priced from recorded prices.
    const essentials = (snap.groceryItems || []).filter(i => i.active !== false && i.essential);
    const unpriced = [];
    let total = 0;
    let priced = 0;
    for (const item of essentials) {
        const price = latestPriceCents(item);
        if (price === null) { unpriced.push(item.name); continue; }
        total += Math.round(price * Number(item.usual_quantity || 1));
        priced += 1;
    }
    if (!priced) return { weeklyCents: null, basis: 'unknown', source: 'none', unpriced };
    return {
        weeklyCents: total,
        basis: 'estimate',
        source: 'recorded_prices',
        unpriced,
        note: `Built from ${priced} essential item(s) on your list at their last recorded prices${unpriced.length ? `; ${unpriced.length} item(s) have no price yet` : ''}.`
    };
}

// ─── Obligations falling due ────────────────────────────────────────────────
function obligationTier(o) {
    return o.essential ? 1 : Number(o.tier) || 3;
}

function obligationAmount(o) {
    if ((o.category === 'flexible_debt' || Number(o.tier) === 5) && o.minimum_payment !== null && o.minimum_payment !== undefined) {
        return m.toCents(o.minimum_payment);
    }
    return m.toCents(o.amount) || 0;
}

function dueObligations(snap, from, to) {
    const out = [];
    for (const o of (snap.obligations || []).filter(x => x.active !== false)) {
        const base = {
            id: o.id, name: o.name, category: o.category, tier: obligationTier(o), essential: !!o.essential,
            amountCents: obligationAmount(o), confirmed: o.amount_confirmed !== false, consequence: o.consequence || null
        };
        if (o.next_due_date && o.next_due_date < from) {
            out.push({ ...base, date: o.next_due_date, overdue: true });
            if (o.frequency !== 'once') {
                for (const date of m.occurrences({ next_date: o.next_due_date, frequency: o.frequency }, from, to)) {
                    out.push({ ...base, date, overdue: false });
                }
            }
            continue;
        }
        for (const date of m.occurrences({ next_date: o.next_due_date, frequency: o.frequency }, from, to)) {
            out.push({ ...base, date, overdue: false });
        }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ─── Monthly averages (for goal feasibility) ────────────────────────────────
function monthlyPicture(snap, settings = normalizeSettings(snap.settings)) {
    let income = 0;
    let incomeNotReliable = 0;
    for (const inc of (snap.incomes || []).filter(x => x.active !== false)) {
        const perMonth = Math.round((m.toCents(inc.amount) || 0) * (m.PER_MONTH[inc.frequency] ?? 1));
        if (inc.reliability === 'confirmed') income += perMonth; else incomeNotReliable += perMonth;
    }
    const byTier = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 };
    const lines = [];
    for (const o of (snap.obligations || []).filter(x => x.active !== false)) {
        const perMonth = Math.round(obligationAmount(o) * (m.PER_MONTH[o.frequency] ?? 1));
        const tier = obligationTier(o);
        byTier[tier] += perMonth;
        lines.push({ id: o.id, name: o.name, tier, category: o.category, perMonthCents: perMonth, essential: !!o.essential });
    }
    // A tithe set as a percentage of income replaces nothing — it is added on top
    // of tithe obligations the household listed.
    let titheRule = 0;
    if (settings.tithe.enabled && settings.tithe.percent) {
        const titheable = (snap.incomes || []).filter(x => x.active !== false && x.reliability === 'confirmed' && x.tithe_applies !== false)
            .reduce((sum, inc) => sum + Math.round((m.toCents(inc.amount) || 0) * (m.PER_MONTH[inc.frequency] ?? 1)), 0);
        titheRule = Math.round(titheable * settings.tithe.percent / 100);
        byTier[4] += titheRule;
    }
    const food = foodMinimum(snap, settings);
    const foodPerMonth = food.weeklyCents === null ? null : Math.round(food.weeklyCents * 52 / 12);
    const committed = byTier[1] + byTier[3] + byTier[4] + (foodPerMonth || 0);
    return {
        incomeCents: income,
        incomeNotReliableCents: incomeNotReliable,
        byTier,
        lines,
        titheRuleCents: titheRule,
        foodCents: foodPerMonth,
        foodBasis: food.basis,
        committedCents: committed,
        // What is left each month after essentials, required bills and tithes,
        // before flexible repayments, savings and optional spending.
        surplusCents: income - committed,
        flexibleCents: byTier[5],
        hasIncome: income > 0
    };
}

// ─── Goals ──────────────────────────────────────────────────────────────────
function goalPlan(snap, goal, funds = fundsPosition(snap)) {
    const targetCents = m.toCents(goal.target_amount);
    let savedCents = goal.saved_amount === null || goal.saved_amount === undefined ? null : m.toCents(goal.saved_amount);
    let savedBasis = savedCents === null ? 'to_be_confirmed' : 'confirmed';
    if (savedCents === null && funds.reservedByGoal[goal.id]) {
        savedCents = funds.reservedByGoal[goal.id];
        savedBasis = 'estimate';
    }
    const planningDate = goal.deadline || goal.window_start || goal.window_end || null;
    const deadlineBasis = goal.deadline ? 'confirmed' : planningDate ? 'to_be_confirmed' : 'unknown';
    const remainingCents = Math.max(0, targetCents - (savedCents || 0));
    const plan = {
        id: goal.id,
        kind: goal.kind,
        name: goal.name,
        priority: goal.priority,
        targetCents,
        savedCents,
        savedBasis,
        remainingCents,
        remainingIsUpperBound: savedCents === null,
        planningDate,
        deadlineBasis,
        windowStart: goal.window_start || null,
        windowEnd: goal.window_end || null,
        daysLeft: null,
        weeksLeft: null,
        monthsLeft: null,
        perWeekCents: null,
        perMonthCents: null,
        overdue: false,
        reached: remainingCents === 0 && savedCents !== null
    };
    if (planningDate) {
        const days = m.daysBetween(snap.today, planningDate);
        plan.daysLeft = days;
        if (days <= 0) {
            plan.overdue = remainingCents > 0;
            plan.perWeekCents = remainingCents;
            plan.perMonthCents = remainingCents;
            plan.weeksLeft = 0;
            plan.monthsLeft = 0;
        } else {
            plan.weeksLeft = days / 7;
            plan.monthsLeft = days / DAYS_PER_MONTH;
            plan.perWeekCents = m.divideCentsUp(remainingCents, Math.max(plan.weeksLeft, 1));
            plan.perMonthCents = m.divideCentsUp(remainingCents, Math.max(plan.monthsLeft, 1));
        }
    }
    return plan;
}

function goalFeasibility(snap, plan, picture = monthlyPicture(snap), babyNeedPerMonthCents = 0) {
    if (plan.perMonthCents === null) {
        return { status: 'unknown', reason: 'No payment date or expected period is set for this goal.' };
    }
    if (!picture.hasIncome) {
        return { status: 'unknown', reason: 'No confirmed income is recorded, so I cannot tell whether this is reachable.' };
    }
    if (picture.foodCents === null) {
        return { status: 'unknown', reason: 'Your weekly food minimum is not set, so the monthly surplus cannot be worked out yet.' };
    }
    const available = picture.surplusCents - babyNeedPerMonthCents;
    const months = plan.monthsLeft || 0;
    if (available >= plan.perMonthCents) {
        return {
            status: 'on_track',
            monthlyRoomCents: available,
            reason: `After food, required bills${picture.titheRuleCents || picture.byTier[4] ? ', tithes' : ''}${babyNeedPerMonthCents ? ' and baby preparations' : ''}, about ${m.formatJmd(available)} a month is left — enough for the ${m.formatJmd(plan.perMonthCents)} a month this goal needs.`
        };
    }
    const reachable = Math.max(0, Math.round(available * months));
    const shortfall = Math.max(0, plan.remainingCents - reachable);
    const alternatives = [];
    if (available > 0) {
        const monthsNeeded = plan.remainingCents / available;
        alternatives.push({
            kind: 'later_date',
            text: `At ${m.formatJmd(available)} a month, the remaining ${m.formatJmd(plan.remainingCents)} takes about ${Math.ceil(monthsNeeded)} month(s) — by ${m.longDate(m.addDays(snap.today, Math.ceil(monthsNeeded * DAYS_PER_MONTH)))}.`
        });
    }
    if (picture.flexibleCents > 0) {
        alternatives.push({ kind: 'flexible', cents: picture.flexibleCents, text: `Flexible repayments take ${m.formatJmd(picture.flexibleCents)} a month. Agreeing smaller payments until the birth would free some of that.` });
    }
    if (picture.byTier[7] > 0) {
        alternatives.push({ kind: 'optional', cents: picture.byTier[7], text: `Optional spending listed: ${m.formatJmd(picture.byTier[7])} a month could be paused.` });
    }
    if (picture.byTier[6] > 0) {
        alternatives.push({ kind: 'savings', cents: picture.byTier[6], text: `Other savings (${m.formatJmd(picture.byTier[6])} a month) could go to the hospital first.` });
    }
    alternatives.push({ kind: 'ask_hospital', text: 'Ask the hospital whether a deposit now and the balance later is accepted, and confirm the exact amount and due date.' });
    if (plan.savedBasis === 'to_be_confirmed') {
        alternatives.push({ kind: 'confirm_saved', text: 'Confirm how much is already saved — the shortfall may be smaller.' });
    }
    return {
        status: available <= 0 ? 'not_reachable' : 'behind',
        monthlyRoomCents: available,
        reachableByDateCents: reachable,
        shortfallCents: shortfall,
        reason: available <= 0
            ? `After food, required bills and tithes there is no money left over each month (${m.formatJmd(available)}), so the goal cannot be reached from current confirmed income.`
            : `Only about ${m.formatJmd(available)} a month is left after essentials, but the goal needs ${m.formatJmd(plan.perMonthCents)} a month. By ${m.longDate(plan.planningDate)} you would have about ${m.formatJmd(reachable)} of the ${m.formatJmd(plan.remainingCents)} still needed — short by ${m.formatJmd(shortfall)}.`,
        alternatives
    };
}

// ─── Baby preparations ──────────────────────────────────────────────────────
function babyPlan(snap, hospitalPlan = null) {
    const stages = {};
    for (const key of Object.keys(BABY_STAGES)) {
        stages[key] = { key, label: BABY_STAGES[key], neededCents: 0, unpriced: [], neededCount: 0, coveredCount: 0, items: [] };
    }
    for (const item of snap.babyItems || []) {
        const stage = stages[item.stage] || stages.optional;
        const covered = BABY_COVERED.has(item.status);
        const price = m.toCents(item.estimated_unit_price);
        const line = {
            id: item.id, name: item.name, group: item.item_group, status: item.status, quantity: Number(item.quantity || 1),
            costCents: price === null ? null : Math.round(price * Number(item.quantity || 1)),
            priceBasis: price === null ? 'unknown' : (item.price_source === 'verified' || item.price_source === 'receipt' ? 'confirmed' : 'estimate')
        };
        stage.items.push(line);
        if (covered) { stage.coveredCount += 1; continue; }
        stage.neededCount += 1;
        if (line.costCents === null) stage.unpriced.push(item.name); else stage.neededCents += line.costCents;
    }
    const before = stages.essential_before;
    const deadline = hospitalPlan?.planningDate || null;
    let perWeekCents = null;
    if (deadline && before.neededCents > 0) {
        const days = m.daysBetween(snap.today, deadline);
        perWeekCents = days <= 7 ? before.neededCents : m.divideCentsUp(before.neededCents, days / 7);
    }
    return {
        stages,
        essentialBeforeCents: before.neededCents,
        essentialBeforeUnpriced: before.unpriced,
        neededAfterCents: stages.needed_after.neededCents,
        postponableCents: stages.postponable.neededCents + stages.optional.neededCents,
        readyBy: deadline,
        perWeekCents: perWeekCents || 0,
        perMonthCents: perWeekCents ? Math.ceil(perWeekCents * 52 / 12) : 0
    };
}

// ─── The priority waterfall for the period until the next reliable income ──
function primaryHospitalGoal(snap) {
    const active = (snap.goals || []).filter(g => g.status === 'active' || !g.status);
    return active.find(g => g.kind === 'hospital') || null;
}

function buildNeeds(snap, opts = {}) {
    const settings = normalizeSettings(snap.settings);
    const funds = opts.funds || fundsPosition(snap);
    const income = opts.income || incomeOutlook(snap, settings);
    const food = foodMinimum(snap, settings);
    const hospitalGoal = primaryHospitalGoal(snap);
    const hospital = hospitalGoal ? goalPlan(snap, hospitalGoal, funds) : null;
    const baby = babyPlan(snap, hospital);
    const needs = [];
    const adjustments = [];

    if (food.weeklyCents !== null) {
        needs.push({
            key: 'food_minimum', tier: 1, bucket: 'essentials',
            label: `Food minimum for ${income.foodWeeks} week(s)`,
            amountCents: food.weeklyCents * income.foodWeeks, basis: food.basis, date: snap.today
        });
    }
    const target = settings.weekly_food_target;
    if (food.weeklyCents !== null && target !== null && target !== undefined && m.toCents(target) > food.weeklyCents) {
        needs.push({
            key: 'food_comfort', tier: 4.5, bucket: 'essentials',
            label: 'Food above the minimum (your comfortable target)',
            amountCents: (m.toCents(target) - food.weeklyCents) * income.foodWeeks, basis: 'confirmed', date: snap.today
        });
    }

    const due = dueObligations(snap, snap.today, income.horizonEnd);
    for (const o of due) {
        const bucket = o.tier === 1 ? 'essentials'
            : o.tier === 2 ? 'upcoming_bills'
                : o.tier === 3 ? (o.category === 'loan' ? 'required_debt' : 'upcoming_bills')
                    : o.tier === 4 ? 'tithes_commitments'
                        : o.tier === 5 ? 'optional_debt'
                            : o.tier === 6 ? 'savings' : 'optional';
        needs.push({
            key: `obligation:${o.id}:${o.date}`, obligationId: o.id, tier: o.tier, bucket,
            label: `${o.name}${o.overdue ? ' (overdue)' : ''}`, amountCents: o.amountCents,
            basis: o.confirmed ? 'confirmed' : 'estimate', date: o.date, overdue: o.overdue,
            consequence: o.consequence, category: o.category
        });
    }

    let hospitalTier = 2;
    if (hospital && hospital.remainingCents > 0 && hospital.perWeekCents !== null) {
        const periodCents = Math.min(hospital.remainingCents, Math.round(hospital.perWeekCents * income.weeks));
        // Context rule (see header): the hospital payment is due after the next
        // income, so bills due before that income are paid first.
        const dueAfterIncome = hospital.planningDate && hospital.planningDate > income.horizonEnd;
        const billsDue = due.filter(o => o.tier === 3);
        if (dueAfterIncome && billsDue.length) {
            hospitalTier = 3.5;
            adjustments.push(`Bills due before your next income (${billsDue.map(o => o.name).join(', ')}) are paid before this period's hospital savings, because the hospital payment is not due until ${m.longDate(hospital.planningDate)}. Anything the hospital fund misses now is added to the remaining weeks.`);
        }
        needs.push({
            key: 'hospital_period', tier: hospitalTier, bucket: 'hospital_savings', goalId: hospital.id,
            label: `Hospital savings for this period (${m.formatJmd(hospital.perWeekCents)}/week)`,
            amountCents: periodCents, basis: hospital.savedBasis === 'confirmed' && hospital.deadlineBasis === 'confirmed' ? 'confirmed' : 'estimate',
            date: snap.today
        });
    }
    if (baby.perWeekCents > 0) {
        needs.push({
            key: 'baby_period', tier: hospitalTier, bucket: 'baby_preparations',
            label: `Baby essentials for this period (${m.formatJmd(baby.perWeekCents)}/week)`,
            amountCents: Math.min(baby.essentialBeforeCents, Math.round(baby.perWeekCents * income.weeks)),
            basis: 'estimate', date: snap.today
        });
    }

    for (const g of (snap.goals || []).filter(x => (x.status || 'active') === 'active' && x.kind !== 'hospital' && x.kind !== 'baby')) {
        const plan = goalPlan(snap, g, funds);
        if (plan.remainingCents > 0 && plan.perWeekCents) {
            needs.push({
                key: `goal:${g.id}`, tier: 6, bucket: 'savings', goalId: g.id,
                label: `${g.name} for this period`, amountCents: Math.min(plan.remainingCents, Math.round(plan.perWeekCents * income.weeks)),
                basis: 'estimate', date: snap.today
            });
        }
    }

    needs.sort((a, b) => a.tier - b.tier || String(a.date).localeCompare(String(b.date)));
    return { settings, funds, income, food, hospital, baby, needs, adjustments };
}

function runWaterfall(needs, availableCents) {
    let left = availableCents;
    const lines = needs.map(n => {
        const funded = Math.max(0, Math.min(left, n.amountCents));
        left -= funded;
        return { ...n, fundedCents: funded, shortfallCents: n.amountCents - funded };
    });
    return { lines, leftoverCents: left };
}

function sumCents(lines, pick = l => l.amountCents) {
    return lines.reduce((s, l) => s + (pick(l) || 0), 0);
}

function priorityPlan(snap, opts = {}) {
    const built = buildNeeds(snap, opts);
    const { funds, income, food, needs } = built;
    const { lines, leftoverCents } = runWaterfall(needs, funds.spendableCents);
    const tier1 = lines.filter(l => l.tier === 1);
    const survivalReasons = [];
    if (sumCents(tier1, l => l.shortfallCents) > 0) {
        survivalReasons.push(`Money on hand (${m.formatJmd(funds.spendableCents)}) does not cover food and other essentials until ${income.next ? 'your next income' : 'the next two weeks'} (${m.formatJmd(sumCents(tier1))}).`);
    }
    const overdueEssential = lines.filter(l => l.overdue && l.tier <= 1);
    if (overdueEssential.length) survivalReasons.push(`Essential bill(s) overdue: ${overdueEssential.map(l => l.label).join(', ')}.`);
    if (income.assumedHorizon && food.weeklyCents !== null && funds.spendableCents < food.weeklyCents * 2) {
        survivalReasons.push('No confirmed income date is recorded and money on hand covers less than two weeks of food.');
    }
    if (opts.urgentSignal) survivalReasons.push(opts.urgentSignal);
    return { ...built, lines, leftoverCents, survival: survivalReasons.length > 0, survivalReasons };
}

// ─── Grocery budget ─────────────────────────────────────────────────────────
function groceryBudget(snap, opts = {}) {
    const plan = priorityPlan(snap, opts);
    const { funds, income, food, hospital, lines } = plan;
    const questions = [];
    const notes = [];
    if (!funds.hasAccounts) questions.push({ field: 'balances', text: 'How much money do you have available right now (cash and bank)?' });
    if (!income.next) questions.push({ field: 'next_income', text: 'When is your next reliable income coming in, and how much is it?' });
    if (food.weeklyCents === null) questions.push({ field: 'weekly_food_minimum', text: 'What is the least you need to spend on essential food for one week?' });
    if (hospital && hospital.savedBasis === 'to_be_confirmed') questions.push({ field: 'hospital_saved', text: 'How much is already saved toward the hospital?' });
    if (hospital && hospital.deadlineBasis !== 'confirmed') questions.push({ field: 'hospital_deadline', text: 'Do you know the exact date the hospital payment is due?' });
    if (funds.staleAccounts.length) notes.push(`Balance(s) not updated in over a week: ${funds.staleAccounts.join(', ')}.`);
    if (funds.unconfirmedCents) notes.push(`${m.formatJmd(funds.unconfirmedCents)} of the money on hand is an unconfirmed balance.`);

    const nonFoodBefore = lines.filter(l => l.key !== 'food_minimum' && l.key !== 'food_comfort' && l.tier <= 4);
    const protectedCents = sumCents(nonFoodBefore);
    // The most groceries could take without leaving anything in tiers 1–4 unpaid.
    const maxWithoutHarmCents = Math.max(0, funds.spendableCents - protectedCents);

    const foodLine = lines.find(l => l.key === 'food_minimum');
    const comfortLine = lines.find(l => l.key === 'food_comfort');
    let limitCents = null;
    let mode = 'normal';
    let basis = 'estimate';
    if (foodLine) {
        limitCents = foodLine.fundedCents + (comfortLine ? comfortLine.fundedCents : 0);
        basis = funds.unconfirmedCents === 0 && food.basis === 'confirmed' && funds.hasAccounts ? 'confirmed' : 'estimate';
        if (plan.survival) mode = 'survival';
    }
    const essentialShortfallCents = foodLine ? foodLine.shortfallCents : null;
    return {
        mode,
        limitCents,
        perWeekCents: limitCents === null ? null : m.divideCents(limitCents, income.foodWeeks),
        foodMinimumCents: foodLine ? foodLine.amountCents : null,
        foodMinimumBasis: food.basis,
        foodMinimumNote: food.note || null,
        essentialShortfallCents,
        maxWithoutHarmCents,
        basis,
        period: { from: snap.today, to: income.horizonEnd, days: income.days, weeks: income.foodWeeks, nextIncome: income.next, assumed: income.assumedHorizon },
        funds: { spendableCents: funds.spendableCents, confirmedCents: funds.confirmedCents, unconfirmedCents: funds.unconfirmedCents, accounts: funds.accounts },
        lines,
        leftoverCents: plan.leftoverCents,
        hospital,
        adjustments: plan.adjustments,
        survival: plan.survival,
        survivalReasons: plan.survivalReasons,
        questions,
        notes
    };
}

// ─── Grocery list against a limit ───────────────────────────────────────────
function normalizeName(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
        .replace(/(ies)$/, 'y').replace(/(oes)$/, 'o').replace(/([^s])s$/, '$1');
}

function findCatalogItem(catalog, name) {
    const key = normalizeName(name);
    if (!key) return null;
    return catalog.find(i => normalizeName(i.name) === key)
        || catalog.find(i => normalizeName(i.name).includes(key) || key.includes(normalizeName(i.name)))
        || null;
}

/**
 * Price a list of wanted items from recorded prices only and fit it to a limit.
 * wanted: [{ name, quantity?, essential? }]
 */
function planGroceryList(snap, wanted, limitCents) {
    const catalog = (snap.groceryItems || []).filter(i => i.active !== false);
    const lines = wanted.map(w => {
        const item = findCatalogItem(catalog, w.name);
        const quantity = Number(w.quantity) > 0 ? Number(w.quantity) : Number(item?.usual_quantity || 1);
        const unitCents = latestPriceCents(item);
        return {
            name: item ? item.name : w.name,
            requested: w.name,
            itemId: item?.id || null,
            unit: item?.unit || 'each',
            quantity,
            minimumQuantity: item?.minimum_quantity ? Number(item.minimum_quantity) : null,
            essential: w.essential !== undefined ? !!w.essential : item ? item.essential !== false : true,
            unitCents,
            priceSource: item?.latest_price?.source || null,
            priceDate: item?.latest_price?.observed_on || null,
            costCents: unitCents === null ? null : Math.round(unitCents * quantity),
            substitutes: item?.substitutes || [],
            onList: !!item
        };
    });
    const priced = lines.filter(l => l.costCents !== null);
    const unpriced = lines.filter(l => l.costCents === null);
    const totalCents = sumCents(priced, l => l.costCents);
    const essentialCents = sumCents(priced.filter(l => l.essential), l => l.costCents);
    const result = {
        lines, totalCents, essentialCents, optionalCents: totalCents - essentialCents,
        unpriced: unpriced.map(l => l.requested), limitCents, fits: null, suggestions: [], plannedCents: totalCents,
        essentialShortfallCents: 0
    };
    if (limitCents === null || limitCents === undefined) return result;
    if (totalCents <= limitCents) {
        result.fits = true;
        result.roomCents = limitCents - totalCents;
        return result;
    }
    result.fits = false;
    let planned = totalCents;
    // 1. Drop optional items, most expensive first.
    for (const l of priced.filter(x => !x.essential).sort((a, b) => b.costCents - a.costCents)) {
        if (planned <= limitCents) break;
        planned -= l.costCents;
        result.suggestions.push({ kind: 'drop_optional', name: l.name, savesCents: l.costCents, text: `Leave out ${l.name} this time (saves ${m.formatJmd(l.costCents)}).` });
    }
    // 2. Cheaper substitutes the household already accepts, with recorded prices.
    const working = priced.map(l => ({ ...l }));
    for (const l of working.filter(x => x.essential)) {
        if (planned <= limitCents) break;
        for (const subName of l.substitutes) {
            const sub = findCatalogItem(catalog, subName);
            const subUnit = latestPriceCents(sub);
            if (subUnit === null || subUnit >= l.unitCents) continue;
            const saves = Math.round((l.unitCents - subUnit) * l.quantity);
            planned -= saves;
            result.suggestions.push({ kind: 'substitute', name: l.name, substitute: sub.name, savesCents: saves, text: `Buy ${sub.name} instead of ${l.name} (recorded at ${m.formatJmd(subUnit)} vs ${m.formatJmd(l.unitCents)} — saves ${m.formatJmd(saves)}).` });
            l.name = sub.name;
            l.unitCents = subUnit;
            l.costCents = Math.round(subUnit * l.quantity);
            break;
        }
    }
    // 3. Smaller quantities of essentials, down to the household's minimum.
    for (const l of working.filter(x => x.essential).sort((a, b) => b.costCents - a.costCents)) {
        if (planned <= limitCents) break;
        const floor = l.minimumQuantity || Math.max(1, Math.ceil(l.quantity / 2));
        if (floor >= l.quantity) continue;
        const over = planned - limitCents;
        const unitsToCut = Math.min(l.quantity - floor, Math.ceil(over / l.unitCents));
        if (unitsToCut <= 0) continue;
        const saves = Math.round(unitsToCut * l.unitCents);
        planned -= saves;
        result.suggestions.push({ kind: 'reduce', name: l.name, fromQuantity: l.quantity, toQuantity: l.quantity - unitsToCut, savesCents: saves, text: `Buy ${l.quantity - unitsToCut} ${l.unit} of ${l.name} instead of ${l.quantity} (saves ${m.formatJmd(saves)}).` });
    }
    result.plannedCents = planned;
    if (planned > limitCents) {
        result.essentialShortfallCents = planned - limitCents;
    } else {
        result.roomCents = limitCents - planned;
    }
    return result;
}

// ─── New income allocation (suggestion only) ────────────────────────────────
const BUCKETS = [
    ['essentials', 'Essentials (food & medical)'],
    ['upcoming_bills', 'Upcoming bills'],
    ['hospital_savings', 'Hospital savings'],
    ['baby_preparations', 'Baby preparations'],
    ['required_debt', 'Required debt payments'],
    ['tithes_commitments', 'Tithes & commitments'],
    ['optional_debt', 'Flexible / optional debt'],
    ['savings', 'Emergency & other savings'],
    ['remaining', 'Remaining (your decision)']
];

function allocateIncome(snap, amountCents, { titheApplies = true } = {}) {
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('Amount must be greater than zero.');
    const plan = priorityPlan(snap);
    const { settings, hospital, baby, income } = plan;
    const amounts = Object.fromEntries(BUCKETS.map(([k]) => [k, 0]));
    const reasons = Object.fromEntries(BUCKETS.map(([k]) => [k, []]));
    let left = amountCents;
    const give = (bucket, cents, reason) => {
        const take = Math.max(0, Math.min(left, cents));
        if (!take) return 0;
        amounts[bucket] += take;
        left -= take;
        reasons[bucket].push(`${reason}: ${m.formatJmd(take)}`);
        return take;
    };

    const tithe = settings.tithe.enabled && settings.tithe.percent && titheApplies
        ? Math.round(amountCents * settings.tithe.percent / 100) : 0;
    const shortfalls = plan.lines.filter(l => l.shortfallCents > 0 && l.key !== 'food_comfort');
    const t1 = shortfalls.filter(l => l.tier === 1);
    for (const l of t1) give('essentials', l.shortfallCents, l.label);
    if (tithe && settings.tithe.order === 'first') give('tithes_commitments', tithe, `Tithe (${settings.tithe.percent}% of this amount)`);
    for (const l of shortfalls.filter(l => l.tier > 1 && l.tier <= 4)) give(l.bucket, l.shortfallCents, l.label);
    if (tithe && settings.tithe.order !== 'first') give('tithes_commitments', tithe, `Tithe (${settings.tithe.percent}% of this amount)`);
    const comfort = plan.lines.find(l => l.key === 'food_comfort');
    if (comfort && comfort.shortfallCents > 0) give('essentials', comfort.shortfallCents, comfort.label);
    for (const l of shortfalls.filter(l => l.tier > 4)) give(l.bucket, l.shortfallCents, l.label);

    // With this period covered, put the next period's hospital and baby share aside
    // so the goal keeps pace (only as much as is still needed).
    if (hospital && hospital.remainingCents > 0 && hospital.perWeekCents) {
        const already = amounts.hospital_savings + (plan.lines.find(l => l.key === 'hospital_period')?.fundedCents || 0);
        const ahead = Math.min(hospital.remainingCents - already, Math.round(hospital.perWeekCents * Math.max(income.weeks, 1)));
        if (ahead > 0) give('hospital_savings', ahead, 'Next period\'s hospital share');
    }
    if (baby.perWeekCents > 0) {
        const already = amounts.baby_preparations + (plan.lines.find(l => l.key === 'baby_period')?.fundedCents || 0);
        const ahead = Math.min(baby.essentialBeforeCents - already, Math.round(baby.perWeekCents * Math.max(income.weeks, 1)));
        if (ahead > 0) give('baby_preparations', ahead, 'Next period\'s baby essentials');
    }
    if (left > 0) give('remaining', left, 'Not needed by the plan right now');

    return {
        amountCents,
        buckets: BUCKETS.map(([key, label]) => ({ key, label, cents: amounts[key], reasons: reasons[key] })),
        assumptions: [
            'Assumes this money is not already included in the balances you recorded.',
            ...(settings.tithe.configured ? [] : ['No tithe rule is set, so no tithe was included. Set one under Settings if you want it applied.']),
            ...(tithe && amounts.tithes_commitments < tithe ? [`Your tithe rule places the tithe after bills and time-sensitive costs, so only ${m.formatJmd(amounts.tithes_commitments)} of the ${m.formatJmd(tithe)} tithe fits. If you give before anything else, set the tithe to come first in Settings.`] : []),
            ...(income.next ? [] : ['No confirmed next income date — the plan covers the next two weeks only.']),
            ...plan.adjustments
        ],
        survival: plan.survival,
        survivalReasons: plan.survivalReasons
    };
}

// ─── "Can we afford X?" ─────────────────────────────────────────────────────
function affordability(snap, { amountCents, tier = 5, label = 'This payment', protect = [] }) {
    const plan = priorityPlan(snap);
    const protectKeys = new Set(protect);
    const isProtected = l => l.tier < tier || (protectKeys.has('baby') && l.key === 'baby_period') || (protectKeys.has('hospital') && l.key === 'hospital_period')
        || (protectKeys.has('food') && (l.key === 'food_minimum' || l.key === 'food_comfort'));
    const protectedLines = plan.lines.filter(isProtected);
    const protectedCents = sumCents(protectedLines);
    const maxSafeCents = Math.max(0, plan.funds.spendableCents - protectedCents);
    const affected = [];
    if (amountCents !== null && amountCents !== undefined) {
        let left = plan.funds.spendableCents - amountCents;
        for (const l of protectedLines) {
            const funded = Math.max(0, Math.min(left, l.amountCents));
            left -= funded;
            if (funded < l.fundedCents) affected.push({ label: l.label, lostCents: l.fundedCents - funded });
        }
    }
    return {
        label, tier, amountCents: amountCents ?? null,
        maxSafeCents,
        safe: amountCents === null || amountCents === undefined ? null : amountCents <= maxSafeCents,
        affected,
        protectedLines: protectedLines.map(l => ({ label: l.label, amountCents: l.amountCents, tier: l.tier })),
        plan
    };
}

// ─── What to cut back to reach a goal ───────────────────────────────────────
function cutBackOptions(snap, goal) {
    const funds = fundsPosition(snap);
    const plan = goalPlan(snap, goal, funds);
    const picture = monthlyPicture(snap);
    const baby = babyPlan(snap, plan);
    const feasibility = goalFeasibility(snap, plan, picture, baby.perMonthCents);
    const gapCents = feasibility.status === 'on_track' || feasibility.monthlyRoomCents === undefined
        ? 0 : Math.max(0, plan.perMonthCents - feasibility.monthlyRoomCents);
    const options = [];
    for (const l of picture.lines.filter(x => x.tier === 7)) {
        options.push({ kind: 'optional', name: l.name, monthlyCents: l.perMonthCents, text: `Pause ${l.name} (${m.formatJmd(l.perMonthCents)}/month).` });
    }
    for (const l of picture.lines.filter(x => x.tier === 6)) {
        options.push({ kind: 'savings', name: l.name, monthlyCents: l.perMonthCents, text: `Redirect ${l.name} to the hospital fund until the birth (${m.formatJmd(l.perMonthCents)}/month).` });
    }
    for (const l of picture.lines.filter(x => x.tier === 5)) {
        options.push({ kind: 'flexible', name: l.name, monthlyCents: l.perMonthCents, text: `Ask to reduce or pause ${l.name} (${m.formatJmd(l.perMonthCents)}/month) until after the birth.` });
    }
    const settings = normalizeSettings(snap.settings);
    if (settings.weekly_food_target && settings.weekly_food_minimum && Number(settings.weekly_food_target) > Number(settings.weekly_food_minimum)) {
        const monthly = Math.round((m.toCents(settings.weekly_food_target) - m.toCents(settings.weekly_food_minimum)) * 52 / 12);
        options.push({ kind: 'food_comfort', name: 'Food above the minimum', monthlyCents: monthly, text: `Shop closer to your food minimum instead of your comfortable target (up to ${m.formatJmd(monthly)}/month).` });
    }
    if (baby.postponableCents > 0) {
        options.push({ kind: 'baby_postpone', name: 'Postponable baby items', oneOffCents: baby.postponableCents, text: `Postpone baby items marked "can wait" or "optional" (${m.formatJmd(baby.postponableCents)} one-off), or ask family to gift or lend them.` });
    }
    const monthlyFreed = options.reduce((s, o) => s + (o.monthlyCents || 0), 0);
    return {
        goal: plan, feasibility, gapCents, options, monthlyFreedCents: monthlyFreed,
        closesGap: gapCents === 0 ? true : monthlyFreed >= gapCents,
        note: 'Essentials (food minimum, necessary medical care, bills you marked essential) are never on this list.'
    };
}

// ─── One overview for the dashboard ─────────────────────────────────────────
function overview(snap, opts = {}) {
    const budget = groceryBudget(snap, opts);
    const picture = monthlyPicture(snap);
    const hospital = budget.hospital;
    const baby = babyPlan(snap, hospital);
    const feasibility = hospital ? goalFeasibility(snap, hospital, picture, baby.perMonthCents) : null;
    const goals = (snap.goals || []).map(g => goalPlan(snap, g));
    return { today: snap.today, budget, picture, hospital, hospitalFeasibility: feasibility, baby, goals };
}

module.exports = {
    TIER_LABEL, BABY_STAGES, BUCKETS,
    normalizeSettings, fundsPosition, incomeOutlook, foodMinimum, dueObligations, monthlyPicture,
    goalPlan, goalFeasibility, babyPlan, priorityPlan, groceryBudget, planGroceryList, findCatalogItem,
    normalizeName, allocateIncome, affordability, cutBackOptions, overview
};
