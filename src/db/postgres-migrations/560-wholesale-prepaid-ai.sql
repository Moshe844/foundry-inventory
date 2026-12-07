-- New optional purchases only. Historical packs, purchases and grants are intact.
-- Reserve 1.5 cents per credit plus 10% for failures, within 30% of pack revenue.
INSERT INTO commercial_usage_packs(id,category,version,units,amount_minor,currency,status,expires_months,
 provider_cost_budget_minor,conservative_cost_per_credit_minor,cost_model_key,cost_budget_source,
 approved_model_rate_ceiling,max_provider_cost_share,credit_unit_scale,allocation_scope)
SELECT v.id,'ai_work_credits',5,v.units,v.amount,'USD','APPROVED',12,
 v.units*1.65,1.5,p.cost_model_key,
 'December 7 wholesale prepaid offer: conservative 1.5 cents/credit plus 10% failure reserve; maximum provider share 30%.',
 p.approved_model_rate_ceiling,0.30,p.credit_unit_scale,'ACCOUNT'
FROM commercial_usage_packs p CROSS JOIN (VALUES
 ('ai-500-v5',500,2900),('ai-2500-v5',2500,14900),('ai-10000-v5',10000,59900)
) v(id,units,amount) WHERE p.id='ai-2500-v4';
-- Live prices remain unset until independently verified before publication.
-- Verified December 7 public standard short-context GPT-6.1 Sol rates.
-- Native wire-policy.js restricts cache TTL to 30m. Existing internal cache
-- operation names use the verified 30m-write price ($2.50 / million tokens).
-- No model, processing tier, API credential or inference access is enabled.
INSERT INTO commercial_cost_rates(id,provider,model,provider_version,operation,unit,cost_per_unit_minor,currency,
 effective_from,source,pricing_basis,confidence)
SELECT 'wholesale-native-20261207:'||v.operation,'openai','gpt-6.1-sol','responses-2026-10-11',v.operation,'token',v.dollars/10000,'USD',
 '2026-12-07T00:00:00Z','https://developers.openai.com/api/docs/pricing — standard short context; 30m maximum cache TTL','VERIFIED_PUBLIC','HIGH'
FROM (VALUES('model_input',2.0),('model_output',10.0),('cache_write_5m',2.5),('cache_write_1h',2.5),('cache_read',0.1)) v(operation,dollars);
-- Snapshot already verified native prices as well as the existing Claude
-- ceilings. A deployment without native evidence remains unable to sell packs.
UPDATE commercial_usage_packs SET approved_model_rate_ceiling=approved_model_rate_ceiling||coalesce((
 SELECT jsonb_object_agg(r.rate_key,r.rates) FROM (
  SELECT provider||'/'||model||'/'||provider_version rate_key,jsonb_object_agg(operation,cost_per_unit_minor) rates FROM (
   SELECT DISTINCT ON(provider,model,provider_version,operation) provider,model,provider_version,operation,cost_per_unit_minor
   FROM commercial_cost_rates WHERE provider='openai' AND unit='token' AND pricing_basis IN('VERIFIED_PUBLIC','VERIFIED_CONTRACT')
    AND operation IN('model_input','cache_write_1h','model_output') AND effective_from<=now()
    AND (effective_until IS NULL OR effective_until>now())
   ORDER BY provider,model,provider_version,operation,effective_from DESC
  ) costs GROUP BY provider,model,provider_version HAVING count(*)=3
 ) r),'{}'::jsonb) WHERE category='ai_work_credits' AND version=5;
