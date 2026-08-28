ALTER TABLE "TodoItem" ADD CONSTRAINT "TodoItem_userId_User_id_fk" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE no action ON UPDATE no action NOT VALID;
