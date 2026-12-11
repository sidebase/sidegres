-- sidegres delta v1
-- baseline: @capture 2026-11-27T10:00:00.000Z
-- schema: {{schema}}
-- created: 2026-11-27T10:12:31.000Z by sidegres {{version}} (Postgres 18)
BEGIN;
SET LOCAL datestyle = 'ISO, YMD';
SET LOCAL intervalstyle = 'postgres';
SET LOCAL extra_float_digits = 1;
DELETE FROM ONLY "public"."tag" WHERE ctid = (SELECT ctid FROM ONLY "public"."tag" WHERE "label" = 'x' AND "weight" = '1' LIMIT 1);
DELETE FROM ONLY "public"."child" WHERE "id" = '11';
DELETE FROM ONLY "public"."parent" WHERE "id" = '2';
INSERT INTO "public"."parent" ("id", "name") VALUES ('3', 'three');
INSERT INTO "public"."child" ("id", "note", "parent_id") VALUES ('12', 'new', '3');
INSERT INTO "public"."tag" ("label", "weight") VALUES ('y', NULL);
UPDATE ONLY "public"."child" SET "note" = 'it''s
multi' WHERE "id" = '10';
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_catalog.setval('"public"."counter"', 7, true);
COMMIT;
