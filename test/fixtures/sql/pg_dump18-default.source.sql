-- Source of pg_dump18-default.sql: load into an empty Postgres 18 database,
-- then run `pg_dump -U postgres <database>` (pg_dump 18, default plain format).

CREATE TYPE role AS ENUM ('member', 'admin');

CREATE TABLE users (
  id serial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text,
  role role NOT NULL DEFAULT 'member',
  created_at timestamptz NOT NULL DEFAULT '2026-01-01 00:00:00+00'
);

CREATE TABLE posts (
  id serial PRIMARY KEY,
  author_id int NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title text NOT NULL,
  body text,
  meta jsonb NOT NULL DEFAULT '{}',
  payload bytea,
  updated_at timestamptz
);

CREATE TABLE tags (
  id serial PRIMARY KEY,
  label text NOT NULL UNIQUE
);

CREATE TABLE post_tags (
  post_id int NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  tag_id int NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, tag_id)
);

CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  -- semicolons; and 'quotes' in the body
  NEW.updated_at := '2026-01-02 00:00:00+00';
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER posts_touch BEFORE UPDATE ON posts
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE FUNCTION post_count(author int) RETURNS bigint LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT count(*) FROM posts WHERE author_id = author;
END;

CREATE TABLE audit (note text);

CREATE RULE tags_audit AS ON INSERT TO tags DO ALSO (
  INSERT INTO audit VALUES ('tag; added');
  INSERT INTO audit VALUES (NEW.label)
);

COMMENT ON TABLE posts IS 'Posts; it''s a "comment"';

INSERT INTO users (email, name, role) VALUES
  ('ada@example.com', 'Ada', 'admin'),
  ('bob@example.com', NULL, 'member'),
  ('cy@example.com', E'Tab\there; quote '' and backslash \\', 'member');

INSERT INTO posts (author_id, title, body, meta, payload) VALUES
  (1, 'First', E'line one\nline two\r\nwith \\N literal', '{"tags": ["a", "b"], "n": 1}', '\x00ff10'),
  (1, 'Second; with semicolon', NULL, '{}', NULL),
  (2, E'\\. not a terminator', E'\\.', '{"s": "back\\\\slash"}', '\x5c2e');

INSERT INTO tags (label) VALUES ('news'), ('ünïcode €');

INSERT INTO post_tags VALUES (1, 1), (1, 2), (3, 2);
