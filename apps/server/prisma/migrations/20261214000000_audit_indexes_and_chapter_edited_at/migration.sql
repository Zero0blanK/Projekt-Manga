-- Add edited_at to user_chapter_state for bookmark LWW sync across devices.
ALTER TABLE "user_chapter_state" ADD COLUMN "edited_at" DATETIME;

-- Composite indexes for common library, history, update_log, and restore_job queries.
CREATE INDEX "mangas_in_library_kind_updated_at_idx" ON "mangas"("in_library", "kind", "updated_at");
CREATE INDEX "histories_user_id_deleted_at_last_read_idx" ON "histories"("user_id", "deleted_at", "last_read");
CREATE INDEX "histories_user_id_manga_id_idx" ON "histories"("user_id", "manga_id");
CREATE INDEX "update_logs_source_id_created_at_idx" ON "update_logs"("source_id", "created_at");
CREATE INDEX "restore_jobs_updated_at_idx" ON "restore_jobs"("updated_at");

-- Prevent concurrent duplicate active downloads for the same chapter.
DELETE FROM "downloads"
WHERE "status" IN ('PENDING', 'DOWNLOADING')
  AND "rowid" NOT IN (
    SELECT MAX("rowid") FROM "downloads"
    WHERE "status" IN ('PENDING', 'DOWNLOADING')
    GROUP BY "chapter_id"
  );

CREATE UNIQUE INDEX "downloads_active_chapter_unique"
  ON "downloads"("chapter_id")
  WHERE "status" IN ('PENDING', 'DOWNLOADING');
