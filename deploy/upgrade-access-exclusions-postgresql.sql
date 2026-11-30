-- Valvra 1.3.0 vault database, not the audit database. Run the entire file.
START TRANSACTION;
DO $guard$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM "__EFMigrationsHistory" WHERE "MigrationId" = '20261005175321_IntegrityAndLicenseHistory') THEN
        RAISE EXCEPTION 'Expected the Valvra 1.3.0 vault schema. Check the database and source release.';
    END IF;
    IF EXISTS (SELECT 1 FROM "__EFMigrationsHistory" WHERE "MigrationId" > '20261014155601_AccessExclusions') THEN
        RAISE EXCEPTION 'The vault already has a newer migration. Check the target release.';
    END IF;
END $guard$;

DO $EF$
BEGIN
    IF NOT EXISTS(SELECT 1 FROM "__EFMigrationsHistory" WHERE "MigrationId" = '20261014155601_AccessExclusions') THEN
    CREATE TABLE "Exclusions" (
        "Id" uuid NOT NULL,
        "TargetKind" integer NOT NULL,
        "TargetId" uuid NOT NULL,
        "Provider" character varying(128) NOT NULL,
        "SubjectId" character varying(512) NOT NULL,
        "CreatedBy" character varying(512) NOT NULL,
        "CreatedAt" bigint NOT NULL,
        "Revision" bigint NOT NULL,
        CONSTRAINT "PK_Exclusions" PRIMARY KEY ("Id")
    );
    END IF;
END $EF$;

DO $EF$
BEGIN
    IF NOT EXISTS(SELECT 1 FROM "__EFMigrationsHistory" WHERE "MigrationId" = '20261014155601_AccessExclusions') THEN
    CREATE UNIQUE INDEX "IX_Exclusions_TargetKind_TargetId_Provider_SubjectId" ON "Exclusions" ("TargetKind", "TargetId", "Provider", "SubjectId");
    END IF;
END $EF$;

DO $EF$
BEGIN
    IF NOT EXISTS(SELECT 1 FROM "__EFMigrationsHistory" WHERE "MigrationId" = '20261014155601_AccessExclusions') THEN
    INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion")
    VALUES ('20261014155601_AccessExclusions', '10.0.12');
    END IF;
END $EF$;
COMMIT;
