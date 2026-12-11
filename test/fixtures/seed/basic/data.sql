BEGIN;

INSERT INTO demo.meta (key, value) VALUES ('anchor_date', '2026-01-05');

INSERT INTO demo.item (id, due) VALUES
  (1, '2026-01-05'),
  (2, '2026-01-07'),
  (3, '2026-01-14');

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
