-- 11: ICSS Family Finance — household budgeting, grocery planner, hospital
-- goal, baby preparation checklist and the conversational planning assistant.
-- Additive only: new ff_* tables. Safe to run more than once.
--
-- Money never moves from here. These tables record what the household tells
-- the system (balances, bills, income, prices) and the plans it suggests.
BEGIN;

-- A household shared by both spouses. settings holds the household's own
-- rules: tithe percentage, food minimum per week, planning defaults.
CREATE TABLE IF NOT EXISTS public.ff_households (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL DEFAULT 'ICSS Family Finance',
    currency text NOT NULL DEFAULT 'JMD',
    settings jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Members. user_id is filled in the first time an invited email signs in.
CREATE TABLE IF NOT EXISTS public.ff_members (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    user_id uuid,
    email text NOT NULL,
    display_name text,
    role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (household_id, email)
);
CREATE INDEX IF NOT EXISTS ff_members_user_idx ON public.ff_members(user_id);
CREATE INDEX IF NOT EXISTS ff_members_email_idx ON public.ff_members(lower(email));

-- Where money is held right now. balance_confirmed = the household checked it.
CREATE TABLE IF NOT EXISTS public.ff_accounts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    name text NOT NULL,
    kind text NOT NULL DEFAULT 'bank' CHECK (kind IN ('cash', 'bank', 'savings', 'mobile_wallet', 'other')),
    balance numeric(14,2) NOT NULL DEFAULT 0,
    balance_confirmed boolean NOT NULL DEFAULT true,
    balance_as_of date NOT NULL DEFAULT CURRENT_DATE,
    -- Money set aside for a goal (e.g. the hospital fund) is not spendable.
    reserved_for_goal_id uuid,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Expected income. Only reliability = 'confirmed' counts as the next reliable
-- income date; 'expected' and 'uncertain' are shown but never planned on.
CREATE TABLE IF NOT EXISTS public.ff_income_sources (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    name text NOT NULL,
    amount numeric(14,2) NOT NULL CHECK (amount >= 0),
    amount_confirmed boolean NOT NULL DEFAULT true,
    frequency text NOT NULL DEFAULT 'monthly'
        CHECK (frequency IN ('once', 'weekly', 'fortnightly', 'semi_monthly', 'monthly')),
    next_date date,
    reliability text NOT NULL DEFAULT 'confirmed' CHECK (reliability IN ('confirmed', 'expected', 'uncertain')),
    tithe_applies boolean NOT NULL DEFAULT true,
    active boolean NOT NULL DEFAULT true,
    notes text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Bills, loans, commitments, flexible debts (e.g. family rent arrears).
-- tier follows the household's priority order:
--   1 immediate essentials (food, necessary medical care)
--   2 time-sensitive hospital and baby costs
--   3 required bills and loans
--   4 tithes and commitments
--   5 flexible repayments
--   6 emergency savings / other goals
--   7 optional
-- essential = true keeps it in the essentials group whatever its tier.
CREATE TABLE IF NOT EXISTS public.ff_obligations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    name text NOT NULL,
    category text NOT NULL DEFAULT 'bill'
        CHECK (category IN ('bill', 'loan', 'medical', 'tithe', 'commitment', 'flexible_debt', 'savings', 'other')),
    tier smallint NOT NULL DEFAULT 3 CHECK (tier BETWEEN 1 AND 7),
    essential boolean NOT NULL DEFAULT false,
    amount numeric(14,2) NOT NULL CHECK (amount >= 0),
    amount_confirmed boolean NOT NULL DEFAULT true,
    minimum_payment numeric(14,2) CHECK (minimum_payment IS NULL OR minimum_payment >= 0),
    balance_owed numeric(14,2) CHECK (balance_owed IS NULL OR balance_owed >= 0),
    frequency text NOT NULL DEFAULT 'monthly'
        CHECK (frequency IN ('once', 'weekly', 'fortnightly', 'semi_monthly', 'monthly')),
    next_due_date date,
    consequence text,
    active boolean NOT NULL DEFAULT true,
    notes text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Savings goals. saved_amount NULL means "To be confirmed"; deadline NULL
-- means the exact payment deadline is not known yet (window_* gives the range).
CREATE TABLE IF NOT EXISTS public.ff_goals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    kind text NOT NULL DEFAULT 'other' CHECK (kind IN ('hospital', 'baby', 'emergency', 'other')),
    name text NOT NULL,
    target_amount numeric(14,2) NOT NULL CHECK (target_amount > 0),
    saved_amount numeric(14,2) CHECK (saved_amount IS NULL OR saved_amount >= 0),
    deadline date,
    window_start date,
    window_end date,
    priority text NOT NULL DEFAULT 'high' CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    currency text NOT NULL DEFAULT 'JMD',
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reached', 'paused', 'archived')),
    notes text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Money in and out, as recorded by the household (never by the system alone).
CREATE TABLE IF NOT EXISTS public.ff_transactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    occurred_on date NOT NULL DEFAULT CURRENT_DATE,
    direction text NOT NULL CHECK (direction IN ('in', 'out')),
    amount numeric(14,2) NOT NULL CHECK (amount > 0),
    category text NOT NULL DEFAULT 'other'
        CHECK (category IN ('income', 'groceries', 'medical', 'hospital_savings', 'baby', 'bill', 'loan',
                            'tithe', 'flexible_debt', 'savings', 'transport', 'optional', 'other')),
    description text,
    account_id uuid REFERENCES public.ff_accounts(id) ON DELETE SET NULL,
    goal_id uuid REFERENCES public.ff_goals(id) ON DELETE SET NULL,
    obligation_id uuid REFERENCES public.ff_obligations(id) ON DELETE SET NULL,
    grocery_list_id uuid,
    entered_via text NOT NULL DEFAULT 'form' CHECK (entered_via IN ('form', 'voice', 'assistant')),
    recorded_by uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ff_transactions_household_date_idx ON public.ff_transactions(household_id, occurred_on DESC);

-- Reusable household grocery list (products both spouses share).
CREATE TABLE IF NOT EXISTS public.ff_grocery_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    name text NOT NULL,
    unit text NOT NULL DEFAULT 'each',
    usual_quantity numeric(10,2) NOT NULL DEFAULT 1 CHECK (usual_quantity > 0),
    minimum_quantity numeric(10,2) CHECK (minimum_quantity IS NULL OR minimum_quantity > 0),
    essential boolean NOT NULL DEFAULT true,
    category text NOT NULL DEFAULT 'food'
        CHECK (category IN ('food', 'baby', 'hygiene', 'household', 'other')),
    -- Names of cheaper alternatives the household accepts (matched to items).
    substitutes text[] NOT NULL DEFAULT '{}',
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (household_id, name)
);

-- Price history. Only prices recorded here (receipt, entered by the household,
-- or verified) are ever used; the system never invents a supermarket price.
CREATE TABLE IF NOT EXISTS public.ff_grocery_prices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    item_id uuid NOT NULL REFERENCES public.ff_grocery_items(id) ON DELETE CASCADE,
    unit_price numeric(12,2) NOT NULL CHECK (unit_price > 0),
    store text,
    source text NOT NULL DEFAULT 'user' CHECK (source IN ('receipt', 'user', 'verified')),
    observed_on date NOT NULL DEFAULT CURRENT_DATE,
    recorded_by uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ff_grocery_prices_item_idx ON public.ff_grocery_prices(item_id, observed_on DESC);

-- A shopping trip / weekly list built from the reusable list.
CREATE TABLE IF NOT EXISTS public.ff_grocery_lists (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    title text NOT NULL DEFAULT 'This week',
    week_start date NOT NULL DEFAULT CURRENT_DATE,
    status text NOT NULL DEFAULT 'planning' CHECK (status IN ('planning', 'shopping', 'done', 'archived')),
    budget_snapshot jsonb,
    actual_total numeric(14,2),
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ff_grocery_list_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    list_id uuid NOT NULL REFERENCES public.ff_grocery_lists(id) ON DELETE CASCADE,
    item_id uuid REFERENCES public.ff_grocery_items(id) ON DELETE SET NULL,
    name text NOT NULL,
    unit text NOT NULL DEFAULT 'each',
    quantity numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
    essential boolean NOT NULL DEFAULT true,
    purchased boolean NOT NULL DEFAULT false,
    actual_unit_price numeric(12,2) CHECK (actual_unit_price IS NULL OR actual_unit_price > 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Baby preparation checklist with its own budget.
CREATE TABLE IF NOT EXISTS public.ff_baby_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    name text NOT NULL,
    item_group text NOT NULL DEFAULT 'other'
        CHECK (item_group IN ('clothing', 'diapers', 'hygiene', 'sleeping', 'transportation', 'feeding', 'other')),
    stage text NOT NULL DEFAULT 'essential_before'
        CHECK (stage IN ('essential_before', 'needed_after', 'postponable', 'optional')),
    quantity numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
    -- Estimate entered by the household; NULL = price not known yet.
    estimated_unit_price numeric(12,2) CHECK (estimated_unit_price IS NULL OR estimated_unit_price > 0),
    price_source text CHECK (price_source IS NULL OR price_source IN ('receipt', 'user', 'verified')),
    status text NOT NULL DEFAULT 'needed'
        CHECK (status IN ('needed', 'owned', 'gifted', 'borrowed', 'purchased')),
    actual_cost numeric(12,2) CHECK (actual_cost IS NULL OR actual_cost >= 0),
    notes text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Suggested split of money received. Suggestions only: accepting one records
-- the household's decision; it moves no money.
CREATE TABLE IF NOT EXISTS public.ff_allocations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    amount numeric(14,2) NOT NULL CHECK (amount > 0),
    received_on date NOT NULL DEFAULT CURRENT_DATE,
    source text,
    suggested jsonb NOT NULL,
    final jsonb,
    status text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested', 'accepted', 'adjusted', 'rejected')),
    decided_by uuid,
    decided_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Assistant conversations (shared by the household).
CREATE TABLE IF NOT EXISTS public.ff_conversations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    title text,
    state jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ff_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id uuid NOT NULL REFERENCES public.ff_conversations(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('user', 'assistant')),
    content text NOT NULL,
    data jsonb,
    via text NOT NULL DEFAULT 'text' CHECK (via IN ('text', 'voice')),
    user_id uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ff_messages_conversation_idx ON public.ff_messages(conversation_id, created_at);

-- Changes the assistant proposes. Nothing is written until a member confirms.
CREATE TABLE IF NOT EXISTS public.ff_pending_actions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid NOT NULL REFERENCES public.ff_households(id) ON DELETE CASCADE,
    conversation_id uuid REFERENCES public.ff_conversations(id) ON DELETE SET NULL,
    kind text NOT NULL,
    payload jsonb NOT NULL,
    summary text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired')),
    proposed_via text NOT NULL DEFAULT 'text' CHECK (proposed_via IN ('text', 'voice')),
    decided_by uuid,
    decided_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ff_households ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_income_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_obligations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_grocery_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_grocery_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_grocery_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_grocery_list_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_baby_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ff_pending_actions ENABLE ROW LEVEL SECURITY;

COMMIT;
