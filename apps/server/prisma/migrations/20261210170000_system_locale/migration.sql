ALTER TABLE "SystemSetting" ADD COLUMN "locale" TEXT
  CHECK ("locale" IN ('zh-CN', 'en'));

-- Existing tasks keep the language used before the setting was introduced.
ALTER TABLE "Task" ADD COLUMN "outputLocale" TEXT NOT NULL DEFAULT 'zh-CN'
  CHECK ("outputLocale" IN ('zh-CN', 'en'));

CREATE FUNCTION ci_agent_current_locale() RETURNS TEXT
LANGUAGE SQL STABLE
SET search_path FROM CURRENT
AS $$
  SELECT COALESCE((SELECT "locale" FROM "SystemSetting" WHERE "id" = 'system'), 'zh-CN');
$$;

-- Evaluate at INSERT, including inserts outside the Prisma task delegate.
ALTER TABLE "Task" ALTER COLUMN "outputLocale" SET DEFAULT ci_agent_current_locale();
