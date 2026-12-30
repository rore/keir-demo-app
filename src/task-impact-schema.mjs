const advanceTaskVersion = `INSERT INTO task_impact_versions(task_id, version) VALUES (NEW.id, 1)
  ON CONFLICT(task_id) DO UPDATE SET version=version+1;`;

export const taskImpactTables = ['task_impact_receipts', 'task_impact_targets', 'task_impact_runs', 'task_impact_versions'];

export const addTaskImpactRuns = `
  CREATE TABLE task_impact_versions (
    task_id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991)
  ) STRICT;
  INSERT INTO task_impact_versions SELECT id, 1 FROM tasks;
  CREATE TRIGGER task_impact_version_on_insert AFTER INSERT ON tasks BEGIN ${advanceTaskVersion} END;
  CREATE TRIGGER task_impact_version_on_update AFTER UPDATE ON tasks BEGIN ${advanceTaskVersion} END;

  CREATE TABLE task_impact_runs (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
    plan TEXT NOT NULL CHECK(json_valid(plan)),
    status TEXT NOT NULL CHECK(status IN ('READY','RUNNING','PAUSED','DONE')),
    worker_token TEXT
  ) STRICT;
  CREATE TRIGGER task_impact_plan_immutable BEFORE UPDATE OF id,owner_id,plan ON task_impact_runs
    BEGIN SELECT RAISE(ABORT,'immutable effect plan'); END;
  CREATE TABLE task_impact_targets (
    run_id TEXT NOT NULL REFERENCES task_impact_runs(id), position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 99),
    operation_key TEXT UNIQUE, status TEXT NOT NULL CHECK(status IN ('WAITING','CLAIMED','SETTLED')),
    outcome TEXT CHECK(outcome IS NULL OR json_valid(outcome)), PRIMARY KEY(run_id,position),
    CHECK((status='WAITING') = (operation_key IS NULL)),
    CHECK(status!='SETTLED' OR outcome IS NOT NULL)
  ) STRICT;
  CREATE TRIGGER task_impact_claim_immutable BEFORE UPDATE OF operation_key ON task_impact_targets
    WHEN OLD.operation_key IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'immutable effect key'); END;
  CREATE UNIQUE INDEX task_impact_one_claimed ON task_impact_targets(run_id) WHERE status='CLAIMED';
  CREATE TABLE task_impact_receipts (
    operation_key TEXT PRIMARY KEY REFERENCES task_impact_targets(operation_key),
    facts TEXT NOT NULL CHECK(json_valid(facts))
  ) STRICT;
  CREATE TRIGGER task_impact_receipt_immutable BEFORE UPDATE ON task_impact_receipts
    BEGIN SELECT RAISE(ABORT,'immutable effect receipt'); END;
`;
