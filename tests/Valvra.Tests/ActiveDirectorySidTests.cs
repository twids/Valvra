using System.DirectoryServices.Protocols;
using System.Security.Claims;
using System.Security.Principal;
using System.Text;
using Valvra.Infrastructure.Identity;
using Xunit;

namespace Valvra.Tests;

public sealed class ActiveDirectorySidTests
{
    [Theory]
    [InlineData("0", true)]
    [InlineData("9223372036854775807", true)]
    [InlineData("1001", true)]
    [InlineData("1000", false)]
    [InlineData("999", false)]
    [InlineData("", false)]
    [InlineData("-1", false)]
    [InlineData("invalid", false)]
    public void UserEligibilityRequiresAnUnexpiredOrNonExpiringAdAccount(string value, bool expected)
    {
        if (!OperatingSystem.IsWindows()) return;
        Assert.Equal(expected, ActiveDirectoryProvider.HasCurrentAccountLifetime(value, DateTimeOffset.FromFileTime(1000)));
    }

    [Fact]
    public void LoginUsesOnlyTheAuthenticatedIdentitysOwnSid()
    {
        var login = new WindowsIdentityProvider();
        var authenticated = new ClaimsIdentity("test");
        var auxiliary = new ClaimsIdentity([new Claim(ClaimTypes.PrimarySid, "other")]);
        var principal = new ClaimsPrincipal([authenticated, auxiliary]);
        Assert.Null(login.GetSubjectId(principal));
        authenticated.AddClaim(new Claim(ClaimTypes.PrimarySid, "current"));
        Assert.Equal("current", login.GetSubjectId(principal));
    }

    [Fact]
    public void SidCanBeReadWhenDirectoryAttributeReturnsTextOrBytes()
    {
        if (!OperatingSystem.IsWindows()) return;
        var sid = new SecurityIdentifier("S-1-5-32-544");
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);

        Assert.Equal(sid.Value, ActiveDirectoryProvider.ReadSid(new DirectoryAttribute("objectSid", bytes)));
        Assert.Equal(sid.Value, ActiveDirectoryProvider.ReadSid(new DirectoryAttribute("objectSid", Encoding.UTF8.GetString(bytes))));
    }
}
