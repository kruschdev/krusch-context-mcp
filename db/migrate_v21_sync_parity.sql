-- ==============================================================================
-- Krusch Context MCP v2.1: Idempotent Dual-Mode Sync Parity Migration
-- ==============================================================================
-- Safely upgrades existing PostgreSQL schemas to support:
--   1. Per-project idempotent memory sync keys (sync_uuid)
--   2. Paginated cursor pulls (project, updated_at, id)
--   3. Multi-tenant per-project nugget uniqueness (COALESCE(project, ''), key)
--
-- Safe to run repeatedly on live or freshly initialized databases.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

SET LOCAL timezone = 'UTC';

-- 1. Episodic memory parity columns (updated_at, invalidated_reason, provenance, sync_uuid)
ALTER TABLE ide_agent_memory
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS invalidated_reason TEXT,
    ADD COLUMN IF NOT EXISTS provenance JSONB,
    ADD COLUMN IF NOT EXISTS sync_uuid VARCHAR(64);

UPDATE ide_agent_memory
   SET updated_at = COALESCE(created_at, CURRENT_TIMESTAMP)
 WHERE updated_at IS NULL;

ALTER TABLE ide_agent_memory
    ALTER COLUMN updated_at SET DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_memory_project_sync_uuid
    ON ide_agent_memory (COALESCE(project, ''), sync_uuid)
    WHERE sync_uuid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_memory_project_updated
    ON ide_agent_memory (project, updated_at, id);

-- 2. Replace legacy global UNIQUE(key) constraint on ide_agent_nuggets with
--    project-scoped unique expression index (COALESCE(project, ''), key).
ALTER TABLE ide_agent_nuggets
    DROP CONSTRAINT IF EXISTS ide_agent_nuggets_key_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_nuggets_project_key
    ON ide_agent_nuggets (COALESCE(project, ''), key);

COMMIT;
