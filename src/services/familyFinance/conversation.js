// Turns the engine's figures into plain-language answers. Works with no AI
// model at all; when Claude is configured it uses the same tools (see
// assistant.js) and this module is the fallback.
//
// Every figure is labelled: (confirmed) = from a record the household
// confirmed; (estimate) = worked out from recorded prices or assumptions;
// (to be confirmed) = the household has not given it yet.

const engine = require('./engine');
const intent = require('./intent');
const m = require('./money');

const BASIS = { confirmed: 'confirmed', estimate: 'estimate', to_be_confirmed: 'to be confirmed', unknown: 'unknown' };
const tag = basis => `(${BASIS[basis] || basis})`;
const J = m.formatJmd;

function bullet(lines) {
    return lines.filter(Boolean).map(l => `• ${l}`).join('\n');
}

function nextIncomeText(period) {
    if (period.nextIncome) {
        return `${period.nextIncome.name} on ${m.longDate(period.nextIncome.date)} (${J(period.nextIncome.amountCents)}${period.nextIncome.amountConfirmed ? '' : ', amount not confirmed'})`;
    }
    return `no confirmed income date — I planned for the next ${period.days} days`;
}

function hospitalLine(h) {
    if (!h) return null;
    const saved = h.savedCents === null ? 'saved amount to be confirmed' : `${J(h.savedCents)} saved ${tag(h.savedBasis)}`;
    const date = h.planningDate ? `${h.deadlineBasis === 'confirmed' ? 'due' : 'planning for'} ${m.longDate(h.planningDate)}${h.deadlineBasis === 'confirmed' ? '' : ' (exact deadline to be confirmed)'}` : 'no date set';
    const pace = h.perWeekCents !== null ? `; needs ${J(h.perWeekCents)}/week or ${J(h.perMonthCents)}/month` : '';
    return `Hospital goal: ${J(h.targetCents)} target, ${saved}, ${J(h.remainingCents)} still needed${h.remainingIsUpperBound ? ' (at most)' : ''}, ${date}${pace}.`;
}

function describeLines(lines) {
    return lines.map(l => {
        const status = l.shortfallCents > 0
            ? (l.fundedCents > 0 ? `${J(l.fundedCents)} of ${J(l.amountCents)} covered — short ${J(l.shortfallCents)}` : `not covered — short ${J(l.shortfallCents)}`)
            : `${J(l.amountCents)} covered`;
        return `${engine.TIER_LABEL[l.tier] ? `[${engine.TIER_LABEL[l.tier]}] ` : ''}${l.label}${l.key.startsWith('obligation') && l.date ? ` — due ${m.longDate(l.date)}` : ''}: ${status} ${tag(l.basis)}`;
    });
}

// ─── Grocery budget ─────────────────────────────────────────────────────────
function answerGroceryBudget(snap, opts = {}) {
    const b = engine.groceryBudget(snap, opts);
    const cards = [{ type: 'grocery_budget', data: b }];
    const parts = [];
    if (!b.funds.accounts.length) {
        return {
            text: 'I can\'t work out a safe grocery amount yet because no balances are recorded. How much do you have available right now — cash and bank?',
            cards, questions: b.questions, awaiting: { intent: 'grocery_budget', field: 'balances' }
        };
    }
    if (b.mode === 'survival') {
        parts.push('⚠️ Short-term survival budget. ' + b.survivalReasons.join(' '));
    }
    if (b.limitCents !== null) {
        parts.push(`**Safe grocery spending until ${m.longDate(b.period.to)}: ${J(b.limitCents)}** — about ${J(b.perWeekCents)} a week ${tag(b.basis)}.`);
        if (b.essentialShortfallCents > 0) {
            parts.push(`❗ Essential food is short by ${J(b.essentialShortfallCents)}: your food minimum for this period is ${J(b.foodMinimumCents)} but only ${J(b.limitCents)} of the money on hand can go to food, even before any bill is paid.`);
        }
    } else {
        parts.push(`I can't recommend a grocery amount yet because I don't know your weekly food minimum and there are no recorded prices for your essentials. The most groceries could take without leaving this period's bills, hospital and baby savings short is ${J(b.maxWithoutHarmCents)} ${tag('estimate')} — that is a ceiling, not a recommendation.`);
    }
    const how = [
        `Money on hand: ${J(b.funds.spendableCents)} (${J(b.funds.confirmedCents)} confirmed${b.funds.unconfirmedCents ? `, ${J(b.funds.unconfirmedCents)} unconfirmed` : ''}).`,
        `Next reliable income: ${nextIncomeText(b.period)}.`,
        b.foodMinimumCents !== null ? `Food minimum: ${J(b.foodMinimumCents)} for ${b.period.weeks} week(s) ${tag(b.foodMinimumBasis)}${b.foodMinimumNote ? ` — ${b.foodMinimumNote}` : ''}.` : null,
        ...describeLines(b.lines.filter(l => l.key !== 'food_minimum')),
        hospitalLine(b.hospital),
        b.leftoverCents > 0 ? `Left after everything above: ${J(b.leftoverCents)} — unallocated, your call.` : null
    ];
    parts.push(`How I worked it out (in priority order):\n${bullet(how)}`);
    const short = b.lines.filter(l => l.shortfallCents > 0 && l.key !== 'food_comfort');
    if (short.length) {
        parts.push(`Shortfall this period: ${J(short.reduce((s, l) => s + l.shortfallCents, 0))} across ${short.map(l => l.label).join(', ')}.`);
    }
    if (b.adjustments.length) parts.push(b.adjustments.join(' '));
    const next = [];
    if (b.mode === 'survival') {
        next.push('Until the next income: buy only the essential food list, keep necessary medical care, and pay only bills marked essential.');
        next.push('Pause hospital and baby savings, flexible repayments and optional spending until money comes in — then catch up.');
        next.push('Contact anyone you owe a flexible payment to and agree a later date.');
    } else {
        if (b.limitCents !== null) next.push('Build this week\'s list in the Groceries tab — I\'ll check it against this limit using your recorded prices.');
        if (short.some(l => l.key === 'hospital_period')) next.push('Ask me "What do we need to cut back on to reach our hospital goal?" to see what could close the gap.');
    }
    if (next.length) parts.push(`Next steps:\n${bullet(next)}`);
    if (b.notes.length) parts.push(b.notes.join(' '));
    const questions = b.questions;
    if (questions.length) parts.push(`To make this more accurate:\n${bullet(questions.map(q => q.text))}`);
    const awaitingField = questions.find(q => q.field === 'weekly_food_minimum') ? 'weekly_food_minimum' : null;
    return { text: parts.join('\n\n'), cards, questions, awaiting: awaitingField ? { intent: 'grocery_budget', field: awaitingField } : null };
}

// ─── Grocery list ───────────────────────────────────────────────────────────
function expandItems(snap, items) {
    const out = [];
    for (const item of items) {
        if (/^baby (supplies|stuff|things|items)$/i.test(item.name)) {
            const baby = (snap.groceryItems || []).filter(i => i.active !== false && i.category === 'baby');
            if (baby.length) { baby.forEach(b => out.push({ name: b.name, quantity: null })); continue; }
        }
        out.push(item);
    }
    return out;
}

function answerGroceryList(snap, text, opts = {}) {
    const items = expandItems(snap, intent.parseItems(text));
    const b = engine.groceryBudget(snap, opts);
    const limit = b.limitCents;
    const plan = engine.planGroceryList(snap, items, limit);
    const parts = [];
    const priced = plan.lines.filter(l => l.costCents !== null);
    if (priced.length) {
        parts.push(`From your recorded prices, these ${priced.length} item(s) come to **${J(plan.totalCents)}** ${tag('estimate')}:\n${bullet(priced.map(l => `${l.name} × ${l.quantity} ${l.unit} @ ${J(l.unitCents)} = ${J(l.costCents)}${l.essential ? '' : ' (optional)'} — price from ${l.priceSource === 'receipt' ? 'a receipt' : l.priceSource === 'verified' ? 'a verified source' : 'you'}${l.priceDate ? `, ${m.longDate(l.priceDate)}` : ''}`))}`);
    }
    if (plan.unpriced.length) {
        parts.push(`No recorded price for: ${plan.unpriced.join(', ')}. I won't guess supermarket prices — tell me what they cost (e.g. "cooking oil costs J$1,200") and I'll include them.`);
    }
    if (limit === null) {
        parts.push('I can\'t compare this with a safe grocery limit yet — set your weekly food minimum first (or tell me "the least we need for food is J$… a week").');
    } else if (plan.fits) {
        parts.push(`✅ That fits within your safe grocery limit of ${J(limit)} until ${m.longDate(b.period.to)}, leaving ${J(plan.roomCents)}${plan.unpriced.length ? ' before the unpriced items' : ''}.`);
    } else if (plan.fits === false) {
        parts.push(`That is over your safe grocery limit of ${J(limit)} by ${J(plan.totalCents - limit)}. Ways to fit it:\n${bullet(plan.suggestions.map(s => s.text))}`);
        if (plan.essentialShortfallCents > 0) {
            parts.push(`❗ Even after those changes, essential items are short by ${J(plan.essentialShortfallCents)}. That is a real food shortfall — please tell me if any money is coming in sooner, or which items you already have at home.`);
        } else {
            parts.push(`With those changes the list comes to ${J(plan.plannedCents)}.`);
        }
    }
    if (b.mode === 'survival') parts.unshift('⚠️ You\'re in a short-term survival budget: ' + b.survivalReasons.join(' '));
    return { text: parts.join('\n\n') || 'Tell me which items you need and I\'ll price them from your recorded prices.', cards: [{ type: 'grocery_plan', data: { plan, limitCents: limit, period: b.period } }] };
}

// ─── Hospital goal ──────────────────────────────────────────────────────────
function answerHospital(snap) {
    const ov = engine.overview(snap);
    const h = ov.hospital;
    if (!h) return { text: 'There is no hospital goal set up yet. Add it on the Hospital & Baby tab.', cards: [] };
    const parts = [hospitalLine(h)];
    const hospitalLine2 = ov.budget.lines.find(l => l.key === 'hospital_period');
    if (hospitalLine2) {
        parts.push(`From money on hand now, after food and anything due before ${m.longDate(ov.budget.period.to)}: **${J(hospitalLine2.fundedCents)} can go to the hospital fund now** ${tag('estimate')}${hospitalLine2.shortfallCents > 0 ? ` (this period's share is ${J(hospitalLine2.amountCents)}, so ${J(hospitalLine2.shortfallCents)} is still short)` : ''}.`);
    }
    if (h.perMonthCents !== null) parts.push(`This month's target to stay on track: ${J(h.perMonthCents)}.`);
    const f = ov.hospitalFeasibility;
    if (f) {
        parts.push(f.status === 'on_track' ? `✅ ${f.reason}` : f.status === 'unknown' ? `I can't tell yet whether the goal is reachable: ${f.reason}` : `❗ ${f.reason}`);
        if (f.alternatives?.length) parts.push(`Realistic options (no new income assumed):\n${bullet(f.alternatives.map(a => a.text))}`);
    }
    if (ov.baby.perWeekCents) parts.push(`Baby essentials before delivery also need ${J(ov.baby.perWeekCents)}/week (${J(ov.baby.essentialBeforeCents)} still to buy ${tag('estimate')}).`);
    const questions = [];
    if (h.savedBasis === 'to_be_confirmed') questions.push('How much is already saved toward the hospital?');
    if (h.deadlineBasis !== 'confirmed') questions.push('What is the exact date the hospital payment is due?');
    if (questions.length) parts.push(`To make this exact:\n${bullet(questions)}`);
    return { text: parts.join('\n\n'), cards: [{ type: 'hospital', data: { plan: h, feasibility: f } }] };
}

// ─── Baby ───────────────────────────────────────────────────────────────────
function answerBaby(snap) {
    const ov = engine.overview(snap);
    const parts = [];
    for (const stage of Object.values(ov.baby.stages)) {
        if (!stage.items.length) continue;
        parts.push(`${stage.label}: ${stage.neededCount} still needed${stage.neededCents ? ` (${J(stage.neededCents)} ${tag('estimate')})` : ''}${stage.unpriced.length ? `, no price yet for ${stage.unpriced.join(', ')}` : ''}; ${stage.coveredCount} already owned, gifted, borrowed or bought.`);
    }
    if (!parts.length) parts.push('The baby checklist is empty. Add items on the Hospital & Baby tab.');
    if (ov.baby.perWeekCents) parts.push(`To have the "essential before delivery" items by ${m.longDate(ov.baby.readyBy)}: about ${J(ov.baby.perWeekCents)} a week.`);
    parts.push('Before buying, mark anything you already have, were gifted or can borrow — I don\'t assume new purchases.');
    return { text: parts.join('\n\n'), cards: [{ type: 'baby', data: ov.baby }] };
}

// ─── Income allocation ──────────────────────────────────────────────────────
function answerAllocation(snap, amountCents) {
    const a = engine.allocateIncome(snap, amountCents);
    const used = a.buckets.filter(b => b.cents > 0);
    const parts = [`Here's a suggested split of ${J(amountCents)} — nothing moves until you decide:\n${bullet(used.map(b => `${b.label}: ${J(b.cents)}${b.reasons.length ? ` — ${b.reasons.join('; ')}` : ''}`))}`];
    if (a.survival) parts.unshift('⚠️ Survival budget: ' + a.survivalReasons.join(' '));
    if (a.assumptions.length) parts.push(bullet(a.assumptions));
    parts.push('Accept, adjust or reject it in the card below.');
    return { text: parts.join('\n\n'), cards: [{ type: 'allocation', data: a }], allocation: a };
}

// ─── "Can we afford…" ───────────────────────────────────────────────────────
function answerAffordability(snap, text, amountCents) {
    const lower = String(text).toLowerCase();
    const obligation = (snap.obligations || []).find(o => o.active !== false && /rent/.test(lower) && /rent/i.test(o.name))
        || (snap.obligations || []).find(o => o.active !== false && lower.includes(String(o.name).toLowerCase()));
    const tier = obligation ? (obligation.essential ? 1 : Number(obligation.tier) || 3) : (/\b(arrears|family)\b/.test(lower) ? 5 : 3);
    const amount = amountCents ?? (obligation ? m.toCents(obligation.minimum_payment ?? obligation.amount) : null);
    const protect = [];
    if (/\bbaby\b/.test(lower)) protect.push('baby');
    if (/\bhospital\b/.test(lower)) protect.push('hospital');
    if (/\bfood|grocer/.test(lower)) protect.push('food');
    const label = obligation ? obligation.name : 'This payment';
    const r = engine.affordability(snap, { amountCents: amount, tier, label, protect });
    if (amount === null) {
        return {
            text: `How much is the payment? The most you can pay right now without cutting into ${tier <= 3 ? 'food and essentials' : 'food, essentials, bills, tithes' + (protect.length ? ' and ' + protect.join(' and ') + ' preparations' : '')} is ${J(r.maxSafeCents)} ${tag('estimate')}.`,
            cards: [{ type: 'affordability', data: r }], awaiting: { intent: 'affordability', field: 'amount', text }
        };
    }
    const parts = [];
    if (r.safe) {
        parts.push(`✅ Yes — paying ${J(amount)} toward ${label} leaves food, bills${protect.length ? `, ${protect.join(' and ')}` : ''} and everything ranked above it for this period covered. Up to ${J(r.maxSafeCents)} is safe right now ${tag('estimate')}.`);
    } else {
        parts.push(`Not in full. Paying ${J(amount)} toward ${label} now would take money from:\n${bullet(r.affected.map(a => `${a.label} (${J(a.lostCents)})`))}`);
        parts.push(r.maxSafeCents > 0
            ? `You could pay up to **${J(r.maxSafeCents)}** now without affecting those, and the rest after ${r.plan.income.next ? m.longDate(r.plan.income.next.date) : 'your next income'}.`
            : `There's nothing spare for it until ${r.plan.income.next ? m.longDate(r.plan.income.next.date) : 'more money comes in'}. If it's family rent, it may help to agree a date with them.`);
    }
    return { text: parts.join('\n\n'), cards: [{ type: 'affordability', data: r }] };
}

// ─── Cut back ───────────────────────────────────────────────────────────────
function answerCutBack(snap) {
    const goal = (snap.goals || []).find(g => g.kind === 'hospital' && (g.status || 'active') === 'active');
    if (!goal) return { text: 'There is no active hospital goal to plan for.', cards: [] };
    const r = engine.cutBackOptions(snap, goal);
    const parts = [hospitalLine(r.goal)];
    if (r.feasibility.status === 'on_track') {
        parts.push(`✅ You don't need to cut anything for the hospital goal: ${r.feasibility.reason}`);
    } else if (r.feasibility.status === 'unknown') {
        parts.push(`I can't size the gap yet: ${r.feasibility.reason}`);
    } else {
        parts.push(`The goal needs about ${J(r.gapCents)} more each month than is currently left over.`);
    }
    if (r.options.length) {
        parts.push(`Things that could be cut or paused (essentials are never on this list):\n${bullet(r.options.map(o => o.text))}`);
        if (r.gapCents > 0) parts.push(r.closesGap ? `Together these free about ${J(r.monthlyFreedCents)} a month, which closes the gap.` : `Together they free about ${J(r.monthlyFreedCents)} a month — still ${J(r.gapCents - r.monthlyFreedCents)} short each month. ${(r.feasibility.alternatives || []).filter(a => a.kind === 'later_date' || a.kind === 'ask_hospital').map(a => a.text).join(' ')}`);
    } else {
        parts.push('There are no optional costs, flexible repayments or extra savings recorded that could be cut. Add them under Money setup if there are any.');
    }
    return { text: parts.join('\n\n'), cards: [{ type: 'cut_back', data: r }] };
}

// ─── Overview / fallback ────────────────────────────────────────────────────
function answerOverview(snap) {
    const ov = engine.overview(snap);
    const b = ov.budget;
    const parts = [
        `Here's where things stand today (${m.longDate(snap.today)}):`,
        bullet([
            `Money on hand: ${J(b.funds.spendableCents)}${b.funds.unconfirmedCents ? ` (${J(b.funds.unconfirmedCents)} unconfirmed)` : ''}.`,
            `Next reliable income: ${nextIncomeText(b.period)}.`,
            b.limitCents !== null ? `Safe grocery spending until then: ${J(b.limitCents)} ${tag(b.basis)}.` : 'Grocery limit: needs your weekly food minimum.',
            hospitalLine(ov.hospital)
        ]),
        'You can ask things like: "How much can we spend on groceries this week?", "We received J$15,000 today — what should we do with it?", or "Can we make a rent payment without affecting the baby\'s preparations?"'
    ];
    if (b.survival) parts.splice(1, 0, '⚠️ Short-term survival budget: ' + b.survivalReasons.join(' '));
    return { text: parts.join('\n\n'), cards: [{ type: 'grocery_budget', data: b }] };
}

/**
 * Answer one message with no AI model. `state` is the conversation state from
 * the previous turn ({ awaiting }). Returns { text, cards, proposal, state }.
 */
function respond(snap, text, state = {}) {
    const urgent = intent.urgentSignal(text);
    const opts = urgent ? { urgentSignal: urgent } : {};
    const amount = intent.parseAmount(text);
    const isQuestion = /\?|\b(how|what|can we|should|could)\b/i.test(text);

    // A bare answer to the question asked last turn ("12,000").
    if (state.awaiting && amount !== null && intent.detectIntents(text).length === 0) {
        const { intent: prev, field } = state.awaiting;
        if (field === 'weekly_food_minimum') {
            const preview = answerGroceryBudget({ ...snap, settings: { ...(snap.settings || {}), weekly_food_minimum: amount / 100 } }, opts);
            return {
                text: `Got it — J$${(amount / 100).toLocaleString('en-US')} a week as your food minimum. Please confirm below and I'll save it. With that figure:\n\n${preview.text}`,
                cards: preview.cards,
                proposal: { kind: 'update_setting', payload: { key: 'weekly_food_minimum', value: amount / 100 }, summary: `Set your weekly food minimum to J$${(amount / 100).toLocaleString('en-US')}` },
                state: {}
            };
        }
        if (prev === 'affordability') {
            const r = answerAffordability(snap, state.awaiting.text || text, amount);
            return { ...r, state: {} };
        }
        if (field === 'balances') {
            return {
                text: `Thanks. Please confirm the balance below and I'll work out the grocery limit.`,
                proposal: { kind: 'update_balance', payload: { account_name: null, balance: amount / 100 }, summary: `Update your bank balance to J$${(amount / 100).toLocaleString('en-US')}` },
                cards: [], state: {}
            };
        }
    }

    const record = !isQuestion || /\b(spent|paid|bought|costs?|saved)\b/i.test(text) ? intent.detectRecord(text) : null;
    const intents = intent.detectIntents(text);
    if (record && !intents.some(i => i !== 'grocery_list')) {
        return {
            text: `I can record that. Please confirm: **${record.summary}**. Nothing is saved until you press Confirm.`,
            cards: [], proposal: record, state: {}
        };
    }

    const answers = [];
    let awaiting = null;
    for (const name of intents) {
        let r;
        if (name === 'grocery_budget' && !intents.includes('grocery_list')) r = answerGroceryBudget(snap, opts);
        else if (name === 'grocery_list') r = answerGroceryList(snap, text, opts);
        else if (name === 'hospital' && !intents.includes('cut_back') && !intents.includes('grocery_budget')) r = answerHospital(snap);
        else if (name === 'baby') r = answerBaby(snap);
        else if (name === 'allocate_income') r = answerAllocation(snap, amount);
        else if (name === 'affordability') r = answerAffordability(snap, text, amount);
        else if (name === 'cut_back') r = answerCutBack(snap);
        if (r) { answers.push(r); awaiting = awaiting || r.awaiting || null; }
    }
    if (!answers.length) {
        if (urgent) answers.push(answerGroceryBudget(snap, opts));
        else answers.push(answerOverview(snap));
    }
    const combined = {
        text: answers.map(a => a.text).join('\n\n———\n\n'),
        cards: answers.flatMap(a => a.cards || []),
        allocation: answers.find(a => a.allocation)?.allocation || null,
        proposal: record && answers.length ? record : null,
        state: awaiting ? { awaiting } : {},
        intents
    };
    if (combined.proposal) combined.text += `\n\nI also noticed something to record: **${record.summary}** — confirm below if that's right.`;
    return combined;
}

module.exports = {
    respond, answerGroceryBudget, answerGroceryList, answerHospital, answerBaby,
    answerAllocation, answerAffordability, answerCutBack, answerOverview, expandItems
};
