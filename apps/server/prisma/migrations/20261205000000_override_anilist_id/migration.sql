-- The AniList entry a reader picked for a title (0 = don't use AniList). Null keeps the
-- automatic lookup, so existing edits behave as before.
ALTER TABLE "manga_overrides" ADD COLUMN "anilist_id" INTEGER;
