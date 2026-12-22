-- Trust & Safety: content reports and user blocks (App Store Guideline 1.2).
-- Additive only: two new tables and two enums; no existing data is touched.

-- CreateEnum
CREATE TYPE "public"."ReportTargetType" AS ENUM ('USER', 'VENDOR', 'LISTING', 'REVIEW', 'MESSAGE', 'CONVERSATION');

-- CreateEnum
CREATE TYPE "public"."ReportStatus" AS ENUM ('PENDING', 'REVIEWING', 'ACTIONED', 'DISMISSED');

-- CreateTable
CREATE TABLE "public"."content_reports" (
    "id" UUID NOT NULL,
    "reporter_id" TEXT NOT NULL,
    "target_type" "public"."ReportTargetType" NOT NULL,
    "target_id" TEXT NOT NULL,
    "reported_user_id" TEXT,
    "reason" TEXT NOT NULL,
    "details" TEXT,
    "status" "public"."ReportStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "content_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."user_blocks" (
    "id" UUID NOT NULL,
    "blocker_id" TEXT NOT NULL,
    "blocked_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "content_reports_status_idx" ON "public"."content_reports"("status");

-- CreateIndex
CREATE INDEX "content_reports_reported_user_id_idx" ON "public"."content_reports"("reported_user_id");

-- CreateIndex
CREATE INDEX "content_reports_target_type_target_id_idx" ON "public"."content_reports"("target_type", "target_id");

-- CreateIndex
CREATE INDEX "user_blocks_blocker_id_idx" ON "public"."user_blocks"("blocker_id");

-- CreateIndex
CREATE INDEX "user_blocks_blocked_id_idx" ON "public"."user_blocks"("blocked_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_blocks_blocker_id_blocked_id_key" ON "public"."user_blocks"("blocker_id", "blocked_id");

-- AddForeignKey
ALTER TABLE "public"."content_reports" ADD CONSTRAINT "content_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."content_reports" ADD CONSTRAINT "content_reports_reported_user_id_fkey" FOREIGN KEY ("reported_user_id") REFERENCES "public"."user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_blocks" ADD CONSTRAINT "user_blocks_blocker_id_fkey" FOREIGN KEY ("blocker_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_blocks" ADD CONSTRAINT "user_blocks_blocked_id_fkey" FOREIGN KEY ("blocked_id") REFERENCES "public"."user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
