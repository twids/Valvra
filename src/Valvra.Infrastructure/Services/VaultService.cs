using Valvra.Infrastructure.Security;
using System.Text.Json;
using System.DirectoryServices.Protocols;
using Microsoft.EntityFrameworkCore;
using Valvra.Core;
using Valvra.Infrastructure.Auditing;
using Valvra.Infrastructure.Authorization;
using Valvra.Infrastructure.Data;

namespace Valvra.Infrastructure.Services;

public sealed record GroupView(Guid Id, Guid? ParentId, string Name, long Revision, bool CanManage, VaultPermission Permissions);
public sealed record ResourceView(Guid Id, Guid GroupId, string Name, long Revision, VaultPermission Permissions, bool CanManage);
public sealed record SecretView(Guid Id, string Title, int CurrentVersion, long Revision, string? LdapProfileId);
public sealed record SecretVersionView(int Version, DateTimeOffset CreatedAt, string CreatedBy, string? CreatedByName = null, string? SamAccountName = null);
public sealed record LicenseView(Guid Id, Guid ResourceId, string Product, string Vendor, string PurchaseReference,
    int Seats, int AssignedSeats, DateTimeOffset? ExpiresAt, long Revision, int CurrentVersion);
public sealed record LicenseAssignmentView(Guid Id,Guid LicenseId,string? UserProvider,string? UserId,Guid? ResourceId,int Seats,DateTimeOffset CreatedAt,string? UserName=null,string? SamAccountName=null,bool DestinationExcluded=false);
public sealed record LicenseOverviewPage(IReadOnlyList<LicenseView> Items,bool HasMore);
public sealed record LicenseDestinationView(Guid Id, string Name, string Path, VaultPermission Permissions, bool CanOpenResource);
public sealed record AccessView(IReadOnlyList<AccessGrant> Grants, IReadOnlyList<ResourceOwner> Owners, IReadOnlyList<DirectorySubject>? Subjects = null,
    VaultPermission EffectivePermissions = VaultPermission.None);

public sealed partial class VaultOperations(VaultDbContext db, AccessService access, AuditService audit, ISecretCipher cipher, TimeProvider clock,
    IDirectoryProvider directory, VaultIntegrity integrity)
{
    public async Task<IReadOnlyList<DirectorySubject>> ActivePeopleAsync(Actor actor,Guid? licenseId,CancellationToken ct)
    {
        if(licenseId is {} id)
        {
            var license=await db.Licenses.AsNoTracking().SingleOrDefaultAsync(x=>x.Id==id&&!x.Deleted,ct)??throw new AccessDeniedException();
            await access.RequireLicenseAsync(actor,license.ResourceId,VaultPermission.Modify,ct);
        }
        else if(!actor.IsEnabled||!actor.IsAccessAdministrator&&!(await GroupsAsync(actor,ct)).Any(x=>x.CanManage)&&!(await ResourcesAsync(actor,ct)).Any(x=>x.CanManage))
            throw new AccessDeniedException();
        var recent=await db.Audit.AsNoTracking().Where(x=>x.Action=="Session.Identified"&&x.ActorProvider==directory.ProviderId)
            .OrderByDescending(x=>x.Timestamp).Take(5000).Select(x=>x.ActorId).ToListAsync(ct);
        var result=new List<DirectorySubject>();
        using var budget=CancellationTokenSource.CreateLinkedTokenSource(ct);budget.CancelAfter(TimeSpan.FromSeconds(5));
        foreach(var subjectId in recent.Prepend(actor.SubjectId).Distinct(StringComparer.Ordinal).Take(100))
        {
            if(budget.IsCancellationRequested)break;
            try
            {
                var subject=await directory.FindAsync(subjectId,SubjectKind.User,budget.Token);
                if(subject is null)continue;
                if(subject.Provider!=actor.Provider||subject.Id!=subjectId||subject.Kind!=SubjectKind.User)throw new AccessDeniedException();
                result.Add(subject);
            }
            catch(Exception error)when(error is VaultUnavailableException or LdapException or DirectoryOperationException){break;}
            catch(OperationCanceledException)when(!ct.IsCancellationRequested){break;}
        }
        ct.ThrowIfCancellationRequested();
        return result.OrderBy(x=>x.SamAccountName??x.Name,StringComparer.OrdinalIgnoreCase).ToArray();
    }

    public async Task<IReadOnlyList<GroupView>> GroupsAsync(Actor actor, CancellationToken ct)
    {
        var result = new List<GroupView>();
        foreach (var group in await db.Groups.AsNoTracking().OrderBy(x => x.Name).ToListAsync(ct))
        {
            var manage = await access.CanManageAsync(actor, TargetKind.Group, group.Id, ct);
            var permissions = await access.EffectiveAsync(actor, TargetKind.Group, group.Id, ct);
            if (manage || permissions.HasFlag(VaultPermission.Metadata))
                result.Add(new(group.Id, group.ParentId, group.Name, group.Revision, manage, permissions));
        }
        return result;
    }

    public async Task<IReadOnlyList<ResourceView>> ResourcesAsync(Actor actor, CancellationToken ct)
    {
        var result = new List<ResourceView>();
        foreach (var resource in await db.Resources.AsNoTracking().OrderBy(x => x.Name).ToListAsync(ct))
        {
            var permissions = await access.EffectiveAsync(actor, TargetKind.Resource, resource.Id, ct);
            var manage = await access.CanManageAsync(actor, TargetKind.Resource, resource.Id, ct);
            if (manage || permissions.HasFlag(VaultPermission.Metadata))
                result.Add(new(resource.Id, resource.GroupId, resource.Name, resource.Revision, permissions, manage));
        }
        return result;
    }

    public async Task<Guid> CreateGroupAsync(Actor actor, string name, Guid? parentId, string correlation, CancellationToken ct)
    {
        Name(name);
        if (parentId is { } parent) await access.RequireAsync(actor, TargetKind.Group, parent, VaultPermission.ManageAccess, ct);
        else if (!actor.IsEnabled || !actor.IsAccessAdministrator) throw new AccessDeniedException();
        var id = Guid.NewGuid();
        return await audit.MutationAsync(actor, "Group.Create", id, correlation, async token =>
        {
            var fresh = await FreshActorAsync(actor, token);
            if (parentId is { } parent) await access.RequireAsync(fresh, TargetKind.Group, parent, VaultPermission.ManageAccess, token);
            else if (!fresh.IsEnabled || !fresh.IsAccessAdministrator) throw new AccessDeniedException();
            if (parentId is { } parentGroup) await ValidateGroupPlacementAsync(parentGroup, null, token);
            db.Groups.Add(new ResourceGroup { Id = id, Name = name.Trim(), ParentId = parentId, Revision = 1 });
            return id;
        }, ct, scopeHint: new(GroupId: id, Name: name.Trim(), ParentId: parentId));
    }

    public async Task<Guid> CreateResourceAsync(Actor actor, Guid groupId, string name, string correlation, CancellationToken ct)
    {
        Name(name);
        await access.RequireAsync(actor, TargetKind.Group, groupId, VaultPermission.ManageAccess, ct);
        var id = Guid.NewGuid();
        return await audit.MutationAsync(actor, "Resource.Create", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, TargetKind.Group, groupId, VaultPermission.ManageAccess, token);
            db.Resources.Add(new VaultResource { Id = id, GroupId = groupId, Name = name.Trim(), Revision = 1 });
            return id;
        }, ct, scopeHint: new(ResourceId: id, GroupId: groupId, Name: name.Trim()));
    }

    public async Task RenameGroupAsync(Actor actor, Guid id, string name, long revision, string correlation, CancellationToken ct)
    {
        Name(name);
        await access.RequireAsync(actor, TargetKind.Group, id, VaultPermission.ManageAccess, ct);
        await audit.MutationAsync(actor, "Group.Rename", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, TargetKind.Group, id, VaultPermission.ManageAccess, token);
            var group = await db.Groups.SingleAsync(x => x.Id == id, token);
            Revision(group.Revision, revision);
            group.Name = name.Trim(); group.Revision++;
            return true;
        }, ct);
    }

    public async Task RenameResourceAsync(Actor actor, Guid id, string name, long revision, string correlation, CancellationToken ct)
    {
        Name(name);
        await access.RequireAsync(actor, TargetKind.Resource, id, VaultPermission.ManageAccess, ct);
        await audit.MutationAsync(actor, "Resource.Rename", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, TargetKind.Resource, id, VaultPermission.ManageAccess, token);
            var resource = await db.Resources.SingleAsync(x => x.Id == id, token);
            Revision(resource.Revision, revision);
            resource.Name = name.Trim(); resource.Revision++;
            return true;
        }, ct);
    }

    public async Task<IReadOnlyList<SecretView>> SecretsAsync(Actor actor, Guid resourceId, CancellationToken ct)
    {
        await access.RequireAsync(actor, TargetKind.Resource, resourceId, VaultPermission.Metadata, ct);
        return await db.Secrets.AsNoTracking().Where(x => x.ResourceId == resourceId && !x.Deleted).OrderBy(x => x.Title)
            .Select(x => new SecretView(x.Id, x.Title, x.CurrentVersion, x.Revision, x.LdapProfileId)).ToListAsync(ct);
    }

    public async Task<Guid> CreateSecretAsync(Actor actor, Guid resourceId, string title, SecretPayload payload,
        string? ldapProfileId, string correlation, CancellationToken ct)
    {
        Name(title); ValidatePayload(payload);
        await access.RequireAsync(actor, TargetKind.Resource, resourceId, VaultPermission.Modify, ct);
        var id = Guid.NewGuid();
        var envelope = cipher.Encrypt(payload, id, 1, "secret", resourceId, integrity.InstallationId);
        return await audit.MutationAsync(actor, "Secret.Create", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, TargetKind.Resource, resourceId, VaultPermission.Modify, token);
            db.Secrets.Add(new SecretEntry { Id = id, ResourceId = resourceId, Title = title.Trim(), CurrentVersion = 1,
                Revision = 1, LdapProfileId = ldapProfileId });
            db.SecretVersions.Add(new SecretVersion { EntryId = id, Version = 1, EnvelopeJson = envelope,
                CreatedAt = clock.GetUtcNow(), CreatedBy = actor.SubjectId });
            return id;
        }, ct, scopeHint: new(ResourceId: resourceId));
    }

    public Task UpdateSecretAsync(Actor actor, Guid id, string title, SecretPayload? payload,
        string? ldapProfileId, long revision, string correlation, CancellationToken ct, SecretChange secretChange = SecretChange.Replace) =>
        UpdateSecretCoreAsync(actor, id, title, payload, ldapProfileId, revision, correlation, ct, secretChange, VaultPermission.Modify);

    private async Task UpdateSecretCoreAsync(Actor actor, Guid id, string title, SecretPayload? payload,
        string? ldapProfileId, long revision, string correlation, CancellationToken ct, SecretChange secretChange, VaultPermission required)
    {
        Name(title);
        if (secretChange is not (SecretChange.Preserve or SecretChange.Replace)
            || secretChange == SecretChange.Replace && payload is null || secretChange == SecretChange.Preserve && payload is not null)
            throw new VaultValidationException("Välj att bevara eller ersätta alla hemliga fält.");
        if(payload is not null) ValidatePayload(payload);
        var entry = await EntryAsync(id, ct);
        await access.RequireAsync(actor, TargetKind.Resource, entry.ResourceId, required, ct);
        await audit.MutationAsync(actor, "Secret.Update", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, TargetKind.Resource, entry.ResourceId, required, token);
            Revision(entry.Revision, revision);
            entry.Revision++; entry.Title = title.Trim(); entry.LdapProfileId = ldapProfileId;
            if(secretChange==SecretChange.Replace){entry.CurrentVersion++;
            db.SecretVersions.Add(new SecretVersion { EntryId = id, Version = entry.CurrentVersion,
                EnvelopeJson = cipher.Encrypt(payload, id, entry.CurrentVersion, "secret", entry.ResourceId, integrity.InstallationId),
                CreatedAt = clock.GetUtcNow(), CreatedBy = actor.SubjectId });}
            return true;
        }, ct);
    }

    public async Task<SecretPayload> RevealSecretAsync(Actor actor, Guid id, int? version, string action,
        string correlation, CancellationToken ct)
    {
        var entry = await EntryAsync(id, ct);
        await access.RequireAsync(actor, TargetKind.Resource, entry.ResourceId, VaultPermission.ReadSecret, ct);
        var selectedVersion = version ?? entry.CurrentVersion;
        var secret = await db.SecretVersions.AsNoTracking().SingleOrDefaultAsync(x => x.EntryId == id && x.Version == selectedVersion, ct)
            ?? throw new VaultValidationException("Versionen finns inte.");
        await audit.FlushAsync(ct);
        // Authorized release is acknowledged externally before plaintext is produced.
        await audit.RecordAsync(actor, action, id, "ReleaseAuthorized", correlation, ct);
        actor = await FreshActorAsync(actor, ct);
        await access.RequireAsync(actor, TargetKind.Resource, entry.ResourceId, VaultPermission.ReadSecret, ct);
        return cipher.Decrypt<SecretPayload>(secret.EnvelopeJson, id, selectedVersion, "secret", entry.ResourceId, integrity.InstallationId);
    }

    public async Task<IReadOnlyList<SecretVersionView>> VersionsAsync(Actor actor, Guid id, CancellationToken ct)
    {
        var entry = await EntryAsync(id, ct);
        await access.RequireAsync(actor, TargetKind.Resource, entry.ResourceId, VaultPermission.Metadata, ct);
        var versions = await db.SecretVersions.AsNoTracking().Where(x => x.EntryId == id).OrderByDescending(x => x.Version)
            .Select(x => new SecretVersionView(x.Version, x.CreatedAt, x.CreatedBy, null, null)).ToListAsync(ct);
        return await VersionNamesAsync(versions,ct);
    }

    private async Task<IReadOnlyList<SecretVersionView>> VersionNamesAsync(List<SecretVersionView> versions, CancellationToken ct)
    {
        var names=new Dictionary<string,DirectorySubject>(StringComparer.Ordinal);
        using var budget=CancellationTokenSource.CreateLinkedTokenSource(ct);budget.CancelAfter(TimeSpan.FromSeconds(5));
        foreach(var id in versions.Select(x=>x.CreatedBy).Distinct(StringComparer.Ordinal).Take(100))
        {
            if(budget.IsCancellationRequested)break;
            try
            {
                var subject=await directory.FindAsync(id,SubjectKind.User,budget.Token);
                if(subject is not null&&subject.Provider==directory.ProviderId&&subject.Id==id&&subject.Kind==SubjectKind.User)names[id]=subject;
            }
            catch(Exception error) when(error is VaultUnavailableException or LdapException or DirectoryOperationException){break;}
            catch(OperationCanceledException) when(!ct.IsCancellationRequested){break;}
        }
        ct.ThrowIfCancellationRequested();
        return versions.Select(x=>names.TryGetValue(x.CreatedBy,out var person)?x with{CreatedByName=person.Name,SamAccountName=person.SamAccountName}:x).ToArray();
    }

    public async Task RestoreVersionAsync(Actor actor, Guid id, int version, long revision, string correlation, CancellationToken ct)
    {
        var entry = await EntryAsync(id, ct);
        const VaultPermission required = VaultPermission.Modify | VaultPermission.ReadSecret;
        await access.RequireAsync(actor, TargetKind.Resource, entry.ResourceId, required, ct);
        var payload = await RevealSecretAsync(actor, id, version, "Secret.RestoreRead", correlation, ct);
        // Reading a version and committing its restoration are separate authorization decisions.
        await UpdateSecretCoreAsync(actor, id, entry.Title, payload, entry.LdapProfileId, revision, correlation, ct, SecretChange.Replace, required);
    }

    public async Task SetDeletedAsync(Actor actor, Guid id, bool deleted, long revision, string correlation, CancellationToken ct)
    {
        var entry = await db.Secrets.SingleOrDefaultAsync(x => x.Id == id, ct) ?? throw new AccessDeniedException();
        await access.RequireAsync(actor, TargetKind.Resource, entry.ResourceId, VaultPermission.Modify, ct);
        await audit.MutationAsync(actor, deleted ? "Secret.Delete" : "Secret.Undelete", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, TargetKind.Resource, entry.ResourceId, VaultPermission.Modify, token);
            Revision(entry.Revision, revision); entry.Deleted = deleted; entry.Revision++;
            return true;
        }, ct);
    }

    public async Task<AccessView> AccessAsync(Actor actor, TargetKind kind, Guid id, CancellationToken ct)
    {
        await access.RequireAsync(actor, kind, id, VaultPermission.ManageAccess, ct);
        var groupId = kind == TargetKind.Group ? id : (await db.Resources.AsNoTracking().SingleAsync(x => x.Id == id, ct)).GroupId;
        var path = await access.GroupPathAsync(groupId, ct);
        var grants = await db.Grants.AsNoTracking().Where(x => x.TargetKind == TargetKind.Group && path.Contains(x.TargetId)
            || kind == TargetKind.Resource && x.TargetKind == TargetKind.Resource && x.TargetId == id).ToListAsync(ct);
        var owners = await db.Owners.AsNoTracking().Where(x => x.TargetKind == TargetKind.Group && path.Contains(x.TargetId)
            || kind == TargetKind.Resource && x.TargetKind == TargetKind.Resource && x.TargetId == id).ToListAsync(ct);
        var subjects = new List<DirectorySubject>();
        using var lookupBudget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        lookupBudget.CancelAfter(TimeSpan.FromSeconds(5));
        var identities = grants.Select(x => (x.Provider, x.SubjectId, x.SubjectKind))
            .Concat(owners.Select(x => (x.Provider, x.SubjectId, x.SubjectKind))).Distinct().Take(100);
        foreach (var (provider, subjectId, subjectKind) in identities)
        {
            if (provider != directory.ProviderId || lookupBudget.IsCancellationRequested) continue;
            try
            {
                var subject = await directory.FindAsync(subjectId, subjectKind, lookupBudget.Token);
                if (subject is null) continue;
                if (subject.Provider != provider || subject.Id != subjectId || subject.Kind != subjectKind) throw new AccessDeniedException();
                subjects.Add(subject);
            }
            catch (Exception error) when (error is VaultUnavailableException or LdapException or DirectoryOperationException) { break; } // Names are optional; keep access rows manageable during directory outages.
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { break; }
        }
        ct.ThrowIfCancellationRequested();
        return new(grants, owners, subjects, await access.EffectiveAsync(actor, kind, id, ct));
    }

    public async Task<Guid> GrantAsync(Actor actor, AccessGrant grant, string correlation, CancellationToken ct)
    {
        PermissionEvaluator.ValidateGrant(grant);
        await access.RequireAsync(actor, grant.TargetKind, grant.TargetId, VaultPermission.ManageAccess, ct);
        await ValidateSubjectAsync(grant.Provider, grant.SubjectId, grant.SubjectKind, ct);
        grant.Id = Guid.NewGuid(); grant.CreatedAt = clock.GetUtcNow(); grant.GrantedBy = actor.SubjectId; grant.Revision = 1;
        return await audit.MutationAsync(actor, "Access.Grant", grant.TargetId, correlation, async token =>
        { await RequireFreshAsync(actor, grant.TargetKind, grant.TargetId, VaultPermission.ManageAccess, token); db.Grants.Add(grant); return grant.Id; }, ct, JsonSerializer.Serialize(new
        { grant.Id, grant.Provider, grant.SubjectId, grant.SubjectKind, grant.Permissions, grant.StartsAt, grant.ExpiresAt, grant.TargetKind }));
    }

    public async Task UpdateGrantAsync(Actor actor, Guid grantId, VaultPermission permissions, DateTimeOffset? startsAt,
        DateTimeOffset? expiresAt, long revision, string correlation, CancellationToken ct)
    {
        var grant = await db.Grants.SingleOrDefaultAsync(x => x.Id == grantId, ct) ?? throw new AccessDeniedException();
        await access.RequireAsync(actor, grant.TargetKind, grant.TargetId, VaultPermission.ManageAccess, ct);
        var candidate = new AccessGrant { TargetKind=grant.TargetKind, TargetId=grant.TargetId, Provider=grant.Provider,
            SubjectKind=grant.SubjectKind, SubjectId=grant.SubjectId, Permissions=permissions, StartsAt=startsAt, ExpiresAt=expiresAt };
        PermissionEvaluator.ValidateGrant(candidate);
        await audit.MutationAsync(actor, "Access.Update", grant.TargetId, correlation, async token =>
        {
            await RequireFreshAsync(actor, grant.TargetKind, grant.TargetId, VaultPermission.ManageAccess, token);
            Revision(grant.Revision, revision);
            // Extending an existing grant is a new access decision. Reductions
            // must remain possible when a recipient has left the directory.
            if ((permissions & ~grant.Permissions) != 0
                || grant.StartsAt is { } start && (startsAt is null || startsAt < start)
                || grant.ExpiresAt is { } end && (expiresAt is null || expiresAt > end))
                await ValidateSubjectAsync(grant.Provider, grant.SubjectId, grant.SubjectKind, token);
            grant.Permissions=permissions; grant.StartsAt=startsAt; grant.ExpiresAt=expiresAt; grant.Revision++;
            return true;
        }, ct, JsonSerializer.Serialize(new { grant.Id, grant.Provider, grant.SubjectId, grant.SubjectKind, grant.TargetKind,
            PreviousPermissions=grant.Permissions, Permissions=permissions, PreviousStartsAt=grant.StartsAt,
            StartsAt=startsAt, PreviousExpiresAt=grant.ExpiresAt, ExpiresAt=expiresAt, Revision=revision }));
    }

    public async Task RevokeAsync(Actor actor, Guid grantId, string correlation, CancellationToken ct)
    {
        var grant = await db.Grants.SingleOrDefaultAsync(x => x.Id == grantId, ct) ?? throw new AccessDeniedException();
        await access.RequireAsync(actor, grant.TargetKind, grant.TargetId, VaultPermission.ManageAccess, ct);
        await audit.MutationAsync(actor, "Access.Revoke", grant.TargetId, correlation, async token =>
        { await RequireFreshAsync(actor, grant.TargetKind, grant.TargetId, VaultPermission.ManageAccess, token); db.Grants.Remove(grant); return true; }, ct, JsonSerializer.Serialize(new
        { grant.Id, grant.Provider, grant.SubjectId, grant.SubjectKind, grant.Permissions, grant.StartsAt, grant.ExpiresAt, grant.TargetKind }));
    }

    public async Task<Guid> AddOwnerAsync(Actor actor, ResourceOwner owner, string correlation, CancellationToken ct)
    {
        if (!Enum.IsDefined(owner.TargetKind) || !Enum.IsDefined(owner.SubjectKind)
            || string.IsNullOrWhiteSpace(owner.Provider) || string.IsNullOrWhiteSpace(owner.SubjectId))
            throw new VaultValidationException("Ogiltig ägare.");
        await access.RequireAsync(actor, owner.TargetKind, owner.TargetId, VaultPermission.ManageAccess, ct);
        await ValidateSubjectAsync(owner.Provider, owner.SubjectId, owner.SubjectKind, ct);
        owner.Id = Guid.NewGuid();
        return await audit.MutationAsync(actor, "Owner.Add", owner.TargetId, correlation, async token =>
        { await RequireFreshAsync(actor, owner.TargetKind, owner.TargetId, VaultPermission.ManageAccess, token); db.Owners.Add(owner); return owner.Id; }, ct, JsonSerializer.Serialize(new
        { owner.Id, owner.Provider, owner.SubjectId, owner.SubjectKind, owner.TargetKind }));
    }

    public async Task RemoveOwnerAsync(Actor actor, Guid ownerId, string correlation, CancellationToken ct)
    {
        var owner = await db.Owners.SingleOrDefaultAsync(x => x.Id == ownerId, ct) ?? throw new AccessDeniedException();
        await access.RequireAsync(actor, owner.TargetKind, owner.TargetId, VaultPermission.ManageAccess, ct);
        await audit.MutationAsync(actor, "Owner.Remove", owner.TargetId, correlation, async token =>
        { await RequireFreshAsync(actor, owner.TargetKind, owner.TargetId, VaultPermission.ManageAccess, token); db.Owners.Remove(owner); return true; }, ct, JsonSerializer.Serialize(new
        { owner.Id, owner.Provider, owner.SubjectId, owner.SubjectKind, owner.TargetKind }));
    }

    public async Task<AccessView> PreviewMoveAsync(Actor actor, TargetKind kind, Guid id, Guid destination, CancellationToken ct)
    {
        await access.RequireAsync(actor, kind, id, VaultPermission.ManageAccess, ct);
        await access.RequireAsync(actor, TargetKind.Group, destination, VaultPermission.ManageAccess, ct);
        var targetAccess = await AccessAsync(actor, TargetKind.Group, destination, ct);
        var currentAccess = await AccessAsync(actor, kind, id, ct);
        var oldPath = await access.GroupPathAsync(kind == TargetKind.Group ? id : (await db.Resources.AsNoTracking().SingleAsync(x => x.Id == id, ct)).GroupId, ct);
        var newPath = await access.GroupPathAsync(destination, ct);
        var removed = oldPath.Except(newPath).Where(x => kind != TargetKind.Group || x != id).ToArray();
        if (await db.Exclusions.AnyAsync(x => x.TargetKind == TargetKind.Group && removed.Contains(x.TargetId), ct))
            throw new VaultValidationException("Flytten skulle upphäva ett ärvt åtkomstundantag. Återställ undantaget uttryckligen före flytten.");
        var directGrants = currentAccess.Grants.Where(x => x.TargetKind == kind && x.TargetId == id);
        var directOwners = currentAccess.Owners.Where(x => x.TargetKind == kind && x.TargetId == id);
        if (kind == TargetKind.Group && (await access.GroupPathAsync(destination, ct)).Contains(id))
            throw new VaultValidationException("En grupp kan inte flyttas till sitt eget underträd.");
        if (kind == TargetKind.Group) await ValidateGroupPlacementAsync(destination, id, ct);
        return new(targetAccess.Grants.Concat(directGrants).ToArray(), targetAccess.Owners.Concat(directOwners).ToArray(),
            (targetAccess.Subjects ?? []).Concat(currentAccess.Subjects ?? []).DistinctBy(x=>(x.Provider,x.Id,x.Kind)).ToArray());
    }

    public async Task MoveAsync(Actor actor, TargetKind kind, Guid id, Guid destination, long revision, string correlation, CancellationToken ct)
    {
        await PreviewMoveAsync(actor, kind, id, destination, ct);
        await audit.MutationAsync(actor, "Resource.Move", id, correlation, async token =>
        {
            var fresh = await FreshActorAsync(actor, token);
            await PreviewMoveAsync(fresh, kind, id, destination, token);
            if (kind == TargetKind.Group)
            {
                var group = await db.Groups.SingleAsync(x => x.Id == id, token);
                Revision(group.Revision, revision); group.ParentId = destination; group.Revision++;
            }
            else
            {
                var resource = await db.Resources.SingleAsync(x => x.Id == id, token);
                Revision(resource.Revision, revision); resource.GroupId = destination; resource.Revision++;
            }
            return true;
        }, ct);
    }

    public async Task<IReadOnlyList<LicenseDestinationView>> LicenseDestinationsAsync(Actor actor, CancellationToken ct)
    {
        var result = new List<LicenseDestinationView>();
        var groups = await db.Groups.AsNoTracking().ToDictionaryAsync(x => x.Id, ct);
        foreach (var resource in await db.Resources.AsNoTracking().OrderBy(x => x.Name).ToListAsync(ct))
        {
            var permissions = await access.EffectiveAsync(actor, TargetKind.Resource, resource.Id, ct);
            var canOpen = permissions.HasFlag(VaultPermission.Metadata) || await access.CanManageAsync(actor, TargetKind.Resource, resource.Id, ct);
            if (actor.IsEnabled && actor.IsLicenseAdministrator && !await access.IsExcludedAsync(actor, TargetKind.Resource, resource.Id, ct))
                permissions |= VaultPermission.Metadata | VaultPermission.Modify;
            if (!permissions.HasFlag(VaultPermission.Metadata)) continue;
            var names = new List<string>();
            var path = await access.GroupPathAsync(resource.GroupId, ct);
            Guid? current=resource.GroupId;
            while(current is {} groupId)
            {
                if (actor.IsLicenseAdministrator || (await access.EffectiveAsync(actor, TargetKind.Group, groupId, ct)).HasFlag(VaultPermission.Metadata))
                    names.Insert(0,groups[groupId].Name);
                current=groups[groupId].ParentId;
            }
            names.Add(resource.Name);
            result.Add(new(resource.Id, resource.Name, string.Join(" / ", names), permissions, canOpen));
        }
        return result;
    }

    public async Task<IReadOnlyList<LicenseView>> LicensesAsync(Actor actor, Guid resourceId, CancellationToken ct)
    {
        await access.RequireLicenseAsync(actor, resourceId, VaultPermission.Metadata, ct);
        return await db.Licenses.AsNoTracking().Where(x => x.ResourceId == resourceId && !x.Deleted).OrderBy(x => x.Product)
            .Select(x => new LicenseView(x.Id, x.ResourceId, x.Product, x.Vendor, x.PurchaseReference, x.Seats,
                db.Assignments.Where(a => a.LicenseId == x.Id).Sum(a => (int?)a.Seats) ?? 0, x.ExpiresAt, x.Revision, x.SecretVersion)).ToListAsync(ct);
    }
    public async Task<LicenseOverviewPage> LicenseOverviewAsync(Actor actor,int offset,CancellationToken ct)
    {
        if(offset is <0 or >20000)throw new VaultValidationException("Ogiltig sidposition.");
        var ids=(await LicenseDestinationsAsync(actor,ct)).Where(x=>x.Permissions.HasFlag(VaultPermission.Metadata)).Select(x=>x.Id).ToArray();
        var rows=await db.Licenses.AsNoTracking().Where(x=>ids.Contains(x.ResourceId)&&!x.Deleted).OrderBy(x=>x.Id).Skip(offset).Take(201)
            .Select(x=>new LicenseView(x.Id,x.ResourceId,x.Product,x.Vendor,x.PurchaseReference,x.Seats,
                db.Assignments.Where(a=>a.LicenseId==x.Id).Sum(a=>(int?)a.Seats)??0,x.ExpiresAt,x.Revision,x.SecretVersion)).ToListAsync(ct);
        return new(rows.Take(200).ToArray(),rows.Count>200);
    }

    public Task<Guid> SaveLicenseAsync(Actor actor, Guid? id, Guid resourceId, string product, string vendor,
        string purchaseReference, int seats, DateTimeOffset? expiresAt, LicensePayload? payload, long revision, string correlation, CancellationToken ct,
        SecretChange secretChange = SecretChange.Replace) =>
        SaveLicenseCoreAsync(actor, id, resourceId, product, vendor, purchaseReference, seats, expiresAt,
            payload, revision, correlation, ct, secretChange, VaultPermission.Modify);

    private async Task<Guid> SaveLicenseCoreAsync(Actor actor, Guid? id, Guid resourceId, string product, string vendor,
        string purchaseReference, int seats, DateTimeOffset? expiresAt, LicensePayload? payload, long revision, string correlation, CancellationToken ct,
        SecretChange secretChange, VaultPermission required)
    {
        Name(product); Length(vendor, 512); Length(purchaseReference, 512);
        if (!Enum.IsDefined(secretChange) || secretChange == SecretChange.Replace && payload is null
            || secretChange != SecretChange.Replace && payload is not null || id is null && secretChange != SecretChange.Replace)
            throw new VaultValidationException("Ange uttryckligen om licenshemligheten ska bevaras, ersättas eller tömmas.");
        if (payload is not null)
        {
            Length(payload.LicenseKey, 65536); Length(payload.Notes, 65536);
            if (string.IsNullOrWhiteSpace(payload.LicenseKey)) throw new VaultValidationException("Tom nyckel kräver uttrycklig tömning.");
        }
        if (seats < 1 || seats > 1000000) throw new VaultValidationException("Antal platser måste vara 1–1 000 000.");
        var license = id is { } existing
            ? await db.Licenses.SingleOrDefaultAsync(x => x.Id == existing && !x.Deleted, ct) ?? throw new AccessDeniedException()
            : new SoftwareLicense { Id = Guid.NewGuid(), ResourceId = resourceId };
        await access.RequireLicenseAsync(actor, license.ResourceId, required, ct);
        if (id is not null)
        {
            if (resourceId != license.ResourceId) throw new VaultValidationException("Resurstillhörighet kan inte ändras här.");
            Revision(license.Revision, revision);
        }
        return await audit.MutationAsync(actor, id is null ? "License.Create" : "License.Update", license.Id, correlation, async token =>
        {
            await RequireLicenseFreshAsync(actor, license.ResourceId, required, token);
            var assigned = await db.Assignments.Where(x => x.LicenseId == license.Id).SumAsync(x => (int?)x.Seats, token) ?? 0;
            if (seats < assigned) throw new VaultValidationException("Antal platser understiger befintliga tilldelningar.");
            if (id is null) db.Licenses.Add(license);
            license.Product = product.Trim(); license.Vendor = vendor; license.PurchaseReference = purchaseReference;
            license.Seats = seats; license.ExpiresAt = expiresAt; license.Revision++;
            if (secretChange != SecretChange.Preserve)
            {
                license.SecretVersion++;
                license.EnvelopeJson = cipher.Encrypt(payload ?? new LicensePayload("", ""), license.Id, license.SecretVersion, "license", resourceId, integrity.InstallationId);
                db.LicenseVersions.Add(new LicenseVersion { LicenseId = license.Id, Version = license.SecretVersion,
                    EnvelopeJson = license.EnvelopeJson, CreatedAt = clock.GetUtcNow(), CreatedBy = actor.SubjectId });
            }
            return license.Id;
        }, ct, scopeHint: new(ResourceId: resourceId));
    }

    public async Task<LicensePayload> RevealLicenseAsync(Actor actor, Guid id, string correlation, CancellationToken ct, int? version = null)
    {
        var license = await db.Licenses.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id && !x.Deleted, ct) ?? throw new AccessDeniedException();
        await access.RequireAsync(actor, TargetKind.Resource, license.ResourceId, VaultPermission.ReadSecret, ct);
        var selected = version ?? license.SecretVersion;
        var stored = await db.LicenseVersions.AsNoTracking().SingleOrDefaultAsync(x => x.LicenseId == id && x.Version == selected, ct)
            ?? throw new VaultValidationException("Versionen finns inte.");
        await audit.FlushAsync(ct);
        await audit.RecordAsync(actor, "License.Reveal", id, "ReleaseAuthorized", correlation, ct);
        actor = await FreshActorAsync(actor, ct);
        await access.RequireAsync(actor, TargetKind.Resource, license.ResourceId, VaultPermission.ReadSecret, ct);
        return cipher.Decrypt<LicensePayload>(stored.EnvelopeJson, id, selected, "license", license.ResourceId, integrity.InstallationId);
    }

    public async Task<IReadOnlyList<SecretVersionView>> LicenseVersionsAsync(Actor actor, Guid id, CancellationToken ct)
    {
        var license = await db.Licenses.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id && !x.Deleted, ct) ?? throw new AccessDeniedException();
        await access.RequireLicenseAsync(actor, license.ResourceId, VaultPermission.Metadata, ct);
        var versions = await db.LicenseVersions.AsNoTracking().Where(x => x.LicenseId == id).OrderByDescending(x => x.Version)
            .Select(x => new SecretVersionView(x.Version, x.CreatedAt, x.CreatedBy, null, null)).ToListAsync(ct);
        return await VersionNamesAsync(versions,ct);
    }

    public async Task RestoreLicenseVersionAsync(Actor actor, Guid id, int version, long revision, string correlation, CancellationToken ct)
    {
        var license = await db.Licenses.SingleOrDefaultAsync(x => x.Id == id && !x.Deleted, ct) ?? throw new AccessDeniedException();
        const VaultPermission required = VaultPermission.ReadSecret | VaultPermission.Modify;
        await access.RequireLicenseAsync(actor, license.ResourceId, required, ct);
        var payload = await RevealLicenseAsync(actor, id, correlation, ct, version);
        // Restore is an explicit operation; clearing a historic empty version is deliberate.
        var change = string.IsNullOrWhiteSpace(payload.LicenseKey) ? SecretChange.Clear : SecretChange.Replace;
        await SaveLicenseCoreAsync(actor, id, license.ResourceId, license.Product, license.Vendor, license.PurchaseReference,
            license.Seats, license.ExpiresAt, change == SecretChange.Clear ? null : payload, revision, correlation, ct, change, required);
    }

    public async Task<IReadOnlyList<DirectorySubject>> LicensePeopleAsync(Actor actor,Guid licenseId,string query,CancellationToken ct)
    {
        var license=await db.Licenses.AsNoTracking().SingleOrDefaultAsync(x=>x.Id==licenseId&&!x.Deleted,ct)??throw new AccessDeniedException();
        await access.RequireLicenseAsync(actor,license.ResourceId,VaultPermission.Modify,ct);
        if(query.Trim().Length is <2 or >128)throw new VaultValidationException("Ange 2–128 tecken för katalogsökning.");
        return await directory.SearchAsync(query.Trim(),SubjectKind.User,ct);
    }
    public async Task<IReadOnlyList<LicenseAssignmentView>> AssignmentsAsync(Actor actor, Guid licenseId, CancellationToken ct)
    {
        var license = await db.Licenses.AsNoTracking().SingleOrDefaultAsync(x => x.Id == licenseId && !x.Deleted, ct) ?? throw new AccessDeniedException();
        await access.RequireLicenseAsync(actor, license.ResourceId, VaultPermission.Metadata, ct);
        var rows=await db.Assignments.AsNoTracking().Where(x=>x.LicenseId==licenseId).ToListAsync(ct);
        var excludedDestinations=new HashSet<Guid>();
        foreach(var target in rows.Where(x=>x.ResourceId.HasValue).Select(x=>x.ResourceId!.Value).Distinct())
            if(await access.IsExcludedAsync(actor,TargetKind.Resource,target,ct))excludedDestinations.Add(target);
        var names=new Dictionary<(string,string),DirectorySubject>();
        using var budget=CancellationTokenSource.CreateLinkedTokenSource(ct);budget.CancelAfter(TimeSpan.FromSeconds(5));
        foreach(var (provider,id) in rows.Where(x=>x.UserProvider is not null&&x.UserId is not null).Select(x=>(x.UserProvider!,x.UserId!)).Distinct().Take(100)){
            if(provider!=directory.ProviderId||budget.IsCancellationRequested)continue;
            try{var subject=await directory.FindAsync(id,SubjectKind.User,budget.Token);if(subject is null)continue;
                if(subject.Provider!=provider||subject.Id!=id||subject.Kind!=SubjectKind.User)throw new AccessDeniedException();names[(provider,id)]=subject;}
            catch(Exception error)when(error is VaultUnavailableException or LdapException or DirectoryOperationException){break;}
            catch(OperationCanceledException)when(!ct.IsCancellationRequested){break;}
        }
        ct.ThrowIfCancellationRequested();
        return rows.Select(x=>{names.TryGetValue((x.UserProvider??"",x.UserId??""),out var subject);var excluded=x.ResourceId is {} target&&excludedDestinations.Contains(target);return new LicenseAssignmentView(x.Id,x.LicenseId,x.UserProvider,x.UserId,excluded?null:x.ResourceId,x.Seats,x.CreatedAt,subject?.Name,subject?.SamAccountName,excluded);}).ToArray();
    }

    public async Task<Guid> AssignLicenseAsync(Actor actor, LicenseAssignment assignment, string correlation, CancellationToken ct)
    {
        if (assignment.Seats < 1 || assignment.Seats > 1000000
            || (assignment.ResourceId is null) == string.IsNullOrWhiteSpace(assignment.UserId)
            || assignment.ResourceId is null && string.IsNullOrWhiteSpace(assignment.UserProvider))
            throw new VaultValidationException("Tilldela positiva platser till antingen en användare eller en resurs.");
        var license = await db.Licenses.SingleOrDefaultAsync(x => x.Id == assignment.LicenseId && !x.Deleted, ct) ?? throw new AccessDeniedException();
        await access.RequireLicenseAsync(actor, license.ResourceId, VaultPermission.Modify, ct);
        if (assignment.ResourceId is null)
            await ValidateSubjectAsync(assignment.UserProvider!, assignment.UserId!, SubjectKind.User, ct);
        if (assignment.ResourceId is { } target)
            await access.RequireLicenseAsync(actor, target, VaultPermission.Metadata, ct);
        assignment.Id = Guid.NewGuid(); assignment.CreatedAt = clock.GetUtcNow();
        return await audit.MutationAsync(actor, "License.Assign", license.Id, correlation, async token =>
        {
            await RequireLicenseFreshAsync(actor, license.ResourceId, VaultPermission.Modify, token);
            if (assignment.ResourceId is { } destination)
                await access.RequireLicenseAsync(await FreshActorAsync(actor, token), destination, VaultPermission.Metadata, token);
            var used = await db.Assignments.Where(x => x.LicenseId == license.Id).SumAsync(x => (int?)x.Seats, token) ?? 0;
            if (used + assignment.Seats > license.Seats) throw new VaultValidationException("Licensen saknar lediga platser.");
            // Reserve the parent row with a revision update; concurrent allocations cannot both commit.
            license.Revision++;
            db.Assignments.Add(assignment);
            return assignment.Id;
        }, ct);
    }

    public async Task UnassignLicenseAsync(Actor actor, Guid assignmentId, string correlation, CancellationToken ct)
    {
        var assignment = await db.Assignments.SingleOrDefaultAsync(x => x.Id == assignmentId, ct) ?? throw new AccessDeniedException();
        var license = await db.Licenses.SingleOrDefaultAsync(x => x.Id == assignment.LicenseId && !x.Deleted, ct)
            ?? throw new AccessDeniedException();
        await access.RequireLicenseAsync(actor, license.ResourceId, VaultPermission.Modify, ct);
        if(assignment.ResourceId is {} destination&&await access.IsExcludedAsync(actor,TargetKind.Resource,destination,ct))throw new AccessDeniedException();
        await audit.MutationAsync(actor, "License.Unassign", license.Id, correlation, async token =>
        { await RequireLicenseFreshAsync(actor, license.ResourceId, VaultPermission.Modify, token);
            if(assignment.ResourceId is {} target&&await access.IsExcludedAsync(await FreshActorAsync(actor,token),TargetKind.Resource,target,token))throw new AccessDeniedException();
            db.Assignments.Remove(assignment); return true; }, ct);
    }

    private async Task<SecretEntry> EntryAsync(Guid id, CancellationToken ct) =>
        await db.Secrets.SingleOrDefaultAsync(x => x.Id == id && !x.Deleted, ct) ?? throw new AccessDeniedException();

    public async Task<IReadOnlyList<SecretView>> DeletedSecretsAsync(Actor actor, Guid resourceId, CancellationToken ct)
    {
        await access.RequireAsync(actor, TargetKind.Resource, resourceId, VaultPermission.Metadata, ct);
        return await db.Secrets.AsNoTracking().Where(x => x.ResourceId == resourceId && x.Deleted).OrderBy(x => x.Title)
            .Select(x => new SecretView(x.Id, x.Title, x.CurrentVersion, x.Revision, x.LdapProfileId)).ToListAsync(ct);
    }

    public async Task DeleteEmptyTargetAsync(Actor actor, TargetKind kind, Guid id, long revision, string correlation, CancellationToken ct)
    {
        await access.RequireAsync(actor, kind, id, VaultPermission.ManageAccess, ct);
        await audit.MutationAsync(actor, kind == TargetKind.Group ? "Group.Delete" : "Resource.Delete", id, correlation, async token =>
        {
            await RequireFreshAsync(actor, kind, id, VaultPermission.ManageAccess, token);
            if (await db.Exclusions.AnyAsync(x => x.TargetKind == kind && x.TargetId == id, token))
                throw new VaultValidationException("Återställ uttryckligen alla åtkomstundantag under Administration före borttagning. Undantagen skyddar även historisk auditdata.");
            if (kind == TargetKind.Group)
            {
                if (await db.Groups.AnyAsync(x => x.ParentId == id, token) || await db.Resources.AnyAsync(x => x.GroupId == id, token))
                    throw new VaultValidationException("Gruppen innehåller resurser eller undergrupper.");
                var group = await db.Groups.SingleAsync(x => x.Id == id, token); Revision(group.Revision, revision); db.Groups.Remove(group);
            }
            else
            {
                if (await db.Secrets.AnyAsync(x => x.ResourceId == id, token) || await db.Licenses.AnyAsync(x => x.ResourceId == id, token)
                    || await db.Assignments.AnyAsync(x => x.ResourceId == id, token))
                    throw new VaultValidationException("Resursen innehåller lösenord, licenser eller tilldelningar och kan inte tas bort.");
                var resource = await db.Resources.SingleAsync(x => x.Id == id, token); Revision(resource.Revision, revision); db.Resources.Remove(resource);
            }
            db.Grants.RemoveRange(await db.Grants.Where(x => x.TargetKind == kind && x.TargetId == id).ToListAsync(token));
            db.Owners.RemoveRange(await db.Owners.Where(x => x.TargetKind == kind && x.TargetId == id).ToListAsync(token));
            return true;
        }, ct);
    }

    public async Task SetLicenseDeletedAsync(Actor actor, Guid id, bool deleted, long revision, string correlation, CancellationToken ct)
    {
        var license = await db.Licenses.SingleOrDefaultAsync(x => x.Id == id, ct) ?? throw new AccessDeniedException();
        await access.RequireLicenseAsync(actor, license.ResourceId, VaultPermission.Modify, ct);
        await audit.MutationAsync(actor, deleted ? "License.Delete" : "License.Undelete", id, correlation, async token =>
        { await RequireLicenseFreshAsync(actor, license.ResourceId, VaultPermission.Modify, token); Revision(license.Revision, revision); license.Deleted = deleted; license.Revision++; return true; }, ct);
    }

    public async Task<IReadOnlyList<LicenseView>> DeletedLicensesAsync(Actor actor, Guid resourceId, CancellationToken ct)
    {
        await access.RequireLicenseAsync(actor, resourceId, VaultPermission.Metadata, ct);
        return await db.Licenses.AsNoTracking().Where(x => x.ResourceId == resourceId && x.Deleted).OrderBy(x => x.Product)
            .Select(x => new LicenseView(x.Id, x.ResourceId, x.Product, x.Vendor, x.PurchaseReference, x.Seats,
                db.Assignments.Where(a => a.LicenseId == x.Id).Sum(a => (int?)a.Seats) ?? 0, x.ExpiresAt, x.Revision, x.SecretVersion)).ToListAsync(ct);
    }
    private async Task ValidateGroupPlacementAsync(Guid destination, Guid? movingGroup, CancellationToken ct)
    {
        var destinationPath = await access.GroupPathAsync(destination, ct);
        var height = 1;
        if (movingGroup is { } moving)
        {
            var groups = await db.Groups.AsNoTracking().ToListAsync(ct);
            var children = groups.ToLookup(x => x.ParentId);
            var seen = new HashSet<Guid>();
            var pending = new Queue<(Guid Id, int Depth)>(); pending.Enqueue((moving, 1));
            while (pending.TryDequeue(out var item))
            {
                if (!seen.Add(item.Id) || destinationPath.Contains(item.Id)) throw new VaultValidationException("Flytten skapar en cykel.");
                height = Math.Max(height, item.Depth);
                if (destinationPath.Count + height > 128) throw new VaultValidationException("Grupper får ha högst 128 nivåer.");
                foreach (var child in children[item.Id]) pending.Enqueue((child.Id, item.Depth + 1));
            }
        }
        if (destinationPath.Count + height > 128) throw new VaultValidationException("Grupper får ha högst 128 nivåer.");
    }

    private async Task ValidateSubjectAsync(string provider, string id, SubjectKind kind, CancellationToken ct)
    {
        if (provider != directory.ProviderId)
            throw new VaultValidationException("Identiteten finns inte i den konfigurerade katalogen.");
        var subject = await directory.FindAsync(id, kind, ct)
            ?? throw new VaultValidationException("Identiteten finns inte i den konfigurerade katalogen.");
        if (subject.Provider != provider || subject.Id != id || subject.Kind != kind)
            throw new AccessDeniedException();
    }
    private async Task RequireLicenseFreshAsync(Actor actor, Guid target, VaultPermission permission, CancellationToken ct) =>
        await access.RequireLicenseAsync(await FreshActorAsync(actor, ct), target, permission, ct);
    private async Task RequireFreshAsync(Actor actor, TargetKind kind, Guid target, VaultPermission permission, CancellationToken ct) =>
        await access.RequireAsync(await FreshActorAsync(actor, ct), kind, target, permission, ct);
    private async Task<Actor> FreshActorAsync(Actor actor, CancellationToken ct)
    {
        var fresh = await directory.ResolveAsync(actor.SubjectId, ct);
        if (fresh.Provider != actor.Provider || fresh.SubjectId != actor.SubjectId) throw new AccessDeniedException();
        // CurrentActor loads global roles from the verified vault. The external
        // integrity lease spans this operation, so only directory status and
        // memberships need refreshing here; directory role flags are ignored.
        return fresh with { IsAccessAdministrator = actor.IsAccessAdministrator, IsSystemAdministrator = actor.IsSystemAdministrator, IsAuditor = actor.IsAuditor,
            IsGlobalAdministrator = actor.IsGlobalAdministrator, IsLicenseAdministrator = actor.IsLicenseAdministrator };
    }
    private static void Revision(long actual, long expected)
    { if (actual != expected) throw new VaultConflictException("Posten har ändrats. Ladda om före nytt försök."); }
    private static void Name(string value)
    { if (string.IsNullOrWhiteSpace(value) || value.Length > 200) throw new VaultValidationException("Namn måste vara 1–200 tecken."); }
    private static void Length(string value, int max)
    { if (value is null || value.Length > max) throw new VaultValidationException("Ett fält överskrider tillåten längd."); }
    private static void ValidatePayload(SecretPayload payload)
    { Length(payload.Username, 512); Length(payload.Password, 65536); Length(payload.Notes, 65536); }
}
