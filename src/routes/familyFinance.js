// ICSS Family Finance API (mounted at /api/family-finance, behind checkAuth).
// Every request is scoped to the signed-in member's household.

const express = require('express');
const engine = require('../services/familyFinance/engine');
const assistant = require('../services/familyFinance/assistant');
const { executeAction } = require('../services/familyFinance/actions');
const { createRepo } = require('../services/familyFinance/repo');
const m = require('../services/familyFinance/money');
const onboarding = require('../services/familyFinance/onboarding');

const { UUID, bad, F, RESOURCES, LABEL, clean, cleanSettings } = require('../services/familyFinance/validation');

module.exports = function familyFinanceRoutes(supabase, deps = {}) {
    const router = express.Router();
    const repo = deps.repo || createRepo(supabase);
    const respond = deps.respond || assistant.respond;

    const wrap = handler => async (req, res) => {
        try {
            const ctx = await repo.ensureHousehold(req.user);
            await handler(req, res, ctx);
        } catch (error) {
            const status = error.status || 500;
            if (status >= 500) console.error('[family-finance]', req.method, req.path, error);
            res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : error.message });
        }
    };
    const idParam = req => {
        if (!UUID.test(req.params.id)) throw bad('Not found.', 404);
        return req.params.id;
    };

    router.get('/household', wrap(async (req, res, ctx) => {
        res.json({
            household: ctx.household, member: ctx.member, created: ctx.created,
            onboarded: Boolean(ctx.household.settings?.onboarding?.completed_at),
            user: { email: req.user.email, family_only: req.user.app_metadata?.family_only === true },
            members: await repo.listMembers(ctx.household.id),
            ai_enabled: assistant.aiEnabled(), today: m.jamaicaToday()
        });
    }));

    router.put('/household/settings', wrap(async (req, res, ctx) => {
        const household = await repo.updateSettings(ctx.household.id, cleanSettings(req.body));
        res.json({ settings: household.settings });
    }));

    router.post('/household/members', wrap(async (req, res, ctx) => {
        if (ctx.member.role !== 'owner') throw bad('Only the household owner can add people.', 403);
        if (req.body?.password) {
            return res.status(201).json(await repo.createFamilyLogin(ctx.household.id, {
                email: req.body.email, password: req.body.password, displayName: F.text(60)(req.body.display_name)
            }));
        }
        res.status(201).json(await repo.inviteMember(ctx.household.id, req.body?.email, req.body?.display_name));
    }));

    // ── First-run questionnaire ─────────────────────────────────────────
    router.get('/onboarding', wrap(async (req, res, ctx) => {
        const snap = await repo.loadSnapshot(ctx.household.id);
        const answers = onboarding.prefill(snap, { members: await repo.listMembers(ctx.household.id), member: ctx.member });
        res.json({ answers, completed_at: answers.completed_at, today: snap.today });
    }));

    router.post('/onboarding/preview', wrap(async (req, res, ctx) => {
        const answers = onboarding.normalize(req.body?.answers);
        const snap = await repo.loadSnapshot(ctx.household.id);
        const { overview, ...readback } = onboarding.preview(snap, answers);
        res.json(readback);
    }));

    router.post('/onboarding', wrap(async (req, res, ctx) => {
        const answers = onboarding.normalize(req.body?.answers);
        const snap = await repo.loadSnapshot(ctx.household.id);
        const result = await onboarding.apply(repo, ctx.household.id, answers, { user: req.user, member: ctx.member, snap });
        const saved = await repo.loadSnapshot(ctx.household.id);
        const { overview, ...readback } = onboarding.readback(saved, answers);
        res.json({ ...result, ...readback });
    }));

    router.get('/plan', wrap(async (req, res, ctx) => {
        const snap = await repo.loadSnapshot(ctx.household.id);
        res.json({ snapshot: snap, overview: engine.overview(snap), pending: await repo.pendingActions(ctx.household.id) });
    }));

    for (const [path, spec] of Object.entries(RESOURCES)) {
        router.get(`/${path}`, wrap(async (req, res, ctx) => res.json(await repo.list(spec.table, ctx.household.id, spec.order || 'created_at'))));
        router.post(`/${path}`, wrap(async (req, res, ctx) => res.status(201).json(await repo.insert(spec.table, ctx.household.id, clean(spec, req.body, true)))));
        router.patch(`/${path}/:id`, wrap(async (req, res, ctx) => res.json(await repo.update(spec.table, ctx.household.id, idParam(req), clean(spec, req.body)))));
        router.delete(`/${path}/:id`, wrap(async (req, res, ctx) => res.json(await repo.remove(spec.table, ctx.household.id, idParam(req)))));
    }

    router.post('/grocery-items/:id/prices', wrap(async (req, res, ctx) => {
        res.status(201).json(await repo.recordPrice(ctx.household.id, idParam(req), req.body || {}, req.user.id));
    }));

    // ── Grocery lists ───────────────────────────────────────────────────
    router.get('/grocery-lists/current', wrap(async (req, res, ctx) => {
        res.json({ list: await repo.currentGroceryList(ctx.household.id) });
    }));

    router.post('/grocery-lists', wrap(async (req, res, ctx) => {
        const list = await repo.insert('ff_grocery_lists', ctx.household.id, { title: F.text(80)(req.body?.title) || 'This week', week_start: m.jamaicaToday(), created_by: req.user.id });
        if (req.body?.from_household_list !== false) {
            const items = (await repo.list('ff_grocery_items', ctx.household.id, 'name')).filter(i => i.active !== false);
            if (items.length) {
                await repo.must(supabase.from('ff_grocery_list_items').insert(items.map(i => ({
                    list_id: list.id, item_id: i.id, name: i.name, unit: i.unit, quantity: i.usual_quantity, essential: i.essential
                }))));
            }
        }
        res.status(201).json({ list: await repo.currentGroceryList(ctx.household.id) });
    }));

    const listItemFields = {
        name: F.text(80, true), unit: F.text(30), quantity: F.qty(), essential: F.bool(), purchased: F.bool(), actual_unit_price: F.money({ positive: true })
    };
    router.post('/grocery-lists/:id/items', wrap(async (req, res, ctx) => {
        const list = await repo.groceryListFor(ctx.household.id, idParam(req));
        const row = clean({ fields: listItemFields, required: ['name'] }, req.body, true);
        const snap = await repo.loadSnapshot(ctx.household.id);
        const match = engine.findCatalogItem(snap.groceryItems, row.name);
        const item = await repo.must(supabase.from('ff_grocery_list_items').insert({
            list_id: list.id, item_id: match?.id || null, name: match?.name || row.name, unit: row.unit || match?.unit || 'each',
            quantity: row.quantity || Number(match?.usual_quantity || 1), essential: 'essential' in row ? row.essential : (match ? match.essential : true)
        }).select().single());
        res.status(201).json(item);
    }));

    router.patch('/grocery-lists/:id/items/:itemId', wrap(async (req, res, ctx) => {
        const list = await repo.groceryListFor(ctx.household.id, idParam(req));
        if (!UUID.test(req.params.itemId)) throw bad('Not found.', 404);
        const patch = clean({ fields: listItemFields }, req.body);
        const rows = await repo.must(supabase.from('ff_grocery_list_items').update(patch).eq('list_id', list.id).eq('id', req.params.itemId).select());
        if (!rows.length) throw bad('Not found.', 404);
        res.json(rows[0]);
    }));

    router.delete('/grocery-lists/:id/items/:itemId', wrap(async (req, res, ctx) => {
        const list = await repo.groceryListFor(ctx.household.id, idParam(req));
        if (!UUID.test(req.params.itemId)) throw bad('Not found.', 404);
        await repo.must(supabase.from('ff_grocery_list_items').delete().eq('list_id', list.id).eq('id', req.params.itemId));
        res.json({ deleted: req.params.itemId });
    }));

    router.get('/grocery-lists/:id/check', wrap(async (req, res, ctx) => {
        const list = await repo.groceryListFor(ctx.household.id, idParam(req));
        const items = await repo.must(supabase.from('ff_grocery_list_items').select('*').eq('list_id', list.id).order('created_at'));
        const snap = await repo.loadSnapshot(ctx.household.id);
        const budget = engine.groceryBudget(snap);
        const plan = engine.planGroceryList(snap, items.map(i => ({ name: i.name, quantity: Number(i.quantity), essential: i.essential })), budget.limitCents);
        res.json({ plan, budget: { limitCents: budget.limitCents, perWeekCents: budget.perWeekCents, period: budget.period, mode: budget.mode, basis: budget.basis, survivalReasons: budget.survivalReasons } });
    }));

    // Finishing a shop records what was actually spent (the button press is the
    // confirmation) and saves the prices paid as receipt prices.
    router.post('/grocery-lists/:id/complete', wrap(async (req, res, ctx) => {
        const list = await repo.groceryListFor(ctx.household.id, idParam(req));
        if (list.status === 'done') throw bad('This list is already finished.');
        const items = await repo.must(supabase.from('ff_grocery_list_items').select('*').eq('list_id', list.id));
        const computed = items.filter(i => i.purchased && i.actual_unit_price).reduce((s, i) => s + Math.round(Number(i.actual_unit_price) * Number(i.quantity) * 100), 0) / 100;
        const total = req.body?.actual_total !== undefined && req.body.actual_total !== '' ? F.money({ positive: true, nullable: false })(req.body.actual_total, 'Total spent') : computed;
        if (!(total > 0)) throw bad('Enter what you spent, or prices for the items you bought.');
        const accountId = F.uuid()(req.body?.account_id, 'Account');
        let saved = 0;
        for (const i of items.filter(x => x.purchased && x.actual_unit_price && x.item_id)) {
            await repo.recordPrice(ctx.household.id, i.item_id, { unit_price: i.actual_unit_price, source: 'receipt', store: F.text(60)(req.body?.store) }, req.user.id);
            saved += 1;
        }
        const tx = await repo.insert('ff_transactions', ctx.household.id, {
            direction: 'out', amount: total, category: 'groceries', description: `Groceries — ${list.title}${req.body?.store ? ` (${String(req.body.store).slice(0, 60)})` : ''}`,
            account_id: accountId, grocery_list_id: list.id, entered_via: 'form', recorded_by: req.user.id
        });
        if (accountId) {
            const acct = (await repo.list('ff_accounts', ctx.household.id)).find(a => a.id === accountId);
            if (acct) await repo.update('ff_accounts', ctx.household.id, acct.id, { balance: Math.round((Number(acct.balance) - total) * 100) / 100, balance_as_of: m.jamaicaToday(), updated_at: new Date().toISOString() });
        }
        await repo.update('ff_grocery_lists', ctx.household.id, list.id, { status: 'done', actual_total: total, updated_at: new Date().toISOString() });
        res.json({ transaction: tx, prices_saved: saved });
    }));

    // ── Transactions (entered through the form = explicit confirmation) ──
    router.get('/transactions', wrap(async (req, res, ctx) => res.json(await repo.listTransactions(ctx.household.id))));
    router.post('/transactions', wrap(async (req, res, ctx) => {
        const result = await executeAction(repo, ctx.household.id, {
            kind: 'record_transaction',
            payload: {
                direction: req.body?.direction === 'in' ? 'in' : 'out',
                amount: F.money({ positive: true, nullable: false })(req.body?.amount, 'Amount'),
                category: req.body?.category, description: F.text(300)(req.body?.description),
                occurred_on: F.date()(req.body?.occurred_on, 'Date'), goal_id: F.uuid()(req.body?.goal_id, 'Goal')
            }
        }, { userId: req.user.id, accountId: F.uuid()(req.body?.account_id, 'Account'), via: 'form' });
        res.status(201).json(result);
    }));
    router.delete('/transactions/:id', wrap(async (req, res, ctx) => res.json(await repo.remove('ff_transactions', ctx.household.id, idParam(req)))));

    // ── Income allocation (suggestions only) ────────────────────────────
    router.post('/allocations/suggest', wrap(async (req, res, ctx) => {
        const amount = F.money({ positive: true, nullable: false })(req.body?.amount, 'Amount');
        const snap = await repo.loadSnapshot(ctx.household.id);
        const allocation = engine.allocateIncome(snap, m.toCents(amount));
        const row = await repo.saveAllocation(ctx.household.id, allocation, { source: F.text(80)(req.body?.source), receivedOn: req.body?.received_on });
        res.status(201).json({ id: row.id, allocation });
    }));
    router.get('/allocations', wrap(async (req, res, ctx) => res.json(await repo.must(supabase.from('ff_allocations').select('*').eq('household_id', ctx.household.id).order('created_at', { ascending: false }).limit(20)))));
    router.post('/allocations/:id/decide', wrap(async (req, res, ctx) => {
        const id = idParam(req);
        const status = F.oneOf(['accepted', 'adjusted', 'rejected'])(req.body?.status, 'Decision');
        const rows = await repo.must(supabase.from('ff_allocations').select('*').eq('household_id', ctx.household.id).eq('id', id));
        if (!rows.length) throw bad('Not found.', 404);
        let final = null;
        if (status === 'accepted') final = Object.fromEntries((rows[0].suggested.buckets || []).map(b => [b.key, b.cents / 100]));
        if (status === 'adjusted') {
            final = {};
            for (const [key] of engine.BUCKETS) {
                if (req.body?.final && key in req.body.final) final[key] = F.money()(req.body.final[key], LABEL(key)) || 0;
            }
            const sum = Object.values(final).reduce((s, v) => s + Math.round(v * 100), 0);
            if (sum > Math.round(Number(rows[0].amount) * 100)) throw bad('The adjusted split adds up to more than the amount received.');
        }
        res.json(await repo.update('ff_allocations', ctx.household.id, id, { status, final, decided_by: req.user.id, decided_at: new Date().toISOString() }));
    }));

    router.post('/affordability', wrap(async (req, res, ctx) => {
        const snap = await repo.loadSnapshot(ctx.household.id);
        const amount = req.body?.amount === undefined || req.body.amount === '' ? null : m.toCents(F.money({ positive: true })(req.body.amount, 'Amount'));
        const { plan, ...result } = engine.affordability(snap, {
            amountCents: amount, tier: F.int(1, 7)(req.body?.tier ?? 5, 'Priority'), label: F.text(80)(req.body?.label) || 'This payment',
            protect: (Array.isArray(req.body?.protect) ? req.body.protect : []).filter(x => ['baby', 'hospital', 'food'].includes(x))
        });
        res.json({ ...result, nextIncome: plan.income.next });
    }));

    // ── Assistant ───────────────────────────────────────────────────────
    router.get('/assistant/conversation', wrap(async (req, res, ctx) => {
        const convo = await repo.latestConversation(ctx.household.id);
        res.json({ conversation: convo, messages: convo ? await repo.conversationMessages(convo.id, 60) : [], pending: await repo.pendingActions(ctx.household.id), ai_enabled: assistant.aiEnabled() });
    }));

    router.post('/assistant/new', wrap(async (req, res, ctx) => {
        res.status(201).json({ conversation: await repo.getOrCreateConversation(ctx.household.id, null, req.user.id), messages: [] });
    }));

    router.post('/assistant/message', wrap(async (req, res, ctx) => {
        const text = F.text(2000, true)(req.body?.text, 'Message');
        const via = req.body?.via === 'voice' ? 'voice' : 'text';
        const convo = await repo.getOrCreateConversation(ctx.household.id, F.uuid()(req.body?.conversation_id, 'Conversation'), req.user.id);
        const history = await repo.conversationMessages(convo.id, 20);
        const userMessage = await repo.addMessage(convo.id, { role: 'user', content: text, via, user_id: req.user.id });
        const snap = await repo.loadSnapshot(ctx.household.id);
        const reply = await respond(snap, { text, history: history.map(h => ({ role: h.role, content: h.content })), state: convo.state || {}, via });
        const pending = [];
        for (const proposal of reply.proposals || []) pending.push(await repo.addPendingAction(ctx.household.id, convo.id, proposal, via));
        let allocationId = null;
        if (reply.allocation) allocationId = (await repo.saveAllocation(ctx.household.id, reply.allocation, { source: reply.allocation.source || 'Assistant' })).id;
        const assistantMessage = await repo.addMessage(convo.id, {
            role: 'assistant', content: reply.text,
            data: { cards: reply.cards, pending_ids: pending.map(p => p.id), allocation_id: allocationId, engine: reply.engine }
        });
        await repo.saveConversationState(convo.id, reply.state || {});
        res.json({ conversation_id: convo.id, user_message: userMessage, message: assistantMessage, pending, allocation_id: allocationId });
    }));

    // ── Confirming what the assistant proposed ──────────────────────────
    router.get('/pending', wrap(async (req, res, ctx) => res.json(await repo.pendingActions(ctx.household.id))));
    router.post('/pending/:id/confirm', wrap(async (req, res, ctx) => {
        const action = await repo.getPendingAction(ctx.household.id, idParam(req));
        if (action.status !== 'pending') throw bad('This was already handled.', 409);
        // Claim it first so a double-tap cannot save twice.
        const claimed = await repo.decidePendingAction(action.id, 'confirmed', req.user.id);
        if (!claimed.length) throw bad('This was already handled.', 409);
        try {
            const result = await executeAction(repo, ctx.household.id, action, { userId: req.user.id, accountId: F.uuid()(req.body?.account_id, 'Account'), via: action.proposed_via });
            res.json({ ok: true, ...result });
        } catch (error) {
            await repo.must(supabase.from('ff_pending_actions').update({ status: 'pending', decided_by: null, decided_at: null }).eq('id', action.id));
            throw error;
        }
    }));
    router.post('/pending/:id/cancel', wrap(async (req, res, ctx) => {
        const action = await repo.getPendingAction(ctx.household.id, idParam(req));
        await repo.decidePendingAction(action.id, 'cancelled', req.user.id);
        res.json({ ok: true });
    }));

    return router;
};

module.exports.cleanSettings = cleanSettings;
module.exports.RESOURCES = RESOURCES;
