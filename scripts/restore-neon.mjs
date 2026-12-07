// Restore do backup limpo (verum-otc-restore.sql) para um Postgres novo (Neon).
// Reaproveita o `pg` do projeto. Aplica as migracoes do repo e carrega os dados
// fazendo INSERT parametrizado (parseando o formato COPY texto do pg_dump).
//
// Uso (PowerShell):
//   $env:DATABASE_URL="postgresql://...neon.tech/neondb?sslmode=require"
//   node scripts/restore-neon.mjs
// Opcional: RESTORE_SQL=<caminho> (default ../verum-otc-restore.sql)
//           RESTORE_FORCE=1 para TRUNCATE antes (se o banco ja tiver dados).

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const MIGRATIONS_DIR = path.resolve(repo, 'db/migrations');
const SQL_FILE = process.env.RESTORE_SQL
  ? path.resolve(process.env.RESTORE_SQL)
  : path.resolve(repo, '..', 'verum-otc-restore.sql');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('ERRO: defina DATABASE_URL (a connection string do Neon).'); process.exit(1); }

// ---- formato COPY do pg_dump: \N = NULL; escapes \t \n \r \b \f \v \\ ----
function unescapeField(s) {
  if (s === '\\N') return null;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[++i];
      switch (n) {
        case 't': out += '\t'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'v': out += '\v'; break;
        case '\\': out += '\\'; break;
        default: out += n; // fallback literal
      }
    } else out += c;
  }
  return out;
}

// ---- parse dos blocos COPY public.<t> (cols) FROM stdin; ... \. ----
function parseCopyBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let cur = null;
  for (let raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (!cur) {
      const m = line.match(/^COPY (public\.[A-Za-z0-9_]+) \(([^)]*)\) FROM stdin;$/);
      if (m) cur = { table: m[1], cols: m[2].split(',').map(c => c.trim()), rows: [] };
    } else {
      if (line === '\\.') { blocks.push(cur); cur = null; }
      else cur.rows.push(line.split('\t').map(unescapeField));
    }
  }
  return blocks;
}

const ALL_TABLES = ['public.deals','public.deal_events','public.signatures','public.settlements',
  'public.nonces','public.mesa_invites','public.mesa_indexed_pricing','public.idempotency_keys',
  'public.portal_state','public.risk_events','public.audit_events'];

async function main() {
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
  const pg = await import('pg');
  const Pool = pg.Pool ?? pg.default.Pool;
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
    max: 1,
  });

  try {
    console.log('→ Conectando…');
    await pool.query('SELECT 1');

    console.log('→ Aplicando migracoes (db/migrations)…');
    for (const f of readdirSync(MIGRATIONS_DIR).filter(x => x.endsWith('.sql')).sort()) {
      process.stdout.write(`   ${f} … `);
      await pool.query(readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
      console.log('ok');
    }

    const existing = await pool.query('SELECT count(*)::int AS n FROM public.deals');
    if (existing.rows[0].n > 0) {
      if (process.env.RESTORE_FORCE === '1') {
        console.log(`→ RESTORE_FORCE=1: limpando ${existing.rows[0].n} deals + tabelas…`);
        await pool.query(`TRUNCATE ${ALL_TABLES.join(', ')} CASCADE`);
      } else {
        console.error(`\nABORTADO: public.deals ja tem ${existing.rows[0].n} linhas. ` +
          `Rode com RESTORE_FORCE=1 para TRUNCATE e recarregar.`);
        process.exit(2);
      }
    }

    console.log(`→ Lendo ${SQL_FILE}…`);
    const blocks = parseCopyBlocks(readFileSync(SQL_FILE, 'utf8'));
    // ordem FK-safe: deals antes dos dependentes (deal_events/signatures/settlements).
    const order = ALL_TABLES;
    blocks.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table));

    let total = 0;
    for (const b of blocks) {
      const colList = b.cols.map(c => `"${c}"`).join(',');
      const ph = b.cols.map((_, i) => `$${i + 1}`).join(',');
      const stmt = `INSERT INTO ${b.table} (${colList}) VALUES (${ph})`;
      await pool.query('BEGIN');
      try {
        for (const row of b.rows) await pool.query(stmt, row);
        await pool.query('COMMIT');
      } catch (e) { await pool.query('ROLLBACK'); throw new Error(`${b.table}: ${e.message}`); }
      console.log(`   ${b.table.padEnd(28)} ${String(b.rows.length).padStart(6)} linhas`);
      total += b.rows.length;
    }
    console.log(`\n✓ Restore concluido: ${total} linhas em ${blocks.length} tabelas.`);

    // verificacao rapida
    const chk = await pool.query(
      `SELECT (SELECT count(*) FROM public.deals) AS deals,
              (SELECT count(*) FROM public.deal_events) AS deal_events,
              (SELECT count(*) FROM public.signatures) AS signatures,
              (SELECT count(*) FROM public.settlements) AS settlements,
              (SELECT count(*) FROM public.audit_events) AS audit_events`);
    console.log('  verificacao:', chk.rows[0]);
  } finally {
    await pool.end();
  }
}

main().catch(e => { console.error('\nFALHOU:', e.message); process.exit(1); });
