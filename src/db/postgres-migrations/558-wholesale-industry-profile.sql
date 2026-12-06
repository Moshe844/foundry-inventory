-- Optional presentation profile; existing inventory and subscription terms stay intact.
ALTER TABLE workspace_company_profiles ADD COLUMN industry_key TEXT
 CHECK(industry_key IN ('packaging','hardware','wholesale'));
