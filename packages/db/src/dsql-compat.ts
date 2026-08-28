// Pure functions for DSQL compatibility: transform drizzle-kit output and validate SQL.

/**
 * Normalize SQL for keyword matching: strip comments and double-quoted identifiers so
 * they can't cause false positives (e.g. a column named `"default"` must not match the
 * ADD COLUMN DEFAULT check). Removes: block comments, line comments, quoted identifiers.
 */
function stripForMatching(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '') // block comments /* ... */
    .replace(/--[^\n]*/g, '') // line comments -- ...
    .replace(/"[^"]*"/g, ' ') // double-quoted identifiers ("default"/"unique"/table names)
    .trim();
}

/**
 * Transform drizzle-kit generated SQL for DSQL compatibility.
 * - statement-breakpoint → blank line
 * - CREATE [UNIQUE] INDEX → CREATE [UNIQUE] INDEX ASYNC
 * - ALTER TABLE ... ADD CONSTRAINT (FOREIGN KEY / CHECK) → NOT VALID appended
 */
export function transformSql(sql: string): string {
  let result = sql;

  // statement-breakpoint → blank line separator for SQL splitting
  // drizzle-kit outputs: "...;--> statement-breakpoint\nNEXT STATEMENT"
  // We need: "...;\n\nNEXT STATEMENT" (blank line for split)
  result = result.replace(/--> statement-breakpoint\n/g, '\n\n');

  // CREATE [UNIQUE] INDEX → ASYNC (skip if already ASYNC)
  result = result.replace(/CREATE\s+(UNIQUE\s+)?INDEX(?!\s+ASYNC)/gi, (_match, unique) =>
    unique ? `CREATE UNIQUE INDEX ASYNC` : `CREATE INDEX ASYNC`,
  );

  // Remove USING btree — DSQL indexes are B-tree by default and do not support the USING clause.
  result = result.replace(/\s+USING\s+btree/gi, '');

  // ALTER TABLE ... ADD CONSTRAINT → append NOT VALID.
  // DSQL requires NOT VALID when adding a CHECK or FOREIGN KEY constraint to an existing
  // table; existing rows are checked separately via ALTER TABLE ASYNC ... VALIDATE CONSTRAINT.
  // Inline constraints in CREATE TABLE take no NOT VALID and are left alone, as is
  // ADD CONSTRAINT ... UNIQUE USING INDEX (its grammar has no NOT VALID).
  result = result.replace(/ALTER\s+TABLE\s[^;]*?\bADD\s+CONSTRAINT\b[^;]*;/gi, (statement) => {
    // Decide on the keyword-only view so quoted identifiers (e.g. a constraint named
    // "check_positive") can neither trigger nor mask the match.
    const stripped = stripForMatching(statement);
    if (!/\bADD\s+CONSTRAINT\b/i.test(stripped)) return statement;
    if (!/\b(?:FOREIGN\s+KEY|CHECK)\b/i.test(stripped)) return statement;
    if (/\bNOT\s+VALID\b/i.test(stripped)) return statement; // already transformed
    return statement.replace(/;$/, ' NOT VALID;');
  });

  return result;
}

interface ValidationError {
  pattern: string;
  message: string;
}

const UNFIXABLE_PATTERNS: { pattern: RegExp; name: string; message: string }[] = [
  { pattern: /ALTER\s+.*\s+TYPE\s+/i, name: 'ALTER COLUMN TYPE', message: 'Table recreation required.' },
  { pattern: /DROP\s+COLUMN/i, name: 'DROP COLUMN', message: 'Table recreation required.' },
  { pattern: /\bSERIAL\b/i, name: 'SERIAL', message: 'Use IDENTITY columns or UUID instead.' },
  { pattern: /\bSET\s+NOT\s+NULL\b/i, name: 'SET NOT NULL', message: 'Table recreation required.' },
  { pattern: /\bDROP\s+NOT\s+NULL\b/i, name: 'DROP NOT NULL', message: 'Table recreation required.' },
  {
    // Anchored to ALTER COLUMN: `ON DELETE SET DEFAULT` is a legal FK referential action.
    pattern: /\bALTER\s+COLUMN\b[^;]*\bSET\s+DEFAULT\b/i,
    name: 'SET DEFAULT',
    message: 'Table recreation required.',
  },
  { pattern: /\bDROP\s+DEFAULT\b/i, name: 'DROP DEFAULT', message: 'Table recreation required.' },
  { pattern: /\bTRUNCATE\b/i, name: 'TRUNCATE', message: 'Use DELETE FROM instead.' },
  {
    // DSQL `ALTER TABLE ADD COLUMN` grammar is `ADD [COLUMN] name data_type [STORAGE ...]` only —
    // no DEFAULT / NOT NULL / CHECK / UNIQUE / PRIMARY KEY / REFERENCES. Anchored to ADD COLUMN so
    // inline constraints in CREATE TABLE (which DSQL does allow) are not flagged.
    pattern: /ADD\s+COLUMN\b[^;]*\b(?:DEFAULT|NOT\s+NULL|CHECK|UNIQUE|PRIMARY\s+KEY|REFERENCES)\b/i,
    name: 'ADD COLUMN with constraint',
    message:
      'DSQL ADD COLUMN cannot carry DEFAULT/NOT NULL/CHECK/UNIQUE/PRIMARY KEY/REFERENCES. Add the column nullable, backfill via a data migration, then add the constraint with ALTER TABLE ... ADD CONSTRAINT ... NOT VALID.',
  },
];

// Post-transform safety checks (should have been fixed by transform)
const POST_TRANSFORM_CHECKS: { pattern: RegExp; name: string; message: string }[] = [
  {
    // Lookahead is anchored to the token immediately after INDEX (DSQL syntax: `CREATE INDEX ASYNC name`).
    // A greedy `(?!.*ASYNC)` would false-negative on an index whose *name* contains "async".
    pattern: /CREATE\s+(UNIQUE\s+)?INDEX\s+(?!ASYNC\b)/i,
    name: 'CREATE INDEX without ASYNC',
    message: 'CREATE INDEX must use ASYNC keyword.',
  },
  {
    // Anchored to ADD CONSTRAINT so table constraints inside CREATE TABLE (no NOT VALID in
    // that grammar) and ALTER TABLE ASYNC ... VALIDATE CONSTRAINT are not flagged.
    pattern: /\bADD\s+CONSTRAINT\b(?![\s\S]*\bNOT\s+VALID\b)[\s\S]*\b(?:FOREIGN\s+KEY|CHECK)\b/i,
    name: 'ADD CONSTRAINT without NOT VALID',
    message:
      'DSQL requires NOT VALID on ALTER TABLE ... ADD CONSTRAINT (CHECK/FOREIGN KEY). Append NOT VALID, then check existing rows with ALTER TABLE ASYNC ... VALIDATE CONSTRAINT.',
  },
];

/**
 * Validate SQL for DSQL compatibility. Returns errors for unfixable patterns.
 * Operates on already-transformed SQL.
 */
export function validateSql(sql: string): ValidationError[] {
  const errors: ValidationError[] = [];
  const statements = sql
    .split('\n\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    const stripped = stripForMatching(stmt);
    if (stripped.length === 0) continue;

    for (const { pattern, name, message } of [...UNFIXABLE_PATTERNS, ...POST_TRANSFORM_CHECKS]) {
      if (pattern.test(stripped)) {
        errors.push({ pattern: name, message });
      }
    }
  }
  return errors;
}

/**
 * Validate a single SQL statement at migration runtime.
 * Throws on DSQL-incompatible patterns.
 */
export function validateStatement(statement: string, file: string): void {
  const stripped = stripForMatching(statement);
  if (stripped.length === 0) return;
  const allPatterns = [...UNFIXABLE_PATTERNS, ...POST_TRANSFORM_CHECKS];
  for (const { pattern, name, message } of allPatterns) {
    if (pattern.test(stripped)) {
      throw new Error(
        `DSQL incompatible SQL in ${file}: ${name} — ${message}\n  Statement: ${statement.slice(0, 200)}`,
      );
    }
  }
}
