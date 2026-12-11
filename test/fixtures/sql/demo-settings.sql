BEGIN;
CREATE TABLE IF NOT EXISTS seed_params (target_date text);
INSERT INTO seed_params SELECT current_setting('demo.target_date', true);
COMMIT;
