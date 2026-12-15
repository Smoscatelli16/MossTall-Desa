-- prisma/sql/067_pg_trgm_and_unaccent.sql
-- Brief #067 (Task 67.1): Extensiones e índices GIN trigram en PostgreSQL para búsqueda tolerante a errores

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE INDEX IF NOT EXISTS "Product_title_trgm_idx"
  ON "Product" USING GIN ("title" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "Product_brand_trgm_idx"
  ON "Product" USING GIN ("brand" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "Product_model_trgm_idx"
  ON "Product" USING GIN ("model" gin_trgm_ops);