-- Project profile phase 2, output-side filter (docs/design/project-profile-design.md
-- §2.2.8, §2.2.10). The vectors themselves live in "ProfileEmbedding", which is NOT
-- created here: the server creates it with raw SQL at startup once pgvector is
-- available (apps/server/src/profile-embedding-store.ts).
-- AlterTable
ALTER TABLE "ProfileSetting" ADD COLUMN "outputFilterEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ProfileSetting" ADD COLUMN "outputFilterThreshold" DOUBLE PRECISION NOT NULL DEFAULT 0.85;
ALTER TABLE "ProfileSetting" ADD COLUMN "embeddingCredentialId" TEXT;
ALTER TABLE "ProfileSetting" ADD COLUMN "embeddingModel" TEXT;
