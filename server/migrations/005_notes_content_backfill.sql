-- Backfill notes.content from legacy notes.body left NULL by migration 003.
UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;
