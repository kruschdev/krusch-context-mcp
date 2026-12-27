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

-- 1. Episodic memory sync_uuid column + partial unique index + cursor index
ALTER TABLE ide_agent_memory
    ADD COLUMN IF NOT EXISTS sync_uuid VARCHAR(64);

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
