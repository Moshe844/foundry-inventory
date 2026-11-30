-- Evidence reviews are distinct from provider invoices and customer allocations.
CREATE TABLE commercial_infrastructure_reviews (
 id text PRIMARY KEY,
 actor_account_id text REFERENCES accounts(id) ON DELETE SET NULL,
 status text NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','VERIFIED','SUPERSEDED')),
 snapshot jsonb NOT NULL,
 evidence_hash text NOT NULL,
 validation jsonb NOT NULL,
 reason text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 verified_at timestamptz,
 valid_until timestamptz NOT NULL
);
CREATE INDEX commercial_infrastructure_reviews_latest ON commercial_infrastructure_reviews(created_at DESC,id DESC);
