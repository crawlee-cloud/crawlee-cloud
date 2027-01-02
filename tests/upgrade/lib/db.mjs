/**
 * Database side of the upgrade check: create/clone/drop databases, take a
 * normalized snapshot of every table and sequence, dump the schema, and
 * compare a pre-migration snapshot with a post-migration one against
 * intended-changes.json.
 */

import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { sha256, stableStringify } from './diff.mjs';

export function dbUrl(baseUrl, name) {
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

async function withClient(url, fn) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const ident = (name) => `"${name.replace(/"/g, '""')}"`;

export async function recreateDatabase(baseUrl, name, template) {
  await withClient(dbUrl(baseUrl, 'postgres'), async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
    await c.query(
      `CREATE DATABASE ${ident(name)}${template ? ` TEMPLATE ${ident(template)}` : ''}`
    );
  });
}

export async function dropDatabase(baseUrl, name) {
  await withClient(dbUrl(baseUrl, 'postgres'), (c) =>
    c.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`)
  );
}

export async function sql(url, text, params) {
  return withClient(url, (c) => c.query(text, params));
}

/**
 * Every base table of the public schema, rows keyed by primary key (or by
 * the whole row for a table without one), plus each sequence's state.
 * Values are read through to_jsonb with the session in UTC, so the same
 * data always gives the same JSON.
 */
export async function snapshot(url) {
  return withClient(url, async (c) => {
    await c.query(`SET TIME ZONE 'UTC'`);
    const tables = (
      await c.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
      )
    ).rows.map((r) => r.table_name);
    const out = { tables: {}, sequences: {} };
    for (const table of tables) {
      const pk = (
        await c.query(
          `SELECT a.attname FROM pg_index i
             JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
            WHERE i.indrelid = $1::regclass AND i.indisprimary
            ORDER BY array_position(i.indkey, a.attnum)`,
          [`public.${ident(table)}`]
        )
      ).rows.map((r) => r.attname);
      const columns = (
        await c.query(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
          [table]
        )
      ).rows.map((r) => r.column_name);
      const order = pk.length ? pk.map(ident).join(', ') : 'to_jsonb(t)::text';
      const rows = (
        await c.query(`SELECT to_jsonb(t) AS r FROM public.${ident(table)} t ORDER BY ${order}`)
      ).rows.map((r) => r.r);
      const byKey = {};
      for (const row of rows) {
        const key = pk.length
          ? pk.map((k) => String(row[k])).join('|')
          : sha256(stableStringify(row));
        byKey[key] = row;
      }
      out.tables[table] = {
        pk,
        columns,
        rowCount: rows.length,
        hash: sha256(stableStringify(rows)),
        rows: byKey,
      };
    }
    const seqs = (
      await c.query(
        `SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`
      )
    ).rows.map((r) => r.sequencename);
    for (const s of seqs) {
      const r = (await c.query(`SELECT last_value, is_called FROM public.${ident(s)}`)).rows[0];
      out.sequences[s] = { lastValue: String(r.last_value), isCalled: r.is_called };
    }
    return out;
  });
}

/** Per-table summary (row count + content hash), for logs and artifacts. */
export function summarize(snap) {
  return Object.fromEntries(
    Object.entries(snap.tables).map(([t, v]) => [t, { rowCount: v.rowCount, hash: v.hash }])
  );
}

/**
 * `pg_dump --schema-only`, normalized: comments, blank lines and the
 * per-dump random `\restrict` key (pg_dump >= 16.10) are dropped, so two
 * dumps of the same schema are byte-identical.
 */
export function schemaDump(url, pgDump = process.env.PG_DUMP || 'pg_dump') {
  const raw = execFileSync(pgDump, ['--schema-only', '--no-owner', '--no-privileges', url], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return raw
    .split('\n')
    .filter((l) => !l.startsWith('--') && !/^\\(un)?restrict /.test(l) && l.trim() !== '')
    .join('\n');
}

/**
 * Compares the data before (`a`) and after (`b`) the migration. Every
 * difference must be explained by an entry of `intended` (the `changes`
 * array of intended-changes.json):
 *
 *   { "table": "t", "kind": "table-added" }            new table (rows allowed)
 *   { "table": "t", "column": "c", "kind": "column-added", "existingRows": null }
 *       new column; with `existingRows`, every pre-existing row must hold it
 *   { "table": "t", "column": "c", "kind": "values-changed" }
 *   { "table": "t", "kind": "rows-added" }
 *   { "sequence": "s", "kind": "sequence-changed" }
 *
 * Lost tables, columns and rows are never explainable. Returns
 * `{ problems, stale }`: unexplained differences and entries that matched
 * nothing.
 */
export function compareMigration(a, b, intended) {
  const used = new Set();
  const problems = [];
  const find = (pred) => {
    const i = intended.findIndex(pred);
    if (i !== -1) used.add(i);
    return i === -1 ? null : intended[i];
  };

  for (const [table, before] of Object.entries(a.tables)) {
    const after = b.tables[table];
    if (!after) {
      problems.push(`table ${table} was dropped (${before.rowCount} rows lost)`);
      continue;
    }
    for (const col of before.columns) {
      if (!after.columns.includes(col)) problems.push(`column ${table}.${col} was dropped`);
    }
    for (const col of after.columns.filter((c) => !before.columns.includes(c))) {
      const e = find((x) => x.kind === 'column-added' && x.table === table && x.column === col);
      if (!e) {
        problems.push(`column ${table}.${col} was added (not in intended-changes.json)`);
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(e, 'existingRows')) {
        for (const [key, row] of Object.entries(after.rows)) {
          if (before.rows[key] && stableStringify(row[col]) !== stableStringify(e.existingRows)) {
            problems.push(
              `${table}[${key}].${col} is ${JSON.stringify(row[col])} on an existing row, ` +
                `intended-changes.json says ${JSON.stringify(e.existingRows)}`
            );
          }
        }
      }
    }
    for (const [key, row] of Object.entries(before.rows)) {
      const next = after.rows[key];
      if (!next) {
        problems.push(`row ${table}[${key}] was lost`);
        continue;
      }
      for (const col of before.columns) {
        if (!after.columns.includes(col)) continue;
        if (stableStringify(row[col]) === stableStringify(next[col])) continue;
        const e = find((x) => x.kind === 'values-changed' && x.table === table && x.column === col);
        if (!e) {
          problems.push(
            `${table}[${key}].${col} changed: ${JSON.stringify(row[col])} -> ${JSON.stringify(next[col])}`
          );
        }
      }
    }
    const added = Object.keys(after.rows).filter((k) => !before.rows[k]);
    if (added.length && !find((x) => x.kind === 'rows-added' && x.table === table)) {
      problems.push(`${added.length} row(s) added to ${table}: ${added.slice(0, 5).join(', ')}`);
    }
  }
  for (const table of Object.keys(b.tables).filter((t) => !a.tables[t])) {
    if (!find((x) => x.kind === 'table-added' && x.table === table)) {
      problems.push(`table ${table} was added (not in intended-changes.json)`);
    }
  }
  for (const [s, v] of Object.entries(a.sequences)) {
    const w = b.sequences[s];
    if (!w) problems.push(`sequence ${s} was dropped`);
    else if (stableStringify(v) !== stableStringify(w)) {
      if (!find((x) => x.kind === 'sequence-changed' && x.sequence === s)) {
        problems.push(`sequence ${s} changed: ${JSON.stringify(v)} -> ${JSON.stringify(w)}`);
      }
    }
  }
  const stale = intended.filter((_, i) => !used.has(i));
  return { problems, stale };
}

/** Exact equality of two snapshots (idempotency check). */
export function compareExact(a, b) {
  const problems = [];
  const tables = new Set([...Object.keys(a.tables), ...Object.keys(b.tables)]);
  for (const t of [...tables].sort()) {
    const x = a.tables[t];
    const y = b.tables[t];
    if (!x || !y) problems.push(`table ${t} ${x ? 'disappeared' : 'appeared'}`);
    else if (x.hash !== y.hash || stableStringify(x.columns) !== stableStringify(y.columns)) {
      const keys = new Set([...Object.keys(x.rows), ...Object.keys(y.rows)]);
      const changed = [...keys].filter(
        (k) => stableStringify(x.rows[k]) !== stableStringify(y.rows[k])
      );
      problems.push(`table ${t} changed (rows: ${changed.slice(0, 5).join(', ') || 'columns'})`);
    }
  }
  if (stableStringify(a.sequences) !== stableStringify(b.sequences)) {
    problems.push('sequence state changed');
  }
  return problems;
}
