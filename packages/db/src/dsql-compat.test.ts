import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { transformSql, validateSql, validateStatement } from './dsql-compat';

const fixturesDir = path.join(__dirname, 'fixtures');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(fixturesDir, name), 'utf8');
}

describe('transformSql', () => {
  test('T1: statement-breakpoint → blank line', () => {
    // drizzle-kit format: ";--> statement-breakpoint\n" (no newline before breakpoint)
    const input = 'CREATE TABLE "A" ("id" text);--> statement-breakpoint\nCREATE TABLE "B" ("id" text);';
    const result = transformSql(input);
    expect(result).not.toContain('statement-breakpoint');
    expect(result).toBe('CREATE TABLE "A" ("id" text);\n\nCREATE TABLE "B" ("id" text);');
  });

  test('T2: CREATE INDEX → CREATE INDEX ASYNC', () => {
    const result = transformSql(readFixture('add-index.input.sql'));
    expect(result).toBe(readFixture('add-index.expected.sql'));
  });

  test('T3: CREATE UNIQUE INDEX → CREATE UNIQUE INDEX ASYNC', () => {
    const input = 'CREATE UNIQUE INDEX "idx" ON "T" ("col");';
    const result = transformSql(input);
    expect(result).toBe('CREATE UNIQUE INDEX ASYNC "idx" ON "T" ("col");');
  });

  test('T4: already ASYNC INDEX is not double-transformed', () => {
    const input = 'CREATE INDEX ASYNC "idx" ON "T" ("col");';
    expect(transformSql(input)).toBe(input);
  });

  test('T4b: USING btree removed from CREATE INDEX', () => {
    const input = 'CREATE INDEX "idx" ON "T" USING btree ("col");';
    expect(transformSql(input)).toBe('CREATE INDEX ASYNC "idx" ON "T" ("col");');
  });

  test('T5: inline REFERENCES in CREATE TABLE passes through unchanged', () => {
    const result = transformSql(readFixture('add-fk-inline.input.sql'));
    expect(result).toBe(readFixture('add-fk-inline.expected.sql'));
  });

  test('T6: CONSTRAINT FOREIGN KEY in CREATE TABLE passes through unchanged', () => {
    const result = transformSql(readFixture('add-fk-constraint.input.sql'));
    expect(result).toBe(readFixture('add-fk-constraint.expected.sql'));
  });

  test('T6b: ALTER TABLE ADD CONSTRAINT FOREIGN KEY → NOT VALID appended', () => {
    const result = transformSql(readFixture('add-fk-not-valid.input.sql'));
    expect(result).toBe(readFixture('add-fk-not-valid.expected.sql'));
  });

  test('T7: no-transform SQL passes through unchanged', () => {
    const input = readFixture('add-column.input.sql');
    expect(transformSql(input)).toBe(readFixture('add-column.expected.sql'));
  });

  test('T8: composite transform (breakpoint + INDEX, FK preserved)', () => {
    const result = transformSql(readFixture('composite.input.sql'));
    expect(result).toBe(readFixture('composite.expected.sql'));
  });
});

describe('validateSql', () => {
  test('V1: ALTER COLUMN TYPE detected', () => {
    const errors = validateSql(readFixture('change-type.input.sql'));
    expect(errors.some((e) => e.pattern === 'ALTER COLUMN TYPE')).toBe(true);
  });

  test('V2: DROP COLUMN detected', () => {
    const errors = validateSql(readFixture('drop-column.input.sql'));
    expect(errors.some((e) => e.pattern === 'DROP COLUMN')).toBe(true);
  });

  test('V3: SERIAL detected', () => {
    const errors = validateSql(readFixture('serial.input.sql'));
    expect(errors.some((e) => e.pattern === 'SERIAL')).toBe(true);
  });

  test('V4: SET NOT NULL detected', () => {
    const errors = validateSql(readFixture('change-not-null.input.sql'));
    expect(errors.some((e) => e.pattern === 'SET NOT NULL')).toBe(true);
  });

  test('V5: DROP NOT NULL detected', () => {
    const errors = validateSql(readFixture('drop-not-null.input.sql'));
    expect(errors.some((e) => e.pattern === 'DROP NOT NULL')).toBe(true);
  });

  test('V6: SET DEFAULT detected', () => {
    const errors = validateSql(readFixture('set-default.input.sql'));
    expect(errors.some((e) => e.pattern === 'SET DEFAULT')).toBe(true);
  });

  test('V7: DROP DEFAULT detected', () => {
    const errors = validateSql(readFixture('drop-default.input.sql'));
    expect(errors.some((e) => e.pattern === 'DROP DEFAULT')).toBe(true);
  });

  test('V8: DROP CONSTRAINT is accepted (DSQL supports it)', () => {
    const errors = validateSql(readFixture('drop-constraint.input.sql'));
    expect(errors).toHaveLength(0);
  });

  test('V9: valid SQL has no errors', () => {
    const errors = validateSql(readFixture('add-column.input.sql'));
    expect(errors).toHaveLength(0);
  });

  test('V10: SQL comment with incompatible keyword is not flagged', () => {
    const errors = validateSql('-- ALTER TABLE TYPE comment\n\nALTER TABLE "T" ADD COLUMN "c" text;');
    expect(errors).toHaveLength(0);
  });

  test('V11: table name containing incompatible keyword is not flagged', () => {
    const errors = validateSql('CREATE TABLE IF NOT EXISTS "alter_type_log" (\n\t"id" uuid PRIMARY KEY\n);');
    expect(errors).toHaveLength(0);
  });

  test('V12: block comment with incompatible keyword is not flagged', () => {
    const errors = validateSql('/* DROP COLUMN workaround */\nALTER TABLE "T" ADD COLUMN "c" text;');
    expect(errors).toHaveLength(0);
  });

  test('V13: inline comment with incompatible keyword is not flagged', () => {
    const errors = validateSql('ALTER TABLE "T" ADD COLUMN "c" text; -- was DROP COLUMN but recreated');
    expect(errors).toHaveLength(0);
  });

  test('TRUNCATE detected', () => {
    const errors = validateSql(readFixture('truncate.input.sql'));
    expect(errors.some((e) => e.pattern === 'TRUNCATE')).toBe(true);
  });

  // C3a: ADD COLUMN inline constraint detection
  test('V14: ADD COLUMN with DEFAULT detected', () => {
    const errors = validateSql('ALTER TABLE "T" ADD COLUMN "c" integer DEFAULT 0;');
    expect(errors.some((e) => e.pattern === 'ADD COLUMN with constraint')).toBe(true);
  });

  test('V15: ADD COLUMN with NOT NULL detected', () => {
    const errors = validateSql('ALTER TABLE "T" ADD COLUMN "c" text NOT NULL;');
    expect(errors.some((e) => e.pattern === 'ADD COLUMN with constraint')).toBe(true);
  });

  test('V16: plain ADD COLUMN (incl. jsonb) is not flagged', () => {
    expect(validateSql('ALTER TABLE "T" ADD COLUMN "c" jsonb;')).toHaveLength(0);
    expect(validateSql('ALTER TABLE "T" ADD COLUMN "priority" text;')).toHaveLength(0);
  });

  test('V17: CREATE TABLE with inline PRIMARY KEY / NOT NULL / DEFAULT is not flagged', () => {
    const errors = validateSql(
      'CREATE TABLE "T" (\n\t"id" uuid PRIMARY KEY,\n\t"title" text NOT NULL,\n\t"status" text DEFAULT \'PENDING\'\n);',
    );
    expect(errors).toHaveLength(0);
  });

  test('V17b: ADD COLUMN with a keyword-named quoted identifier is not flagged', () => {
    expect(validateSql('ALTER TABLE "T" ADD COLUMN "default" text;')).toHaveLength(0);
    expect(validateSql('ALTER TABLE "T" ADD COLUMN "unique" text;')).toHaveLength(0);
    expect(validateSql('ALTER TABLE "T" ADD COLUMN "check" text;')).toHaveLength(0);
  });

  // C3b: CREATE INDEX ASYNC detection must not false-negative on index names containing "async"
  test('V18: CREATE INDEX missing ASYNC whose name contains "async" is still flagged', () => {
    const errors = validateSql('CREATE INDEX "user_async_idx" ON "T" ("c");');
    expect(errors.some((e) => e.pattern === 'CREATE INDEX without ASYNC')).toBe(true);
  });

  test('V19: valid CREATE INDEX ASYNC whose name contains "async" is not flagged', () => {
    const errors = validateSql('CREATE INDEX ASYNC "user_async_idx" ON "T" ("c");');
    expect(errors.every((e) => e.pattern !== 'CREATE INDEX without ASYNC')).toBe(true);
  });
});

describe('validateStatement', () => {
  test('throws on incompatible statement', () => {
    expect(() => validateStatement('ALTER TABLE "T" DROP COLUMN "c"', 'test.sql')).toThrow('DROP COLUMN');
  });

  test('does not throw on compatible statement', () => {
    expect(() => validateStatement('ALTER TABLE "T" ADD COLUMN "c" text', 'test.sql')).not.toThrow();
  });

  test('throws on ADD COLUMN with DEFAULT', () => {
    expect(() => validateStatement('ALTER TABLE "T" ADD COLUMN "c" integer DEFAULT 0', 'test.sql')).toThrow(
      'ADD COLUMN with constraint',
    );
  });
});

// FK invariant regression tests (see ADR-008 Consequences).
//
// The pipeline is: schema.ts (Drizzle DSL) → drizzle-kit generate → `.sql`
// migration → runner (transformSql + validateStatement) → DSQL. Under
// ADR-005 the runner executes only `.sql` and `.mjs`, so the generated
// `.sql` is the single point every FK generation path funnels through —
// whether the source is `.references()`, `foreignKey()`, or hand-written
// SQL. The kit does NOT check FK syntax on the Drizzle DSL source; the
// authority is here in dsql-compat, on the generated SQL.
//
// DSQL supports FK constraints, but only accepts them via `ALTER TABLE ...
// ADD CONSTRAINT` when the statement carries NOT VALID. These tests lock
// the guarantees dsql-compat.ts must provide at that funnel point:
//   (1) FK DDL that DSQL accepts as-is (CREATE TABLE inline / table-level)
//       passes through untouched.
//   (2) transformSql rewrites ALTER TABLE ... ADD CONSTRAINT into the DSQL
//       dialect by appending NOT VALID, idempotently — check-dsql-compat.ts
//       re-transforms committed files on every generate, and migrate.ts
//       transforms again at runtime.
//   (3) validateSql / validateStatement reject what DSQL's grammar still
//       rejects: ADD CONSTRAINT without NOT VALID, ADD COLUMN with an
//       inline REFERENCES (defence-in-depth for hand-written SQL).
describe('dsql-compat: FK support (invariants for ADR-008)', () => {
  test('FK1: inline REFERENCES in CREATE TABLE is preserved', () => {
    // Typical shape drizzle-kit emits from `.references(() => users.id)`.
    const input = [
      'CREATE TABLE "t" (',
      '\t"id" text PRIMARY KEY NOT NULL,',
      '\t"userId" text NOT NULL REFERENCES "users"("id")',
      ');',
    ].join('\n');

    expect(transformSql(input)).toBe(input);
    expect(validateSql(transformSql(input))).toHaveLength(0);
  });

  test('FK2: table-level CONSTRAINT ... FOREIGN KEY in CREATE TABLE is preserved', () => {
    const input = [
      'CREATE TABLE "t" (',
      '\t"id" text PRIMARY KEY NOT NULL,',
      '\t"userId" text NOT NULL,',
      '\tCONSTRAINT "t_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "users"("id")',
      ');',
    ].join('\n');

    expect(transformSql(input)).toBe(input);
    expect(validateSql(transformSql(input))).toHaveLength(0);
  });

  test('FK3: ALTER TABLE ADD CONSTRAINT FOREIGN KEY gets NOT VALID appended', () => {
    // Exact shape drizzle-kit emits for an FK added to an existing table.
    const input = readFixture('add-fk-not-valid.input.sql');
    expect(transformSql(input)).toBe(readFixture('add-fk-not-valid.expected.sql'));
  });

  test('FK4: NOT VALID appending is idempotent', () => {
    const input = readFixture('add-fk-not-valid.input.sql');
    const once = transformSql(input);
    expect(transformSql(once)).toBe(once);
    // An already-NOT VALID statement is left alone.
    const already = readFixture('add-fk-not-valid.expected.sql');
    expect(transformSql(already)).toBe(already);
  });

  test('FK5: ALTER TABLE ADD CONSTRAINT CHECK also gets NOT VALID', () => {
    const input = 'ALTER TABLE "t" ADD CONSTRAINT "t_qty_check" CHECK ("qty" > 0);';
    expect(transformSql(input)).toBe('ALTER TABLE "t" ADD CONSTRAINT "t_qty_check" CHECK ("qty" > 0) NOT VALID;');
  });

  test('FK6: ADD CONSTRAINT ... UNIQUE USING INDEX is left untouched', () => {
    // That grammar takes no NOT VALID. The second case guards the quoted-identifier
    // path: a constraint *named* "check_..." must not be read as a CHECK constraint.
    const unique = 'ALTER TABLE "t" ADD CONSTRAINT "t_title_unique" UNIQUE USING INDEX "t_title_idx";';
    expect(transformSql(unique)).toBe(unique);
    const named = 'ALTER TABLE "t" ADD CONSTRAINT "check_positive" UNIQUE USING INDEX "t_qty_idx";';
    expect(transformSql(named)).toBe(named);
  });

  test('FK7: ADD CONSTRAINT without NOT VALID is flagged', () => {
    // Hand-written SQL that bypasses the appender (here: no trailing semicolon)
    // must still be caught before it reaches DSQL.
    const stmt = 'ALTER TABLE "t" ADD CONSTRAINT "t_userId_fk" FOREIGN KEY ("userId") REFERENCES "users"("id")';
    expect(validateSql(stmt).map((e) => e.pattern)).toContain('ADD CONSTRAINT without NOT VALID');
    expect(() => validateStatement(stmt, 'test.sql')).toThrow('ADD CONSTRAINT without NOT VALID');
  });

  test('FK8: full generate path (transform then validate) yields valid FK DDL', () => {
    // End-to-end: breakpointed drizzle-kit output containing an FK survives
    // transform + validate with the FK intact and NOT VALID applied.
    const generated = [
      'CREATE TABLE "t" (',
      '\t"id" text PRIMARY KEY NOT NULL,',
      '\t"userId" text NOT NULL',
      ');--> statement-breakpoint',
      'ALTER TABLE "t" ADD CONSTRAINT "t_userId_users_id_fk" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;',
    ].join('\n');

    const transformed = transformSql(generated);

    expect(validateSql(transformed)).toHaveLength(0);
    expect(transformed).toContain('FOREIGN KEY ("userId") REFERENCES "users"("id")');
    expect(transformed).toContain('NOT VALID;');
  });

  test('FK9: ALTER TABLE ASYNC ... VALIDATE CONSTRAINT is a transform fixed point', () => {
    const stmt = 'ALTER TABLE ASYNC "t" VALIDATE CONSTRAINT "t_userId_users_id_fk";';
    expect(transformSql(stmt)).toBe(stmt);
    expect(validateSql(stmt)).toHaveLength(0);
  });

  test('FK10: ADD COLUMN with an inline REFERENCES is rejected', () => {
    // DSQL's ADD COLUMN grammar carries no constraints. Add the column, backfill,
    // then ADD CONSTRAINT ... NOT VALID.
    const stmt = 'ALTER TABLE "t" ADD COLUMN "userId" text REFERENCES "users"("id");';
    expect(validateSql(stmt).map((e) => e.pattern)).toContain('ADD COLUMN with constraint');
  });

  test('FK11: SET NULL / SET DEFAULT referential actions are not flagged', () => {
    // The SET DEFAULT / SET NOT NULL unfixable patterns must not false-positive on
    // FK referential actions.
    const setNull = 'ALTER TABLE "t" ADD CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "u"("id") ON DELETE SET NULL;';
    const setDefault =
      'ALTER TABLE "t" ADD CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "u"("id") ON DELETE SET DEFAULT;';
    expect(validateSql(transformSql(setNull))).toHaveLength(0);
    expect(validateSql(transformSql(setDefault))).toHaveLength(0);
  });
});
