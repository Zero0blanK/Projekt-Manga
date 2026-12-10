-- A page's saved translation (see schema.prisma, model page_translation), keyed by chapter
-- and page number so it survives reloads, restarts and the page's URL changing.
CREATE TABLE "page_translations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "owner_key" TEXT NOT NULL,
    "user_id" TEXT,
    "scope_key" TEXT NOT NULL,
    "page_key" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "regions_json" TEXT NOT NULL,
    "source_texts_json" TEXT NOT NULL,
    "shown" BOOLEAN NOT NULL DEFAULT true,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "page_translations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "page_translations_owner_key_scope_key_page_key_target_key" ON "page_translations"("owner_key", "scope_key", "page_key", "target");

-- CreateIndex
CREATE INDEX "page_translations_owner_key_scope_key_target_idx" ON "page_translations"("owner_key", "scope_key", "target");

-- CreateIndex
CREATE INDEX "page_translations_owner_key_updated_at_idx" ON "page_translations"("owner_key", "updated_at");
