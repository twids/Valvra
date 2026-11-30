using Microsoft.EntityFrameworkCore;
using Valvra.Core;
using Valvra.Infrastructure.Services;
using Microsoft.AspNetCore.Http;
using System.Security.Claims;
using Valvra.Infrastructure.Identity;
using Valvra.Web;
using Xunit;

namespace Valvra.Tests;

public sealed class GlobalRoleRevocationTests
{
    private sealed class Directory : IDirectoryProvider
    {
        public string ProviderId => "ad";
        public HashSet<string> Disabled {get;}=[];
        public string? ResolvedId {get;set;}
        public HashSet<string> RequestedNames { get; } = [];
        public Task<Actor> ResolveAsync(string id,CancellationToken ct)=>Disabled.Contains(id)
            ? throw new AccessDeniedException() : Task.FromResult(new Actor("ad",ResolvedId ?? id,id,new HashSet<string>(),true,false,false));
        public Task<IReadOnlyList<DirectorySubject>> SearchAsync(string query,SubjectKind kind,CancellationToken ct)=>Task.FromResult<IReadOnlyList<DirectorySubject>>([]);
        public Task<DirectorySubject?> FindAsync(string id, SubjectKind kind, CancellationToken ct)
        {
            RequestedNames.Add(id);
            return Task.FromResult<DirectorySubject?>(Disabled.Contains(id) ? null : new("ad", id, id, kind));
        }
    }
    [Fact]
    public async Task RoleChangesRevalidateTheAdministratorAfterAuditDelivery()
    {
        await using var f = await VaultServiceTests.Fixture.CreateAsync();
        var directory = new Directory();
        var globals = new GlobalRoleService(f.Db, f.Integrity, f.Audit, directory, f.Clock);
        await globals.BootstrapAsync(f.User, "setup", default);
        f.Transport.AfterSend = () => directory.Disabled.Add(f.User.SubjectId);
        await Assert.ThrowsAsync<AccessDeniedException>(() => globals.SetAsync(f.User, "ad", "other", SubjectKind.User,
            GlobalRole.Auditor, 0, "test", default));
        Assert.DoesNotContain(await f.Db.Grants.AsNoTracking().ToListAsync(), x => x.SubjectId == "other");
        Assert.DoesNotContain(f.Transport.Events, x => x.Action == "GlobalRoles.Update" && x.Phase == AuditPhase.Committed);
    }

    [Theory]
    [InlineData(GlobalRole.AccessAdministrator)]
    [InlineData(GlobalRole.GlobalAdministrator)]
    public async Task ExclusionListResolvesOnlyVisibleRowsAndExplicitSelfRestoration(GlobalRole role)
    {
        await using var f = await VaultServiceTests.Fixture.CreateAsync();
        var directory = new Directory();
        var globals = new GlobalRoleService(f.Db, f.Integrity, f.Audit, directory, f.Clock);
        await globals.BootstrapAsync(f.User, "setup", default);
        await globals.SetAsync(f.User, "ad", "admin", SubjectKind.User, role, 0, "grant", default);
        var visibleGroup = await f.Vault.CreateGroupAsync(f.User, "Visible", null, "create", default);
        var own = await globals.ExcludeAsync(f.User, TargetKind.Group, f.GroupId, "ad", "admin", "own", default);
        await globals.ExcludeAsync(f.User, TargetKind.Resource, f.ResourceId, "ad", "hidden-person", "hidden", default);
        var visible = await globals.ExcludeAsync(f.User, TargetKind.Group, visibleGroup, "ad", "visible-person", "visible", default);
        directory.RequestedNames.Clear();
        var rows = await globals.ExclusionsAsync(f.User with { SubjectId = "admin" }, default);
        Assert.Contains(rows, row => row.Id == visible);
        Assert.Equal(role == GlobalRole.GlobalAdministrator, rows.Any(row => row.Id == own));
        Assert.DoesNotContain(rows, row => row.TargetId == f.ResourceId);
        Assert.DoesNotContain("hidden-person", directory.RequestedNames);
        Assert.Contains("visible-person", directory.RequestedNames);
    }

    [Fact]
    public async Task FailedIdentityBindingCannotPopulateTheRequestCache()
    {
        await using var f = await VaultServiceTests.Fixture.CreateAsync();
        var directory = new Directory { ResolvedId = "different-user" };
        var globals = new GlobalRoleService(f.Db, f.Integrity, f.Audit, directory, f.Clock);
        var current = new CurrentActor(new WindowsIdentityProvider(), directory, f.Audit, f.Integrity, globals);
        var context = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.PrimarySid, f.User.SubjectId)], "test"))
        };
        await Assert.ThrowsAsync<AccessDeniedException>(() => current.GetAsync(context));
        await Assert.ThrowsAsync<AccessDeniedException>(() => current.GetAsync(context));
        directory.ResolvedId = null;
        Assert.Equal(f.User.SubjectId, (await current.GetAsync(context)).SubjectId);
    }
    [Fact]
    public async Task DisabledAccountsCanBeRevokedButCannotReplaceTheLastAdministrator()
    {
        await using var f=await VaultServiceTests.Fixture.CreateAsync(); var directory=new Directory();
        var globals=new GlobalRoleService(f.Db,f.Integrity,f.Audit,directory,f.Clock);
        var roles=GlobalRole.AccessAdministrator|GlobalRole.SystemAdministrator;
        await globals.BootstrapAsync(f.User,"setup",default);
        await globals.SetAsync(f.User,"ad","disabled",SubjectKind.User,roles,0,"grant",default);
        directory.Disabled.Add("disabled");
        await Assert.ThrowsAsync<VaultValidationException>(()=>globals.SetAsync(f.User,"ad","user",SubjectKind.User,GlobalRole.None,1,"remove",default));
        await globals.SetAsync(f.User,"ad","other",SubjectKind.User,roles,0,"grant",default);
        await globals.SetAsync(f.User,"ad","disabled",SubjectKind.User,GlobalRole.None,1,"revoke",default);
        await globals.SetAsync(f.User,"ad","user",SubjectKind.User,GlobalRole.None,1,"revoke",default);
        Assert.Equal("other",(await globals.ReadAsync(f.User with {SubjectId="other"},default)).Single().SubjectId);
    }
    [Fact]
    public async Task NormalResourceGrantApiCannotWriteGlobalRoleBitsOrSystemTargets()
    {
        await using var f=await VaultServiceTests.Fixture.CreateAsync();
        await Assert.ThrowsAsync<VaultValidationException>(()=>f.Vault.GrantAsync(f.User,new AccessGrant {TargetKind=TargetKind.System,TargetId=f.Integrity.InstallationId,SubjectKind=SubjectKind.User,
            Provider="ad",SubjectId="outsider",Permissions=(VaultPermission)(int)GlobalRole.AccessAdministrator},"attempt",default));
        Assert.Empty(await f.Db.Grants.Where(x=>x.TargetKind==TargetKind.System).ToListAsync());
    }
}
