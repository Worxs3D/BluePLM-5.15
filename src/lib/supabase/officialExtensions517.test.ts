/**
 * supabase/migrations/0517_change_control_extensions.sql on real Postgres (PGlite), applied after
 * 0501-0516 to the 5.0 baseline as the migration runner applies them: it stamps 517; the server knows
 * exactly the app's official extensions; every table the manifests own is guarded; the guard finds the
 * organization of a row without an org_id through its parent (an ECO checklist item through its ECO);
 * and Change control's modules close with it.
 */
import type { PGlite } from '@electric-sql/pglite'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { OFFICIAL_EXTENSIONS } from '@/lib/officialExtensions'

import { checkNaming } from '../../../scripts/rename-5.0/namingRules.mjs'
import { inventory } from '../../../scripts/rename-5.0/schemaInventory.mjs'
import { actAs, actAsOwner, bootBaseline, MIGRATIONS, readSql, seed } from './testing/schemaDb'

const ORG_A = '00000000-0000-0000-0000-00000000000a'
const ADMIN = '00000000-0000-0000-0000-000000000001'
const ECO = '80000000-0000-0000-0000-000000000001'

const MIGRATION = '0517_change_control_extensions.sql'
const MIGRATION_FILES = [
  '0501_server_backups.sql',
  '0502_security_hardening.sql',
  '0503_vault_object_issues.sql',
  '0504_inspection_tables.sql',
  '0505_version_outputs.sql',
  '0506_inspection_report_types.sql',
  '0507_version_output_delete.sql',
  '0508_inspection_report_lineage.sql',
  '0509_release_versions.sql',
  '0510_inspection_working_copy_reports.sql',
  '0511_inspection_template_folder.sql',
  '0512_comment_resolve.sql',
  '0513_supply_orders.sql',
  '0514_review_comment_notify.sql',
  '0515_orders_followups.sql',
  '0516_official_extensions.sql',
  MIGRATION,
]

let db: PGlite

async function hintOf(user: string | null, sql: string, params: unknown[] = []): Promise<string | null> {
  if (user) await actAs(db, user)
  else await actAsOwner(db)
  try {
    await db.query(sql, params)
    return null
  } catch (e) {
    return (e as { hint?: string }).hint ?? (e instanceof Error ? e.message : String(e))
  }
}

async function setInstalled(id: string, installed: boolean): Promise<void> {
  await actAs(db, ADMIN)
  const r = await db.query<{ r: { success: boolean } }>('SELECT org_extension_set_installed($1, $2) AS r', [id, installed])
  expect(r.rows[0].r.success).toBe(true)
}

beforeAll(async () => {
  db = await bootBaseline()
  await actAsOwner(db)
  for (const m of MIGRATION_FILES) await db.exec(readSql(resolve(MIGRATIONS, m)))
  await seed(
    db,
    `
    INSERT INTO organization (id, name, slug) VALUES ('${ORG_A}', 'A', 'org-a');
    INSERT INTO app_user (id, email, org_id, role) VALUES ('${ADMIN}', 'admin@a.test', '${ORG_A}', 'admin');
    INSERT INTO eco (id, org_id, eco_number, title, created_by) VALUES ('${ECO}', '${ORG_A}', 'ECO-1', 'One', '${ADMIN}');
    `,
  )
}, 240_000)

afterAll(async () => {
  await db?.close()
})

describe('supabase/migrations/0517_change_control_extensions.sql', () => {
  it('follows the runner contract and stamps 517', async () => {
    const sql = readSql(resolve(MIGRATIONS, MIGRATION))
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im)
    expect(sql).toContain('LANGUAGE sql IMMUTABLE AS $$ SELECT 517 $$;')
    await actAsOwner(db)
    const r = await db.query<{ v: { stamped: boolean; version: number; problems: unknown[] } }>(
      'SELECT verify_and_stamp_schema() AS v',
    )
    expect(r.rows[0].v.problems).toEqual([])
    expect(r.rows[0].v).toMatchObject({ stamped: true, version: 517 })
  }, 600_000)

  it('follows the naming rules', () => {
    const inv = inventory([{ file: MIGRATION, text: readSql(resolve(MIGRATIONS, MIGRATION)) }])
    expect(checkNaming(inv).map((v) => `${v.kind} ${v.name}: ${v.rule}`)).toEqual([])
  })

  it('knows exactly the extensions of the app manifest, with the same dependencies', async () => {
    await actAsOwner(db)
    const r = await db.query<{ extension_id: string; needs: string[] }>(
      'SELECT extension_id, needs FROM official_extension_list_dependencies() ORDER BY extension_id',
    )
    const app = OFFICIAL_EXTENSIONS.map((m) => ({ extension_id: m.id, needs: [...m.dependencies.extensions] })).sort(
      (a, b) => a.extension_id.localeCompare(b.extension_id),
    )
    expect(r.rows).toEqual(app)
  })

  it('guards every table the manifests own, and no other', async () => {
    await actAsOwner(db)
    const r = await db.query<{ t: string }>(
      `SELECT c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
        JOIN pg_proc p ON p.oid = g.tgfoid WHERE p.proname = 'trg_official_extension_guard' ORDER BY 1`,
    )
    const owned = OFFICIAL_EXTENSIONS.flatMap((m) => [...m.schema.tables])
    expect(r.rows.map((x) => x.t)).toEqual([...owned, 'file_comment'].sort())
  })
})

describe('Change control while uninstalled', () => {
  beforeAll(async () => {
    // Clients write ECOs through policies and RPCs; this stands in for an RPC body (made after the
    // stamp test, which would flag it as unregistered).
    await actAsOwner(db)
    await db.exec(`
      CREATE FUNCTION test_add_checklist_item(p_eco uuid) RETURNS void
        LANGUAGE sql SECURITY DEFINER SET search_path = public
        AS $$ INSERT INTO eco_checklist_item (eco_id, phase_name, name) VALUES (p_eco, 'Design', 'Check') $$;
      GRANT EXECUTE ON FUNCTION test_add_checklist_item(uuid) TO authenticated;
    `)
  })

  it('takes a write to a table without org_id while installed', async () => {
    expect(await hintOf(ADMIN, 'SELECT test_add_checklist_item($1)', [ECO])).toBeNull()
  })

  it('refuses it once uninstalled, finding the organization through the ECO, and closes the modules', async () => {
    await setInstalled('blueplm.change-control', false)
    expect(await hintOf(ADMIN, 'SELECT test_add_checklist_item($1)', [ECO])).toBe('EXTENSION_NOT_INSTALLED')
    await actAs(db, ADMIN)
    const r = await db.query<{ eco: boolean; dev: boolean; files: boolean }>(
      `SELECT can_access_module('eco') AS eco, can_access_module('deviations') AS dev, can_access_module('explorer') AS files`,
    )
    expect(r.rows[0]).toEqual({ eco: false, dev: false, files: true })
  })

  it('takes it again after a reinstall', async () => {
    await setInstalled('blueplm.change-control', true)
    expect(await hintOf(ADMIN, 'SELECT test_add_checklist_item($1)', [ECO])).toBeNull()
  })
})
