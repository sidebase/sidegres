BEGIN;

WITH target AS (
  SELECT date_trunc('week', coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date))::date AS monday
), anchor AS (
  SELECT value::date AS monday FROM demo.meta WHERE key = 'anchor_date'
)
UPDATE demo.item SET due = due + (target.monday - anchor.monday)
FROM target, anchor;

UPDATE demo.meta
SET value = date_trunc('week', coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date))::date::text
WHERE key = 'anchor_date';

COMMIT;
