CREATE SCHEMA demo;

CREATE TABLE demo.item (
  id integer PRIMARY KEY,
  due date NOT NULL
);

CREATE TABLE demo.meta (
  key text PRIMARY KEY,
  value text NOT NULL
);
