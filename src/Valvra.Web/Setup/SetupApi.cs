using Microsoft.AspNetCore.Antiforgery;
using Valvra.Core;
using Valvra.Web.Administration;
using Valvra.Web.Localization;

namespace Valvra.Web.Setup;

public static class SetupApi
{
    private static readonly SemaphoreSlim SetupLock = new(1, 1);
    public static void MapSetupApi(this WebApplication app, bool installedAtStartup)
    {
        var group = app.MapGroup("/api/setup").RequireAuthorization();
        group.MapGet("/status", (SetupConfigurationStore store, IAntiforgery csrf, HttpContext context) =>
            Results.Ok(new { installed = store.HasSettings, canConfigure = store.CanConfigure, restartRequired = store.HasSettings && !installedAtStartup,
                version = BuildInformation.Version, csrfToken = csrf.GetAndStoreTokens(context).RequestToken }));
        group.MapPost("/draft/load", async (SetupConfigurationStore store, HttpContext context) =>
        {
            RequireToken(store, context);
            await SetupLock.WaitAsync(context.RequestAborted);
            try
            {
                RequireToken(store, context);
                context.Response.Headers.CacheControl = "no-store";
                return Results.Ok(new { draft = store.ReadDraft() });
            }
            finally { SetupLock.Release(); }
        });
        group.MapPost("/draft", async (SetupDraft body, SetupConfigurationStore store, HttpContext context) =>
        {
            RequireToken(store, context);
            await SetupLock.WaitAsync(context.RequestAborted);
            try
            {
                RequireToken(store, context);
                store.SaveDraft(body);
                return Results.Ok(new { saved = true });
            }
            finally { SetupLock.Release(); }
        });
        group.MapPost("/test-databases", async (SetupRequest body, SetupConfigurationStore store, SetupValidator validator, HttpContext context) =>
        {
            RequireToken(store, context);
            await SetupLock.WaitAsync(context.RequestAborted);
            try
            {
                RequireToken(store, context);
                var checks = await validator.TestDatabasesAsync(body, context.RequestAborted);
                var text = context.RequestServices.GetRequiredService<UiText>();
                return Results.Ok(new { passed = checks.All(x => x.Passed), checks = checks.Select(x => Localize(x, text)) });
            }
            finally { SetupLock.Release(); }
        });
        group.MapPost("/validate", async (SetupRequest body, SetupConfigurationStore store, SetupValidator validator, IIdentityProvider identity, HttpContext context) =>
        {
            RequireToken(store, context);
            await SetupLock.WaitAsync(context.RequestAborted);
            try
            {
                RequireToken(store, context);
                var sid = identity.GetSubjectId(context.User) ?? throw new AccessDeniedException();
                var state = await store.GetSetupStateAsync(context.RequestAborted);
                var result = await validator.ValidateAsync(body, sid, context.RequestAborted, state.InstallationId, state.CheckpointDirectory);
                var text = context.RequestServices.GetRequiredService<UiText>();
                var settings = result.Settings;
                var advisories = SecurityAdvisories.Read(settings.VaultDatabase, settings.AuditDatabase, settings.KeyProtection, settings.Integrity);
                return Results.Ok(new { passed = result.Passed, checks = result.Checks.Select(x => Localize(x, text)), advisories });
            }
            finally { SetupLock.Release(); }
        });
        group.MapPost("/finish", async (SetupRequest body, SetupConfigurationStore store, SetupValidator validator, IIdentityProvider identity, HttpContext context) =>
        {
            RequireToken(store, context);
            await SetupLock.WaitAsync(context.RequestAborted);
            try
            {
                RequireToken(store, context);
                var sid = identity.GetSubjectId(context.User) ?? throw new AccessDeniedException();
                var state = await store.GetSetupStateAsync(context.RequestAborted);
                var result = await validator.ValidateAsync(body, sid, context.RequestAborted, state.InstallationId, state.CheckpointDirectory);
                var text = context.RequestServices.GetRequiredService<UiText>();
                if (!result.Passed) return Results.BadRequest(new { error = text.Get("Installationskontrollerna måste passera innan konfigurationen sparas."), checks = result.Checks.Select(x => Localize(x, text)) });
                // Validation can take time. A rotated code or changed installation invalidates this attempt.
                RequireToken(store, context);
                if (state != await store.GetSetupStateAsync(context.RequestAborted))
                    throw new VaultConflictException("Posten har ändrats. Ladda om före nytt försök.");
                if (state.CheckpointDirectory is null)
                    await validator.InitializeIntegrityAsync(result.Settings, store.IntegrityDirectory, context.RequestAborted);
                if (state.SettingsRevision is null)
                    await validator.BootstrapAdministratorAsync(result.Settings, store.IntegrityDirectory, sid, context.TraceIdentifier, context.RequestAborted);
                await store.CompleteSetupAsync(result.Settings, state, context.Request.Headers["X-SETUP-TOKEN"].ToString(), context.RequestAborted);
                return Results.Ok(new { saved = true, restartRequired = true });
            }
            finally { SetupLock.Release(); }
        });
    }
    private static object Localize(SetupCheck check, UiText text) => new
    {
        name = text.Get(check.Name), check.Passed, message = text.Get(check.Message),
        nameKey = check.Name, messageKey = check.Message, details = check.Details
    };
    private static void RequireToken(SetupConfigurationStore store, HttpContext context)
    { if (!store.ValidateToken(context.Request.Headers["X-SETUP-TOKEN"].ToString())) throw new AccessDeniedException(); }
}
