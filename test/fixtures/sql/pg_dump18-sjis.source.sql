-- Source of pg_dump18-sjis.sql: run in a UTF8 database, then `pg_dump --no-owner --no-privileges --inserts --encoding=SJIS sjis`.
CREATE TABLE words (id int PRIMARY KEY, word text NOT NULL);
INSERT INTO words VALUES (1, '日本語'), (2, 'ｶﾀｶﾅ'), (3, '表示'), (4, 'ascii');
