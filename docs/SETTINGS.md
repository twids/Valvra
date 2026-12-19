# Administration

Administration is split into **Global roles**, **Import**, **Directory**, **Certificates & security**, and **About**. Access administrators start with Global roles; system administrators without that role start with Directory and do not see global-role controls. Each section has its own heading and description. Section links support reload and browser history. Import requires Access Administrator plus destination content permissions. Directory edits are retained only in this tab; delayed responses do not overwrite newer edits.

Under **Global roles**, choosing a person who already has roles opens the existing assignment with the current permissions selected. Review the account and roles before choosing **Save**. When creating an explicit exclusion, check the person, the visible destination path and whether the exclusion covers a single resource or an entire group subtree.

To grant access to passwords or licenses on a specific resource or resource group, open it and choose **Permissions**. The grant form starts with metadata-only access and offers explicit read/copy, read/edit and custom choices. Review the exact recipient/account, destination path, rights and duration before granting. Custom rights retain supported least-privilege combinations, including Modify without Read. Permission administration and LDAP testing require deliberate custom selection.

Adding rights, moving the start earlier or extending the end of a grant requires a fresh directory check of the recipient. You can still reduce or revoke a grant when the directory can no longer verify the recipient.

The footer and About show the running assembly version; About also shows build metadata. Certificates & security is read-only and restricted to access/system administrators. It shows configured active and retained encryption, audit, and integrity certificate metadata, expiry, and private-key presence. Presence does not prove private-key access or recoverability. Rotation remains the maintenance workflow in [Operations](OPERATIONS.md#certificate-rotation); this page cannot replace/delete keys. TLS is managed separately in the web server.

**Administration** is available in the main menu for access and system administrators. Routine directory administration requires no setup code or restart. All administrative API requests check permissions on the server; the menu is not the security boundary. Writes require a CSRF token and signed audit records.

## Security warnings

The installation wizard flags risky database choices before you test the connections. **Review and save** groups the findings by issue and lets you return to each affected setting. Testing adds the server's assessment of the active certificates. Warnings require no acknowledgment and never disable **Save and finish setup**. A failed mandatory check still prevents saving, including a failed key operation or excessive database privileges.

Access and system administrators see a warning count and **View warnings** in Administration. **Certificates & security** shows each issue, the affected connections or certificates, and how to address it. Valvra recalculates the warnings on opening or refreshing Administration, including for installations created before this feature. The review uses the running configuration and current certificate metadata. After changing the protected database or certificate settings, restart the application pool and refresh the page.

- **SQL Server identity** — With mandatory encryption, **Trust server certificate** skips identity verification. Use a trusted certificate matching the server name and clear the option. The exception also affects temporary schema connections to the same database. [Database connection options](DATABASES.md#connection-model)
- **Stored credentials** — The review flags runtime database passwords and a separate audit reader's stored Windows password. Use integrated authentication when available or restrict access to the protected configuration and plan password rotation. Temporary installation passwords are excluded.
- **Active certificates** — Review certificates that expire within 30 days, have invalid dates, are missing or ambiguous, or lack a private key. The review excludes retained certificates used for older data. Check those separately in the certificate table. [Certificate rotation](OPERATIONS.md#certificate-rotation)

An unavailable assessment is identified separately. The warning list contains only issue and target codes. It does not store a history or send passwords, account names, server names or connection strings to the browser. The review does not test IIS channel binding or restore backups. Follow the [sign-in checks](../README.md#21-require-protection-for-windows-sign-in) and [rehearse recovery](OPERATIONS.md#what-must-be-backed-up) before production use.

## Directory connection

The system administrator can change the lookup base, user search base, security group search base and timeout directly. Testing and saving use the service's Windows identity over LDAPS with certificate validation. The currently configured server and port work immediately.

To switch domain controllers or change the LDAPS port, the IIS operator first approves the exact DNS name and port. Set the application pool environment variable `DirectoryTrust__AdditionalEndpoints__0` to a value such as `dc02.example.se:636` and recycle the pool. Number additional entries from 1 upwards. Include both controllers if administrators should be able to switch back. In **Directory**, enter the approved name and port, test the connection, then save. This list controls changes to the saved endpoint. Removing an entry leaves an already active connection in place.

AD lookups and approved LDAP credential tests use Negotiate authentication over LDAPS. TLS supplies transport integrity and confidentiality; SASL signing/sealing options are not applied to the SSL session because Windows rejects that combination.

| Field | Purpose |
| --- | --- |
| Lookup base (`BaseDn`) | Signed-in account and current group memberships, including nested groups and the primary security group. |
| User search base (`UserSearchBaseDn`) | Searching for and validating active individual user accounts when granting access. Example: `OU=Users,DC=example,DC=se`. |
| Security group search base (`GroupSearchBaseDn`) | Searching for and validating security groups for resource permissions. Example: `OU=Groups,DC=example,DC=se`. Distribution groups are excluded. |

An empty user/group base uses the lookup base. Both must be within it. Restricting the group search base limits which groups can be selected; it does not remove memberships or previous resource permissions. Revoke such grants separately.

For sign-in, person searches and assignments, the service identity must be able to read `accountExpires` on the domain controller. Valvra checks the account expiry even for an existing Windows session. A missing or unreadable expiry prevents the account from being used. AD represents a non-expiring account with either zero or the maximum signed 64-bit value. [Microsoft's accountExpires reference](https://learn.microsoft.com/en-us/windows/win32/adschema/a-accountexpires)

**Test connection** verifies your active account with the same provider and stable ID and shows up to five accounts/groups for the chosen search text. **Save settings** repeats the test and saves only after it succeeds. Failed tests leave saved configuration untouched. Drafts remain in page memory, including during language changes or loss of focus; reloading discards the draft. If a version conflict occurs, load the saved settings and make the change again.

The API returns only directory fields and the version number. Database passwords, connection strings, certificate settings and keys are not sent to this page. Saving updates an allowed set of fields in the DPAPI-protected configuration and preserves the remaining settings. Do not run installation and routine directory changes simultaneously; run one worker process as described in the operations guide.

The configuration file and audit database do not share a transaction. A delivered, signed intent precedes the change. If an error occurs after the file is written, the change may already apply despite an error message or a `Failed` event. Read back the saved settings and compare the version number before retrying. The outbox redelivers remaining signed events; `Failed` is not proof that the file was restored. Configuration recovery follows [OPERATIONS.md](OPERATIONS.md).

## Global permissions for individual accounts

| Permission | Allows |
| --- | --- |
| Access administrator | Administer resource access, owners and global permissions for individual accounts. |
| System administrator | Read and modify directory settings, test the directory connection and read global grants. |
| Auditor | Read, filter and export the audit log. |

The installer's active individual account receives both administrator permissions when setup is completed with the private one-time code. Audit read access is not included automatically. The first visitor to a completed vault does not become an administrator. An interrupted installation attempt can be continued by the same person; another person cannot take over the bootstrap grant already created.

Global permissions are stored in the vault's integrity-protected grants table as the installation's `System` grants, with the provider and stable user ID. AD groups or provider-reported administrator flags grant no global permissions. The ordinary resource permission API cannot create these grants. This addition requires no new tables; conversion of earlier preview installations is not included.

Use **Assign user account**, search for an account, select only the necessary permissions and save. Use **Modify** to revoke permissions; uncheck all permissions to remove the grant. Version checks protect concurrent changes. The last administrator for each administrator permission cannot be removed through the page, and a remaining replacement must be verifiable as active. Grants for disabled or deleted accounts can still be revoked.

Global permissions do not automatically allow password or license key decryption. **Both administrator roles are nevertheless highly trusted:** the access administrator can grant themselves read permission, and the system administrator controls which directory verifies identities and memberships. They are therefore not protected sandboxes for untrusted operators. Audit read access also exposes sensitive organizational metadata.

Maintain at least two designated individual accounts for the administrator permissions you need to preserve. AD can externally disable even the last administrator; the application cannot prevent that. Restore the account's access in AD or restore the correct configuration with the server operator. Setup on an existing installation does not reassign global roles. Do not change permissions directly in SQL or create a new checkpoint for existing data.

## Identity modules

The supplied implementation uses **Windows SSO** for sign-in and **Active Directory over LDAPS** as its directory. The page shows the installed modules. No OIDC, local password or other LDAP modules are supplied yet, and the existing provider cannot be changed from the page.

`ProviderRegistry` registers trusted sign-in/directory factories and descriptions in code. `IIdentityProvider` retrieves a stable ID from an already authenticated principal; `IDirectoryProvider` resolves active accounts/memberships and searches for and validates individual accounts/groups. The modules must share an identity namespace. The Web project must also register the new provider's actual authentication scheme and any secure configuration fields; the current scheme is Negotiate. No class names, DLL paths or module uploads are accepted from the browser.

Changing providers in an existing vault requires planned mapping of all user/group IDs, owners, license assignments and global roles. Automatic remapping is not included. Verify Windows/IIS/AD in your actual environment as described in [VERIFICATION.md](VERIFICATION.md); synthetic tests do not prove your Kerberos or LDAPS configuration.
