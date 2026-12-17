// Supabase data access for ICSS Family Finance. Every query is scoped to the
// caller's household; the route layer resolves the household from the signed-in
// user before calling anything here.

const { jamaicaToday, isIsoDate } = require('./money');

const HOSPITAL_GOAL_SEED = {
    kind: 'hospital',
    name: 'Hospital / childbirth',
    target_amount: 200000,
    saved_amount: null,          // To be confirmed
    deadline: null,              // Exact payment deadline: to be confirmed
    window_start: '2027-02-01',  // Expected period: February–March 2027
    window_end: '2027-03-31',
    priority: 'critical',
    currency: 'JMD',
    notes: 'Expected February–March 2027. Amount already saved and exact payment deadline to be confirmed.'
};

// A starting checklist with NO prices — the household adds estimates and marks
// what they already own, were gifted or can borrow. Delete anything not needed.
const BABY_CHECKLIST_SEED = [
    ['Newborn diapers', 'diapers', 'essential_before', 2],
    ['Baby wipes', 'hygiene', 'essential_before', 3],
    ['Onesies / vests (newborn)', 'clothing', 'essential_before', 6],
    ['Receiving blankets', 'sleeping', 'essential_before', 3],
    ['Crib or bassinet', 'sleeping', 'essential_before', 1],
    ['Infant car seat', 'transportation', 'essential_before', 1],
    ['Hospital bag items for mother and baby', 'other', 'essential_before', 1],
    ['Feeding bottles', 'feeding', 'needed_after', 2],
    ['Baby wash and lotion', 'hygiene', 'needed_after', 1],
    ['Size 1 diapers', 'diapers', 'needed_after', 2],
    ['Stroller', 'transportation', 'postponable', 1],
    ['Baby bath tub', 'hygiene', 'postponable', 1],
    ['Baby monitor', 'other', 'optional', 1]
];

function http(status, message) {
    const error = new Error(message);
    error.status = status;
    return error;
}

async function must(promise) {
    const { data, error } = await promise;
    if (error) throw http(500, error.message);
    return data;
}

function createRepo(supabase) {
    async function findMemberships(user) {
        const email = String(user.email || '').toLowerCase();
        const byUser = await must(supabase.from('ff_members').select('*').eq('user_id', user.id));
        if (byUser.length) return byUser;
        if (!email) return [];
        // An invitation waiting for this email: link it to the signed-in user.
        const invited = await must(supabase.from('ff_members').select('*').ilike('email', email).is('user_id', null));
        for (const row of invited) {
            await must(supabase.from('ff_members').update({ user_id: user.id }).eq('id', row.id));
            row.user_id = user.id;
        }
        return invited;
    }

    /** The caller's household, created (with the hospital goal) on first visit. */
    async function ensureHousehold(user) {
        if (!user?.id) throw http(401, 'Sign in required.');
        const memberships = await findMemberships(user);
        if (memberships.length) {
            const chosen = memberships.find(x => x.role === 'member') || memberships[0];
            const household = await must(supabase.from('ff_households').select('*').eq('id', chosen.household_id).single());
            return { household, member: chosen, created: false };
        }
        const household = await must(supabase.from('ff_households').insert({
            name: 'ICSS Family Finance', currency: 'JMD', created_by: user.id,
            settings: { no_income_horizon_days: 14 }
        }).select().single());
        const member = await must(supabase.from('ff_members').insert({
            household_id: household.id, user_id: user.id, email: String(user.email || '').toLowerCase() || `${user.id}@unknown`,
            display_name: user.user_metadata?.full_name || null, role: 'owner'
        }).select().single());
        await must(supabase.from('ff_goals').insert({ ...HOSPITAL_GOAL_SEED, household_id: household.id }));
        await must(supabase.from('ff_baby_items').insert(BABY_CHECKLIST_SEED.map(([name, item_group, stage, quantity]) => ({
            household_id: household.id, name, item_group, stage, quantity, status: 'needed'
        }))));
        return { household, member, created: true };
    }

    async function listMembers(householdId) {
        return must(supabase.from('ff_members').select('id,email,display_name,role,user_id,created_at').eq('household_id', householdId).order('created_at'));
    }

    async function inviteMember(householdId, email, displayName) {
        const clean = String(email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw http(400, 'Enter a valid email address.');
        const existing = await must(supabase.from('ff_members').select('id').eq('household_id', householdId).ilike('email', clean));
        if (existing.length) throw http(409, 'That person is already in this household.');
        return must(supabase.from('ff_members').insert({ household_id: householdId, email: clean, display_name: displayName || null, role: 'member' }).select().single());
    }

    /**
     * A sign-in for a family member that opens the family space only. The
     * account is marked family_only in app_metadata (which only the service key
     * can set), and the server refuses Command Center requests from it.
     */
    async function createFamilyLogin(householdId, { email, password, displayName }) {
        const clean = String(email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw http(400, 'Enter a valid email address.');
        if (typeof password !== 'string' || password.length < 8 || password.length > 72) throw http(400, 'Choose a temporary password of 8 to 72 characters.');
        const name = displayName ? String(displayName).trim().slice(0, 60) : null;
        const { data, error } = await supabase.auth.admin.createUser({
            email: clean, password, email_confirm: true,
            app_metadata: { family_only: true }, user_metadata: name ? { full_name: name } : {}
        });
        let userId = data?.user?.id || null;
        let existingAccount = false;
        if (error) {
            const exists = error.code === 'email_exists' || /already (been )?registered|already exists/i.test(error.message || '');
            if (!exists) throw http(502, 'The sign-in could not be created. Please try again.');
            existingAccount = true; // Their own password stays as it is.
        }
        const rows = await must(supabase.from('ff_members').select('*').eq('household_id', householdId).ilike('email', clean));
        if (rows.length) {
            const patch = { ...(name ? { display_name: name } : {}), ...(userId ? { user_id: userId } : {}) };
            if (Object.keys(patch).length) await must(supabase.from('ff_members').update(patch).eq('id', rows[0].id));
        } else {
            await must(supabase.from('ff_members').insert({ household_id: householdId, email: clean, display_name: name, role: 'member', user_id: userId }));
        }
        return { email: clean, created: !existingAccount, existing_account: existingAccount };
    }

    async function updateSettings(householdId, patch) {
        const current = await must(supabase.from('ff_households').select('settings').eq('id', householdId).single());
        const settings = { ...(current.settings || {}), ...patch };
        return must(supabase.from('ff_households').update({ settings, updated_at: new Date().toISOString() }).eq('id', householdId).select().single());
    }

    /** Everything the engine needs, in one read. */
    async function loadSnapshot(householdId, today = jamaicaToday()) {
        const [household, accounts, incomes, obligations, goals, items, prices, babyItems] = await Promise.all([
            must(supabase.from('ff_households').select('*').eq('id', householdId).single()),
            must(supabase.from('ff_accounts').select('*').eq('household_id', householdId).order('created_at')),
            must(supabase.from('ff_income_sources').select('*').eq('household_id', householdId).order('next_date', { nullsFirst: false })),
            must(supabase.from('ff_obligations').select('*').eq('household_id', householdId).order('next_due_date', { nullsFirst: false })),
            must(supabase.from('ff_goals').select('*').eq('household_id', householdId).order('created_at')),
            must(supabase.from('ff_grocery_items').select('*').eq('household_id', householdId).order('name')),
            must(supabase.from('ff_grocery_prices').select('*').eq('household_id', householdId).order('observed_on', { ascending: false }).order('created_at', { ascending: false }).limit(2000)),
            must(supabase.from('ff_baby_items').select('*').eq('household_id', householdId).order('created_at'))
        ]);
        const latest = {};
        const history = {};
        for (const p of prices) {
            if (!latest[p.item_id]) latest[p.item_id] = p;
            (history[p.item_id] = history[p.item_id] || []).push(p);
        }
        return {
            today,
            household,
            settings: household.settings || {},
            accounts,
            incomes,
            obligations,
            goals,
            groceryItems: items.map(i => ({ ...i, latest_price: latest[i.id] || null, price_history: (history[i.id] || []).slice(0, 5) })),
            babyItems
        };
    }

    // ── Generic household-scoped CRUD for the simple record types ──────────
    async function list(table, householdId, order = 'created_at') {
        return must(supabase.from(table).select('*').eq('household_id', householdId).order(order));
    }
    async function insert(table, householdId, row) {
        return must(supabase.from(table).insert({ ...row, household_id: householdId }).select().single());
    }
    async function update(table, householdId, id, patch) {
        const rows = await must(supabase.from(table).update(patch).eq('household_id', householdId).eq('id', id).select());
        if (!rows.length) throw http(404, 'Not found.');
        return rows[0];
    }
    async function remove(table, householdId, id) {
        const rows = await must(supabase.from(table).delete().eq('household_id', householdId).eq('id', id).select('id'));
        if (!rows.length) throw http(404, 'Not found.');
        return { deleted: id };
    }

    async function recordPrice(householdId, itemId, { unit_price, store, source = 'user', observed_on }, userId) {
        const price = Number(unit_price);
        if (!(price > 0)) throw http(400, 'Price must be greater than zero.');
        const item = await must(supabase.from('ff_grocery_items').select('id').eq('household_id', householdId).eq('id', itemId));
        if (!item.length) throw http(404, 'Item not found.');
        return must(supabase.from('ff_grocery_prices').insert({
            household_id: householdId, item_id: itemId, unit_price: price, store: store || null,
            source: ['receipt', 'user', 'verified'].includes(source) ? source : 'user',
            observed_on: isIsoDate(observed_on) ? observed_on : jamaicaToday(), recorded_by: userId || null
        }).select().single());
    }

    async function listTransactions(householdId, limit = 100) {
        return must(supabase.from('ff_transactions').select('*').eq('household_id', householdId)
            .order('occurred_on', { ascending: false }).order('created_at', { ascending: false }).limit(limit));
    }

    // ── Grocery lists ─────────────────────────────────────────────────────
    async function currentGroceryList(householdId) {
        const lists = await must(supabase.from('ff_grocery_lists').select('*').eq('household_id', householdId)
            .in('status', ['planning', 'shopping']).order('created_at', { ascending: false }).limit(1));
        if (!lists.length) return null;
        const items = await must(supabase.from('ff_grocery_list_items').select('*').eq('list_id', lists[0].id).order('created_at'));
        return { ...lists[0], items };
    }
    async function groceryListFor(householdId, listId) {
        const list = await must(supabase.from('ff_grocery_lists').select('*').eq('household_id', householdId).eq('id', listId));
        if (!list.length) throw http(404, 'List not found.');
        return list[0];
    }

    // ── Conversations ─────────────────────────────────────────────────────
    async function getOrCreateConversation(householdId, conversationId, userId) {
        if (conversationId) {
            const rows = await must(supabase.from('ff_conversations').select('*').eq('household_id', householdId).eq('id', conversationId));
            if (rows.length) return rows[0];
        }
        return must(supabase.from('ff_conversations').insert({ household_id: householdId, created_by: userId || null, title: 'Planning chat' }).select().single());
    }
    async function conversationMessages(conversationId, limit = 40) {
        const rows = await must(supabase.from('ff_messages').select('*').eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(limit));
        return rows.reverse();
    }
    async function addMessage(conversationId, row) {
        return must(supabase.from('ff_messages').insert({ conversation_id: conversationId, ...row }).select().single());
    }
    async function saveConversationState(conversationId, state) {
        await must(supabase.from('ff_conversations').update({ state: state || {}, updated_at: new Date().toISOString() }).eq('id', conversationId));
    }
    async function latestConversation(householdId) {
        const rows = await must(supabase.from('ff_conversations').select('*').eq('household_id', householdId).order('updated_at', { ascending: false }).limit(1));
        return rows[0] || null;
    }

    // ── Pending actions (assistant proposals awaiting confirmation) ──────
    async function addPendingAction(householdId, conversationId, proposal, via) {
        return must(supabase.from('ff_pending_actions').insert({
            household_id: householdId, conversation_id: conversationId || null, kind: proposal.kind,
            payload: proposal.payload, summary: proposal.summary, proposed_via: via === 'voice' ? 'voice' : 'text'
        }).select().single());
    }
    async function pendingActions(householdId) {
        return must(supabase.from('ff_pending_actions').select('*').eq('household_id', householdId).eq('status', 'pending').order('created_at', { ascending: false }).limit(20));
    }
    async function getPendingAction(householdId, id) {
        const rows = await must(supabase.from('ff_pending_actions').select('*').eq('household_id', householdId).eq('id', id));
        if (!rows.length) throw http(404, 'Not found.');
        return rows[0];
    }
    async function decidePendingAction(id, status, userId) {
        return must(supabase.from('ff_pending_actions').update({ status, decided_by: userId || null, decided_at: new Date().toISOString() }).eq('id', id).eq('status', 'pending').select());
    }

    // ── Allocations ───────────────────────────────────────────────────────
    async function saveAllocation(householdId, allocation, { source, receivedOn } = {}) {
        return must(supabase.from('ff_allocations').insert({
            household_id: householdId, amount: allocation.amountCents / 100, source: source || null,
            received_on: isIsoDate(receivedOn) ? receivedOn : jamaicaToday(), suggested: allocation
        }).select().single());
    }

    return {
        ensureHousehold, listMembers, inviteMember, createFamilyLogin, updateSettings, loadSnapshot,
        list, insert, update, remove, recordPrice, listTransactions,
        currentGroceryList, groceryListFor,
        getOrCreateConversation, conversationMessages, addMessage, saveConversationState, latestConversation,
        addPendingAction, pendingActions, getPendingAction, decidePendingAction, saveAllocation,
        must, http, supabase
    };
}

module.exports = { createRepo, HOSPITAL_GOAL_SEED, BABY_CHECKLIST_SEED };
