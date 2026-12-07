-- Acquisition policy only: leave existing subscription/trial rows, immutable
-- purchased plan versions and credit grants untouched.
UPDATE commercial_plans
SET trial_days = 0, updated_at = now()
WHERE id IN (SELECT plan_id FROM commercial_plan_versions
             WHERE status = 'ACTIVE'
               AND configuration->>'wholesaleOfferId' LIKE 'wholesale-launch-%')
  AND trial_days <> 0;
