-- One repository list for every kind of extension index. Existing rows were all added
-- through the app's own index format.
ALTER TABLE "extension_repositories" ADD COLUMN "format" TEXT NOT NULL DEFAULT 'projekt';
