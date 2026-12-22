// One Postgres connection pool for Browsy's own stores, opened only when DATABASE_URL is set. The `pg`
// package is optional (package.json optionalDependencies), so a setup without Postgres never loads it.

export type Query = <R = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: R[]; rowCount: number | null }>;

export type Postgres = {
  query: Query;
  /** Runs `work` in one transaction on one connection: committed if it returns, rolled back if it throws. */
  transaction<T>(work: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

type PgClient = { query: Query; release(): void };
type PgPool = { query: Query; connect(): Promise<PgClient>; end(): Promise<void> };
type PgModule = { Pool: new (opts: { connectionString: string; max?: number }) => PgPool; default?: PgModule };

/** The optional `pg` package, loaded here only: the one dynamic import in src (test/noExecution.test.ts). */
export async function loadPg<M = PgModule>(what: string): Promise<M> {
  // A variable, so the type checker does not look for `pg`: it is optional and may not be installed.
  const name = 'pg';
  let loaded: { default?: unknown; Pool?: unknown };
  try {
    loaded = (await import(name)) as { default?: unknown; Pool?: unknown };
  } catch {
    throw new Error(`DATABASE_URL is set, so ${what} in Postgres, but the optional "pg" package is not installed. Run: npm install pg`);
  }
  return (loaded.Pool ? loaded : (loaded.default ?? loaded)) as M;
}

export async function openPostgres(connectionString: string): Promise<Postgres> {
  const pg = await loadPg('Browsy keeps its stores');
  const pool = new pg.Pool({ connectionString, max: 10 });
  // Fail now, with a plain message, rather than at the first person's message.
  await pool.query('select 1');
  return {
    query: (text, values) => pool.query(text, values),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await work((text, values) => client.query(text, values));
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
