-- Additive history: never replace a paid subscription or rewrite old prices.
CREATE TABLE commercial_plan_price_bindings (
 stripe_price_id TEXT PRIMARY KEY,
 plan_id TEXT NOT NULL REFERENCES commercial_plans(id),
 plan_version_id TEXT NOT NULL REFERENCES commercial_plan_versions(id),
 billing_interval TEXT NOT NULL CHECK(billing_interval IN ('MONTHLY','ANNUAL')),
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0),
 currency TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE commercial_wholesale_trials (
 account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
 plan_id TEXT NOT NULL REFERENCES commercial_plans(id),
 plan_version_id TEXT NOT NULL REFERENCES commercial_plan_versions(id),
 workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
 started_at TIMESTAMPTZ NOT NULL,
 ends_at TIMESTAMPTZ NOT NULL,
 initial_ai_credits BIGINT NOT NULL CHECK(initial_ai_credits=500),
 converted_at TIMESTAMPTZ,
 CHECK(ends_at=started_at+interval '336 hours')
);
