# Changelog

## 1.4.3 – 2026-12-19

Download `Valvra-1.4.3-win-x64.zip` and verify it against `SHA256SUMS.txt`. From 1.4.0, 1.4.1 or 1.4.2, follow the [upgrade checklist](docs/OPERATIONS.md#update-to-143). Both database schemas stay unchanged. Upgrades from 1.3.0 still require the [AccessExclusions vault migration](docs/GLOBAL-ROLES-UPGRADE.md).

### Workflows

- Switching back from temporary read access restores the previous permission level, including custom grants. Converting an existing temporary grant to indefinite access requires an explicit choice.
- **Load latest events** refreshes the audit log from the first page using the last applied filters. Paging and export use the displayed snapshot.
- Saving an account or license under an active filter shows the new record by ID. The confirmation identifies its resource. Deletion explains recovery and distinguishes permanent removal of an empty resource or group.
- Resource links return to the originating list, including **My accounts** and **License overview**. License search includes the visible group path.
- Import checks the current destination before file selection. On narrow screens, resource actions and access details leave more room for copying or revealing a password.

### Security

- Setup now shows non-blocking [security warnings](docs/SETTINGS.md#security-warnings) for SQL Server certificate exceptions, stored runtime passwords and active certificate issues. Review outstanding warnings under **Administration → Certificates & security**.
- Restoring password and license versions rechecks read and modify rights at the write. Extending an access grant revalidates the recipient.
- Cross-origin browser requests to the API are blocked. [Audit export clients](docs/AUDIT.md#filter-by-resource-and-resource-group) must send the antiforgery cookie and header. API request bodies are limited to 2 MiB.
- Setup checks the installation checkpoint and one-time code before activating settings. Review [PostgreSQL connection requirements](docs/DATABASES.md#connection-model) and audit roles before upgrading. No database schema changes are required.

## 1.4.2 – 2026-12-15

Download `Valvra-1.4.2-win-x64.zip` and verify it against `SHA256SUMS.txt`. From 1.4.0 or 1.4.1, follow the [in-place upgrade checklist](docs/OPERATIONS.md#update-to-142). Both database schemas stay unchanged. Upgrades from 1.3.0 still require the [AccessExclusions vault migration](docs/GLOBAL-ROLES-UPGRADE.md).

- Switch between resource cards and a compact list. See active filters and remove them individually even when the controls are collapsed.
- Press **Ctrl+K** (**⌘K** on Mac) to focus search in Resources or My accounts. Refine a query beside the results and press **Escape** to close the dialog. Back restores the submitted term without repeating the search.
- See seat usage and expiry dates together. Resource, license, audit and administration tables adapt to narrower panels and larger text.
- Navigate directly after a failed startup. A late refresh can no longer replace the view or messages on a different page.
- Use the updated navigation, icons and keyboard controls in English and Swedish, including the read-only demo.

## 1.4.1 – 2026-12-14

Use `Valvra-1.4.1-win-x64.zip` and verify it against `SHA256SUMS.txt`. From 1.4.0, follow the [in-place upgrade checklist](docs/OPERATIONS.md#update-to-141). Both databases keep their existing schemas. Upgrades from 1.3.0 still require the [AccessExclusions vault migration](docs/GLOBAL-ROLES-UPGRADE.md).

- Keep navigation usable on small screens and short windows.
- Switch directly between Resources and My accounts and return to the same search and page.
- Show scheduled, active and expired permissions with their dates, source and actions on mobile and desktop.
- Filter licenses with counts for each category and a separate total for assigned seats.
- Retry a failed list refresh after creating a resource without submitting it again. Keep the destination group in the resource link.
- Open the exact account or license selected in search, including when titles match. Report a missing entry and offer **Show all entries**.
- Protect replacement usernames, passwords and notes from being overwritten by a delayed read of saved values.
- Show the resource and assigned seats when editing a license. Check the minimum seat count before submission.
- Open an existing global role assignment with the current permissions selected when an administrator chooses the account again.
- Show visible group paths in the exclusion picker and let administrators review the recipient and affected resource or subtree before saving.

## 1.4.0 – 2026-12-13

**Upgrade required.** Back up the installation and migrate the vault database before starting 1.4.0. See [the upgrade guide](docs/GLOBAL-ROLES-UPGRADE.md).

- Update Microsoft.Bcl.Cryptography to 10.0.16 for [GHSA-jhxf-6qff-p2jg](https://github.com/advisories/GHSA-jhxf-6qff-p2jg). Install the latest .NET 10 Hosting Bundle on IIS (10.0.16 or later).
- Ignore late password and license key responses after the originating row disappears. Disable spellchecking, autocorrection and automatic capitalization on sensitive vault fields.
- Show copy progress, confirmation and recovery instructions in the active search dialog. Clear obsolete errors on navigation.

- Add a Windows setup executable for IIS installation and in-place upgrades. It prepares vault and audit databases using the operator's Windows identity, presents pending migrations and keeps a failed upgrade offline for retry.

- Add an upgrade guide to Setup and Administration → About Valvra, with local package checksum comparison, provider-specific instructions and a printable maintenance plan. The Windows package includes SQL Server and PostgreSQL scripts for upgrading the 1.3.0 vault schema to AccessExclusions.

- Make password/license creation discoverable when content permissions are missing, and keep the unaffected content panel available after a failed read.
- Edit existing direct resource/group grants with fixed recipients, revision checks and exact permission/schedule preservation. Verify multi-level inheritance and revocation.
- Simplify license creation, identify the resource and seat usage before deletion, provide license recovery from the overview, and improve settings form spacing.
- Add explicitly assigned Global Administrator and License Administrator roles, integrity-protected personal resource/subtree exclusions and separately audited restoration. License administration never implicitly reads passwords or license keys. This change requires the database upgrade in `docs/GLOBAL-ROLES-UPGRADE.md`.
- Show account names and sAMAccountName instead of SIDs in application identity displays. Suggest previously active, currently enabled people while preserving explicit recipient selection and directory search.
- Update vulnerable Negotiate/PKCS packages and the required directory-services dependency to stable .NET 10.0.13; retain vulnerability auditing.

## 1.3.0 – 2026-10-14

- Overhaul resource browsing, mobile actions, navigation, success/error feedback and accessible dialogs. Show the running version and consistent resource paths, add metadata-only content search and explain the caller's capabilities.
- Separate Administration into scoped global-role, import, directory, certificate and About sections. Distinguish resource access from global roles, show readable account names, require explicit recipients, and guide grants with least-privilege presets and exact scope/rights/duration review.
- Require Access Administrator plus destination content rights for password import. Add destination readiness checks, recoverable mapping/Preview Back, safe file reselection, bounded audited batches and explicit partial/uncertain-write reporting. Never overwrite existing passwords or automatically retry uncertain writes.
- Preserve encrypted password fields by default when editing metadata. Make replacement explicit, clear replacement values on focus loss, reject stale reads and acknowledge completed mutations without enabling duplicate submissions.
- Improve license creation, filtering, assignment and reclaim workflows. Keep license/path/seat context, use scoped recipient search and bounded aggregate metadata loading with partial-result recovery. Preserve unchanged expiry instants across time zones.
- Make audit investigation actions, phases and outcomes readable while retaining technical evidence and conspicuous invalid-signature records. Keep paging/export on bounded actor/filter-bound snapshots with fresh authorization and required export audit acknowledgement.
- Add read-only certificate status and rotation guidance. Rotation remains an operator maintenance task; no browser key-changing endpoint is introduced.

Package: `Valvra-1.3.0-win-x64.zip` and `SHA256SUMS.txt`, built for Windows/IIS with stable .NET 10. No database schema changes or data conversion are required from 1.2.4. Preserve `App_Data`, protected installation state, integrity checkpoints and certificates; use the in-place upgrade checklist and do not rerun setup. Import now requires the Access Administrator role in addition to destination rights. Audit snapshots are process-local, expire after five minutes and require refresh after recycling or switching workers.

## 1.2.4 – 2026-10-12

- Save incomplete setup settings as an encrypted server-side draft from any step, without requiring connection or validation checks to pass.
- Load a saved draft using Windows sign-in and the setup code, restoring settings and the current step after a reload or restart.
- Save drafts automatically before database tests and full setup validation. Exclude all passwords and setup codes in both the browser and server; re-enter passwords when resuming.
- Keep drafts separate from active configuration: saving does not consume the setup code or complete installation. Finishing still requires successful checks and removes the draft.
- Add Swedish/English guidance and regression coverage for protection, authorization, password exclusion, reload/resume and failed checks.

Package: `Valvra-1.2.4-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are required. Preserve protected installation state, checkpoints and certificates; follow the in-place upgrade checklist.

## 1.2.3 – 2026-10-12

- Fix Active Directory setup failing before authentication at `LdapSessionOptions.Signing`. Windows rejects SASL signing/sealing options on an SSL session; LDAPS continues to require TLS and certificate validation with Negotiate authentication.
- Apply the same fix to approved LDAP credential tests through shared connection configuration, and dispose connections if configuration fails.
- Add Windows regression tests for service and explicit credentials that reproduce the original exception before the fix.

Package: `Valvra-1.2.3-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are required. Preserve protected installation state, checkpoints and certificates; follow the in-place upgrade checklist. After updating, retry the AD setup check against your domain controller.

## 1.2.2 – 2026-10-12

- Add an explicit SQL Server **Trust server certificate** option to setup, disabled by default. TLS encryption remains mandatory; enabling the option bypasses certificate chain and hostname validation.
- Add SQL Server **MultiSubnetFailover** and a bounded connection timeout (1–120 seconds, default 10) under advanced database connection options.
- Apply the selected options consistently to database tests, temporary schema-installation connections and saved runtime connections. Separate audit readers can use independent options; shared readers inherit the writer's settings.
- Include Swedish/English help, a review of the selected options, provider-switch handling and regression coverage. PostgreSQL continues to require full certificate validation.

Package: `Valvra-1.2.2-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are required. Existing installations retain their connection settings. Preserve protected installation state, checkpoints and certificates; follow the in-place upgrade checklist.

## 1.2.1 – 2026-10-12

- Update direct and transitive NuGet dependencies to current stable versions, including Npgsql, SQL Server client libraries, identity libraries, Serilog and test tooling.
- Centralize reviewed NuGet versions and enable transitive pinning in `Directory.Packages.props`. Retain the latest .NET 10-compatible MSBuild packages (18.9.6); 18.10.1 requires .NET 11. See [the dependency baseline](docs/DEPENDENCIES.md).
- Update Playwright and its matching Chromium, and pin current stable GitHub checkout and artifact actions by commit.
- Include npm in weekly Dependabot update checks alongside NuGet and GitHub Actions.

Package: `Valvra-1.2.1-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are required. Preserve protected installation state, checkpoints and certificates; follow the in-place upgrade checklist.

## 1.2.0 – 2026-10-12

- Add configurable Serilog JSON diagnostic files with daily/size rotation and bounded retention.
- Record lifecycle, setup checks, request timing/status and correlation IDs, with safe exception types, stack locations and database/LDAP error codes. Exclude secret-bearing messages and request data.
- Document log permissions, troubleshooting, configuration and sink failure behavior.
- Add a separate database connection test, expandable redacted setup errors, and targeted Active Directory troubleshooting guidance in Swedish and English.
- Update CI actions and test dependencies; assign import-test ports dynamically and bound preview process shutdown.

Package: `Valvra-1.2.0-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are required. Preserve protected installation files, integrity checkpoints and certificates. Diagnostic logging is enabled by default under `App_Data/Logs`; ensure the application pool identity can write there and review retention settings.

## 1.1.0 – 2026-10-06

- Add a password import wizard for UTF-8 CSV/TSV, with delimiter detection, editable column mappings and a preview that does not display secrets.
- Map group paths with up to two levels, or separate group/subgroup columns. Reuse visible existing groups/resources, map each source branch to a selected group, or import into one existing resource.
- Skip existing and repeated titles within the same resource without overwriting passwords. New objects inherit destination permissions; import does not grant access.
- Encrypt and audit each created record through the existing server operations. Clear staged values on focus loss, inactivity or cancellation; report partial completion and uncertain write responses without automatic retries.
- Include Swedish/English UI, mobile and accessibility checks, parser/planning regressions and an isolated import browser suite in CI.

Package: `Valvra-1.1.0-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are required for an update from 1.0.x. Preserve protected installation files and certificates as described in the operations guide. Import supports passwords only, up to 2 MiB and 1,000 entries, and is not an all-or-nothing transaction. See [the import guide](docs/IMPORT.md).

## 1.0.1 – 2026-10-06

- Show directory display names alongside stable user IDs in the global administrator list and role editor. Accounts that cannot be found still display their stable IDs and can have permissions revoked.
- Improve spacing in the directory settings form and global permissions section.
- Publish the installation, settings, security, operations and accessibility documentation in English while retaining Swedish and English in the application.
- Add regression coverage for resolving administrator display names. Existing person-bound permissions, bootstrap protection, encryption and audit remain in place.
- Fix operator key rotation and interrupted integrity recovery to authorize against person-bound vault roles, ignoring legacy directory administrator flags. Recovery checks the signed previous snapshot before reading the operator's role.

Package: `Valvra-1.0.1-win-x64.zip` and `SHA256SUMS.txt`. No database schema changes or data conversion are included in this patch. Follow the operations guide for backups and an in-place update from 1.0.0; do not rerun the fresh-installation script over an existing website.

## 1.0.0 – 2026-10-06

The first regular release of Valvra for Windows/IIS, .NET 10 and AD/Windows SSO.

- Passwords and software licenses with encrypted version history, resource groups, inherited permissions and temporary read access.
- AES-256-GCM bound to the installation, resource, record and version, with a separate signed checkpoint for vault integrity.
- Signed audit records in a separate database, restricted database accounts and historical resource/group filters for lists and exports.
- SQL Server and PostgreSQL with separate migrations and installation checks. A shared Windows service identity for the SQL Server vault and audit is supported.
- Installation wizard, directory settings, global roles for individual user accounts and approved LDAP test profiles.
- Swedish and English, keyboard support, accessibility regressions, direct links and browser history.
- A separate read-only demo with synthetic data. Demo and test identities are not included in the IIS package.

Package: `Valvra-1.0.0-win-x64.zip` and `SHA256SUMS.txt`. Requires the .NET 10 Hosting Bundle, IIS Windows Authentication, trusted certificates and correctly configured databases/AD.

A fresh installation requires an empty vault. Conversion of earlier preview data is not included. Windows SSO, Extended Protection, dMSA/gMSA and backup/recovery must be verified in the target environment as described in the README and `docs/VERIFICATION.md`. Manual screen reader testing and an independent security review have not been performed; automated tests do not establish full WCAG conformance.
