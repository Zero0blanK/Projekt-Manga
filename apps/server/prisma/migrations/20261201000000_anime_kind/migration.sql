-- Anime alongside manga. Titles, sources and chapters share their tables across content
-- kinds, and `kind` says which. Every existing row is manga, so the defaults keep it that way.
ALTER TABLE "mangas" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'manga';
ALTER TABLE "installed_extensions" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'manga';

-- Episode playback position and length, in seconds.
ALTER TABLE "chapters" ADD COLUMN "last_position_sec" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "chapters" ADD COLUMN "duration_sec" INTEGER;
ALTER TABLE "user_chapter_state" ADD COLUMN "last_position_sec" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "histories" ADD COLUMN "seconds_watched" INTEGER NOT NULL DEFAULT 0;
