# ADR-008: Adopting Aurora DSQL foreign key constraints

## Status

Accepted. This supersedes the foreign-key portions of ADR-001, "Aurora DSQL + Drizzle ORM + Custom Migration Runner"
(FK removal as a transform rule, and "no FK" as a standing DSQL constraint), and of ADR-003, "oxlint + oxfmt"
(the "FK-ban authority is `packages/db/src/dsql-compat.ts`" consequence and its `FK1`–`FK8` regression suite).

## Context

Aurora DSQL now supports foreign key constraints ([documentation published 2026-08-26](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-foreign-key-constraints.html)):

- `CREATE TABLE` accepts both the column constraint (`REFERENCES`) and the table constraint (`FOREIGN KEY (...) REFERENCES ...`) forms, with `MATCH FULL` / `MATCH SIMPLE`, `DEFERRABLE`, and the `NO ACTION` / `RESTRICT` / `CASCADE` / `SET NULL` / `SET DEFAULT` referential actions.
- On an existing table, [`ALTER TABLE ... ADD CONSTRAINT`](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/alter-table-syntax-support.html) requires `NOT VALID` for `CHECK` and `FOREIGN KEY` constraints. The constraint applies to new writes immediately; existing rows are checked separately by `ALTER TABLE ASYNC ... VALIDATE CONSTRAINT`, which runs as an asynchronous DDL job observable through `sys.jobs`.
- `DROP CONSTRAINT`, `RENAME CONSTRAINT`, and `ALTER CONSTRAINT` are supported.
- Referential integrity is maintained by snapshot verification plus commit-time conflict resolution, so FK checks add reads to DML on referenced and referencing tables, and a concurrent change to a referenced key fails the transaction with a serialization error (`OC000` / SQLSTATE `40001`) rather than blocking. `CASCADE` / `SET NULL` / `SET DEFAULT` write child rows inside the triggering transaction and count towards the 3,000-row/transaction limit.

The kit was built when DSQL had no foreign key support, so it prevented their use at three layers: `transformSql`
silently stripped inline `REFERENCES`, `CONSTRAINT ... FOREIGN KEY`, and standalone `FOREIGN KEY` clauses from
generated SQL; `validateSql` / `validateStatement` rejected any residue; and `AGENTS.md` forbade `.references()`
in the Drizzle schema. Silently discarding FK DDL was the right compatibility shim while DSQL could not execute it.
Now that DSQL can, the same behaviour discards a constraint the user deliberately declared and produces a schema
that differs from the one in `schema.ts` — a correctness problem, and one the kit's own DSQL constraint list
anticipated by describing itself as "a point-in-time snapshot" that must be re-checked against current documentation.

## Decision

Move referential integrity into the database, keeping `packages/db/src/dsql-compat.ts` as the single point where
generated SQL is reconciled with the DSQL dialect.

### Pass FK DDL through, and rewrite `ADD CONSTRAINT` into the DSQL dialect

`transformSql` no longer removes anything FK-related. Inside `CREATE TABLE`, DSQL accepts drizzle-kit's output as-is.
For `ALTER TABLE ... ADD CONSTRAINT` carrying a `FOREIGN KEY` or `CHECK` constraint, the transform appends the
` NOT VALID` that DSQL's grammar requires — the same treatment `CREATE INDEX` → `CREATE INDEX ASYNC` already receives,
and for the same reason: drizzle-kit emits standard PostgreSQL, and the kit's job is to translate it rather than to
make the user hand-write DSQL dialect. The rewrite is decided on a comment- and identifier-stripped view of the
statement, skips `ADD CONSTRAINT ... UNIQUE USING INDEX` (whose grammar takes no `NOT VALID`), and is idempotent —
`check-dsql-compat.ts` re-transforms every committed migration on each `generate`, and `migrate.ts` transforms again
at runtime.

### Validate what DSQL still rejects, and stop rejecting what it now accepts

`REFERENCES` and `FOREIGN KEY` are removed from the post-transform checks, and `DROP CONSTRAINT` is removed from the
unfixable patterns. Two checks take their place: `ADD CONSTRAINT` with a `CHECK` or `FOREIGN KEY` but no `NOT VALID`
(defence-in-depth for hand-written SQL that bypasses the transform), and `ADD COLUMN` carrying an inline `REFERENCES`
(DSQL's `ADD COLUMN` grammar accepts no constraints; previously this was hidden because the clause was stripped first).
The `SET DEFAULT` unfixable pattern is narrowed to `ALTER COLUMN ... SET DEFAULT`, because `ON DELETE SET DEFAULT` is
now legal FK grammar and would otherwise false-positive.

The broader staleness of the `ALTER TABLE` allow-list — `DROP COLUMN`, `ALTER COLUMN TYPE`, `SET`/`DROP NOT NULL`,
`SET`/`DROP DEFAULT` — is out of scope here and tracked separately.

### Adopt a foreign key in the sample schema

`TodoItem.userId` now declares `.references(() => users.id)`, applied by `migrations/0002_todo_user_fk.sql`. The
referential action is the default `NO ACTION`: the number of todo items per user is unbounded, and cascading actions
count towards the 3,000-row/transaction limit. The migration also submits `ALTER TABLE ASYNC ... VALIDATE CONSTRAINT`
so that a database with pre-existing rows converges to a validated constraint. That statement is fire-and-forget,
consistent with how the runner already treats `CREATE INDEX ASYNC`.

The application-level user-existence check in `apps/webapp/src/lib/safe-action.ts` stays. It doubles as the
authentication and onboarding gate, and AWS guidance recommends keeping application checks alongside foreign keys
for custom error handling. `relations()` is unchanged: it defines query-builder joins and is independent of the
SQL constraint.

### Rejected alternatives

- _Keep stripping FK DDL_: The behaviour that was a correct compatibility shim is now a silent divergence between `schema.ts` and the deployed schema, and it teaches a pattern that is no longer necessary.
- _`ON DELETE CASCADE` in the sample schema_: Cascaded deletes write child rows inside the deleting transaction and count towards the 3,000-row limit, so a user with many todo items would hit an opaque failure. AWS recommends `NO ACTION` or `RESTRICT` where child-row cardinality is unbounded. Explicit batched deletes remain the documented pattern for large fan-out.
- _Blocking on `sys.wait_for_job` in the migration runner_: This would make the runner wait on an asynchronous DDL job and add polling, breaking the fire-and-forget treatment `CREATE INDEX ASYNC` already established. On a fresh deploy the tables are empty and validation is trivial.
- _Re-adding an oxlint rule to guard FK usage in the Drizzle DSL_: There is nothing to guard any more, and ADR-003 records why `no-restricted-syntax` is unavailable.

## Consequences

- The FK invariants in `packages/db/src/dsql-compat.test.ts` are rewritten around the new guarantees (pass-through, `NOT VALID` appending and its idempotency, `UNIQUE USING INDEX` exclusion, `DROP CONSTRAINT` acceptance, and the referential-action false-positive guard) and now reference this ADR rather than ADR-003.
- Schemas that already carried an implicit foreign key gain a real constraint and, with it, the extra reads and commit-time conflict behaviour described above. Benchmark before adding foreign keys to a hot table.
- `ALTER TABLE ASYNC ... VALIDATE CONSTRAINT` is submitted, not awaited. Until the job succeeds the constraint enforces new writes but tolerates pre-existing orphans; check `sys.jobs` after deploying against a populated database.
- Re-running `0002` is safe if the runner crashes between a statement's `COMMIT` and the ledger insert: DSQL reports a duplicate constraint as `constraint "..." for relation "..." already exists`, which the runner's existing "already exists" skip matches, and `VALIDATE CONSTRAINT` on an already-valid constraint is accepted without error.
- ADR-001 and ADR-003 remain unedited as historical records, as do the v3.0.0 `design.md` and `migration-prompt.md`, which describe the pre-FK pipeline.
