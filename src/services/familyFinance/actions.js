// Carries out a change the household confirmed (from the assistant or voice).
// Nothing here runs without an explicit Confirm from a household member.

const engine = require('./engine');
const { jamaicaToday, isIsoDate } = require('./money');

const SETTING_KEYS = new Set(['weekly_food_minimum', 'weekly_food_target']);
const TX_CATEGORIES = new Set(['income', 'groceries', 'medical', 'hospital_savings', 'baby', 'bill', 'loan', 'tithe', 'flexible_debt', 'savings', 'transport', 'optional', 'other']);

function positive(value, label) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
        const e = new Error(`${label} must be greater than zero.`);
        e.status = 400;
        throw e;
    }
    return Math.round(n * 100) / 100;
}

async function adjustAccount(repo, householdId, accountId, delta) {
    const rows = await repo.must(repo.supabase.from('ff_accounts').select('*').eq('household_id', householdId).eq('id', accountId));
    if (!rows.length) return null;
    const balance = Math.round((Number(rows[0].balance) + delta) * 100) / 100;
    return repo.update('ff_accounts', householdId, accountId, { balance, balance_as_of: jamaicaToday(), updated_at: new Date().toISOString() });
}

async function executeAction(repo, householdId, action, { userId, accountId, via } = {}) {
    const p = action.payload || {};
    switch (action.kind) {
        case 'record_transaction': {
            const amount = positive(p.amount, 'Amount');
            const category = TX_CATEGORIES.has(p.category) ? p.category : 'other';
            let goalId = p.goal_id || null;
            const snap = await repo.loadSnapshot(householdId);
            if (!goalId && (p.goal_kind || category === 'hospital_savings')) {
                goalId = snap.goals.find(g => g.kind === (p.goal_kind || 'hospital') && g.status === 'active')?.id || null;
            }
            const tx = await repo.insert('ff_transactions', householdId, {
                occurred_on: isIsoDate(p.occurred_on) ? p.occurred_on : jamaicaToday(),
                direction: p.direction === 'in' ? 'in' : 'out', amount, category,
                description: p.description ? String(p.description).slice(0, 300) : null,
                account_id: accountId || p.account_id || null, goal_id: goalId,
                entered_via: via === 'voice' ? 'voice' : 'assistant', recorded_by: userId || null
            });
            const notes = [];
            const acct = accountId || p.account_id;
            if (acct) {
                await adjustAccount(repo, householdId, acct, tx.direction === 'in' ? amount : -amount);
                notes.push('Account balance updated.');
            } else {
                notes.push('No account was chosen, so balances were not changed — update them if this money has left an account.');
            }
            if (goalId && category === 'hospital_savings') {
                const goal = snap.goals.find(g => g.id === goalId);
                if (goal && goal.saved_amount !== null && goal.saved_amount !== undefined) {
                    await repo.update('ff_goals', householdId, goalId, { saved_amount: Math.round((Number(goal.saved_amount) + amount) * 100) / 100, updated_at: new Date().toISOString() });
                    notes.push('Hospital fund total updated.');
                } else {
                    notes.push('The hospital fund\'s starting amount is still "to be confirmed", so its total was not changed. Set it on the Hospital & Baby tab.');
                }
            }
            return { done: 'transaction', record: tx, notes };
        }
        case 'update_setting': {
            if (!SETTING_KEYS.has(p.key)) { const e = new Error('That setting cannot be changed here.'); e.status = 400; throw e; }
            const value = positive(p.value, 'Value');
            const household = await repo.updateSettings(householdId, { [p.key]: value });
            return { done: 'setting', record: household.settings, notes: [] };
        }
        case 'record_price': {
            const unitPrice = positive(p.unit_price, 'Price');
            const snap = await repo.loadSnapshot(householdId);
            let item = engine.findCatalogItem(snap.groceryItems, p.item_name);
            const notes = [];
            if (!item) {
                const name = String(p.item_name || '').trim().replace(/\b\w/g, c => c.toUpperCase()).slice(0, 80);
                if (!name) { const e = new Error('Item name is required.'); e.status = 400; throw e; }
                item = await repo.insert('ff_grocery_items', householdId, { name, essential: true, category: 'food' });
                notes.push(`Added ${name} to your household list (marked essential — change it if not).`);
            }
            const price = await repo.recordPrice(householdId, item.id, { unit_price: unitPrice, store: p.store, source: p.source || 'user' }, userId);
            return { done: 'price', record: price, notes };
        }
        case 'update_goal': {
            const snap = await repo.loadSnapshot(householdId);
            const goal = p.goal_id ? snap.goals.find(g => g.id === p.goal_id) : snap.goals.find(g => g.kind === (p.goal_kind || 'hospital'));
            if (!goal) { const e = new Error('Goal not found.'); e.status = 404; throw e; }
            const patch = { updated_at: new Date().toISOString() };
            if (p.saved_amount !== undefined) patch.saved_amount = Math.max(0, Math.round(Number(p.saved_amount) * 100) / 100);
            if (p.deadline !== undefined) patch.deadline = isIsoDate(p.deadline) ? p.deadline : null;
            if (p.target_amount !== undefined) patch.target_amount = positive(p.target_amount, 'Target');
            return { done: 'goal', record: await repo.update('ff_goals', householdId, goal.id, patch), notes: [] };
        }
        case 'update_balance': {
            const balance = Number(p.balance);
            if (!Number.isFinite(balance) || balance < 0) { const e = new Error('Balance must be zero or more.'); e.status = 400; throw e; }
            const accounts = (await repo.list('ff_accounts', householdId)).filter(a => a.active !== false && !a.reserved_for_goal_id);
            const wantsCash = /cash/i.test(p.account_name || '');
            let account = accountId ? accounts.find(a => a.id === accountId)
                : p.account_name ? accounts.find(a => a.name.toLowerCase() === String(p.account_name).toLowerCase()) || (wantsCash ? accounts.find(a => a.kind === 'cash') : null)
                    : (accounts.filter(a => a.kind !== 'cash').length === 1 ? accounts.find(a => a.kind !== 'cash') : null);
            const patch = { balance, balance_confirmed: true, balance_as_of: jamaicaToday(), updated_at: new Date().toISOString() };
            if (account) return { done: 'balance', record: await repo.update('ff_accounts', householdId, account.id, patch), notes: [] };
            if (!p.account_name && accounts.filter(a => a.kind !== 'cash').length > 1) {
                const e = new Error('You have more than one account — choose which one to update.'); e.status = 400; throw e;
            }
            const created = await repo.insert('ff_accounts', householdId, { name: wantsCash ? 'Cash' : (p.account_name || 'Bank'), kind: wantsCash ? 'cash' : 'bank', ...patch });
            return { done: 'balance', record: created, notes: [`Created a new account called ${created.name}.`] };
        }
        default: {
            const e = new Error('Unknown action.');
            e.status = 400;
            throw e;
        }
    }
}

module.exports = { executeAction, SETTING_KEYS };
