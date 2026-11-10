-- =====================================================================
-- 0517_change_control_extensions.sql: Change control and Google Drive (schema 516 -> 517)
-- =====================================================================
-- Two more official extensions (516 made Reviews, Inspection and Supply chain ones; plan:
-- .cursor/plans/official-extensions.plan.md and core-minimal-extensions.plan.md):
--
--   blueplm.change-control   ECOs and deviations: the eco, deviations modules, and the eco,
--                            eco_checklist_item, eco_checklist_activity, eco_gate_approval, file_eco,
--                            deviation and file_deviation tables, guarded like 516's.
--   blueplm.google-drive     the google-drive module (desktop only). No tables.
--
-- trg_official_extension_guard() now finds a row's organization through its parent when the row has
-- no org_id of its own (an ECO, a deviation, a supplier, a review or a file), so one function guards
-- every table. Unchanged otherwise: signed-in callers' direct writes only, never a delete, never a
-- write from another trigger or a server caller.

-- ===========================================
-- 1. The extensions the server knows
-- ===========================================
-- Keep in step with OFFICIAL_EXTENSIONS in src/lib/officialExtensions/manifest.ts.
CREATE OR REPLACE FUNCTION official_extension_list_dependencies()
RETURNS TABLE (extension_id TEXT, needs TEXT[])
LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
  VALUES ('blueplm.reviews'::text, ARRAY[]::text[]),
         ('blueplm.inspection'::text, ARRAY[]::text[]),
         ('blueplm.supply-chain'::text, ARRAY[]::text[]),
         ('blueplm.change-control'::text, ARRAY[]::text[]),
         ('blueplm.google-drive'::text, ARRAY[]::text[]);
$$;

-- ===========================================
-- 2. The guard, for rows without an org_id
-- ===========================================
CREATE OR REPLACE FUNCTION trg_official_extension_guard()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_extension TEXT := TG_ARGV[0];
  v_row JSONB := to_jsonb(NEW);
  v_org_id UUID;
BEGIN
  IF auth.uid() IS NULL OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'file_comment' THEN
    -- A comment is Reviews' only when it names a review, and only a new link is refused.
    IF NEW.review_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.review_id IS NOT DISTINCT FROM NEW.review_id) THEN
      RETURN NEW;
    END IF;
    SELECT r.org_id INTO v_org_id FROM review r WHERE r.id = NEW.review_id;
  ELSIF v_row ? 'org_id' THEN
    v_org_id := (v_row ->> 'org_id')::uuid;
  ELSIF v_row ? 'eco_id' THEN
    SELECT e.org_id INTO v_org_id FROM eco e WHERE e.id = (v_row ->> 'eco_id')::uuid;
  ELSIF v_row ? 'deviation_id' THEN
    SELECT d.org_id INTO v_org_id FROM deviation d WHERE d.id = (v_row ->> 'deviation_id')::uuid;
  ELSIF v_row ? 'supplier_id' THEN
    SELECT s.org_id INTO v_org_id FROM supplier s WHERE s.id = (v_row ->> 'supplier_id')::uuid;
  ELSIF v_row ? 'review_id' THEN
    SELECT r.org_id INTO v_org_id FROM review r WHERE r.id = (v_row ->> 'review_id')::uuid;
  ELSIF v_row ? 'file_id' THEN
    SELECT f.org_id INTO v_org_id FROM file f WHERE f.id = (v_row ->> 'file_id')::uuid;
  END IF;

  IF v_org_id IS NOT NULL AND NOT is_org_extension_installed(v_org_id, v_extension) THEN
    RAISE EXCEPTION '% is not installed for this organization', v_extension
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'EXTENSION_NOT_INSTALLED';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION trg_official_extension_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_eco_extension_guard ON eco;
CREATE TRIGGER trg_eco_extension_guard BEFORE INSERT OR UPDATE ON eco
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');
DROP TRIGGER IF EXISTS trg_eco_checklist_item_extension_guard ON eco_checklist_item;
CREATE TRIGGER trg_eco_checklist_item_extension_guard BEFORE INSERT OR UPDATE ON eco_checklist_item
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');
DROP TRIGGER IF EXISTS trg_eco_checklist_activity_extension_guard ON eco_checklist_activity;
CREATE TRIGGER trg_eco_checklist_activity_extension_guard BEFORE INSERT OR UPDATE ON eco_checklist_activity
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');
DROP TRIGGER IF EXISTS trg_eco_gate_approval_extension_guard ON eco_gate_approval;
CREATE TRIGGER trg_eco_gate_approval_extension_guard BEFORE INSERT OR UPDATE ON eco_gate_approval
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');
DROP TRIGGER IF EXISTS trg_file_eco_extension_guard ON file_eco;
CREATE TRIGGER trg_file_eco_extension_guard BEFORE INSERT OR UPDATE ON file_eco
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');
DROP TRIGGER IF EXISTS trg_deviation_extension_guard ON deviation;
CREATE TRIGGER trg_deviation_extension_guard BEFORE INSERT OR UPDATE ON deviation
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');
DROP TRIGGER IF EXISTS trg_file_deviation_extension_guard ON file_deviation;
CREATE TRIGGER trg_file_deviation_extension_guard BEFORE INSERT OR UPDATE ON file_deviation
  FOR EACH ROW EXECUTE FUNCTION trg_official_extension_guard('blueplm.change-control');

-- ===========================================
-- 3. can_access_module(): the new extensions' modules
-- ===========================================
-- Migration 516's function with eco, deviations and google-drive added to the CASE.

CREATE OR REPLACE FUNCTION can_access_module(
  p_module_id TEXT,
  p_user_id UUID DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID;
  v_org_id UUID;
  v_extension TEXT;
BEGIN
  IF auth.uid() IS NOT NULL AND p_user_id IS NOT NULL AND p_user_id <> auth.uid() THEN
    RAISE EXCEPTION 'can_access_module answers for the calling user only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_user_id := COALESCE(p_user_id, auth.uid());
  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT org_id INTO v_org_id FROM app_user WHERE id = v_user_id;
  IF v_org_id IS NULL THEN
    RETURN false;
  END IF;

  -- Schemas 516-517: the modules official extensions add (manifest `contributes.modules`).
  -- Not 'reviews': the Reviews view also holds workflow gate approvals, which are core.
  v_extension := CASE p_module_id
    WHEN 'orders' THEN 'blueplm.supply-chain'
    WHEN 'supplier-database' THEN 'blueplm.supply-chain'
    WHEN 'supplier-portal' THEN 'blueplm.supply-chain'
    WHEN 'eco' THEN 'blueplm.change-control'
    WHEN 'deviations' THEN 'blueplm.change-control'
    WHEN 'google-drive' THEN 'blueplm.google-drive'
  END;
  IF v_extension IS NOT NULL AND NOT is_org_extension_installed(v_org_id, v_extension) THEN
    RETURN false;
  END IF;

  IF is_org_admin(v_user_id) THEN
    RETURN true;
  END IF;

  -- Unrestricted until an admin adds a subject
  IF NOT EXISTS (
    SELECT 1 FROM module_access ma
    WHERE ma.org_id = v_org_id AND ma.module_id = p_module_id
  ) THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM module_access ma
    WHERE ma.org_id = v_org_id
      AND ma.module_id = p_module_id
      AND ma.user_id = v_user_id
  ) OR EXISTS (
    SELECT 1 FROM module_access ma
    JOIN team_member tm ON tm.team_id = ma.team_id
    WHERE ma.org_id = v_org_id
      AND ma.module_id = p_module_id
      AND tm.user_id = v_user_id
  );
END;
$$;

-- ===========================================
-- Registration
-- ===========================================
-- The requirements are identifiers: sql_strip_noise() drops string literals before matching.
INSERT INTO schema_function_inventory (signature, module, release) VALUES
  ('trg_official_extension_guard()', 'core', 517)
ON CONFLICT (signature) DO UPDATE SET module = EXCLUDED.module, release = EXCLUDED.release;

INSERT INTO schema_manifest_entry (kind, name, module, probe, requires, since_version) VALUES
  ('function', 'official_extension_list_dependencies()', 'core', NULL, NULL, 517),
  ('function', 'trg_official_extension_guard()', 'core', NULL,
    'pg_trigger_depth && is_org_extension_installed && to_jsonb && deviation', 517),
  ('function', 'can_access_module(text,uuid)', 'core', NULL, 'is_org_extension_installed && module_access', 517)
ON CONFLICT (kind, name) DO UPDATE
  SET module = EXCLUDED.module, probe = EXCLUDED.probe, requires = EXCLUDED.requires,
      since_version = EXCLUDED.since_version;

-- ===========================================
-- Release
-- ===========================================
CREATE OR REPLACE FUNCTION schema_release_version() RETURNS INTEGER
LANGUAGE sql IMMUTABLE AS $$ SELECT 517 $$;
-- Must equal VERSION_DESCRIPTIONS[517] in src/lib/schemaVersion.ts.
CREATE OR REPLACE FUNCTION schema_release_description() RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$ SELECT
  'Change control (ECOs, deviations) and Google Drive are official extensions, installed or uninstalled '
  'per organization like Reviews, Inspection and Supply chain. While Change control is uninstalled, a '
  'signed-in caller''s direct writes to the ECO and deviation tables are refused (EXTENSION_NOT_INSTALLED) '
  'and can_access_module() closes eco and deviations; nothing is deleted.'
$$;
