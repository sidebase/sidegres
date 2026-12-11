// Creates the data directory behind an upgrade fixture with whatever PGlite resolves next to this file.
// Copy it into a directory with the old PGlite installed, run `node makeDataDir.mjs <dataDir>`, then `tar -czf <major>.tgz -C <dataDir> .`
import process from 'node:process'
import { PGlite } from '@electric-sql/pglite'

const [dataDir] = process.argv.slice(2)
if (!dataDir) {
  process.stderr.write('usage: node makeDataDir.mjs <dataDir>\n')
  process.exit(2)
}

async function main() {
  const pg = new PGlite(dataDir)
  await pg.exec(`
  CREATE TYPE mood AS ENUM ('calm', 'busy', 'away');
  CREATE SEQUENCE ticket_seq START 100;
  CREATE TABLE author (
    id serial PRIMARY KEY,
    name text NOT NULL,
    mood mood NOT NULL DEFAULT 'calm'
  );
  CREATE TABLE note (
    id bigint PRIMARY KEY DEFAULT nextval('ticket_seq'),
    author_id integer NOT NULL REFERENCES author (id),
    body text,
    created_at timestamptz NOT NULL DEFAULT '2024-05-01 12:00:00+00'
  );
  INSERT INTO author (name, mood) VALUES ('Ada', 'busy'), ('Linus', 'calm'), ('Grace', 'away');
  INSERT INTO note (author_id, body) VALUES (1, 'first'), (1, 'second'), (2, NULL), (3, 'it''s quoted'), (3, 'last');
  `)
  const { rows } = await pg.query('SHOW server_version')
  process.stdout.write(`${JSON.stringify(rows[0])}\n`)
  await pg.close()
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error
    ? error.stack ?? error.message
    : String(error)}\n`)
  process.exitCode = 1
})
