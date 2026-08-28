ALTER TABLE "TodoItem" ADD CONSTRAINT "TodoItem_userId_User_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE no action ON UPDATE no action NOT VALID;

-- Hand-added: NOT VALID enforces the constraint on new writes immediately but leaves
-- pre-existing rows unchecked. VALIDATE CONSTRAINT scans them as an async DDL job —
-- fire-and-forget like CREATE INDEX ASYNC; monitor with sys.jobs.
ALTER TABLE ASYNC "TodoItem" VALIDATE CONSTRAINT "TodoItem_userId_User_id_fk";