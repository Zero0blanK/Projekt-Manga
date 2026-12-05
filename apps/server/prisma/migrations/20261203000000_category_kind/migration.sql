-- Categories are now scoped per media kind (`manga`, `anime`, ...).
-- Existing categories stay as `manga`, and two kinds can share the same category name.
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_categories" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'manga',
    "name" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "categories_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_categories" ("id", "user_id", "kind", "name", "key", "created_at", "updated_at")
SELECT "id", "user_id", 'manga', "name", "key", "created_at", "updated_at" FROM "categories";
DROP TABLE "categories";
ALTER TABLE "new_categories" RENAME TO "categories";
CREATE UNIQUE INDEX "categories_user_id_kind_key_key" ON "categories"("user_id", "kind", "key");
-- A unique index treats NULLs as distinct, so the anonymous list keeps its own partial unique index.
CREATE UNIQUE INDEX "categories_anonymous_kind_key_key" ON "categories"("kind", "key") WHERE "user_id" IS NULL;
PRAGMA foreign_key_check;
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
