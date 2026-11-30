-- Valvra 1.3.0 vault database, not the audit database. Run the entire file.
SET XACT_ABORT ON;
IF NOT EXISTS (SELECT 1 FROM [__EFMigrationsHistory] WHERE [MigrationId] = N'20261005175119_IntegrityAndLicenseHistory')
    THROW 50001, 'Expected the Valvra 1.3.0 vault schema. Check the database and source release.', 1;
IF EXISTS (SELECT 1 FROM [__EFMigrationsHistory] WHERE [MigrationId] > N'20261014155449_AccessExclusions')
    THROW 50002, 'The vault already has a newer migration. Check the target release.', 1;

BEGIN TRANSACTION;
IF NOT EXISTS (
    SELECT * FROM [__EFMigrationsHistory]
    WHERE [MigrationId] = N'20261014155449_AccessExclusions'
)
BEGIN
    CREATE TABLE [Exclusions] (
        [Id] uniqueidentifier NOT NULL,
        [TargetKind] int NOT NULL,
        [TargetId] uniqueidentifier NOT NULL,
        [Provider] nvarchar(128) NOT NULL,
        [SubjectId] nvarchar(512) NOT NULL,
        [CreatedBy] nvarchar(512) NOT NULL,
        [CreatedAt] bigint NOT NULL,
        [Revision] bigint NOT NULL,
        CONSTRAINT [PK_Exclusions] PRIMARY KEY ([Id])
    );
END;

IF NOT EXISTS (
    SELECT * FROM [__EFMigrationsHistory]
    WHERE [MigrationId] = N'20261014155449_AccessExclusions'
)
BEGIN
    CREATE UNIQUE INDEX [IX_Exclusions_TargetKind_TargetId_Provider_SubjectId] ON [Exclusions] ([TargetKind], [TargetId], [Provider], [SubjectId]);
END;

IF NOT EXISTS (
    SELECT * FROM [__EFMigrationsHistory]
    WHERE [MigrationId] = N'20261014155449_AccessExclusions'
)
BEGIN
    INSERT INTO [__EFMigrationsHistory] ([MigrationId], [ProductVersion])
    VALUES (N'20261014155449_AccessExclusions', N'10.0.12');
END;

COMMIT;
GO
