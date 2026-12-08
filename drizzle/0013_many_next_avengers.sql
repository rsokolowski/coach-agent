ALTER TABLE "agent_audit" DROP CONSTRAINT "agent_audit_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "agent_audit" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_audit" ADD CONSTRAINT "agent_audit_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;