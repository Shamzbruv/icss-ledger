// Family Finance — its own space at /family, apart from the Command Center.
// Every figure shown comes from the server's deterministic engine; this file
// only displays it and sends the household's own edits. Anything the assistant
// wants to save appears as a Confirm card. First visit: the questionnaire.

import { createOnboarding } from './onboarding.js?v=20261217-space';

const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const J = cents => cents === null || cents === undefined ? '—' : `J$${(Math.round(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const Jd = dollars => dollars === null || dollars === undefined || dollars === '' ? '—' : J(Math.round(Number(dollars) * 100));
const longDate = iso => iso ? new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—';
const BASIS_TEXT = { confirmed: 'confirmed', estimate: 'estimate', to_be_confirmed: 'to be confirmed', unknown: 'unknown' };
const basis = b => b ? `<span class="ff-basis ${esc(b)}">${esc(BASIS_TEXT[b] || b)}</span>` : '';
const TIER = { 1: 'Essential', 2: 'Hospital & baby', 3: 'Required bills & loans', 3.5: 'Hospital & baby (after bills due first)', 4: 'Tithes & commitments', 4.5: 'Food above minimum', 5: 'Flexible repayments', 6: 'Savings & goals', 7: 'Optional' };
const TX_CATEGORIES = ['groceries', 'medical', 'hospital_savings', 'baby', 'bill', 'loan', 'tithe', 'flexible_debt', 'savings', 'transport', 'optional', 'income', 'other'];
const SUGGESTIONS = [
    'We need groceries this week, but we also need J$200,000 for the hospital. How much can we afford to spend?',
    'How much can we spend on groceries this week?',
    'We need rice, chicken, cooking oil and baby supplies. What can we afford?',
    'How much should we put toward the hospital this month?',
    'Can we make a rent payment without affecting our baby\'s preparations?',
    'We received J$15,000 today. What should we do with it?',
    'What do we need to cut back on to reach our hospital goal?'
];

const state = { user: null, household: null, members: [], snapshot: null, overview: null, pending: [], conversationId: null, messages: [], list: null, transactions: [], allocations: [], aiEnabled: false, voice: false };

async function api(path, options = {}) {
    const response = await window.apiFetch(`/api/family-finance${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(data.error || `Request failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return data;
}

let toastTimer;
function toast(message) {
    let el = document.querySelector('.ff-toast');
    if (!el) { el = document.createElement('div'); el.className = 'ff-toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

async function guard(fn, button) {
    if (button) button.disabled = true;
    try { return await fn(); } catch (error) { toast(error.message); return null; } finally { if (button) button.disabled = false; }
}

// Minimal, safe Markdown: **bold**, bullets, line breaks.
function md(text) {
    return esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

// ─── Loading ────────────────────────────────────────────────────────────────
async function loadPlan() {
    const data = await api('/plan');
    state.snapshot = data.snapshot;
    state.overview = data.overview;
    state.pending = data.pending || [];
    renderStats();
    renderPending();
    renderGroceries();
    renderHospital();
    renderBaby();
    renderMoney();
}

async function loadAll(household) {
    state.household = household.household;
    state.members = household.members;
    state.member = household.member;
    state.aiEnabled = household.ai_enabled;
    $('engineNote').textContent = state.aiEnabled ? 'AI assistant on — figures come from your records' : 'Built-in planner (no AI key set) — figures come from your records';
    const [convo, list, tx, allocs] = await Promise.all([
        api('/assistant/conversation'), api('/grocery-lists/current'), api('/transactions'), api('/allocations'), loadPlan()
    ]);
    state.conversationId = convo.conversation?.id || null;
    state.messages = convo.messages || [];
    state.list = list.list;
    state.transactions = tx;
    state.allocations = allocs;
    renderChat();
    renderList();
    renderTransactions();
    renderAllocHistory();
    renderMembers();
    renderHeader();
}

function renderHeader() {
    const names = state.members.map(x => x.display_name || x.email.split('@')[0]);
    $('hhName').textContent = state.household?.name && state.household.name !== 'ICSS Family Finance' ? state.household.name : 'Family Finance';
    $('hhMembers').textContent = names.join(' & ');
    $('whoami').textContent = state.member?.display_name || state.user?.email || '';
}

// ─── Top stats & survival banner ────────────────────────────────────────────
function renderStats() {
    const ov = state.overview;
    if (!ov) return;
    const b = ov.budget;
    const h = ov.hospital;
    const progress = h && h.savedCents !== null ? Math.min(100, Math.round(h.savedCents / h.targetCents * 100)) : null;
    $('stats').innerHTML = `
        <div class="ff-stat"><small>Money on hand</small><strong>${J(b.funds.spendableCents)}</strong><span>${b.funds.unconfirmedCents ? `${J(b.funds.unconfirmedCents)} unconfirmed` : b.funds.accounts.length ? 'all confirmed' : 'add balances in Money setup'}</span></div>
        <div class="ff-stat"><small>Next reliable income</small><strong>${b.period.nextIncome ? longDate(b.period.nextIncome.date) : 'Not set'}</strong><span>${b.period.nextIncome ? `${esc(b.period.nextIncome.name)} · ${J(b.period.nextIncome.amountCents)}` : `planning ${b.period.days} days ahead`}</span></div>
        <div class="ff-stat"><small>Safe grocery limit</small><strong>${b.limitCents !== null ? J(b.limitCents) : 'Needs food minimum'}</strong><span>${b.limitCents !== null ? `until ${longDate(b.period.to)} · ${J(b.perWeekCents)}/wk ${basis(b.basis)}` : 'set it in Money setup → Household rules'}</span></div>
        <div class="ff-stat"><small>Hospital fund</small><strong>${h ? (h.savedCents !== null ? `${J(h.savedCents)} / ${J(h.targetCents)}` : `${J(h.targetCents)} goal`) : '—'}</strong><span>${h ? (h.savedCents === null ? 'saved amount to be confirmed' : `${progress}% · ${J(h.perWeekCents)}/wk needed`) : ''}</span></div>`;
    const questions = (b.questions || []).map(q => q.text);
    $('confirmBanner').hidden = !questions.length;
    $('confirmBanner').innerHTML = questions.length ? `<strong>Still to confirm:</strong> ${questions.map(esc).join(' ')} <button type="button" class="btn btn-sm btn-secondary" data-open-answers>Update our answers</button>` : '';
    const banner = $('survivalBanner');
    if (b.survival) {
        banner.hidden = false;
        banner.innerHTML = `<strong>Short-term survival budget.</strong> ${b.survivalReasons.map(esc).join(' ')} Until ${b.period.nextIncome ? longDate(b.period.nextIncome.date) : 'money comes in'}: food minimum, necessary medical care and essential bills only; hospital, baby and other savings pause and catch up after.`;
    } else banner.hidden = true;
}

// ─── Assistant ──────────────────────────────────────────────────────────────
function cardHtml(card) {
    const d = card.data || {};
    switch (card.type) {
        case 'grocery_budget': {
            const rows = (d.lines || []).map(l => `<tr><td>${esc(l.label)}${l.key?.startsWith('obligation') ? `<br><small class="ff-muted">due ${longDate(l.date)}</small>` : ''} ${basis(l.basis)}<br><small class="ff-muted">${esc(TIER[l.tier] || '')}</small></td><td class="num">${J(l.amountCents)}</td><td class="num ${l.shortfallCents ? 'ff-short' : 'ff-ok'}">${l.shortfallCents ? `short ${J(l.shortfallCents)}` : 'covered'}</td></tr>`).join('');
            return `<div class="ff-card"><h4>Safe grocery limit: ${d.limitCents !== null ? J(d.limitCents) : 'needs food minimum'} ${basis(d.basis)}</h4><div class="ff-muted">Money on hand ${J(d.funds?.spendableCents)} · until ${longDate(d.period?.to)}</div><table>${rows}</table></div>`;
        }
        case 'grocery_plan': {
            const p = d.plan || {};
            const rows = (p.lines || []).map(l => `<tr><td>${esc(l.name)} × ${esc(l.quantity)} ${esc(l.unit)}${l.essential ? '' : ' <small>(optional)</small>'}</td><td class="num">${l.costCents === null ? '<span class="ff-muted">no price</span>' : J(l.costCents)}</td></tr>`).join('');
            return `<div class="ff-card"><h4>List total ${J(p.totalCents)} ${d.limitCents !== null && d.limitCents !== undefined ? `vs limit ${J(d.limitCents)}` : ''}</h4><table>${rows}</table>${p.essentialShortfallCents ? `<div class="ff-short">Essential food shortfall: ${J(p.essentialShortfallCents)}</div>` : ''}</div>`;
        }
        case 'allocation':
            return `<div class="ff-card"><h4>Suggested split of ${J(d.amountCents)}</h4><table>${(d.buckets || []).filter(b => b.cents).map(b => `<tr><td>${esc(b.label)}</td><td class="num">${J(b.cents)}</td></tr>`).join('')}</table><div class="ff-muted">Open the Income split tab to accept, adjust or reject.</div></div>`;
        case 'hospital': {
            const h = d.plan || {};
            return `<div class="ff-card"><h4>Hospital: ${J(h.remainingCents)} still needed</h4><div>${J(h.perWeekCents)}/week · ${J(h.perMonthCents)}/month · ${h.deadlineBasis === 'confirmed' ? 'due' : 'planning for'} ${longDate(h.planningDate)} ${basis(h.deadlineBasis)}</div>${d.feasibility?.shortfallCents ? `<div class="ff-short">Projected shortfall by then: ${J(d.feasibility.shortfallCents)}</div>` : ''}</div>`;
        }
        case 'affordability':
            return `<div class="ff-card"><h4>${esc(d.label)}: ${d.safe === null ? '' : d.safe ? '<span class="ff-ok">safe</span>' : '<span class="ff-short">not safe in full</span>'}</h4><div>Most you can pay now without affecting higher priorities: <strong>${J(d.maxSafeCents)}</strong></div></div>`;
        default:
            return '';
    }
}

function messageHtml(msg) {
    const cards = (msg.data?.cards || []).map(cardHtml).join('');
    const via = msg.via === 'voice' ? ' · 🎤 voice' : '';
    const when = msg.created_at ? new Date(msg.created_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    return `<div class="ff-msg ${msg.role === 'user' ? 'user' : 'assistant'}">${md(msg.content)}${cards}<span class="ff-meta">${esc(when)}${via}${msg.data?.engine === 'claude' ? ' · AI' : ''}</span></div>`;
}

function renderChat() {
    const chat = $('chat');
    if (!state.messages.length) {
        chat.innerHTML = `<div class="ff-msg assistant">Hi! Ask me about groceries, the hospital fund, baby preparations, bills or money that just came in. I only use the figures you've recorded, and I'll tell you when something is an estimate or still to be confirmed.</div>`;
    } else {
        chat.innerHTML = state.messages.map(messageHtml).join('');
    }
    chat.scrollTop = chat.scrollHeight;
}

function renderPending() {
    const box = $('pendingBox');
    if (!state.pending.length) { box.innerHTML = ''; return; }
    const accounts = (state.snapshot?.accounts || []).filter(a => a.active !== false && !a.reserved_for_goal_id);
    box.innerHTML = state.pending.map(p => `
        <div class="ff-pending" data-pending="${p.id}">
            <strong>Waiting for your confirmation${p.proposed_via === 'voice' ? ' (heard by voice — check the amount)' : ''}:</strong>
            <div>${esc(p.summary)}</div>
            <div class="ff-actions">
                ${p.kind === 'record_transaction' && accounts.length ? `<select class="form-control" data-account style="max-width:220px"><option value="">Don't change a balance</option>${accounts.map(a => `<option value="${a.id}">Take from/add to ${esc(a.name)}</option>`).join('')}</select>` : ''}
                ${p.kind === 'update_balance' && accounts.length > 1 ? `<select class="form-control" data-account style="max-width:220px">${accounts.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select>` : ''}
                <button class="btn btn-sm btn-success" data-confirm="${p.id}">Confirm</button>
                <button class="btn btn-sm btn-outline-danger" data-cancel="${p.id}">Cancel</button>
            </div>
        </div>`).join('');
}

$('pendingBox').addEventListener('click', async event => {
    const confirmId = event.target.closest('[data-confirm]')?.dataset.confirm;
    const cancelId = event.target.closest('[data-cancel]')?.dataset.cancel;
    if (!confirmId && !cancelId) return;
    const card = event.target.closest('[data-pending]');
    const accountId = card.querySelector('[data-account]')?.value || undefined;
    await guard(async () => {
        if (confirmId) {
            const r = await api(`/pending/${confirmId}/confirm`, { method: 'POST', body: { account_id: accountId } });
            toast(['Saved.', ...(r.notes || [])].join(' '));
        } else {
            await api(`/pending/${cancelId}/cancel`, { method: 'POST' });
            toast('Cancelled — nothing was saved.');
        }
        await loadPlan();
        state.transactions = await api('/transactions');
        renderTransactions();
    }, event.target);
});

async function send(text) {
    const clean = text.trim();
    if (!clean) return;
    const via = state.voice ? 'voice' : 'text';
    state.messages.push({ role: 'user', content: clean, via, created_at: new Date().toISOString() });
    state.messages.push({ role: 'assistant', content: 'Working it out from your records…' });
    renderChat();
    $('chatInput').value = '';
    state.voice = false;
    $('voiceNote').hidden = true;
    const result = await guard(() => api('/assistant/message', { method: 'POST', body: { text: clean, via, conversation_id: state.conversationId } }), $('sendBtn'));
    state.messages.pop();
    if (result) {
        state.conversationId = result.conversation_id;
        state.messages.push(result.message);
        if (result.pending?.length || result.allocation_id) await loadPlan();
        if (result.allocation_id) {
            state.allocations = await api('/allocations');
            renderAllocHistory();
        }
    } else {
        state.messages.pop();
    }
    renderChat();
}

$('chatForm').addEventListener('submit', event => { event.preventDefault(); send($('chatInput').value); });
$('chatInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send($('chatInput').value); }
});
$('chatInput').addEventListener('input', () => { if (!$('chatInput').value) { state.voice = false; $('voiceNote').hidden = true; } });
$('chips').innerHTML = SUGGESTIONS.map(s => `<button type="button" class="ff-chip">${esc(s)}</button>`).join('');
$('chips').addEventListener('click', event => { const chip = event.target.closest('.ff-chip'); if (chip) send(chip.textContent); });
$('newChatBtn').addEventListener('click', () => guard(async () => {
    const r = await api('/assistant/new', { method: 'POST' });
    state.conversationId = r.conversation.id;
    state.messages = [];
    renderChat();
}));

// Voice input (Web Speech API). The words land in the box to be checked before
// sending; nothing is saved from voice without a Confirm.
(function setupVoice() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const mic = $('micBtn');
    if (!Recognition) { mic.title = 'Voice input is not supported in this browser'; mic.disabled = true; mic.style.opacity = .4; return; }
    let recognition = null;
    mic.addEventListener('click', () => {
        if (recognition) { recognition.stop(); return; }
        recognition = new Recognition();
        recognition.lang = 'en-JM';
        recognition.interimResults = true;
        recognition.continuous = false;
        const before = $('chatInput').value ? `${$('chatInput').value.trim()} ` : '';
        recognition.onresult = event => {
            const words = Array.from(event.results).map(r => r[0].transcript).join(' ');
            $('chatInput').value = before + words;
            state.voice = true;
            $('voiceNote').hidden = false;
        };
        recognition.onerror = event => { if (event.error !== 'aborted' && event.error !== 'no-speech') toast(`Voice input: ${event.error}`); };
        recognition.onend = () => { mic.classList.remove('listening'); recognition = null; $('chatInput').focus(); };
        mic.classList.add('listening');
        try { recognition.start(); } catch { recognition.lang = 'en-US'; recognition.start(); }
    });
}());

// ─── Groceries ──────────────────────────────────────────────────────────────
function renderGroceries() {
    const b = state.overview?.budget;
    if (!b) return;
    $('groceryBudgetBox').innerHTML = b.limitCents !== null
        ? `<div class="ff-banner ${b.survival ? 'survival' : 'info'}"><strong>Safe to spend on groceries until ${longDate(b.period.to)}: ${J(b.limitCents)}</strong> (about ${J(b.perWeekCents)}/week) ${basis(b.basis)}${b.essentialShortfallCents ? `<br><span class="ff-short">Essential food is short by ${J(b.essentialShortfallCents)}.</span>` : ''}</div>`
        : `<div class="ff-banner info">Set your weekly food minimum (Money setup → Household rules) or record prices for your essential items to get a grocery limit. Most groceries could take without leaving this period's bills, hospital or baby savings short: <strong>${J(b.maxWithoutHarmCents)}</strong>.</div>`;
    renderItems();
}

function renderList() {
    const box = $('listBox');
    const list = state.list;
    if (!list) {
        box.innerHTML = `<p class="ff-muted">No shopping list in progress.</p><button class="btn btn-primary" id="newListBtn">Start this week's list from the household list</button>`;
        $('newListBtn').onclick = event => guard(async () => { state.list = (await api('/grocery-lists', { method: 'POST', body: { title: 'This week' } })).list; renderList(); }, event.target);
        return;
    }
    const prices = Object.fromEntries((state.snapshot?.groceryItems || []).map(i => [i.id, i.latest_price]));
    box.innerHTML = `
        <div class="table-responsive"><table class="ff-table"><thead><tr><th>Item</th><th>Qty</th><th>Type</th><th>Last price</th><th>Bought?</th><th>Paid each</th><th></th></tr></thead><tbody>
        ${list.items.map(i => {
            const p = prices[i.item_id];
            return `<tr data-li="${i.id}">
                <td data-label="Item">${esc(i.name)}</td>
                <td data-label="Qty"><input class="form-control" type="number" min="0.01" step="0.01" value="${esc(i.quantity)}" data-f="quantity" style="max-width:90px"></td>
                <td data-label="Type"><select class="form-control" data-f="essential"><option value="true" ${i.essential ? 'selected' : ''}>Essential</option><option value="false" ${i.essential ? '' : 'selected'}>Optional</option></select></td>
                <td data-label="Last price">${p ? `${Jd(p.unit_price)} <small class="ff-muted">${esc(p.source)}${p.store ? `, ${esc(p.store)}` : ''}</small>` : '<span class="ff-muted">no price</span>'}</td>
                <td data-label="Bought?"><input type="checkbox" data-f="purchased" ${i.purchased ? 'checked' : ''}></td>
                <td data-label="Paid each"><input class="form-control" type="number" min="0.01" step="0.01" value="${esc(i.actual_unit_price ?? '')}" data-f="actual_unit_price" placeholder="J$" style="max-width:110px"></td>
                <td><button class="btn btn-sm btn-outline-danger" data-remove-li="${i.id}" aria-label="Remove ${esc(i.name)}">✕</button></td>
            </tr>`;
        }).join('')}
        </tbody></table></div>
        <form class="ff-inline-form" id="addListItemForm">
            <div><label for="liName">Add to this shop</label><input class="form-control" type="text" id="liName" required maxlength="80"></div>
            <div><label for="liQty">Qty</label><input class="form-control" id="liQty" type="number" min="0.01" step="0.01"></div>
            <div><button class="btn btn-secondary" type="submit">Add</button></div>
            <div><button class="btn btn-primary" type="button" id="checkListBtn">Check against our budget</button></div>
        </form>
        <div id="listCheck"></div>
        <form class="ff-inline-form" id="finishForm">
            <div><label for="finishTotal">Total actually spent (J$)</label><input class="form-control" id="finishTotal" type="number" min="0.01" step="0.01" placeholder="blank = sum of prices paid"></div>
            <div><label for="finishStore">Store</label><input class="form-control" type="text" id="finishStore" maxlength="60"></div>
            <div><label for="finishAccount">Paid from</label><select class="form-control" id="finishAccount"><option value="">Don't change a balance</option>${(state.snapshot?.accounts || []).filter(a => !a.reserved_for_goal_id && a.active !== false).map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></div>
            <div><button class="btn btn-success" type="submit">Finish shopping &amp; record spending</button></div>
        </form>`;
    box.querySelectorAll('tr[data-li] [data-f]').forEach(input => input.addEventListener('change', () => guard(async () => {
        const row = input.closest('tr');
        const f = input.dataset.f;
        const value = input.type === 'checkbox' ? input.checked : f === 'essential' ? input.value === 'true' : input.value;
        if (f === 'actual_unit_price' && value === '') return;
        await api(`/grocery-lists/${list.id}/items/${row.dataset.li}`, { method: 'PATCH', body: { [f]: value } });
        const item = list.items.find(x => x.id === row.dataset.li);
        if (item) item[f] = value;
    })));
    box.querySelectorAll('[data-remove-li]').forEach(btn => btn.addEventListener('click', () => guard(async () => {
        await api(`/grocery-lists/${list.id}/items/${btn.dataset.removeLi}`, { method: 'DELETE' });
        state.list.items = list.items.filter(x => x.id !== btn.dataset.removeLi);
        renderList();
    }, btn)));
    $('addListItemForm').addEventListener('submit', event => {
        event.preventDefault();
        guard(async () => {
            const item = await api(`/grocery-lists/${list.id}/items`, { method: 'POST', body: { name: $('liName').value, quantity: $('liQty').value || undefined } });
            state.list.items.push(item);
            renderList();
        }, event.submitter);
    });
    $('checkListBtn').addEventListener('click', event => guard(async () => {
        const r = await api(`/grocery-lists/${list.id}/check`);
        const p = r.plan;
        const limit = r.budget.limitCents;
        $('listCheck').innerHTML = `<div class="ff-card">
            <h4>From recorded prices: ${J(p.totalCents)} ${basis('estimate')} ${limit !== null ? `· limit ${J(limit)} ${basis(r.budget.basis)}` : ''}</h4>
            ${p.unpriced.length ? `<div>No recorded price for: <strong>${p.unpriced.map(esc).join(', ')}</strong> — add a price in the household list below; nothing is guessed.</div>` : ''}
            ${limit === null ? '<div>Set a weekly food minimum to compare with a limit.</div>' : p.fits ? `<div class="ff-ok">Fits, with ${J(p.roomCents)} to spare.</div>` : `<div class="ff-short">Over by ${J(p.totalCents - limit)}.</div><ul>${p.suggestions.map(s => `<li>${esc(s.text)}</li>`).join('')}</ul>${p.essentialShortfallCents ? `<div class="ff-short">Even after these, essentials are short by ${J(p.essentialShortfallCents)}.</div>` : `<div>With these changes: ${J(p.plannedCents)}.</div>`}`}
        </div>`;
    }, event.target));
    $('finishForm').addEventListener('submit', event => {
        event.preventDefault();
        const total = $('finishTotal').value;
        if (!confirm(`Record ${total ? Jd(total) : 'the prices you entered'} as grocery spending${$('finishAccount').value ? ' and take it from the chosen account' : ''}?`)) return;
        guard(async () => {
            const r = await api(`/grocery-lists/${list.id}/complete`, { method: 'POST', body: { actual_total: total || undefined, store: $('finishStore').value || undefined, account_id: $('finishAccount').value || undefined } });
            toast(`Recorded ${Jd(r.transaction.amount)} spent on groceries${r.prices_saved ? `; ${r.prices_saved} price(s) saved from this shop` : ''}.`);
            state.list = null;
            renderList();
            await loadPlan();
            state.transactions = await api('/transactions');
            renderTransactions();
        }, event.submitter);
    });
}

function renderItems() {
    const items = (state.snapshot?.groceryItems || []).filter(i => i.active !== false);
    $('itemsTable').innerHTML = `<thead><tr><th>Item</th><th>Unit</th><th>Usual</th><th>Min</th><th>Type</th><th>Cheaper swaps</th><th>Last price</th><th>Record a price</th><th></th></tr></thead><tbody>
    ${items.length ? items.map(i => `<tr data-item="${i.id}">
        <td data-label="Item"><input class="form-control" type="text" data-f="name" value="${esc(i.name)}"></td>
        <td data-label="Unit"><input class="form-control" type="text" data-f="unit" value="${esc(i.unit)}" style="max-width:90px"></td>
        <td data-label="Usual"><input class="form-control" type="number" min="0.01" step="0.01" data-f="usual_quantity" value="${esc(i.usual_quantity)}" style="max-width:80px"></td>
        <td data-label="Min"><input class="form-control" type="number" min="0.01" step="0.01" data-f="minimum_quantity" value="${esc(i.minimum_quantity ?? '')}" style="max-width:80px"></td>
        <td data-label="Type"><select class="form-control" data-f="essential"><option value="true" ${i.essential ? 'selected' : ''}>Essential</option><option value="false" ${i.essential ? '' : 'selected'}>Optional</option></select></td>
        <td data-label="Cheaper swaps"><input class="form-control" type="text" data-f="substitutes" value="${esc((i.substitutes || []).join(', '))}" placeholder="item names"></td>
        <td data-label="Last price">${i.latest_price ? `${Jd(i.latest_price.unit_price)}<br><small class="ff-muted">${esc(i.latest_price.source)} · ${longDate(i.latest_price.observed_on)}${i.latest_price.store ? ` · ${esc(i.latest_price.store)}` : ''}</small>` : '<span class="ff-muted">none</span>'}</td>
        <td data-label="Record a price"><div class="ff-actions"><input class="form-control" type="number" min="0.01" step="0.01" placeholder="J$" data-price style="max-width:100px"><select class="form-control" data-source style="max-width:110px"><option value="user">I checked</option><option value="receipt">Receipt</option></select><button class="btn btn-sm btn-secondary" data-save-price>Save</button></div></td>
        <td><button class="btn btn-sm btn-outline-danger" data-del-item aria-label="Delete ${esc(i.name)}">✕</button></td>
    </tr>`).join('') : '<tr><td colspan="9" class="ff-muted">No items yet. Add the things you buy most weeks below.</td></tr>'}</tbody>`;
    const table = $('itemsTable');
    table.querySelectorAll('tr[data-item] [data-f]').forEach(input => input.addEventListener('change', () => guard(async () => {
        const f = input.dataset.f;
        const value = f === 'essential' ? input.value === 'true' : input.value === '' && f === 'minimum_quantity' ? null : input.value;
        await api(`/grocery-items/${input.closest('tr').dataset.item}`, { method: 'PATCH', body: { [f]: value } });
        await loadPlan();
    })));
    table.querySelectorAll('[data-save-price]').forEach(btn => btn.addEventListener('click', () => guard(async () => {
        const row = btn.closest('tr');
        const price = row.querySelector('[data-price]').value;
        if (!price) throw new Error('Enter a price first.');
        await api(`/grocery-items/${row.dataset.item}/prices`, { method: 'POST', body: { unit_price: price, source: row.querySelector('[data-source]').value } });
        toast('Price saved.');
        await loadPlan();
    }, btn)));
    table.querySelectorAll('[data-del-item]').forEach(btn => btn.addEventListener('click', () => {
        if (!confirm('Delete this item and its price history?')) return;
        guard(async () => { await api(`/grocery-items/${btn.closest('tr').dataset.item}`, { method: 'DELETE' }); await loadPlan(); }, btn);
    }));
}

$('itemForm').addEventListener('submit', event => {
    event.preventDefault();
    guard(async () => {
        const item = await api('/grocery-items', { method: 'POST', body: { name: $('itemName').value, unit: $('itemUnit').value || 'each', usual_quantity: $('itemQty').value || 1, essential: $('itemEssential').value === 'true', category: $('itemCategory').value } });
        if ($('itemPrice').value) await api(`/grocery-items/${item.id}/prices`, { method: 'POST', body: { unit_price: $('itemPrice').value, source: 'user' } });
        event.target.reset();
        await loadPlan();
    }, event.submitter);
});

// ─── Hospital & baby ────────────────────────────────────────────────────────
function renderHospital() {
    const ov = state.overview;
    const goal = (state.snapshot?.goals || []).find(g => g.kind === 'hospital');
    const h = ov?.hospital;
    if (!goal || !h) { $('hospitalCard').innerHTML = '<h2 class="card-title">Hospital goal</h2><p class="ff-muted">No hospital goal.</p>'; return; }
    const f = ov.hospitalFeasibility;
    const pct = h.savedCents !== null ? Math.min(100, Math.round(h.savedCents / h.targetCents * 100)) : 0;
    $('hospitalCard').innerHTML = `
        <h2 class="card-title">${esc(goal.name)} <span class="badge bg-danger">${esc(goal.priority)}</span></h2>
        <div><strong>${J(h.targetCents)}</strong> target · ${h.savedCents !== null ? `${J(h.savedCents)} saved ${basis(h.savedBasis)}` : `saved so far ${basis('to_be_confirmed')}`}</div>
        <div class="ff-progress" aria-label="Saved ${pct}%"><div style="width:${pct}%"></div></div>
        <div>${J(h.remainingCents)} still needed${h.remainingIsUpperBound ? ' (at most)' : ''}</div>
        <div>${h.deadlineBasis === 'confirmed' ? `Due ${longDate(h.planningDate)}` : `Expected ${longDate(goal.window_start)} – ${longDate(goal.window_end)}; planning for the earliest date ${basis('to_be_confirmed')}`}</div>
        ${h.perWeekCents !== null ? `<div style="margin-top:.4rem;"><strong>${J(h.perWeekCents)}</strong> a week or <strong>${J(h.perMonthCents)}</strong> a month (${Math.max(0, Math.round(h.weeksLeft || 0))} weeks left)</div>` : ''}
        ${f ? `<div class="ff-card">${f.status === 'on_track' ? `<span class="ff-ok">On track.</span> ${esc(f.reason)}` : f.status === 'unknown' ? esc(f.reason) : `<span class="ff-short">${esc(f.reason)}</span>${f.alternatives?.length ? `<ul>${f.alternatives.map(a => `<li>${esc(a.text)}</li>`).join('')}</ul>` : ''}`}</div>` : ''}
        <form class="ff-inline-form" id="goalForm">
            <div><label for="goalSaved">Already saved (J$)</label><input class="form-control" id="goalSaved" type="number" min="0" step="0.01" value="${esc(goal.saved_amount ?? '')}" placeholder="to be confirmed"></div>
            <div><label for="goalDeadline">Exact payment deadline</label><input class="form-control" id="goalDeadline" type="date" value="${esc(goal.deadline ?? '')}"></div>
            <div><label for="goalTarget">Target (J$)</label><input class="form-control" id="goalTarget" type="number" min="1" step="0.01" value="${esc(goal.target_amount)}"></div>
            <div><button class="btn btn-primary" type="submit">Update goal</button></div>
        </form>`;
    $('goalForm').addEventListener('submit', event => {
        event.preventDefault();
        if (!confirm('Save these hospital goal changes?')) return;
        guard(async () => {
            await api(`/goals/${goal.id}`, { method: 'PATCH', body: { saved_amount: $('goalSaved').value === '' ? null : $('goalSaved').value, deadline: $('goalDeadline').value || null, target_amount: $('goalTarget').value } });
            toast('Hospital goal updated — plans recalculated.');
            await loadPlan();
        }, event.submitter);
    });
}

function renderBaby() {
    const baby = state.overview?.baby;
    if (!baby) return;
    $('babySummaryCard').innerHTML = `
        <h2 class="card-title">Baby budget</h2>
        <div>Essential before delivery: <strong>${J(baby.essentialBeforeCents)}</strong> still to buy ${basis('estimate')}${baby.essentialBeforeUnpriced.length ? `<br><small class="ff-muted">No price yet: ${baby.essentialBeforeUnpriced.map(esc).join(', ')}</small>` : ''}</div>
        <div>Needed shortly after: ${J(baby.neededAfterCents)}</div>
        <div>Can wait / optional: ${J(baby.postponableCents)}</div>
        ${baby.perWeekCents ? `<div style="margin-top:.4rem;">To be ready by ${longDate(baby.readyBy)}: <strong>${J(baby.perWeekCents)}</strong> a week</div>` : ''}`;
    const items = state.snapshot?.babyItems || [];
    const STAGES = { essential_before: 'Essential before delivery', needed_after: 'Needed shortly after delivery', postponable: 'Useful but can wait', optional: 'Optional' };
    $('babyBox').innerHTML = Object.entries(STAGES).map(([key, label]) => {
        const rows = items.filter(i => i.stage === key);
        const stage = baby.stages[key];
        return `<div class="ff-stage"><h3><span>${esc(label)}</span><small class="ff-muted">${stage.neededCount} needed · ${J(stage.neededCents)} · ${stage.coveredCount} covered</small></h3>
        ${rows.length ? `<table class="ff-table"><tbody>${rows.map(i => `<tr data-baby="${i.id}">
            <td data-label="Item"><input class="form-control" type="text" data-f="name" value="${esc(i.name)}"></td>
            <td data-label="Group"><select class="form-control" data-f="item_group">${['clothing', 'diapers', 'hygiene', 'sleeping', 'transportation', 'feeding', 'other'].map(g => `<option ${i.item_group === g ? 'selected' : ''}>${g}</option>`).join('')}</select></td>
            <td data-label="When"><select class="form-control" data-f="stage">${Object.entries(STAGES).map(([k, l]) => `<option value="${k}" ${i.stage === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></td>
            <td data-label="Qty"><input class="form-control" type="number" min="1" step="1" data-f="quantity" value="${esc(i.quantity)}" style="max-width:70px"></td>
            <td data-label="Est. each"><input class="form-control" type="number" min="0.01" step="0.01" data-f="estimated_unit_price" value="${esc(i.estimated_unit_price ?? '')}" placeholder="J$" style="max-width:110px"></td>
            <td data-label="Status"><select class="form-control" data-f="status">${['needed', 'owned', 'gifted', 'borrowed', 'purchased'].map(s => `<option ${i.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
            <td><button class="btn btn-sm btn-outline-danger" data-del-baby aria-label="Delete ${esc(i.name)}">✕</button></td>
        </tr>`).join('')}</tbody></table>` : '<p class="ff-muted">Nothing here.</p>'}</div>`;
    }).join('');
    $('babyBox').querySelectorAll('[data-f]').forEach(input => input.addEventListener('change', () => guard(async () => {
        const value = input.dataset.f === 'estimated_unit_price' && input.value === '' ? null : input.value;
        await api(`/baby-items/${input.closest('tr').dataset.baby}`, { method: 'PATCH', body: { [input.dataset.f]: value } });
        await loadPlan();
    })));
    $('babyBox').querySelectorAll('[data-del-baby]').forEach(btn => btn.addEventListener('click', () => {
        if (!confirm('Remove this item from the checklist?')) return;
        guard(async () => { await api(`/baby-items/${btn.closest('tr').dataset.baby}`, { method: 'DELETE' }); await loadPlan(); }, btn);
    }));
}

$('babyForm').addEventListener('submit', event => {
    event.preventDefault();
    guard(async () => {
        await api('/baby-items', { method: 'POST', body: { name: $('babyName').value, item_group: $('babyGroup').value, stage: $('babyStage').value, quantity: $('babyQty').value || 1, estimated_unit_price: $('babyPrice').value || null } });
        event.target.reset();
        await loadPlan();
    }, event.submitter);
});

// ─── Money setup: editable tables ───────────────────────────────────────────
const FREQ = ['monthly', 'fortnightly', 'semi_monthly', 'weekly', 'once'];
const TABLES = {
    accountsTable: {
        resource: 'accounts', rows: () => (state.snapshot?.accounts || []).filter(r => r.active !== false),
        columns: [
            { key: 'name', label: 'Name', type: 'text' },
            { key: 'kind', label: 'Type', type: 'select', options: ['bank', 'cash', 'savings', 'mobile_wallet', 'other'] },
            { key: 'balance', label: 'Balance (J$)', type: 'money' },
            { key: 'balance_confirmed', label: 'Confirmed?', type: 'bool' },
            { key: 'reserved_for_goal_id', label: 'Set aside for', type: 'goal' },
            { key: 'balance_as_of', label: 'As of', type: 'readonly-date' }
        ],
        defaults: { kind: 'bank', balance_confirmed: true }
    },
    incomeTable: {
        resource: 'income', rows: () => (state.snapshot?.incomes || []).filter(r => r.active !== false),
        columns: [
            { key: 'name', label: 'Source', type: 'text' },
            { key: 'amount', label: 'Amount (J$)', type: 'money' },
            { key: 'frequency', label: 'How often', type: 'select', options: FREQ },
            { key: 'next_date', label: 'Next date', type: 'date' },
            { key: 'reliability', label: 'Reliability', type: 'select', options: ['confirmed', 'expected', 'uncertain'] },
            { key: 'tithe_applies', label: 'Tithe?', type: 'bool' }
        ],
        defaults: { frequency: 'monthly', reliability: 'confirmed', tithe_applies: true }
    },
    obligationsTable: {
        resource: 'obligations', rows: () => (state.snapshot?.obligations || []).filter(r => r.active !== false),
        columns: [
            { key: 'name', label: 'Name', type: 'text' },
            { key: 'category', label: 'Kind', type: 'select', options: ['bill', 'loan', 'medical', 'tithe', 'commitment', 'flexible_debt', 'savings', 'other'] },
            { key: 'tier', label: 'Priority', type: 'select', options: ['1', '2', '3', '4', '5', '6', '7'] },
            { key: 'essential', label: 'Essential?', type: 'bool' },
            { key: 'amount', label: 'Amount (J$)', type: 'money' },
            { key: 'minimum_payment', label: 'Min. payment', type: 'money' },
            { key: 'frequency', label: 'How often', type: 'select', options: FREQ },
            { key: 'next_due_date', label: 'Next due', type: 'date' },
            { key: 'consequence', label: 'If missed', type: 'text' }
        ],
        defaults: { category: 'bill', tier: '3', frequency: 'monthly' }
    }
};

function cellInput(col, value) {
    const v = value ?? '';
    switch (col.type) {
        case 'money': return `<input class="form-control" type="number" step="0.01" data-f="${col.key}" value="${esc(v)}" style="max-width:130px">`;
        case 'date': return `<input class="form-control" type="date" data-f="${col.key}" value="${esc(String(v).slice(0, 10))}">`;
        case 'bool': return `<input type="checkbox" data-f="${col.key}" ${value ? 'checked' : ''}>`;
        case 'select': return `<select class="form-control" data-f="${col.key}">${col.options.map(o => `<option value="${o}" ${String(v) === o ? 'selected' : ''}>${esc(o.replace(/_/g, ' '))}</option>`).join('')}</select>`;
        case 'goal': return `<select class="form-control" data-f="${col.key}"><option value="">Spending money</option>${(state.snapshot?.goals || []).map(g => `<option value="${g.id}" ${v === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>`;
        case 'readonly-date': return `<span class="ff-muted">${v ? longDate(v) : 'new'}</span>`;
        default: return `<input class="form-control" type="text" data-f="${col.key}" value="${esc(v)}">`;
    }
}

function readRow(row, config) {
    const body = {};
    row.querySelectorAll('[data-f]').forEach(input => {
        const col = config.columns.find(c => c.key === input.dataset.f);
        if (!col) return;
        if (col.type === 'bool') body[col.key] = input.checked;
        else if (col.key === 'tier') body.tier = Number(input.value);
        else if (['date', 'goal'].includes(col.type) || col.key === 'minimum_payment') body[col.key] = input.value || null;
        else body[col.key] = input.value;
    });
    return body;
}

function renderTable(id) {
    const config = TABLES[id];
    const rows = config.rows();
    const table = $(id);
    table.innerHTML = `<thead><tr>${config.columns.map(c => `<th>${esc(c.label)}</th>`).join('')}<th></th></tr></thead><tbody>
        ${rows.map(r => `<tr data-id="${r.id}">${config.columns.map(c => `<td data-label="${esc(c.label)}">${cellInput(c, r[c.key])}</td>`).join('')}<td><div class="ff-actions"><button class="btn btn-sm btn-primary" data-save>Save</button><button class="btn btn-sm btn-outline-danger" data-del aria-label="Delete">✕</button></div></td></tr>`).join('')}
        <tr data-new>${config.columns.map(c => `<td data-label="${esc(c.label)}">${cellInput(c, config.defaults[c.key])}</td>`).join('')}<td><button class="btn btn-sm btn-success" data-add>Add</button></td></tr>
    </tbody>`;
    table.querySelectorAll('[data-save]').forEach(btn => btn.addEventListener('click', () => guard(async () => {
        const row = btn.closest('tr');
        await api(`/${config.resource}/${row.dataset.id}`, { method: 'PATCH', body: readRow(row, config) });
        toast('Saved — plans recalculated.');
        await loadPlan();
    }, btn)));
    table.querySelectorAll('[data-del]').forEach(btn => btn.addEventListener('click', () => {
        if (!confirm('Delete this record?')) return;
        guard(async () => { await api(`/${config.resource}/${btn.closest('tr').dataset.id}`, { method: 'DELETE' }); await loadPlan(); }, btn);
    }));
    table.querySelector('[data-add]').addEventListener('click', event => guard(async () => {
        const body = readRow(event.target.closest('tr'), config);
        await api(`/${config.resource}`, { method: 'POST', body });
        toast('Added — plans recalculated.');
        await loadPlan();
    }, event.target));
}

function renderMoney() {
    Object.keys(TABLES).forEach(renderTable);
    const s = state.snapshot?.settings || {};
    $('setFoodMin').value = s.weekly_food_minimum ?? '';
    $('setFoodTarget').value = s.weekly_food_target ?? '';
    $('setTithe').value = s.tithe ? (s.tithe.enabled ? 'on' : 'off') : '';
    $('setTithePct').value = s.tithe?.percent ?? '';
    $('setTitheOrder').value = s.tithe?.order || 'after_bills';
    $('setHorizon').value = s.no_income_horizon_days ?? 14;
    const accounts = (state.snapshot?.accounts || []).filter(a => a.active !== false && !a.reserved_for_goal_id);
    $('txAccount').innerHTML = `<option value="">Don't change a balance</option>${accounts.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}`;
}

$('settingsForm').addEventListener('submit', event => {
    event.preventDefault();
    const tithe = $('setTithe').value;
    const body = {
        weekly_food_minimum: $('setFoodMin').value === '' ? null : $('setFoodMin').value,
        weekly_food_target: $('setFoodTarget').value === '' ? null : $('setFoodTarget').value,
        no_income_horizon_days: Number($('setHorizon').value || 14)
    };
    if (tithe) body.tithe = { enabled: tithe === 'on', percent: $('setTithePct').value || null, order: $('setTitheOrder').value };
    guard(async () => { await api('/household/settings', { method: 'PUT', body }); toast('Rules saved — plans recalculated.'); await loadPlan(); }, event.submitter);
});

function renderMembers() {
    $('membersBox').innerHTML = `<ul>${state.members.map(m => `<li>${esc(m.display_name || m.email)} <small class="ff-muted">${esc(m.email)} · ${esc(m.role)}${m.user_id ? '' : ' · no sign-in yet'}</small></li>`).join('')}</ul>`;
    const owner = state.member?.role === 'owner';
    $('inviteForm').hidden = !owner;
    $('inviteNote').hidden = !owner;
    const waiting = state.members.find(m => !m.user_id);
    if (owner && waiting && !$('inviteEmail').value) {
        $('inviteEmail').value = waiting.email;
        $('inviteName').value = waiting.display_name || '';
    }
}

$('inviteForm').addEventListener('submit', event => {
    event.preventDefault();
    guard(async () => {
        const password = $('invitePassword').value;
        const r = await api('/household/members', { method: 'POST', body: { email: $('inviteEmail').value, display_name: $('inviteName').value || undefined, password: password || undefined } });
        const household = await api('/household');
        state.members = household.members;
        renderMembers();
        renderHeader();
        event.target.reset();
        toast(r.created ? `Sign-in created. They can open this page and sign in with ${r.email} and the temporary password.`
            : r.existing_account ? `${r.email} already has a sign-in; they keep their own password and will see this household.`
                : 'Added. They\'ll see this household when they sign in with that email.');
    }, event.submitter);
});

$('txCategory').innerHTML = TX_CATEGORIES.map(c => `<option value="${c}">${c.replace(/_/g, ' ')}</option>`).join('');
$('txForm').addEventListener('submit', event => {
    event.preventDefault();
    guard(async () => {
        const r = await api('/transactions', { method: 'POST', body: { direction: $('txDir').value, amount: $('txAmount').value, category: $('txCategory').value, account_id: $('txAccount').value || undefined, occurred_on: $('txDate').value || undefined, description: $('txDesc').value || undefined } });
        toast(['Recorded.', ...(r.notes || [])].join(' '));
        event.target.reset();
        state.transactions = await api('/transactions');
        renderTransactions();
        await loadPlan();
    }, event.submitter);
});

function renderTransactions() {
    const rows = state.transactions || [];
    $('txTable').innerHTML = `<thead><tr><th>Date</th><th>Category</th><th>Note</th><th class="ff-num">Amount</th><th></th></tr></thead><tbody>${rows.length ? rows.map(t => `<tr data-tx="${t.id}"><td data-label="Date">${longDate(t.occurred_on)}</td><td data-label="Category">${esc(t.category.replace(/_/g, ' '))}${t.entered_via !== 'form' ? ` <small class="ff-muted">(${esc(t.entered_via)})</small>` : ''}</td><td data-label="Note">${esc(t.description || '')}</td><td data-label="Amount" class="ff-num ${t.direction === 'in' ? 'ff-ok' : ''}">${t.direction === 'in' ? '+' : '−'}${Jd(t.amount)}</td><td><button class="btn btn-sm btn-outline-danger" data-del-tx aria-label="Delete">✕</button></td></tr>`).join('') : '<tr><td colspan="5" class="ff-muted">Nothing recorded yet.</td></tr>'}</tbody>`;
    $('txTable').querySelectorAll('[data-del-tx]').forEach(btn => btn.addEventListener('click', () => {
        if (!confirm('Delete this record? Account balances are not changed back automatically.')) return;
        guard(async () => { await api(`/transactions/${btn.closest('tr').dataset.tx}`, { method: 'DELETE' }); state.transactions = await api('/transactions'); renderTransactions(); }, btn);
    }));
}

// ─── Income split ───────────────────────────────────────────────────────────
function renderAllocation(id, allocation, status = 'suggested') {
    const used = allocation.buckets;
    $('allocBox').innerHTML = `<div class="ff-card" data-alloc="${id}">
        <h4>Suggested split of ${J(allocation.amountCents)} ${allocation.survival ? '<span class="ff-short">(survival budget)</span>' : ''}</h4>
        ${used.map(b => `<div class="ff-bucket"><div>${esc(b.label)}${b.reasons.length ? `<small>${b.reasons.map(esc).join('; ')}</small>` : ''}</div><input class="form-control ff-num" type="number" min="0" step="0.01" data-bucket="${b.key}" value="${(b.cents / 100).toFixed(2)}"></div>`).join('')}
        <div class="ff-muted" id="allocTotal"></div>
        ${allocation.assumptions?.length ? `<ul class="ff-muted">${allocation.assumptions.map(a => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}
        ${status === 'suggested' ? `<div class="ff-actions"><button class="btn btn-success" data-decide="accepted">Accept</button><button class="btn btn-primary" data-decide="adjusted">Save my changes</button><button class="btn btn-outline-danger" data-decide="rejected">Reject</button></div>` : `<div class="ff-muted">Decision: ${esc(status)}</div>`}
        <p class="ff-muted">This records your plan only — move the money yourself.</p>
    </div>`;
    const box = $('allocBox');
    const updateTotal = () => {
        const sum = Array.from(box.querySelectorAll('[data-bucket]')).reduce((s, i) => s + Math.round(Number(i.value || 0) * 100), 0);
        $('allocTotal').innerHTML = `Total: ${J(sum)} of ${J(allocation.amountCents)}${sum > allocation.amountCents ? ' <span class="ff-short">— more than received</span>' : ''}`;
    };
    box.querySelectorAll('[data-bucket]').forEach(i => i.addEventListener('input', updateTotal));
    updateTotal();
    box.querySelectorAll('[data-decide]').forEach(btn => btn.addEventListener('click', () => guard(async () => {
        const decision = btn.dataset.decide;
        const final = {};
        box.querySelectorAll('[data-bucket]').forEach(i => { final[i.dataset.bucket] = Number(i.value || 0); });
        await api(`/allocations/${id}/decide`, { method: 'POST', body: { status: decision, final: decision === 'adjusted' ? final : undefined } });
        toast(decision === 'rejected' ? 'Rejected.' : 'Saved your plan. No money was moved.');
        state.allocations = await api('/allocations');
        renderAllocHistory();
        renderAllocation(id, allocation, decision);
    }, btn)));
}

$('allocForm').addEventListener('submit', event => {
    event.preventDefault();
    guard(async () => {
        const r = await api('/allocations/suggest', { method: 'POST', body: { amount: $('allocAmount').value, source: $('allocSource').value || undefined } });
        renderAllocation(r.id, r.allocation);
        state.allocations = await api('/allocations');
        renderAllocHistory();
    }, event.submitter);
});

function renderAllocHistory() {
    const rows = state.allocations || [];
    $('allocHistory').innerHTML = rows.length ? `<table class="ff-table"><tbody>${rows.map(a => `<tr><td data-label="Date">${longDate(a.received_on)}</td><td data-label="Amount">${Jd(a.amount)}</td><td data-label="From">${esc(a.source || '')}</td><td data-label="Status"><span class="badge ${a.status === 'rejected' ? 'bg-secondary' : a.status === 'suggested' ? 'bg-warning' : 'bg-success'}">${esc(a.status)}</span></td><td>${a.status === 'suggested' ? `<button class="btn btn-sm btn-secondary" data-open-alloc="${a.id}">Review</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="ff-muted">None yet.</p>';
    $('allocHistory').querySelectorAll('[data-open-alloc]').forEach(btn => btn.addEventListener('click', () => {
        const a = rows.find(x => x.id === btn.dataset.openAlloc);
        renderAllocation(a.id, a.suggested, a.status);
        $('allocBox').scrollIntoView({ behavior: 'smooth' });
    }));
}

// ─── Tabs ───────────────────────────────────────────────────────────────────
document.querySelectorAll('.ff-tab').forEach(tab => tab.addEventListener('click', () => {
    document.querySelectorAll('.ff-tab').forEach(t => t.setAttribute('aria-selected', String(t === tab)));
    document.querySelectorAll('.ff-panel').forEach(p => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
    history.replaceState(null, '', `#${tab.dataset.tab}`);
}));
const initialTab = document.querySelector(`.ff-tab[data-tab="${location.hash.slice(1)}"]`);
if (initialTab) initialTab.click();

// ─── The space: sign in → questionnaire (first time) → plan ───────────────
const VIEWS = ['loadingView', 'signinView', 'onboardView', 'appView'];
function show(view) { VIEWS.forEach(v => { $(v).hidden = v !== view; }); }

const onboarding = createOnboarding({
    api, toast,
    onDone: () => openSpace().catch(error => toast(`Could not load your plan: ${error.message}`)),
    onExit: () => show('appView')
});

async function openQuestionnaire(firstTime) {
    show('onboardView');
    await onboarding.open({ firstTime, userKey: state.user?.id });
}

async function openSpace() {
    show('loadingView');
    const household = await api('/household');
    if (!household.onboarded) return openQuestionnaire(true);
    show('appView');
    await loadAll(household);
}

async function start() {
    const supabase = await window.ensureSupabaseClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { show('signinView'); return; }
    state.user = session.user;
    try {
        await openSpace();
    } catch (error) {
        if (error.status === 401) { await supabase.auth.signOut().catch(() => {}); show('signinView'); return; }
        show('appView');
        toast(`Could not load Family Finance: ${error.message}`);
    }
}

$('signinForm').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('signinBtn');
    const error = $('signinError');
    button.disabled = true;
    button.textContent = 'Signing in…';
    error.hidden = true;
    try {
        const response = await fetch(`${window.CONFIG.API_BASE_URL}/auth/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: $('signinEmail').value, password: $('signinPassword').value }), signal: AbortSignal.timeout(18000)
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'Unable to sign in.');
        const supabase = await window.ensureSupabaseClient();
        const saved = await supabase.auth.setSession({ access_token: result.session.access_token, refresh_token: result.session.refresh_token });
        if (saved.error || !saved.data?.session) throw new Error('No session was created. Please try again.');
        $('signinPassword').value = '';
        await start();
    } catch (err) {
        error.textContent = ['TimeoutError', 'AbortError'].includes(err.name) ? 'The sign-in service did not respond. Please try again.' : err.message;
        error.hidden = false;
    } finally {
        button.disabled = false;
        button.textContent = 'Sign in';
    }
});

document.addEventListener('click', event => {
    if (event.target.closest('[data-open-answers]')) openQuestionnaire(false).catch(error => toast(error.message));
});
$('answersBtn').addEventListener('click', () => openQuestionnaire(false).catch(error => toast(error.message)));
$('signoutBtn').addEventListener('click', async () => {
    const supabase = await window.ensureSupabaseClient();
    await supabase.auth.signOut().catch(() => {});
    location.replace('/family/');
});
$('passwordBtn').addEventListener('click', () => {
    document.querySelector('.fx-menu').open = false;
    $('passwordError').hidden = true;
    $('passwordForm').reset();
    $('passwordDialog').showModal();
});
$('passwordForm').addEventListener('submit', async event => {
    if (event.submitter?.value !== 'save') return;
    event.preventDefault();
    const a = $('newPassword').value;
    const b = $('newPassword2').value;
    const fail = message => { $('passwordError').textContent = message; $('passwordError').hidden = false; };
    if (a.length < 8) return fail('Use at least 8 characters.');
    if (a !== b) return fail('The two passwords are different.');
    $('passwordSave').disabled = true;
    try {
        const supabase = await window.ensureSupabaseClient();
        const { error } = await supabase.auth.updateUser({ password: a });
        if (error) throw error;
        $('passwordDialog').close();
        toast('Password changed.');
    } catch (err) {
        fail(err.message || 'The password could not be changed.');
    } finally {
        $('passwordSave').disabled = false;
    }
});

start().catch(error => { show('signinView'); toast(error.message); });
