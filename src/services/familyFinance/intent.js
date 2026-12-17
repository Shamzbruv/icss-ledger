// Reads what a family member typed or said and works out what they are asking.
// Pure functions: no database, no network.

const { toCents } = require('./money');

const NUMBER_WORDS = { thousand: 1000, k: 1000, grand: 1000, million: 1000000, m: 1000000 };

/** All money amounts in a sentence, in cents, in the order they appear. */
function parseAmounts(text) {
    const out = [];
    const re = /(j\$|jmd\s*\$?|\$)?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?![\d,])(?!(?:st|nd|rd|th)\b)\s*(k|grand|thousand|million)?\b/gi;
    let match;
    while ((match = re.exec(String(text || '')))) {
        const hasMoneyMark = Boolean(match[1] || match[4]);
        const whole = Number(match[2].replace(/,/g, ''));
        // Bare small numbers are quantities ("2 bags"); bare 19xx/20xx are years.
        if (!hasMoneyMark && (whole < 100 || (whole >= 1900 && whole <= 2100 && !match[2].includes(',')))) continue;
        let value = whole + (match[3] ? Number(`0.${match[3]}`) : 0);
        if (match[4]) value *= NUMBER_WORDS[match[4].toLowerCase()] || 1;
        out.push(toCents(value));
    }
    return out;
}

function parseAmount(text) {
    return parseAmounts(text)[0] ?? null;
}

const URGENT = /\b(no money|nothing left|broke|can'?t (buy|afford) food|no food|eviction|evicted|disconnect|cut off|lock(ed)? out|emergency|contractions|in labou?r|bleeding|rushed to (the )?hospital|urgent)\b/i;

function urgentSignal(text) {
    const m = String(text || '').match(URGENT);
    return m ? `You mentioned "${m[0]}".` : null;
}

const QTY_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dozen: 12 };
const CONTAINERS = /^(bags?|packs?|pkgs?|packets?|bottles?|tins?|cans?|boxes?|lbs?|pounds?|kg|kilos?|dozen|bunch(es)?|cartons?|jars?|loaf|loaves|gallons?|litres?|liters?)\s+(of\s+)?/i;

/** "We need rice, 2 bags of flour, chicken and baby supplies" → [{name, quantity}] */
function parseItems(text) {
    const source = String(text || '');
    const m = source.match(/\b(?:need|buy|get|want|pick up|shopping for|list:?)\s+(?!to\b(?!\s+buy)|for\b|at least\b|about\b|it\b|that\b|this\b|more money\b|money\b)(?:to buy\s+|some\s+)?(.+?)(?:[.?!]|\bwhat\b|\bhow\b|\bcan we\b|\bshould\b|\bthis week\b|\btoday\b|$)/i);
    if (!m) return [];
    return m[1]
        .split(/,|\band\b|&|\bplus\b/i)
        .map(part => part.trim().replace(/^(some|the|a few|more)\s+/i, ''))
        .filter(Boolean)
        .map(part => {
            let quantity = null;
            let name = part;
            const num = name.match(/^(\d+(?:\.\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|dozen)\s+/i);
            if (num) {
                quantity = Number(num[1]) || QTY_WORDS[num[1].toLowerCase()] || null;
                name = name.slice(num[0].length);
            }
            name = name.replace(CONTAINERS, '').trim();
            return { name, quantity };
        })
        .filter(i => i.name && i.name.length <= 60 && !/^(money|groceries|food|stuff|things)$/i.test(i.name));
}

/**
 * The main things being asked, most specific first. A single message can carry
 * several ("groceries this week, but we also need J$200,000 for the hospital").
 */
function detectIntents(text) {
    const t = String(text || '').toLowerCase();
    const intents = [];
    const asks = /\b(how much|can we|could we|should we|afford|what can|what should|what do we|budget|limit|enough)\b/.test(t);
    if (/\b(received|got paid|came in|just got|we got|we have received|income of|paid today|bonus)\b/.test(t) && parseAmount(t) !== null && !/\bspent\b/.test(t)) {
        intents.push('allocate_income');
    }
    if (/\b(cut back|cut down|cut out|reduce|stop spending|save more)\b/.test(t) || (/\breach\b/.test(t) && /\bgoal\b/.test(t))) intents.push('cut_back');
    if (/\b(rent|arrears|pay (back|off)|make a .* payment|loan payment)\b/.test(t) && /\b(can we|could we|afford|without affecting|should we)\b/.test(t)) intents.push('affordability');
    if (parseItems(text).length && /\b(need|buy|get|want|pick up|shopping for)\b/.test(t) && /\b(grocer|rice|chicken|oil|flour|food|supplies|diaper|milk|bread|afford|shop)/.test(t)) intents.push('grocery_list');
    if (/\b(grocer(y|ies)?|food|supermarket|shopping|market)\b/.test(t) && asks) intents.push('grocery_budget');
    if (/\b(hospital|delivery|childbirth|birth|maternity|doctor bill)\b/.test(t) && (asks || /\b(put toward|save|saving|goal|progress|on track)\b/.test(t))) intents.push('hospital');
    if (/\bbaby\b/.test(t) && /\b(prep|preparation|checklist|crib|stroller|car seat|ready|still need|things for)\b/.test(t)) intents.push('baby');
    if (!intents.length && asks && /\b(spend|money|afford)\b/.test(t)) intents.push('grocery_budget');
    return [...new Set(intents)];
}

/**
 * Statements that would change records ("we spent J$8,200 on groceries").
 * Returns a proposal; nothing is saved until a member confirms it.
 */
function detectRecord(text) {
    const t = String(text || '');
    const lower = t.toLowerCase();
    const amount = parseAmount(t);
    let m;
    if ((m = lower.match(/\b(?:least|minimum|at least)\b.*\bfood\b|\bfood minimum\b/)) && amount !== null && /\b(week|weekly)\b/.test(lower)) {
        return { kind: 'update_setting', payload: { key: 'weekly_food_minimum', value: amount / 100 }, summary: `Set your weekly food minimum to J$${(amount / 100).toLocaleString('en-US')}` };
    }
    if ((m = lower.match(/\b(?:price of|cost of)\s+([a-z ]+?)\s+(?:is|was|now)\b|\b([a-z ]+?)\s+(?:costs?|is|was)\s+(?:j\$|\$)/)) && amount !== null) {
        const name = (m[1] || m[2] || '').replace(/^(the|a|our)\s+/, '').trim();
        if (name && !/\b(we|it|that|this|bill|rent)\b/.test(name)) {
            const store = (lower.match(/\bat\s+([a-z0-9'&\- ]{2,30}?)\s*(?:[.,!]|$)/) || [])[1] || null;
            return { kind: 'record_price', payload: { item_name: name, unit_price: amount / 100, store, source: 'user' }, summary: `Record ${name} at J$${(amount / 100).toLocaleString('en-US')}${store ? ` (${store})` : ''}` };
        }
    }
    if (/\b(spent|paid|bought)\b/.test(lower) && amount !== null) {
        const category = /\bgrocer|food|supermarket\b/.test(lower) ? 'groceries'
            : /\bhospital|doctor|clinic|medic|pharmac/.test(lower) ? 'medical'
                : /\bbaby|crib|diaper|stroller|car seat/.test(lower) ? 'baby'
                    : /\btithe|offering|church\b/.test(lower) ? 'tithe'
                        : /\brent|arrears\b/.test(lower) ? 'flexible_debt'
                            : /\bloan\b/.test(lower) ? 'loan'
                                : /\bbill|jps|light|water|nwc|phone|internet|flow|digicel\b/.test(lower) ? 'bill' : 'other';
        return { kind: 'record_transaction', payload: { direction: 'out', amount: amount / 100, category, description: t.slice(0, 200) }, summary: `Record J$${(amount / 100).toLocaleString('en-US')} spent (${category.replace('_', ' ')})` };
    }
    if (/\b(saved|put aside|set aside|added)\b/.test(lower) && /\bhospital\b/.test(lower) && amount !== null && !/\bhow much\b/.test(lower)) {
        if (/\b(already|so far|in total|total)\b/.test(lower)) {
            return { kind: 'update_goal', payload: { goal_kind: 'hospital', saved_amount: amount / 100 }, summary: `Set the hospital fund's saved amount to J$${(amount / 100).toLocaleString('en-US')}` };
        }
        return { kind: 'record_transaction', payload: { direction: 'out', amount: amount / 100, category: 'hospital_savings', description: t.slice(0, 200), goal_kind: 'hospital' }, summary: `Record J$${(amount / 100).toLocaleString('en-US')} put into the hospital fund` };
    }
    if ((m = lower.match(/\b(?:we have|there is|there's|balance is|balance of)\b/)) && /\b(bank|account|cash|in hand|on hand)\b/.test(lower) && amount !== null && !/\?/.test(t)) {
        const account = /\bcash|in hand|on hand\b/.test(lower) ? 'Cash' : null;
        return { kind: 'update_balance', payload: { account_name: account, balance: amount / 100 }, summary: `Update ${account || 'your bank'} balance to J$${(amount / 100).toLocaleString('en-US')}` };
    }
    return null;
}

module.exports = { parseAmount, parseAmounts, parseItems, detectIntents, detectRecord, urgentSignal };
