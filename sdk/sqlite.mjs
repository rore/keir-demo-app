// One database per policy scope. Each version is an immutable recovery point.
export function sqliteStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS authoring (
    version INTEGER PRIMARY KEY AUTOINCREMENT, operation TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL
  )`);
  const latest = db.prepare(`SELECT seq, state FROM sqlite_sequence LEFT JOIN authoring ON version = seq WHERE name = 'authoring'`);
  const receipt = db.prepare('SELECT request FROM authoring WHERE operation = ? LIMIT 1');
  const append = db.prepare(`INSERT INTO authoring
    SELECT ?, ?, ?, ? WHERE ? = (SELECT coalesce(max(version), 0) + 1 FROM authoring)
    AND NOT EXISTS (SELECT 1 FROM authoring WHERE operation = ? AND request <> ?)`);
  return {
    read() {
      const row = latest.get();
      if (!row) return null;
      const value = JSON.parse(row.state);
      if (value?.version !== row.seq) throw new Error('Missing authoring checkpoint');
      return value;
    },
    receipt: id => receipt.get(id),
    async append(next, verify) {
      await verify();
      return append.run(next.version, next.operationId, next.request, JSON.stringify(next),
        next.version, next.operationId, next.request).changes === 1;
    },
  };
}
