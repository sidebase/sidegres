-- Source of pg_dump18-latin1.sql: run in a LATIN1 database (CREATE DATABASE latin TEMPLATE template0 ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C'), then `pg_dump --no-owner --no-privileges latin`.
CREATE TABLE people (id int PRIMARY KEY, name text NOT NULL, city text);
INSERT INTO people VALUES (1, 'Jürgen Müller', 'Köln'), (2, 'Ægir Ørsted', 'Århus'), (3, 'Françoise', 'Besançon'), (4, 'plain', NULL);
COMMENT ON TABLE people IS 'Grüße';
