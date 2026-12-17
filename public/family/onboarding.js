// Family Finance — the first-run questionnaire. One topic per screen, filled
// in from whatever is already recorded. Nothing is saved until the household
// reads back what the system understood and presses "Looks right — save it".

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BASIS_TEXT = { confirmed: 'confirmed', estimate: 'estimate', to_be_confirmed: 'to be confirmed', unknown: 'unknown' };
const basis = b => b ? `<span class="ff-basis ${esc(b)}">${esc(BASIS_TEXT[b] || b)}</span>` : '';

const STEPS = [
    { key: 'welcome', title: 'Welcome' },
    { key: 'household', title: 'Household' },
    { key: 'baby', title: 'Baby & hospital' },
    { key: 'accounts', title: 'Money now' },
    { key: 'income', title: 'Income' },
    { key: 'obligations', title: 'Bills & debts' },
    { key: 'food', title: 'Food' },
    { key: 'tithe', title: 'Giving' },
    { key: 'groceries', title: 'Groceries' },
    { key: 'baby_items', title: 'Baby items' },
    { key: 'notes', title: 'Anything else' },
    { key: 'review', title: 'Review' }
];

const SECTION_STEP = {
    'Your household': 'household', 'Baby & hospital': 'baby', 'Money on hand': 'accounts', Income: 'income',
    'Bills, loans & commitments': 'obligations', 'Food & giving': 'food', Groceries: 'groceries', 'Baby checklist': 'baby_items'
};
const ERROR_STEP = { 'Money on hand': 'accounts', Income: 'income', 'Bills and loans': 'obligations', Groceries: 'groceries', 'Baby checklist': 'baby_items' };

const FREQ = [['monthly', 'Monthly'], ['fortnightly', 'Every two weeks'], ['semi_monthly', 'Twice a month'], ['weekly', 'Weekly'], ['once', 'Just once']];
const YES_NO_GUESS = [['true', 'Exact'], ['false', 'A guess']];

// Repeating lists: the fields of each row and the quick-add buttons.
const LISTS = {
    accounts: {
        add: 'Add another place money is kept',
        empty: { name: '', kind: 'bank', balance: '', balance_confirmed: true, for_hospital: false },
        fields: [
            { key: 'name', label: 'Where', type: 'text', placeholder: 'e.g. NCB account, cash at home' },
            { key: 'kind', label: 'Type', type: 'select', options: [['cash', 'Cash'], ['bank', 'Bank account'], ['savings', 'Savings'], ['mobile_wallet', 'Mobile wallet'], ['other', 'Other']] },
            { key: 'balance', label: 'Amount now (J$)', type: 'money' },
            { key: 'balance_confirmed', label: 'Is that exact?', type: 'bool-select', options: YES_NO_GUESS },
            { key: 'for_hospital', label: 'This money is for the hospital — don\'t spend it', type: 'check', wide: true }
        ],
        quick: () => [
            ['Cash at home', { name: 'Cash at home', kind: 'cash' }],
            ['Bank account', { name: 'Bank account', kind: 'bank' }],
            ['Savings', { name: 'Savings', kind: 'savings' }],
            ['Mobile wallet', { name: 'Mobile wallet', kind: 'mobile_wallet' }],
            ['Hospital savings', { name: 'Hospital savings', kind: 'savings', for_hospital: true }]
        ]
    },
    income: {
        add: 'Add another income',
        empty: { name: '', amount: '', amount_confirmed: true, frequency: 'monthly', next_date: '', reliability: 'confirmed', tithe_applies: true },
        fields: [
            { key: 'name', label: 'Income', type: 'text', placeholder: 'e.g. My salary' },
            { key: 'amount', label: 'Amount each time (J$, after deductions)', type: 'money' },
            { key: 'amount_confirmed', label: 'Is that exact?', type: 'bool-select', options: YES_NO_GUESS },
            { key: 'frequency', label: 'How often', type: 'select', options: FREQ },
            { key: 'next_date', label: 'Next time it comes in', type: 'date' },
            { key: 'reliability', label: 'How sure are you?', type: 'select', options: [['confirmed', 'Sure — we can count on it'], ['expected', 'Expected, not certain'], ['uncertain', 'Maybe']] },
            { key: 'tithe_applies', label: 'We tithe from this income', type: 'check', wide: true }
        ],
        quick: a => [
            [`${a.household.your_name || 'My'}${a.household.your_name ? '\'s' : ''} pay`, { name: `${a.household.your_name ? `${a.household.your_name}'s` : 'My'} pay` }],
            [`${a.household.partner_name || 'Partner'}'s pay`, { name: `${a.household.partner_name || 'Partner'}'s pay` }],
            ['Side business', { name: 'Side business', reliability: 'expected' }],
            ['Help from family', { name: 'Help from family', reliability: 'uncertain', frequency: 'once' }],
            ['Other', { name: 'Other income', reliability: 'expected' }]
        ]
    },
    obligations: {
        add: 'Add another bill or debt',
        empty: { name: '', category: 'bill', amount: '', amount_confirmed: true, frequency: 'monthly', next_due_date: '', balance_owed: '', must_pay: true, essential: false, consequence: '' },
        fields: [
            { key: 'name', label: 'What', type: 'text', placeholder: 'e.g. Rent' },
            { key: 'category', label: 'Kind', type: 'select', options: [['bill', 'Bill'], ['loan', 'Loan'], ['medical', 'Medical'], ['flexible_debt', 'Money owed — flexible'], ['commitment', 'Commitment / pledge'], ['savings', 'Regular saving'], ['other', 'Other']] },
            { key: 'amount', label: 'Amount each time (J$)', type: 'money' },
            { key: 'amount_confirmed', label: 'Is that exact?', type: 'bool-select', options: YES_NO_GUESS },
            { key: 'frequency', label: 'How often', type: 'select', options: FREQ },
            { key: 'next_due_date', label: 'Next due', type: 'date' },
            { key: 'balance_owed', label: 'Total still owed (loans, arrears)', type: 'money', placeholder: 'optional' },
            { key: 'consequence', label: 'What happens if it\'s missed?', type: 'text', placeholder: 'e.g. light cut off' },
            { key: 'must_pay', label: 'Must be paid on time', type: 'check' },
            { key: 'essential', label: 'Essential — food, medical, or risk of losing the home or utilities', type: 'check', wide: true }
        ],
        quick: () => [
            ['Rent', { name: 'Rent', category: 'bill', must_pay: true }],
            ['Electricity', { name: 'Electricity', category: 'bill', must_pay: true }],
            ['Water', { name: 'Water', category: 'bill', must_pay: true }],
            ['Phone / internet', { name: 'Phone / internet', category: 'bill', must_pay: true }],
            ['Loan', { name: 'Loan', category: 'loan', must_pay: true }],
            ['Rent owed to family', { name: 'Rent owed to family', category: 'flexible_debt', must_pay: false }],
            ['Transport', { name: 'Transport', category: 'bill', frequency: 'weekly', must_pay: true }],
            ['Insurance', { name: 'Insurance', category: 'bill', must_pay: true }],
            ['Medical / clinic', { name: 'Clinic visits', category: 'medical', must_pay: true, essential: true }]
        ]
    },
    groceries: {
        add: 'Add an item',
        empty: { name: '', usual_quantity: 1, unit: 'each', essential: true, category: 'food', price: '', store: '' },
        fields: [
            { key: 'name', label: 'Item', type: 'text' },
            { key: 'usual_quantity', label: 'Usual amount', type: 'number' },
            { key: 'unit', label: 'Unit', type: 'text', placeholder: 'bag, lb, pack' },
            { key: 'essential', label: 'Need it or nice to have?', type: 'bool-select', options: [['true', 'Need it'], ['false', 'Nice to have']] },
            { key: 'price', label: 'Last price paid (J$)', type: 'money', placeholder: 'blank if not sure' },
            { key: 'store', label: 'Where', type: 'text', placeholder: 'optional' }
        ],
        quick: () => [
            ['Rice', { name: 'Rice', unit: 'bag' }], ['Chicken', { name: 'Chicken', unit: 'lb' }], ['Cooking oil', { name: 'Cooking oil', unit: 'bottle' }],
            ['Flour', { name: 'Flour', unit: 'bag' }], ['Sugar', { name: 'Sugar', unit: 'bag' }], ['Bread', { name: 'Bread', unit: 'loaf' }],
            ['Eggs', { name: 'Eggs', unit: 'dozen' }], ['Milk', { name: 'Milk', unit: 'carton' }], ['Tinned fish', { name: 'Tinned fish', unit: 'tin' }],
            ['Ground provisions', { name: 'Ground provisions', unit: 'lb' }], ['Vegetables', { name: 'Vegetables', unit: 'lb' }], ['Seasoning', { name: 'Seasoning', unit: 'pack', essential: false }],
            ['Toilet paper', { name: 'Toilet paper', unit: 'pack', category: 'household' }], ['Soap', { name: 'Soap', unit: 'bar', category: 'hygiene' }],
            ['Diapers', { name: 'Diapers', unit: 'pack', category: 'baby' }], ['Baby wipes', { name: 'Baby wipes', unit: 'pack', category: 'baby' }]
        ]
    },
    baby_items: {
        add: 'Add a baby item',
        empty: { name: '', item_group: 'other', stage: 'essential_before', quantity: 1, status: 'needed', estimated_unit_price: '' },
        fields: [
            { key: 'name', label: 'Item', type: 'text' },
            { key: 'status', label: 'Do you have it?', type: 'select', options: [['needed', 'Still need it'], ['owned', 'Have it'], ['gifted', 'Gifted'], ['borrowed', 'Borrowing it'], ['purchased', 'Bought']] },
            { key: 'stage', label: 'When is it needed?', type: 'select', options: [['essential_before', 'Before the birth'], ['needed_after', 'Soon after'], ['postponable', 'Can wait'], ['optional', 'Optional']] },
            { key: 'item_group', label: 'Group', type: 'select', options: [['clothing', 'Clothing'], ['diapers', 'Diapers'], ['hygiene', 'Hygiene'], ['sleeping', 'Sleeping'], ['transportation', 'Transportation'], ['feeding', 'Feeding'], ['other', 'Other']] },
            { key: 'quantity', label: 'How many', type: 'number' },
            { key: 'estimated_unit_price', label: 'Your price estimate each (J$)', type: 'money', placeholder: 'blank if not sure' }
        ],
        quick: () => []
    }
};

function get(obj, path) { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
function set(obj, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((o, k) => (o[k] = o[k] ?? {}), obj);
    target[last] = value;
}

// ─── Small field builders (single answers) ─────────────────────────────────
let uid = 0;
const nextId = () => `ob${++uid}`;
function field(path, label, value, { type = 'text', hint = '', placeholder = '', attrs = '' } = {}) {
    const id = nextId();
    const inputType = type === 'money' ? 'number' : type;
    const extra = type === 'money' ? 'min="0" step="0.01" inputmode="decimal"' : type === 'number' ? 'min="0" step="1" inputmode="numeric"' : '';
    return `<div class="fx-q"><label for="${id}">${esc(label)}</label>${hint ? `<p class="fx-hint">${esc(hint)}</p>` : ''}
        <input class="form-control" id="${id}" type="${inputType}" data-path="${path}" value="${esc(value ?? '')}" placeholder="${esc(placeholder)}" ${extra} ${attrs}></div>`;
}
function check(path, label, value) {
    return `<label class="fx-check"><input type="checkbox" data-path="${path}" ${value ? 'checked' : ''}> ${esc(label)}</label>`;
}
function choice(path, label, value, options, hint = '') {
    const name = nextId();
    return `<div class="fx-q"><span class="fx-q-label">${esc(label)}</span>${hint ? `<p class="fx-hint">${esc(hint)}</p>` : ''}<div class="fx-choice" role="radiogroup" aria-label="${esc(label)}">
        ${options.map(([v, l]) => `<label><input type="radio" name="${name}" data-path="${path}" value="${esc(v)}" ${String(value) === String(v) ? 'checked' : ''}> ${esc(l)}</label>`).join('')}</div></div>`;
}

function rowField(list, index, f, value) {
    const id = nextId();
    const data = `data-list="${list}" data-i="${index}" data-f="${f.key}"`;
    if (f.type === 'check') return `<div${f.wide ? ' style="grid-column:1/-1"' : ''}><label class="fx-check" for="${id}"><input id="${id}" type="checkbox" ${data} ${value ? 'checked' : ''}> ${esc(f.label)}</label></div>`;
    let input;
    if (f.type === 'select' || f.type === 'bool-select') {
        input = `<select class="form-control" id="${id}" ${data}>${f.options.map(([v, l]) => `<option value="${esc(v)}" ${String(value) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    } else {
        const type = f.type === 'money' || f.type === 'number' ? 'number' : f.type;
        const extra = f.type === 'money' ? 'min="0" step="0.01" inputmode="decimal"' : f.type === 'number' ? 'min="0" step="any" inputmode="decimal"' : '';
        input = `<input class="form-control" id="${id}" type="${type}" ${data} value="${esc(value ?? '')}" placeholder="${esc(f.placeholder || '')}" ${extra}>`;
    }
    return `<div><label class="fx-f" for="${id}">${esc(f.label)}</label>${input}</div>`;
}

function listEditor(list, rows, answers, emptyText) {
    const cfg = LISTS[list];
    const quick = cfg.quick(answers).filter(([, row]) => !rows.some(r => String(r.name || '').toLowerCase() === String(row.name).toLowerCase()));
    return `<div class="fx-rows">${rows.length ? rows.map((r, i) => `<div class="fx-row">
            <div class="fx-grid">${cfg.fields.map(f => rowField(list, i, f, r[f.key])).join('')}</div>
            <button type="button" class="fx-remove" data-remove="${list}" data-i="${i}" aria-label="Remove ${esc(r.name || 'this entry')}">✕</button>
        </div>`).join('') : `<p class="fx-empty">${esc(emptyText)}</p>`}</div>
        <div class="fx-quick">${quick.map(([label]) => `<button type="button" data-quick="${list}" data-q="${esc(label)}">+ ${esc(label)}</button>`).join('')}
            <button type="button" data-quick="${list}" data-q="blank">+ ${esc(cfg.add)}</button></div>`;
}

// ─── The wizard ─────────────────────────────────────────────────────────────
export function createOnboarding({ api, toast, onDone, onExit }) {
    const $ = id => document.getElementById(id);
    const body = $('obBody');
    let answers = null;
    let step = 0;
    let first = true;
    let draftKey = 'ff-ob-draft';
    let lastPreview = null;
    let saved = false;

    const saveDraft = () => { try { sessionStorage.setItem(draftKey, JSON.stringify({ answers, step })); } catch { /* private mode */ } };
    const clearDraft = () => { try { sessionStorage.removeItem(draftKey); } catch { /* ignore */ } };

    function stepHtml(key) {
        const a = answers;
        switch (key) {
            case 'welcome':
                return first ? `<h2>Let's get to know your situation</h2>
                    <p class="fx-lead">A few questions about your household, the baby, money coming in and going out, and what you usually buy. It takes about 10 minutes, and you can come back to change anything.</p>
                    <ul class="fx-welcome-list">
                        <li>Skip anything you don't know. It will be marked <strong>to be confirmed</strong>. Nothing is ever guessed or made up.</li>
                        <li>Mark amounts as <strong>exact</strong> or <strong>a guess</strong>, so plans say which figures are confirmed.</li>
                        <li>At the end you'll see what we understood and a first plan. Nothing is saved until you say it looks right.</li>
                    </ul>`
                    : `<h2>Your answers</h2>
                    <p class="fx-lead">Everything is filled in from what you saved. Change whatever is different now; nothing changes until you review and save at the end.</p>`;
            case 'household':
                return `<h2>Who's in the household?</h2><p class="fx-lead">This space is shared by the two of you.</p>
                    <div class="fx-grid">${field('household.your_name', 'Your name', a.household.your_name)}${field('household.partner_name', 'Your partner\'s name', a.household.partner_name)}</div>
                    ${field('household.partner_email', 'Your partner\'s email (optional)', a.household.partner_email, { type: 'email', hint: 'So they can share this space. You can create their sign-in afterwards under Money setup.' })}
                    ${field('household.name', 'What should we call the household?', a.household.name, { placeholder: 'e.g. The Browns' })}
                    ${field('household.others', 'Anyone else you support? (optional)', a.household.others, { placeholder: 'e.g. my mother, a child at school' })}`;
            case 'baby':
                return `<h2>The baby and the hospital</h2><p class="fx-lead">The hospital payment is treated as critical in every plan.</p>
                    <div class="fx-grid">${field('baby.due_date', 'When is the baby due?', a.baby.due_date, { type: 'date' })}<div class="fx-q" style="align-self:end">${check('baby.due_confirmed', 'The doctor confirmed this date', a.baby.due_confirmed)}</div></div>
                    ${field('baby.hospital_name', 'Which hospital? (optional)', a.baby.hospital_name)}
                    <div class="fx-grid">${field('baby.cost', 'How much will the hospital cost? (J$)', a.baby.cost, { type: 'money' })}<div class="fx-q" style="align-self:end">${check('baby.cost_confirmed', 'The hospital gave us this amount', a.baby.cost_confirmed)}</div></div>
                    ${choice('baby.saved_known', 'Have you already saved some of it?', String(a.baby.saved_known), [['true', 'Yes, I know how much'], ['false', 'Not sure yet / nothing yet']])}
                    ${a.baby.saved_known ? field('baby.saved', 'How much is saved for it? (J$)', a.baby.saved, { type: 'money', hint: 'Enter 0 if nothing is saved yet.' }) : ''}
                    ${field('baby.deadline', 'Exact date it must be paid (if you know it)', a.baby.deadline, { type: 'date' })}
                    <div class="fx-grid">${field('baby.window_start', 'Otherwise, expected from', a.baby.window_start, { type: 'date' })}${field('baby.window_end', 'to', a.baby.window_end, { type: 'date' })}</div>`;
            case 'accounts':
                return `<h2>Money you have right now</h2><p class="fx-lead">Cash, bank accounts, savings and mobile wallets. Mark money that is already set aside for the hospital so it's never counted as spending money.</p>
                    ${listEditor('accounts', a.accounts, a, 'Nothing added yet. Use the buttons below.')}`;
            case 'income':
                return `<h2>Money coming in</h2><p class="fx-lead">Salaries, side income, help from family. Only income you're <strong>sure</strong> of is used to plan; the rest is shown but never counted on.</p>
                    ${listEditor('income', a.income, a, 'No income added yet.')}`;
            case 'obligations':
                return `<h2>Bills, loans and what you owe</h2><p class="fx-lead">Include rent owed to family or other debts you can pay flexibly: plans pay required bills first and suggest what flexible repayments can wait.</p>
                    ${listEditor('obligations', a.obligations, a, 'No bills added yet.')}`;
            case 'food':
                return `<h2>Food</h2><p class="fx-lead">Food is the first thing every plan protects.</p>
                    ${field('food.weekly_minimum', 'The least you can spend on food in a week (J$)', a.food.weekly_minimum, { type: 'money', hint: 'Just the basics: enough to eat properly, no extras.' })}
                    ${field('food.weekly_target', 'A comfortable amount for food in a week (J$, optional)', a.food.weekly_target, { type: 'money' })}
                    ${field('food.horizon_days', 'If no pay date is known, plan for how many days?', a.food.horizon_days, { type: 'number', hint: 'Usually 14.' })}`;
            case 'tithe':
                return `<h2>Giving</h2><p class="fx-lead">Tithes and commitments are planned according to your own rule.</p>
                    ${choice('tithe.choice', 'Do you tithe from income?', a.tithe.choice, [['percent', 'Yes, a percentage'], ['none', 'No'], ['', 'Not decided']])}
                    ${a.tithe.choice === 'percent' ? `${field('tithe.percent', 'What percentage?', a.tithe.percent, { type: 'number', attrs: 'max="100" step="0.5"' })}
                    ${choice('tithe.order', 'When money is tight, when does the tithe come?', a.tithe.order, [['after_bills', 'After food, medical, hospital/baby and required bills'], ['first', 'Right after food and medical needs, before bills']])}` : ''}`;
            case 'groceries':
                return `<h2>What you usually buy</h2><p class="fx-lead">Tap the items you buy most weeks and add your own. Enter a price only if you know what you last paid. Prices are never looked up or guessed.</p>
                    ${listEditor('groceries', a.groceries, a, 'No items yet. Tap the ones you usually buy.')}`;
            case 'baby_items':
                return `<h2>The baby's things</h2><p class="fx-lead">Tell us what you already have, were given or can borrow. Only what you still need is counted.</p>
                    ${listEditor('baby_items', a.baby_items, a, 'No baby items listed.')}`;
            case 'notes':
                return `<h2>Anything else we should know?</h2><p class="fx-lead">Worries, plans, things coming up. This is kept with your answers.</p>
                    <div class="fx-q"><label for="obNotes" class="fx-q-label">Notes (optional)</label><textarea class="form-control" id="obNotes" data-path="notes" maxlength="1000" rows="5">${esc(a.notes)}</textarea></div>`;
            case 'review':
                return `<h2>Here's what we understood</h2><p class="fx-lead">Check it carefully. If anything is wrong, tap <em>Edit</em> next to it. Nothing is saved until you press <strong>Looks right — save it</strong>.</p>
                    <div id="obReview"><div class="fx-center" style="min-height:120px"><div class="fx-spinner"></div></div></div>`;
            default:
                return '';
        }
    }

    function readbackHtml(r, editable) {
        return `${r.firstLook?.length ? `<div class="fx-firstlook"><h3>Your first plan</h3><ul>${r.firstLook.map(x => `<li class="${esc(x.tone || '')}">${esc(x.text)} ${basis(x.basis)}</li>`).join('')}</ul></div>` : ''}
            ${r.toConfirm?.length ? `<div class="fx-confirm-list"><h3>Still to confirm</h3><ul>${r.toConfirm.map(t => `<li>${esc(t)}</li>`).join('')}</ul><p class="ff-muted fx-small">These stay marked "to be confirmed" in your plans until you fill them in.</p></div>` : ''}
            <div class="fx-readback">${r.sections.map(s => `<section><h3><span>${esc(s.title)}</span>${editable && SECTION_STEP[s.title] ? `<button type="button" class="fx-edit" data-goto="${SECTION_STEP[s.title]}">Edit</button>` : ''}</h3>
                <ul>${s.lines.map(l => `<li>${esc(l.text)} ${basis(l.basis)}</li>`).join('')}</ul></section>`).join('')}</div>`;
    }

    async function loadReview() {
        const box = $('obReview');
        $('obNext').disabled = true;
        try {
            lastPreview = await api('/onboarding/preview', { method: 'POST', body: { answers } });
            box.innerHTML = readbackHtml(lastPreview, true);
            $('obNext').disabled = false;
        } catch (error) {
            const section = Object.keys(ERROR_STEP).find(k => error.message.startsWith(k));
            const target = section ? ERROR_STEP[section] : guessStep(error.message);
            box.innerHTML = `<div class="fx-error">${esc(error.message)}</div>${target ? `<button type="button" class="btn btn-secondary" data-goto="${target}">Fix it</button>` : ''}`;
        }
    }

    function guessStep(message) {
        if (/hospital|due date|saved|payment/i.test(message)) return 'baby';
        if (/food/i.test(message)) return 'food';
        if (/tithe/i.test(message)) return 'tithe';
        if (/email|name/i.test(message)) return 'household';
        return null;
    }

    function render() {
        const s = STEPS[step];
        body.innerHTML = stepHtml(s.key);
        $('obSteps').innerHTML = STEPS.map((x, i) => `<button type="button" data-step="${i}" class="${i < step ? 'done' : ''}" ${i === step ? 'aria-current="step"' : ''}>${i + 1}. ${esc(x.title)}</button>`).join('');
        $('obSteps').querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
        $('obProgress').style.width = `${Math.round(step / (STEPS.length - 1) * 100)}%`;
        $('obCount').textContent = `Step ${step + 1} of ${STEPS.length}`;
        $('obBack').style.visibility = step === 0 ? 'hidden' : 'visible';
        $('obNext').disabled = false;
        $('obNext').textContent = s.key === 'welcome' ? (first ? 'Let\'s start' : 'Start') : s.key === 'review' ? 'Looks right — save it' : 'Next';
        $('obNext').classList.toggle('btn-success', s.key === 'review');
        if (s.key === 'review') loadReview();
        saveDraft();
        window.scrollTo({ top: 0 });
    }

    function checkStep(key) {
        const missing = (list, amountKey, what) => (answers[list] || []).filter(r => String(r.name || '').trim() && (r[amountKey] === '' || r[amountKey] === null || r[amountKey] === undefined))
            .map(r => `${what} for "${r.name}"`);
        const problems = {
            accounts: missing('accounts', 'balance', 'the amount'),
            income: missing('income', 'amount', 'the amount'),
            obligations: missing('obligations', 'amount', 'the amount'),
            baby: answers.baby.saved_known && answers.baby.saved === '' ? ['how much is saved (or choose "Not sure yet")'] : [],
            tithe: answers.tithe.choice === 'percent' && !answers.tithe.percent ? ['the tithe percentage'] : []
        }[key] || [];
        return problems.length ? `Please add ${problems.join(', ')} — or remove it.` : null;
    }

    function go(to) {
        step = Math.max(0, Math.min(STEPS.length - 1, to));
        render();
    }

    async function save() {
        $('obNext').disabled = true;
        $('obNext').textContent = 'Saving…';
        try {
            const result = await api('/onboarding', { method: 'POST', body: { answers } });
            clearDraft();
            const c = result.counts || {};
            body.innerHTML = `<h2>All set${answers.household.your_name ? `, ${esc(answers.household.your_name)}` : ''}</h2>
                <p class="fx-lead">Your answers are saved and your plan is built from them: ${c.accounts || 0} place(s) money is kept, ${c.income || 0} income(s), ${c.obligations || 0} bill(s), ${c.groceries || 0} grocery item(s)${c.prices ? ` with ${c.prices} price(s)` : ''}, and ${c.baby_items || 0} baby item(s).${result.partner?.status === 'invited' ? ` ${esc(result.partner.email)} is invited. Create their sign-in under Money setup → Household members.` : ''}</p>
                ${readbackHtml(result, false)}`;
            $('obSteps').innerHTML = '';
            $('obProgress').style.width = '100%';
            $('obBack').style.visibility = 'hidden';
            $('obCount').textContent = '';
            $('obNext').disabled = false;
            $('obNext').classList.remove('btn-success');
            $('obNext').textContent = 'Open our plan';
            saved = true;
        } catch (error) {
            toast(error.message);
            $('obNext').disabled = false;
            $('obNext').textContent = 'Looks right — save it';
        }
    }

    // Answers update as you type (delegated, so re-rendering keeps working).
    body.addEventListener('input', event => update(event.target, false));
    body.addEventListener('change', event => update(event.target, true));
    function update(el, rerender) {
        if (el.dataset.path) {
            let value = el.type === 'checkbox' ? el.checked : el.value;
            if (el.type === 'radio') {
                if (!el.checked) return;
                if (el.dataset.path === 'baby.saved_known') value = value === 'true';
            }
            set(answers, el.dataset.path, value);
            // Choices that reveal more questions redraw the step.
            if (rerender && ['baby.saved_known', 'tithe.choice'].includes(el.dataset.path)) render();
        } else if (el.dataset.list) {
            const row = answers[el.dataset.list][Number(el.dataset.i)];
            const f = LISTS[el.dataset.list].fields.find(x => x.key === el.dataset.f);
            row[el.dataset.f] = el.type === 'checkbox' ? el.checked : f?.type === 'bool-select' ? el.value === 'true' : el.value;
        }
        saveDraft();
    }

    body.addEventListener('click', event => {
        const quick = event.target.closest('[data-quick]');
        const remove = event.target.closest('[data-remove]');
        const goto = event.target.closest('[data-goto]');
        if (quick) {
            const list = quick.dataset.quick;
            const cfg = LISTS[list];
            // Looked up by its label: typing in a row must not shift which preset a button adds.
            const preset = quick.dataset.q === 'blank' ? {} : cfg.quick(answers).find(([label]) => label === quick.dataset.q)?.[1] || {};
            answers[list].push({ ...cfg.empty, ...preset });
            render();
            const inputs = body.querySelectorAll(`[data-list="${list}"][data-i="${answers[list].length - 1}"]`);
            const focus = quick.dataset.q === 'blank' ? inputs[0] : Array.from(inputs).find(i => i.type === 'number' && i.value === '') || inputs[0];
            focus?.focus();
        } else if (remove) {
            answers[remove.dataset.remove].splice(Number(remove.dataset.i), 1);
            render();
        } else if (goto) {
            go(STEPS.findIndex(s => s.key === goto.dataset.goto));
        }
    });

    $('obSteps').addEventListener('click', event => {
        const b = event.target.closest('[data-step]');
        if (b) go(Number(b.dataset.step));
    });
    $('obBack').addEventListener('click', () => go(step - 1));
    $('obNext').addEventListener('click', () => {
        if (saved) { saved = false; onDone(); return; } // "Open our plan"
        const key = STEPS[step].key;
        if (key === 'review') { save(); return; }
        const problem = checkStep(key);
        if (problem) { toast(problem); return; }
        go(step + 1);
    });
    $('obExit').addEventListener('click', () => { clearDraft(); onExit(); });

    return {
        async open({ firstTime, userKey }) {
            first = firstTime;
            saved = false;
            draftKey = `ff-ob-draft:${userKey || 'me'}`;
            $('obExit').hidden = firstTime;
            $('obSubtitle').textContent = firstTime ? 'Getting to know your situation' : 'Updating your answers';
            let draft = null;
            try { draft = JSON.parse(sessionStorage.getItem(draftKey) || 'null'); } catch { draft = null; }
            if (draft?.answers) {
                answers = draft.answers;
                step = Math.min(draft.step || 0, STEPS.length - 1);
                toast('Picked up where you left off.');
            } else {
                answers = (await api('/onboarding')).answers;
                step = 0;
            }
            for (const key of Object.keys(LISTS)) answers[key] = answers[key] || [];
            render();
        }
    };
}

export { STEPS, LISTS, get };
