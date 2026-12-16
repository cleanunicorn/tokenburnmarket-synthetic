CREATE TABLE "staging_costs" (
	"day" date PRIMARY KEY NOT NULL,
	"model_cents" jsonb NOT NULL,
	"total_cents" integer NOT NULL
);
