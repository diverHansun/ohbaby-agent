import type { MigrationDefinition } from "./types.js";

export const INITIAL_MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: "001_initial",
    sql: `
      CREATE TABLE IF NOT EXISTS session (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_root TEXT NOT NULL,
        agent TEXT,
        parent_id TEXT,
        title TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER,
        data TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_session_project_updated ON session(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_session_parent ON session(parent_id);

      CREATE TABLE IF NOT EXISTS message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        agent TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_message_session_time ON message(session_id, created_at);

      CREATE TABLE IF NOT EXISTS part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        order_index INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY (message_id, session_id)
          REFERENCES message(id, session_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_part_message ON part(message_id, order_index);
      CREATE INDEX IF NOT EXISTS idx_part_session ON part(session_id);

      CREATE TABLE IF NOT EXISTS run_ledger (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        error TEXT,
        UNIQUE (run_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_run_ledger_session ON run_ledger(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_run_ledger_status ON run_ledger(status);

      CREATE TABLE IF NOT EXISTS snapshot_checkpoint (
        checkpoint_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        run_id TEXT,
        turn_id TEXT NOT NULL,
        workdir TEXT NOT NULL,
        workspace_source TEXT,
        message_cursor_before TEXT,
        message_cursor_after TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id, session_id)
          REFERENCES run_ledger(run_id, session_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_snapshot_session ON snapshot_checkpoint(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_snapshot_run_turn ON snapshot_checkpoint(session_id, run_id, turn_id);

      CREATE TABLE IF NOT EXISTS snapshot_patch (
        patch_id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL REFERENCES snapshot_checkpoint(checkpoint_id) ON DELETE CASCADE,
        artifact_path TEXT,
        file_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

    `,
  },
  {
    version: "002_part_order_unique",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS idx_part_message_order_unique
        ON part(message_id, order_index);
    `,
  },
  {
    version: "003_app_state",
    sql: `
      CREATE TABLE IF NOT EXISTS app_state (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );
    `,
  },
  {
    version: "004_drop_scheduler_job",
    sql: `
      DROP TABLE IF EXISTS scheduler_job;
    `,
  },
  {
    version: "005_snapshot_git_sidecar",
    sql: `
      CREATE TABLE IF NOT EXISTS snapshot_checkpoint (
        checkpoint_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        run_id TEXT,
        turn_id TEXT NOT NULL,
        workdir TEXT NOT NULL,
        workspace_source TEXT,
        message_cursor_before TEXT,
        message_cursor_after TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (run_id, session_id)
          REFERENCES run_ledger(run_id, session_id)
          ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_snapshot_session ON snapshot_checkpoint(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_snapshot_run_turn ON snapshot_checkpoint(session_id, run_id, turn_id);

      CREATE TABLE IF NOT EXISTS snapshot_patch (
        patch_id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL REFERENCES snapshot_checkpoint(checkpoint_id) ON DELETE CASCADE,
        artifact_path TEXT,
        file_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      ALTER TABLE snapshot_checkpoint ADD COLUMN pre_tree_ref TEXT;
      ALTER TABLE snapshot_patch ADD COLUMN post_tree_ref TEXT;
    `,
  },
  {
    version: "006_run_owner",
    sql: `
      CREATE TABLE IF NOT EXISTS run_ledger (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        error TEXT,
        UNIQUE (run_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_run_ledger_session ON run_ledger(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_run_ledger_status ON run_ledger(status);

      CREATE TABLE IF NOT EXISTS app_state (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      );

      ALTER TABLE run_ledger ADD COLUMN owner_id TEXT;
      ALTER TABLE run_ledger ADD COLUMN owner_pid INTEGER;

      DELETE FROM app_state
        WHERE scope = 'global' AND key = 'persistentUiBackendLease';
    `,
  },
  {
    version: "007_goal_record",
    sql: `
      CREATE TABLE IF NOT EXISTS goal_record (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
    `,
  },
  {
    version: "008_subagent_instance",
    sql: `
      CREATE TABLE IF NOT EXISTS subagent_instance (
        subagent_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        context_scope_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        name TEXT,
        description TEXT,
        initial_prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        output TEXT,
        error TEXT,
        pending_queue TEXT NOT NULL DEFAULT '[]',
        current_run_id TEXT,
        last_run_id TEXT,
        timeout_ms INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        interrupted_at INTEGER,
        closed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_subagent_instance_parent
        ON subagent_instance(parent_session_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_subagent_instance_status
        ON subagent_instance(status);
      CREATE INDEX IF NOT EXISTS idx_subagent_instance_session
        ON subagent_instance(session_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_subagent_instance_scope
        ON subagent_instance(session_id, context_scope_id);
    `,
  },
  {
    version: "009_run_ledger_context_scope",
    sql: `
      ALTER TABLE run_ledger ADD COLUMN context_scope_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_run_ledger_session_scope_status
        ON run_ledger(session_id, context_scope_id, status, created_at);
    `,
  },
  {
    version: "010_message_context_scope",
    sql: `
      CREATE TABLE IF NOT EXISTS message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        agent TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (id, session_id)
      );

      ALTER TABLE message ADD COLUMN context_scope_id TEXT;

      UPDATE message
        SET context_scope_id = json_extract(data, '$.contextScopeId')
        WHERE json_valid(data)
          AND json_extract(data, '$.contextScopeId') IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_message_session_scope_time
        ON message(session_id, context_scope_id, created_at);
    `,
  },
  {
    version: "011_subagent_instance_owner",
    sql: `
      CREATE TABLE IF NOT EXISTS subagent_instance (
        subagent_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        context_scope_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        name TEXT,
        description TEXT,
        initial_prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        output TEXT,
        error TEXT,
        pending_queue TEXT NOT NULL DEFAULT '[]',
        current_run_id TEXT,
        last_run_id TEXT,
        timeout_ms INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        interrupted_at INTEGER,
        closed_at INTEGER
      );

      ALTER TABLE subagent_instance ADD COLUMN owner_id TEXT;
      ALTER TABLE subagent_instance ADD COLUMN owner_pid INTEGER;

      CREATE INDEX IF NOT EXISTS idx_subagent_instance_owner_status
        ON subagent_instance(owner_id, owner_pid, status, updated_at);
    `,
  },
  {
    version: "012_subagent_instance_current_input",
    sql: `
      ALTER TABLE subagent_instance ADD COLUMN current_input TEXT;
    `,
  },
  {
    version: "013_workspace_registry",
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_registry (
        scope_key TEXT PRIMARY KEY,
        visibility TEXT NOT NULL CHECK (visibility IN ('visible', 'hidden')),
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_opened_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_registry_position
        ON workspace_registry(position);
    `,
  },
  {
    version: "014_prompt_submission",
    sql: `
      CREATE TABLE IF NOT EXISTS prompt_submission (
        prompt_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        user_message_id TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN (
            'queued', 'starting', 'running',
            'succeeded', 'failed', 'cancelled', 'interrupted'
          )
        ),
        run_id TEXT,
        owner_id TEXT,
        owner_pid INTEGER,
        error_data TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_prompt_submission_scope_status_order
        ON prompt_submission(scope_key, status, created_at, prompt_id);
      CREATE INDEX IF NOT EXISTS idx_prompt_submission_session_status_order
        ON prompt_submission(session_id, status, created_at, prompt_id);

      ALTER TABLE run_ledger ADD COLUMN error_data TEXT;
    `,
  },
  {
    version: "015_prompt_submission_idempotency_lease",
    sql: `
      ALTER TABLE prompt_submission
        ADD COLUMN client_request_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE prompt_submission ADD COLUMN edit_lease_id TEXT;
      ALTER TABLE prompt_submission ADD COLUMN edit_lease_owner_id TEXT;
      ALTER TABLE prompt_submission ADD COLUMN edit_lease_expires_at INTEGER;

      UPDATE prompt_submission
      SET client_request_id = 'legacy:' || prompt_id
      WHERE client_request_id = '';

      CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_submission_scope_client_request
        ON prompt_submission(scope_key, client_request_id)
        WHERE client_request_id <> '';
    `,
  },
  {
    version: "016_prompt_submission_reasoning",
    sql: `ALTER TABLE prompt_submission ADD COLUMN reasoning_data TEXT;`,
  },
  {
    version: "017_message_recovery_pages",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_message_session_page
        ON message(session_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_message_session_scope_page
        ON message(session_id, context_scope_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_message_session_run_page
        ON message(session_id, json_extract(data, '$.runId'), created_at, id);
    `,
  },
  {
    version: "018_subagent_execution",
    sql: `
      CREATE TABLE subagent_execution (
        execution_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        requester_scope_id TEXT NOT NULL,
        requester_run_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        root_run_id TEXT NOT NULL,
        root_prompt_id TEXT,
        subagent_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('foreground', 'background')),
        prompt TEXT NOT NULL,
        timeout_ms INTEGER,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'timed_out')),
        child_session_id TEXT,
        child_scope_id TEXT,
        child_run_id TEXT,
        started_at INTEGER,
        completed_at INTEGER,
        updated_at INTEGER NOT NULL,
        reason TEXT,
        output TEXT,
        error TEXT,
        artifact TEXT NOT NULL,
        delivery TEXT NOT NULL,
        late_result TEXT,
        UNIQUE(requester_run_id, request_id)
      );
      CREATE INDEX idx_subagent_execution_root
        ON subagent_execution(root_run_id, created_at, execution_id);
      CREATE INDEX idx_subagent_execution_history
        ON subagent_execution(parent_session_id, subagent_id, created_at, execution_id);
      CREATE INDEX idx_subagent_execution_scope_history
        ON subagent_execution(parent_session_id, requester_scope_id, created_at, execution_id);
    `,
  },
  {
    version: "019_current_run_input",
    sql: `
      ALTER TABLE run_ledger ADD COLUMN inputs_closed_at INTEGER;
      ALTER TABLE run_ledger ADD COLUMN inputs_close_reason TEXT;
      CREATE TABLE prompt_submission_next (
        prompt_id TEXT PRIMARY KEY, scope_key TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        user_message_id TEXT NOT NULL UNIQUE, text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','starting','running','succeeded','failed','cancelled','interrupted','steered')),
        run_id TEXT, owner_id TEXT, owner_pid INTEGER, error_data TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        started_at INTEGER, ended_at INTEGER, client_request_id TEXT NOT NULL DEFAULT '',
        edit_lease_id TEXT, edit_lease_owner_id TEXT, edit_lease_expires_at INTEGER,
        reasoning_data TEXT, steer_receipt TEXT
      );
      INSERT INTO prompt_submission_next
        (prompt_id,scope_key,session_id,user_message_id,text,status,run_id,owner_id,owner_pid,error_data,created_at,updated_at,started_at,ended_at,client_request_id,edit_lease_id,edit_lease_owner_id,edit_lease_expires_at,reasoning_data)
      SELECT prompt_id,scope_key,session_id,user_message_id,text,status,run_id,owner_id,owner_pid,error_data,created_at,updated_at,started_at,ended_at,client_request_id,edit_lease_id,edit_lease_owner_id,edit_lease_expires_at,reasoning_data FROM prompt_submission;
      DROP TABLE prompt_submission;
      ALTER TABLE prompt_submission_next RENAME TO prompt_submission;
      CREATE INDEX idx_prompt_submission_scope_status_order ON prompt_submission(scope_key,status,created_at,prompt_id);
      CREATE INDEX idx_prompt_submission_session_status_order ON prompt_submission(session_id,status,created_at,prompt_id);
      CREATE UNIQUE INDEX idx_prompt_submission_scope_client_request ON prompt_submission(scope_key,client_request_id) WHERE client_request_id <> '';
      CREATE UNIQUE INDEX idx_prompt_steer_request ON prompt_submission(scope_key,json_extract(steer_receipt,'$.clientRequestId')) WHERE steer_receipt IS NOT NULL;
      CREATE TABLE current_run_input (
        input_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES run_ledger(run_id),
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('user-steer','subagent-result','subagent-status')),
        source_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE REFERENCES message(id) ON DELETE CASCADE,
        accepted_at INTEGER NOT NULL, data TEXT NOT NULL,
        UNIQUE(run_id,source,source_id)
      );
      CREATE INDEX idx_current_run_input_run ON current_run_input(run_id,accepted_at,input_id);
    `,
  },
  {
    version: "020_final_step_steer_admission",
    sql: `
      ALTER TABLE run_ledger ADD COLUMN steer_closed_at INTEGER;
      CREATE TABLE current_run_request_owner (
        request_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE
      );
      INSERT INTO current_run_request_owner(request_id,message_id)
      SELECT json_extract(request.value,'$.requestId'),message.id
      FROM message, json_each(message.data,'$.modelRequests') request
      WHERE json_extract(request.value,'$.requestId') IS NOT NULL;
    `,
  },
  {
    version: "021_subagent_delegation_identity",
    sql: `
      ALTER TABLE subagent_execution ADD COLUMN child_user_message_id TEXT;
      ALTER TABLE subagent_execution ADD COLUMN delegation_sequence INTEGER;
      CREATE UNIQUE INDEX idx_subagent_execution_child_user_message
        ON subagent_execution(child_user_message_id);
      CREATE UNIQUE INDEX idx_subagent_execution_delegation_order
        ON subagent_execution(root_session_id, subagent_id, delegation_sequence);
    `,
  },
  {
    version: "022_retained_prompt_admission",
    requiresOfflineBackup: true,
    sql: `
      ALTER TABLE run_ledger ADD COLUMN end_time_source TEXT
        CHECK (end_time_source IS NULL OR end_time_source = 'recovery');
      UPDATE run_ledger
      SET status = 'interrupted', end_time_source = 'recovery',
          ended_at = COALESCE(ended_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
          inputs_closed_at = COALESCE(inputs_closed_at, ended_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
          inputs_close_reason = COALESCE(inputs_close_reason, 'process-interrupted'),
          error = COALESCE(error, 'Process interrupted during offline database upgrade')
      WHERE status IN ('pending', 'running');
      CREATE TABLE prompt_submission_next (
        prompt_id TEXT PRIMARY KEY, scope_key TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        user_message_id TEXT NOT NULL UNIQUE, text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','retained','starting','running','succeeded','failed','cancelled','interrupted','steered')),
        run_id TEXT, owner_id TEXT, owner_pid INTEGER, error_data TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        started_at INTEGER, ended_at INTEGER, client_request_id TEXT NOT NULL DEFAULT '',
        edit_lease_id TEXT, edit_lease_owner_id TEXT, edit_lease_expires_at INTEGER,
        reasoning_data TEXT, steer_receipt TEXT,
        accepted_at INTEGER NOT NULL, admission_order INTEGER NOT NULL,
        end_time_source TEXT CHECK(end_time_source IS NULL OR end_time_source = 'recovery')
      );
      INSERT INTO prompt_submission_next
        (prompt_id,scope_key,session_id,user_message_id,text,status,run_id,owner_id,owner_pid,error_data,created_at,updated_at,started_at,ended_at,client_request_id,edit_lease_id,edit_lease_owner_id,edit_lease_expires_at,reasoning_data,steer_receipt,accepted_at,admission_order)
      SELECT prompt_id,scope_key,session_id,user_message_id,text,
        CASE WHEN status = 'queued' THEN 'retained' ELSE status END,
        run_id,owner_id,owner_pid,error_data,created_at,updated_at,started_at,ended_at,client_request_id,
        edit_lease_id,edit_lease_owner_id,edit_lease_expires_at,reasoning_data,steer_receipt,created_at,
        ROW_NUMBER() OVER (PARTITION BY scope_key ORDER BY created_at,prompt_id)
      FROM prompt_submission;
      DROP TABLE prompt_submission;
      ALTER TABLE prompt_submission_next RENAME TO prompt_submission;
      UPDATE prompt_submission
      SET status = 'interrupted', end_time_source = 'recovery',
          ended_at = COALESCE(ended_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
          updated_at = MAX(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
          error_data = json_object('code', 'PROCESS_INTERRUPTED',
            'message', 'Process interrupted during offline database upgrade',
            'source', 'runtime', 'retryable', json('true'))
      WHERE status IN ('starting', 'running');
      CREATE INDEX idx_prompt_submission_scope_status_order ON prompt_submission(scope_key,status,accepted_at,admission_order);
      CREATE INDEX idx_prompt_submission_session_status_order ON prompt_submission(session_id,status,accepted_at,admission_order);
      CREATE INDEX idx_prompt_submission_owner_queue ON prompt_submission(owner_id,owner_pid,status,scope_key,accepted_at,admission_order);
      CREATE UNIQUE INDEX idx_prompt_submission_scope_client_request ON prompt_submission(scope_key,client_request_id) WHERE client_request_id <> '';
      CREATE UNIQUE INDEX idx_prompt_steer_request ON prompt_submission(scope_key,json_extract(steer_receipt,'$.clientRequestId')) WHERE steer_receipt IS NOT NULL;
      CREATE TABLE prompt_resubmission (
        scope_key TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        prompt_id TEXT NOT NULL REFERENCES prompt_submission(prompt_id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        receipt TEXT NOT NULL,
        PRIMARY KEY(scope_key, operation_id)
      );
      CREATE INDEX idx_subagent_execution_child_run
        ON subagent_execution(child_run_id, child_session_id, child_scope_id);

      -- Offline ownership permits retiring old child eligibility, including
      -- ownerless rows. Keep the execution records as the authoritative audit.
      CREATE TEMP TABLE migration_022_child_execution AS
      SELECT e.execution_id, e.subagent_id, e.root_run_id
      FROM subagent_execution e
      WHERE e.status IN ('queued', 'running') OR EXISTS (
        SELECT 1 FROM run_ledger r WHERE r.end_time_source = 'recovery' AND (
          (r.run_id = e.root_run_id AND r.session_id = e.root_session_id AND r.context_scope_id IS NULL) OR
          (r.run_id = e.child_run_id AND r.session_id = e.child_session_id AND r.context_scope_id = e.child_scope_id)
        )
      );
      CREATE TEMP TABLE migration_022_child_current AS
      SELECT i.subagent_id FROM subagent_instance i
      WHERE CASE WHEN json_valid(i.current_input) THEN EXISTS (
        SELECT 1 FROM migration_022_child_execution e
        WHERE e.subagent_id = i.subagent_id AND (
          e.execution_id = json_extract(i.current_input, '$.executionId') OR
          e.root_run_id = json_extract(i.current_input, '$.rootRunId')
        )
      ) ELSE 0 END OR (i.current_input IS NULL OR json_valid(i.current_input)) AND EXISTS (
        SELECT 1 FROM run_ledger r
        WHERE r.run_id = i.current_run_id AND r.session_id = i.session_id
          AND r.context_scope_id = i.context_scope_id AND r.end_time_source = 'recovery'
      );
      CREATE TEMP TABLE migration_022_child_pending AS
      SELECT i.subagent_id, (
        SELECT json_group_array(CASE entry.type
          WHEN 'object' THEN json(entry.value) WHEN 'array' THEN json(entry.value)
          WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') ELSE entry.value END)
        FROM json_each(i.pending_queue) entry
        WHERE CASE WHEN entry.type = 'object' THEN NOT EXISTS (
          SELECT 1 FROM migration_022_child_execution e
          WHERE e.subagent_id = i.subagent_id AND (
            e.execution_id = json_extract(entry.value, '$.executionId') OR
            e.root_run_id = json_extract(entry.value, '$.rootRunId')
          )
        ) ELSE 1 END
      ) AS pending_queue
      FROM subagent_instance i
      WHERE CASE WHEN json_valid(i.pending_queue) THEN
        json_type(i.pending_queue) = 'array' AND EXISTS (
          SELECT 1 FROM json_each(i.pending_queue) entry
          WHERE CASE WHEN entry.type = 'object' THEN EXISTS (
            SELECT 1 FROM migration_022_child_execution e
            WHERE e.subagent_id = i.subagent_id AND (
              e.execution_id = json_extract(entry.value, '$.executionId') OR
              e.root_run_id = json_extract(entry.value, '$.rootRunId')
            )
          ) ELSE 0 END
        ) ELSE 0 END;
      UPDATE subagent_instance SET
        status = CASE WHEN status IN ('pending', 'running') THEN 'interrupted' ELSE status END,
        completed_at = CASE WHEN status IN ('pending', 'running') THEN COALESCE(completed_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)) ELSE completed_at END,
        interrupted_at = CASE WHEN status IN ('pending', 'running') THEN COALESCE(interrupted_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)) ELSE interrupted_at END,
        last_run_id = COALESCE(current_run_id, last_run_id), current_run_id = NULL, current_input = NULL,
        updated_at = MAX(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE subagent_id IN (SELECT subagent_id FROM migration_022_child_current);
      UPDATE subagent_instance SET
        pending_queue = (SELECT pending_queue FROM migration_022_child_pending p WHERE p.subagent_id = subagent_instance.subagent_id),
        updated_at = MAX(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE subagent_id IN (SELECT subagent_id FROM migration_022_child_pending);
      UPDATE subagent_instance SET status = 'interrupted',
        completed_at = COALESCE(completed_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
        interrupted_at = COALESCE(interrupted_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE subagent_id IN (SELECT subagent_id FROM migration_022_child_pending)
        AND status = 'pending' AND current_input IS NULL AND current_run_id IS NULL AND pending_queue = '[]';
      UPDATE subagent_execution SET status = 'interrupted', reason = 'process-interrupted',
        completed_at = COALESCE(completed_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
        updated_at = MAX(updated_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE status IN ('queued', 'running');
      DROP TABLE migration_022_child_pending;
      DROP TABLE migration_022_child_current;
      DROP TABLE migration_022_child_execution;
    `,
  },
  {
    version: "023_prompt_naming_source",
    sql: `ALTER TABLE prompt_submission ADD COLUMN naming_source TEXT;
          ALTER TABLE prompt_submission ADD COLUMN title_expected TEXT;`,
  },
  {
    version: "024_prompt_resend_parent",
    sql: `ALTER TABLE prompt_submission ADD COLUMN resend_of_prompt_id TEXT;`,
  },
  {
    // project_root stays the execution directory. project_directory is the
    // nullable sidebar project; pending_project_root is the next-turn directory.
    // Every existing session starts in the project it runs in. SQL cannot know
    // the default workspace path; the persistent backend clears that binding
    // at startup (clearDefaultWorkspaceProjectBindings).
    version: "025_session_project_binding",
    sql: `
      ALTER TABLE session ADD COLUMN project_directory TEXT;
      ALTER TABLE session ADD COLUMN pending_project_root TEXT;
      UPDATE session SET project_directory = project_root WHERE project_root <> '';
    `,
  },
  {
    // Rename session directories without changing their values. Older builds
    // cannot read the upgraded schema; keep an offline backup for rollback.
    version: "026_session_workspace_naming",
    requiresOfflineBackup: true,
    sql: `
      ALTER TABLE session RENAME COLUMN project_directory TO workspace_directory;
      ALTER TABLE session RENAME COLUMN project_root TO working_directory;
      ALTER TABLE session RENAME COLUMN pending_project_root TO pending_working_directory;
    `,
  },
  {
    version: "027_prompt_submission_model_entry",
    sql: `ALTER TABLE prompt_submission ADD COLUMN model_entry_id TEXT;`,
  },
  {
    version: "028_subagent_message_input",
    sql: `
      CREATE TABLE current_run_input_next (
        input_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES run_ledger(run_id),
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('user-steer','subagent-result','subagent-status','subagent-message')),
        source_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE REFERENCES message(id) ON DELETE CASCADE,
        accepted_at INTEGER NOT NULL, data TEXT NOT NULL,
        UNIQUE(run_id,source,source_id)
      );
      INSERT INTO current_run_input_next(input_id,run_id,session_id,source,source_id,message_id,accepted_at,data)
      SELECT input_id,run_id,session_id,source,source_id,message_id,accepted_at,data FROM current_run_input;
      DROP TABLE current_run_input;
      ALTER TABLE current_run_input_next RENAME TO current_run_input;
      CREATE INDEX idx_current_run_input_run ON current_run_input(run_id,accepted_at,input_id);
    `,
  },
  {
    version: "029_message_rewind",
    sql: `
      ALTER TABLE session ADD COLUMN rewind_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE message ADD COLUMN rewound_at TEXT;
      ALTER TABLE prompt_submission ADD COLUMN rewound_at TEXT;
      ALTER TABLE subagent_execution ADD COLUMN rewound_at TEXT;
    `,
  },
  {
    // JSON string/null preserves explicit Goal/ordinary ownership; SQL NULL is legacy.
    version: "030_subagent_goal_ownership",
    sql: `ALTER TABLE subagent_execution ADD COLUMN goal_id TEXT;`,
  },
  {
    version: "031_shell_job",
    sql: `
      CREATE TABLE shell_job (
        job_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        context_scope_id TEXT, root_session_id TEXT NOT NULL, workspace_key TEXT, root_run_id TEXT, run_id TEXT, message_id TEXT, call_id TEXT,
        mode TEXT NOT NULL, command TEXT NOT NULL, description TEXT, cwd TEXT NOT NULL, shell TEXT NOT NULL, timeout_ms INTEGER,
        status TEXT, stop_reason TEXT, exit_code INTEGER, signal TEXT, error TEXT, pid INTEGER, pgid INTEGER,
        process_start_token TEXT, recovery_claim TEXT, owner_pid INTEGER, owner_id TEXT, owner_start_token TEXT, goal_id TEXT,
        created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, settled_at INTEGER, result_ready_at INTEGER,
        output_path TEXT, output_bytes INTEGER NOT NULL DEFAULT 0, output_truncated INTEGER NOT NULL DEFAULT 0,
        output_tail TEXT, output_checkpoint_at INTEGER, output_complete INTEGER, cleanup TEXT, tracking_released_at INTEGER,
        notice_state TEXT, notice_batch_id TEXT, notice_payload TEXT, notice_input_id TEXT, notice_wake_run_id TEXT
      );
      CREATE INDEX idx_shell_job_owner_status ON shell_job(session_id,context_scope_id,status);
      CREATE INDEX idx_shell_job_root_history ON shell_job(root_session_id,mode,started_at,job_id);
      CREATE INDEX idx_shell_job_root_run ON shell_job(root_run_id);
      CREATE INDEX idx_shell_job_notice_batch ON shell_job(notice_batch_id);
    `,
  },
  {
    version: "032_background_task_input",
    requiresOfflineBackup: true,
    sql: `
      CREATE TABLE current_run_input_next (
        input_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES run_ledger(run_id),
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('user-steer','subagent-result','subagent-status','subagent-message','background-task-result')),
        source_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE REFERENCES message(id) ON DELETE CASCADE,
        accepted_at INTEGER NOT NULL, data TEXT NOT NULL,
        UNIQUE(run_id,source,source_id)
      );
      INSERT INTO current_run_input_next(input_id,run_id,session_id,source,source_id,message_id,accepted_at,data)
      SELECT input_id,run_id,session_id,source,source_id,message_id,accepted_at,data FROM current_run_input;
      DROP TABLE current_run_input;
      ALTER TABLE current_run_input_next RENAME TO current_run_input;
      CREATE INDEX idx_current_run_input_run ON current_run_input(run_id,accepted_at,input_id);
      CREATE INDEX idx_current_run_input_source ON current_run_input(session_id,source_id);
    `,
  },
  {
    version: "033_shell_job_promoted_at",
    sql: `ALTER TABLE shell_job ADD COLUMN promoted_at INTEGER;`,
  },
  {
    version: "034_prompt_images",
    sql: "ALTER TABLE prompt_submission ADD COLUMN images TEXT;",
  },
  {
    version: "035_history_fts",
    sql: `
      -- Rebuildable derived cache for compacted main-agent history.
      -- Rows are immutable: only INSERT ... ON CONFLICT(message_id) DO NOTHING.
      -- Never REPLACE or UPDATE; REPLACE bypasses deletes with recursive_triggers=0.
      CREATE TABLE IF NOT EXISTS history_doc (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        user_text TEXT,
        assistant_text TEXT,
        tool_text TEXT,
        summary_text TEXT,
        FOREIGN KEY (message_id, session_id)
          REFERENCES message(id, session_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_history_doc_session ON history_doc(session_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(
        user_text, assistant_text, tool_text, summary_text,
        content='history_doc',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS history_doc_ai AFTER INSERT ON history_doc BEGIN
        INSERT INTO history_fts(rowid, user_text, assistant_text, tool_text, summary_text)
        VALUES (new.id, new.user_text, new.assistant_text, new.tool_text, new.summary_text);
      END;
      CREATE TRIGGER IF NOT EXISTS history_doc_ad AFTER DELETE ON history_doc BEGIN
        INSERT INTO history_fts(history_fts, rowid, user_text, assistant_text, tool_text, summary_text)
        VALUES ('delete', old.id, old.user_text, old.assistant_text, old.tool_text, old.summary_text);
      END;
    `,
  },
  {
    version: "036_file_history",
    sql: `
      CREATE TABLE file_history (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
        root_run_id TEXT NOT NULL,
        path TEXT NOT NULL,
        backup_state TEXT NOT NULL,
        before_hash TEXT,
        after_hash TEXT NOT NULL,
        write_seq INTEGER NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        UNIQUE (session_id, root_run_id, path)
      );
      CREATE INDEX idx_file_history_session ON file_history(session_id, created_at);
      ALTER TABLE session ADD COLUMN rewind_notice TEXT;
      ALTER TABLE session ADD COLUMN rewind_undo TEXT;
      ALTER TABLE session ADD COLUMN rewind_writer_pid INTEGER;
    `,
  },
  {
    version: "037_session_additional_workspaces",
    sql: "ALTER TABLE session ADD COLUMN additional_workspace_directories TEXT;",
  },
  {
    version: "038_shell_job_terminated_children",
    sql: "ALTER TABLE shell_job ADD COLUMN terminated_children INTEGER NOT NULL DEFAULT 0;",
  },
  {
    version: "039_remote_shell_job",
    sql: `ALTER TABLE shell_job ADD COLUMN remote_fs_id TEXT;
         ALTER TABLE shell_job ADD COLUMN remote_workspace TEXT;
         ALTER TABLE shell_job ADD COLUMN remote_delivery TEXT;`,
  },
  {
    version: "040_remote_write",
    sql: `CREATE TABLE remote_write (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL,
      workspace TEXT NOT NULL, fs_id TEXT NOT NULL, path TEXT NOT NULL, previous TEXT,
      size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','committed','verified')), verified_version TEXT
    );
    CREATE INDEX idx_remote_write_session ON remote_write(session_id,run_id);`,
  },
  {
    version: "041_remote_workspace",
    sql: `ALTER TABLE session ADD COLUMN remote_workspace TEXT
            CHECK(remote_workspace IS NULL OR
              (parent_id IS NULL AND workspace_directory IS NULL AND
               additional_workspace_directories IS NULL AND pending_working_directory IS NULL));
          ALTER TABLE prompt_submission ADD COLUMN initial_workspace_key TEXT;`,
  },
  {
    // Replies that ended before the upgrade count as seen.
    version: "042_session_seen_turn",
    sql: `ALTER TABLE session ADD COLUMN seen_turn_ended_at INTEGER;
          UPDATE session SET seen_turn_ended_at = (
            SELECT MAX(r.ended_at) FROM run_ledger r
            WHERE r.session_id = session.id AND r.context_scope_id IS NULL
              AND r.status IN ('succeeded', 'failed')
          );`,
  },
];
