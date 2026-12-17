// The conversational layer. With ANTHROPIC_API_KEY set, Claude talks to the
// household but can only see figures through the tools below, which call the
// deterministic engine; it cannot write anything — record changes become
// proposals that a member must confirm. Without a key (or if the API call
// fails) the rule-based responder in conversation.js answers instead.

const engine = require('./engine');
const conversation = require('./conversation');
const intent = require('./intent');
const m = require('./money');

const DEFAULT_MODEL = 'claude-opus-5-5';
const MAX_TOOL_ROUNDS = 6;
const HISTORY_MESSAGES = 16;

const SYSTEM_PROMPT = `You are the planning assistant inside ICSS Family Finance, used by a married couple in Jamaica who are expecting a baby (hospital/childbirth expected February–March 2027). Amounts are Jamaican dollars (J$).

How you work:
- Get every figure from the tools. Never do the budget arithmetic yourself, never invent balances, income, bills, dates or prices, and never present an estimate as verified. Quote amounts exactly as the tools give them.
- Label figures: "confirmed" (from a record the household confirmed), "estimate" (worked out from recorded prices or assumptions), "to be confirmed" (not given yet). Tools mark these with a basis field.
- Supermarket prices: use only prices the tools return (recorded by the household, from receipts, or verified). If an item has no recorded price, say so and ask for it. Do not quote typical or market prices.
- Priority order: 1 immediate essentials (food minimum, necessary medical care, bills marked essential) → 2 time-sensitive hospital and baby costs → 3 required bills and loans → 4 tithes and commitments per the household's rules → 5 flexible repayments (e.g. family rent arrears) → 6 emergency savings and other goals → 7 optional. The engine applies this with deadline context; explain its reasoning, and never suggest cutting an essential to fund a higher-numbered goal.
- If the engine reports a survival budget, lead with that and keep the plan short-term: food minimum, necessary medical care, essential bills, then catching up once money arrives.
- When information is missing, ask one or two short follow-up questions (the tools list what is missing).
- You cannot move or spend money. A split of new income is only a suggestion the couple can accept, adjust or reject.
- To save anything (spending, a price, a balance, the food minimum, the hospital amount already saved) call propose_record. It creates a proposal the couple must confirm; tell them to confirm it. Never say something is saved.
- If the message came from voice input, repeat back any amount you are proposing to record so they can check it was heard correctly.
- Be warm and brief. Lead with the answer (the number), then the reasoning in short bullets, any shortfall, and next steps. Use plain language, no jargon.`;

const TOOLS = [
    {
        name: 'grocery_budget',
        description: 'Safe grocery spending limit until the next reliable income, with the full priority breakdown: money on hand, next income, food minimum, bills due, hospital and baby savings for the period, shortfalls, survival-mode flag, and missing information. Use for any "how much can we spend on groceries/food" question.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'price_grocery_list',
        description: 'Price a list of grocery items using ONLY the household\'s recorded prices and fit it to the safe grocery limit (drops optional items, uses accepted cheaper substitutes, reduces quantities). Items without a recorded price are listed as unpriced. Use "baby supplies" to mean the baby items on the household list.',
        input_schema: {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string' },
                            quantity: { type: 'number', description: 'Units wanted; omit to use the household\'s usual quantity.' },
                            essential: { type: 'boolean', description: 'Omit to use the household list setting.' }
                        },
                        required: ['name'],
                        additionalProperties: false
                    }
                }
            },
            required: ['items'],
            additionalProperties: false
        }
    },
    {
        name: 'hospital_plan',
        description: 'Hospital/childbirth goal: target, saved (or to be confirmed), remaining, planning date, per-week and per-month amounts, how much can go to it now, whether it is reachable from confirmed income, the shortfall and realistic alternatives.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'baby_checklist',
        description: 'Baby preparation checklist and budget by stage (essential before delivery, needed shortly after, can wait, optional), what is owned/gifted/borrowed/bought, unpriced items and the weekly amount needed.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'suggest_income_split',
        description: 'Suggest how to split money just received across essentials, upcoming bills, hospital savings, baby preparations, required debt, tithes, optional debt and remaining funds. A suggestion only — the couple accepts, adjusts or rejects it.',
        input_schema: {
            type: 'object',
            properties: {
                amount: { type: 'number', description: 'Amount received in J$.' },
                source: { type: 'string', description: 'Where it came from, if said.' }
            },
            required: ['amount'],
            additionalProperties: false
        }
    },
    {
        name: 'check_affordability',
        description: 'Whether a payment or purchase can be made now without taking money from things ranked above it (and from anything listed in protect). Returns the most that is safe to pay now.',
        input_schema: {
            type: 'object',
            properties: {
                label: { type: 'string', description: 'What the payment is, e.g. "family rent".' },
                amount: { type: 'number', description: 'Amount in J$; omit to get only the safe maximum.' },
                tier: { type: 'integer', minimum: 1, maximum: 7, description: 'Priority tier of the payment: 3 required bill/loan, 5 flexible repayment such as family rent arrears, 7 optional purchase.' },
                protect: { type: 'array', items: { type: 'string', enum: ['baby', 'hospital', 'food'] }, description: 'Things the couple said must not be affected.' }
            },
            required: ['label', 'tier'],
            additionalProperties: false
        }
    },
    {
        name: 'cut_back_options',
        description: 'What could be cut, paused or postponed (never essentials) to close the gap on the hospital goal, with monthly amounts freed and whether that closes the gap.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'propose_record',
        description: 'Propose saving a change. Nothing is written until a household member presses Confirm. Kinds: record_transaction {direction "in"|"out", amount, category (groceries, medical, hospital_savings, baby, bill, loan, tithe, flexible_debt, savings, transport, optional, income, other), description}; record_price {item_name, unit_price, store?, source "user"|"receipt"}; update_balance {account_name?, balance}; update_setting {key "weekly_food_minimum"|"weekly_food_target", value}; update_goal {goal_kind "hospital", saved_amount?, deadline? (YYYY-MM-DD)}.',
        input_schema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['record_transaction', 'record_price', 'update_balance', 'update_setting', 'update_goal'] },
                payload: { type: 'object', description: 'Fields for the kind, as listed in the description.' },
                summary: { type: 'string', description: 'One short sentence shown on the Confirm button, with the amount.' }
            },
            required: ['kind', 'payload', 'summary'],
            additionalProperties: false
        }
    }
];

/** Replace every *Cents field with a formatted J$ string so the model never does arithmetic. */
function present(value) {
    if (Array.isArray(value)) return value.map(present);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, v] of Object.entries(value)) {
        if (key === 'plan' && v && v.needs) continue; // nested engine internals
        if (/Cents$/.test(key)) out[key.replace(/Cents$/, '')] = typeof v === 'number' ? m.formatJmd(v) : v;
        else out[key] = present(v);
    }
    return out;
}

function compactBudget(b) {
    return present({
        mode: b.mode,
        safeGroceryLimitCents: b.limitCents,
        perWeekCents: b.perWeekCents,
        basis: b.basis,
        period: b.period,
        moneyOnHand: b.funds,
        foodMinimumCents: b.foodMinimumCents,
        foodMinimumBasis: b.foodMinimumBasis,
        foodMinimumNote: b.foodMinimumNote,
        essentialFoodShortfallCents: b.essentialShortfallCents,
        mostGroceriesCouldTakeWithoutHarmCents: b.maxWithoutHarmCents,
        priorityLines: b.lines.map(l => ({ tier: l.tier, tierLabel: engine.TIER_LABEL[l.tier] || null, label: l.label, due: l.key.startsWith('obligation') ? l.date : undefined, overdue: l.overdue || undefined, amountCents: l.amountCents, fundedCents: l.fundedCents, shortfallCents: l.shortfallCents, basis: l.basis, consequence: l.consequence || undefined })),
        leftoverAfterAllCents: b.leftoverCents,
        hospital: b.hospital,
        contextAdjustments: b.adjustments,
        survivalBudget: b.survival,
        survivalReasons: b.survivalReasons,
        missingInformation: b.questions.map(q => q.text),
        notes: b.notes
    });
}

function createToolRunner(snap, ctx) {
    const cards = [];
    const proposals = [];
    let allocation = null;
    const run = (name, input = {}) => {
        switch (name) {
            case 'grocery_budget': {
                const b = engine.groceryBudget(snap, ctx.opts);
                cards.push({ type: 'grocery_budget', data: b });
                return compactBudget(b);
            }
            case 'price_grocery_list': {
                const items = conversation.expandItems(snap, (Array.isArray(input.items) ? input.items : []).slice(0, 60)
                    .filter(i => i && typeof i.name === 'string' && i.name.trim())
                    .map(i => ({ name: i.name.trim().slice(0, 80), quantity: Number(i.quantity) > 0 ? Number(i.quantity) : null, essential: typeof i.essential === 'boolean' ? i.essential : undefined })));
                const b = engine.groceryBudget(snap, ctx.opts);
                const plan = engine.planGroceryList(snap, items, b.limitCents);
                cards.push({ type: 'grocery_plan', data: { plan, limitCents: b.limitCents, period: b.period } });
                return present({ ...plan, safeGroceryLimitCents: b.limitCents, until: b.period.to, survivalBudget: b.survival });
            }
            case 'hospital_plan': {
                const ov = engine.overview(snap, ctx.opts);
                const line = ov.budget.lines.find(l => l.key === 'hospital_period');
                cards.push({ type: 'hospital', data: { plan: ov.hospital, feasibility: ov.hospitalFeasibility } });
                return present({ goal: ov.hospital, canGoToHospitalNowCents: line ? line.fundedCents : 0, thisPeriodShareCents: line ? line.amountCents : 0, reachable: ov.hospitalFeasibility, babyEssentialsPerWeekCents: ov.baby.perWeekCents, monthly: ov.picture });
            }
            case 'baby_checklist': {
                const ov = engine.overview(snap, ctx.opts);
                cards.push({ type: 'baby', data: ov.baby });
                return present(ov.baby);
            }
            case 'suggest_income_split': {
                const cents = m.toCents(input.amount);
                if (!cents || cents <= 0) return { error: 'Amount must be greater than zero.' };
                const a = engine.allocateIncome(snap, cents);
                allocation = { ...a, source: input.source || null };
                cards.push({ type: 'allocation', data: a });
                return present(a);
            }
            case 'check_affordability': {
                const tier = Math.min(7, Math.max(1, Number(input.tier) || 5));
                const r = engine.affordability(snap, {
                    amountCents: input.amount === undefined || input.amount === null ? null : m.toCents(input.amount),
                    tier, label: String(input.label || 'This payment').slice(0, 80),
                    protect: (Array.isArray(input.protect) ? input.protect : []).filter(x => ['baby', 'hospital', 'food'].includes(x))
                });
                const { plan, ...rest } = r;
                cards.push({ type: 'affordability', data: rest });
                return present({ ...rest, nextIncome: plan.income.next, survivalBudget: plan.survival });
            }
            case 'cut_back_options': {
                const goal = (snap.goals || []).find(g => g.kind === 'hospital' && (g.status || 'active') === 'active');
                if (!goal) return { error: 'No active hospital goal.' };
                const r = engine.cutBackOptions(snap, goal);
                cards.push({ type: 'cut_back', data: r });
                return present(r);
            }
            case 'propose_record': {
                const kinds = new Set(['record_transaction', 'record_price', 'update_balance', 'update_setting', 'update_goal']);
                if (!kinds.has(input.kind) || !input.payload || typeof input.payload !== 'object') return { error: 'Unknown record kind or missing payload.' };
                proposals.push({ kind: input.kind, payload: input.payload, summary: String(input.summary || 'Save this change').slice(0, 200) });
                return { status: 'proposed', note: 'Waiting for the household to press Confirm. Nothing has been saved.' };
            }
            default:
                return { error: `Unknown tool ${name}` };
        }
    };
    return { run, cards, proposals, getAllocation: () => allocation };
}

let cachedClient;
function getClient() {
    if (!process.env.ANTHROPIC_API_KEY) return null;
    if (cachedClient) return cachedClient;
    const Anthropic = require('@anthropic-ai/sdk');
    cachedClient = new Anthropic({ timeout: 90_000 });
    return cachedClient;
}

function aiEnabled() {
    return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.FAMILY_ASSISTANT_AI !== 'off';
}

async function respondWithClaude(snap, { text, history, via, opts }, client = getClient()) {
    const runner = createToolRunner(snap, { opts });
    const messages = [];
    for (const h of history.slice(-HISTORY_MESSAGES)) {
        if (!h.content) continue;
        if (!messages.length && h.role !== 'user') continue;
        messages.push({ role: h.role, content: h.content });
    }
    const note = `Today is ${m.longDate(snap.today)} (Jamaica).${via === 'voice' ? ' This message came from voice input — amounts may have been misheard.' : ''}${opts.urgentSignal ? ` Possible urgent situation: ${opts.urgentSignal}` : ''}`;
    messages.push({ role: 'user', content: `${note}\n\n${text}` });
    const useFallbacks = process.env.FAMILY_ASSISTANT_FALLBACKS !== 'off';
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const request = {
            model: process.env.FAMILY_ASSISTANT_MODEL || DEFAULT_MODEL,
            max_tokens: 16000,
            output_config: { effort: process.env.FAMILY_ASSISTANT_EFFORT || 'medium' },
            system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
            tools: TOOLS,
            messages
        };
        const response = useFallbacks
            ? await client.beta.messages.create({ ...request, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
            : await client.messages.create(request);
        if (response.stop_reason === 'refusal') {
            const e = new Error('The assistant declined to answer.');
            e.refusal = true;
            throw e;
        }
        const toolUses = response.content.filter(b => b.type === 'tool_use');
        if (response.stop_reason !== 'tool_use' || !toolUses.length) {
            const reply = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
            return { text: reply, cards: runner.cards, proposals: runner.proposals, allocation: runner.getAllocation(), engine: 'claude' };
        }
        messages.push({ role: 'assistant', content: response.content });
        const results = toolUses.map(tool => {
            let content;
            try {
                content = JSON.stringify(runner.run(tool.name, tool.input || {}));
                return { type: 'tool_result', tool_use_id: tool.id, content };
            } catch (error) {
                return { type: 'tool_result', tool_use_id: tool.id, content: `Error: ${error.message}`, is_error: true };
            }
        });
        messages.push({ role: 'user', content: results });
    }
    throw new Error('The assistant used too many steps.');
}

/**
 * Answer one message. Returns { text, cards, proposals, allocation, state, engine }.
 */
async function respond(snap, { text, history = [], state = {}, via = 'text' }, deps = {}) {
    const urgent = intent.urgentSignal(text);
    const opts = urgent ? { urgentSignal: urgent } : {};
    const client = deps.client || (aiEnabled() ? getClient() : null);
    if (client) {
        try {
            const r = await respondWithClaude(snap, { text, history, via, opts }, client);
            if (r.text) return { ...r, state: {} };
        } catch (error) {
            console.warn('[family-finance] AI reply failed, using rule-based answer:', error.message);
        }
    }
    const r = conversation.respond(snap, text, state);
    return {
        text: r.text,
        cards: r.cards || [],
        proposals: r.proposal ? [r.proposal] : [],
        allocation: r.allocation || null,
        state: r.state || {},
        engine: 'rules'
    };
}

module.exports = { respond, respondWithClaude, createToolRunner, present, TOOLS, SYSTEM_PROMPT, aiEnabled, DEFAULT_MODEL };
