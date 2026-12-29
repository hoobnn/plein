import type { CredentialUsage } from '../plugins/provider-protocol'
import type { DB } from '../storage/db'

type Client = DB['$client']
const versions = new WeakMap<Client, number>()

/** 只投影仍在用的密钥组。旧调用缺平台时，查询再回表取输入里的模型。 */
const indexCalls = (single: boolean) => `
  INSERT INTO pending_credentials(job_id, provider, credential)
  SELECT j.id, json_extract(c.value, '$.provider'), json_extract(c.value, '$.credentialId')
    FROM main.jobs AS j, json_each(CASE WHEN json_valid(j.calls) THEN j.calls END) AS c
   WHERE ${single ? 'j.id = NEW.id AND' : ''} j.calls <> '{}'
     AND c.type = 'object' AND json_extract(c.value, '$.state') <> 'done'
     AND json_extract(c.value, '$.credentialId') IS NOT NULL;`

/** 临时索引不进备份，跟随 jobs 的事务一起回滚。其它连接写入后按 data_version 重建。 */
function ensureIndex(db: Client) {
  const version = db.pragma('data_version', { simple: true }) as number
  if (versions.get(db) === version) return
  db.transaction(() => {
    db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS pending_credentials(job_id TEXT, provider TEXT, credential TEXT);
      CREATE INDEX IF NOT EXISTS temp.pending_credentials_job ON pending_credentials(job_id);
      DELETE FROM pending_credentials;
      ${indexCalls(false)}
      CREATE TEMP TRIGGER IF NOT EXISTS credentials_insert AFTER INSERT ON main.jobs BEGIN
        DELETE FROM pending_credentials WHERE job_id = NEW.id;
        ${indexCalls(true)}
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS credentials_update AFTER UPDATE OF calls, id ON main.jobs BEGIN
        DELETE FROM pending_credentials WHERE job_id = OLD.id;
        ${indexCalls(true)}
      END;
      CREATE TEMP TRIGGER IF NOT EXISTS credentials_delete AFTER DELETE ON main.jobs BEGIN
        DELETE FROM pending_credentials WHERE job_id = OLD.id;
      END;`)
  })()
  if (!db.inTransaction) versions.set(db, version)
}

export function jobCredentialUsage(db: Client): CredentialUsage {
  ensureIndex(db)
  const rows = db
    .prepare(`
    SELECT coalesce(p.provider, CASE WHEN json_valid(j.input) THEN json_extract(j.input, '$.model.provider') END) AS provider,
           p.credential, count(*) AS total
      FROM pending_credentials AS p CROSS JOIN main.jobs AS j ON j.id = p.job_id
     WHERE (CASE WHEN json_valid(j.recovery) THEN json_extract(j.recovery, '$.dismissed') END) IS NOT 1
     GROUP BY 1, 2`)
    .all() as Array<{ provider: string | null; credential: string; total: number }>
  const usage: CredentialUsage = {}
  for (const { provider, credential, total } of rows) {
    if (!provider || !credential) continue
    const credentials = (usage[provider] ??= {})
    credentials[credential] = total
  }
  return usage
}
