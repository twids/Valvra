const {test, expect} = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

const trust = {code:'TrustServerCertificate', target:'Vault'};
const expiry = {code:'CertificateExpiring', target:'AuditSigning'};
const button = (page, name) => page.getByRole('button', {name, exact:true});
const field = (page, key) => page.locator('#setup-' + key);
async function checkLayout(page) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const scan = await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
    expect(scan.violations.map(v => ({id:v.id, nodes:v.nodes.map(n => n.target)}))).toEqual([]);
}
async function setup(page, fields = {}, step = 1) {
    await page.route('**/api/setup/status', route => route.fulfill({json:{canConfigure:true, csrfToken:'synthetic'}}));
    await page.route('**/api/setup/draft', route => route.fulfill({json:{saved:true}}));
    await page.route('**/api/setup/draft/load', route => route.fulfill({json:{draft:{step, fields:{
        vaultServer:'vault.example.test', writerServer:'audit.example.test',
        adServer:'ad.example.test', baseDn:'DC=example,DC=test', encryptionThumbprint:'synthetic-encryption',
        auditThumbprint:'synthetic-audit', integrityThumbprint:'synthetic-integrity', ...fields
    }}}}));
    await page.goto('/setup');
    await field(page, 'code').fill('a'.repeat(64));
    await button(page, 'Läs in sparat utkast').click();
    await expect(page.locator('#setup-notice')).toContainText('Utkastet är inläst');
}

test('security warnings follow effective options and stay visible outside advanced settings', async ({page}) => {
    await setup(page, {vaultTrustServerCertificate:'true', readerTrustServerCertificate:'true', separateReader:'false'});
    const tls = page.locator('#setup-vaultTrustServerCertificate-advisory');
    await expect(field(page,'vaultTrustServerCertificate')).toBeHidden();
    await expect(tls).toContainText('SQL-serverns identitet verifieras inte');
    await expect(page.locator('.security-advisory:visible')).toHaveCount(1);
    await field(page,'provision').check();
    const temporary = page.getByText(/Undantaget för SQL-serverns certifikat/);
    await expect(temporary).toBeVisible();
    await field(page,'vaultProvider').selectOption('PostgreSql');
    await expect(tls).toBeEmpty();
    await expect(temporary).toBeHidden();
    await field(page,'vaultAdminPassword').fill('synthetic-installation-password');
    await expect(page.locator('.security-advisory:visible')).toHaveCount(0);
    await field(page,'vaultAuthentication').selectOption('Password');
    await field(page,'vaultPassword').fill('synthetic-runtime-password');
    await expect(page.locator('#setup-vaultAuthentication-advisory')).toContainText('Databaslösenord sparas');
    await field(page,'separateReader').check();
    await field(page,'readerWindowsUser').fill('synthetic-reader');
    await field(page,'readerWindowsPassword').fill('synthetic-windows-password');
    await expect(page.locator('#setup-readerWindowsPassword-advisory')).toContainText('Windows-lösenord sparas');
    await field(page,'separateReader').uncheck();
    await button(page,'5 · Kontrollera och spara').click();
    const review = page.locator('#setup-security-advisories');
    await expect(review.locator('.security-advisory')).toHaveCount(1);
    await expect(review).toContainText('Databaslösenord sparas');
    expect(await review.innerHTML()).not.toContain('synthetic');
    await review.getByRole('button').click();
    await expect(field(page,'vaultAuthentication')).toBeFocused();
    await field(page,'vaultAuthentication').selectOption('Windows');
    await button(page,'5 · Kontrollera och spara').click();
    await expect(review).toBeEmpty();
});

test('warnings survive a successful test and language change without blocking save or prompting', async ({page}) => {
    const submitted = [];
    await page.route('**/api/setup/validate', route => route.fulfill({json:{passed:true, checks:[],
        advisories:[trust, {code:'TrustServerCertificate',target:'Audit'}, expiry]}}));
    await page.route('**/api/setup/finish', route => {
        submitted.push(route.request().postDataJSON());
        return route.fulfill({json:{saved:true, restartRequired:true}});
    });
    await setup(page, {vaultTrustServerCertificate:'true', writerTrustServerCertificate:'true'}, 4);
    const review = page.locator('#setup-security-advisories');
    await expect(review.locator('.security-advisory')).toHaveCount(1);
    await expect(button(review,'Ändra Valvdatabas')).toBeVisible();
    await button(review,'Ändra Auditdatabas').click();
    await expect(field(page,'writerTrustServerCertificate')).toBeFocused();
    await button(page,'5 · Kontrollera och spara').click();
    const save = button(page,'Spara och slutför installationen');
    await expect(save).toBeDisabled();
    await button(page,'Testa anslutningar och rättigheter').click();
    await expect(save).toBeEnabled();
    await expect(page.locator('#setup-notice')).toContainText('kvarstående säkerhetsvarningar');
    await button(page,'Visa varningar').click();
    await expect(review.getByRole('heading')).toBeFocused();
    await expect(review.locator('.security-advisory')).toHaveCount(2);
    await expect(review).toContainText('Auditcertifikat');
    await page.locator('[data-language-picker]').selectOption('en');
    await expect(review).toContainText('Security warnings (2)');
    await expect(review).toContainText('Active certificate expires within 30 days');
    await expect(button(review,'Edit Vault database')).toBeVisible();
    await expect(button(review,'Edit Audit database')).toBeVisible();
    await page.setViewportSize({width:320,height:800});
    await page.getByText('Manual checks before production').click();
    await checkLayout(page);
    await button(page,'Save and finish setup').click();
    await expect(page.locator('.setup-complete')).toContainText('Administration → Certificates & security');
    expect(submitted).toHaveLength(1);
    expect(submitted[0].vault.trustServerCertificate).toBe(true);
    expect(submitted[0].auditWriter.trustServerCertificate).toBe(true);
    expect(submitted[0]).not.toHaveProperty('advisories');
});

for (const missing of ['report','script']) {
    test(`an unavailable warning ${missing} is identified without blocking setup`, async ({page}) => {
        if (missing === 'script') await page.route('**/js/security-advisories.js', route => route.abort());
        await page.route('**/api/setup/validate', route => route.fulfill({json:{
            passed:true, checks:[], ...(missing === 'script' ? {advisories:[trust]} : {})
        }}));
        await page.route('**/api/setup/finish', route => route.fulfill({json:{saved:true}}));
        await setup(page, {vaultTrustServerCertificate:'true'}, 4);
        await button(page,'Testa anslutningar och rättigheter').click();
        await expect(page.locator('#setup-notice')).toContainText('kvarstående säkerhetsvarningar');
        const review = page.locator('#setup-security-advisories');
        await expect(review).toContainText('Säkerhetsgranskningen är ofullständig');
        if (missing === 'report') await expect(review).toContainText('SQL-serverns identitet verifieras inte');
        await button(page,'Spara och slutför installationen').click();
        await expect(page.locator('.setup-complete')).toContainText('Installationen är sparad');
    });
}

test('changing a tested field clears old certificate warnings and mandatory failures still prevent saving', async ({page}) => {
    let passed = true;
    await page.route('**/api/setup/validate', route => route.fulfill({json:{passed,
        checks:passed ? [] : [{name:'Active Directory', passed:false, message:'Synthetic failure'}],
        advisories:passed ? [expiry] : [trust]}}));
    await setup(page, {}, 4);
    const review = page.locator('#setup-security-advisories');
    await button(page,'Testa anslutningar och rättigheter').click();
    await expect(review).toContainText('30 dagar');
    await review.getByRole('button').click();
    await expect(field(page,'auditThumbprint')).toBeFocused();
    await field(page,'auditThumbprint').fill('changed');
    await button(page,'5 · Kontrollera och spara').click();
    await expect(review).toBeEmpty();
    passed = false;
    await button(page,'Testa anslutningar och rättigheter').click();
    await expect(page.locator('.setup-check.failed')).toContainText('Synthetic failure');
    await expect(review).toContainText('SQL-serverns identitet verifieras inte');
    await expect(button(page,'Spara och slutför installationen')).toBeDisabled();
});

test('administration groups active risks, translates them and removes resolved findings on refresh', async ({page}) => {
    let items = [trust, {code:'TrustServerCertificate', target:'AuditReader'}, expiry,
        {code:'StoredDatabasePassword',target:'Vault'}, {code:'CertificateInvalid',target:'Integrity'}];
    await page.route('**/api/settings/security-advisories', route => route.fulfill({json:items}));
    await page.goto('/settings');
    await expect(page.locator('.security-summary')).toContainText('Säkerhetsvarningar (4)');
    await page.getByRole('link',{name:'Visa varningar'}).click();
    await expect(page).toHaveURL(/\/settings\/certificates$/);
    const detail = page.locator('.security-details');
    await expect(detail.locator('.security-advisory')).toHaveCount(4);
    await expect(detail.locator('.security-advisory').first()).toContainText('Kritiskt');
    await expect(detail).toContainText('Valvdatabas · Audit – läsning');
    await expect(detail.locator('.critical')).toContainText('Integritetscertifikat');
    await page.locator('[data-language-picker]').selectOption('en');
    await expect(detail).toContainText('Vault database · Audit reads');
    await expect(detail).toContainText('Audit certificate');
    await page.setViewportSize({width:320,height:800});
    await checkLayout(page);
    items = [];
    await page.locator('#refresh').click();
    await expect(detail).toContainText('No warnings for the database connections');
    await expect(detail.locator('.security-advisory')).toHaveCount(0);
    await page.getByRole('link',{name:'About Valvra',exact:true}).click();
    await expect(page.locator('.security-summary')).toBeEmpty();
});

test('unrecognized findings cannot create a clean result or publish server data', async ({page}) => {
    await page.route('**/api/settings/security-advisories', route => route.fulfill({json:[
        trust, {code:'unexpected private data',target:'Vault'}, {code:'StoredDatabasePassword',target:'constructor'},
        {code:{toString:'invalid'}, target:'Vault'}, null
    ]}));
    await page.goto('/settings/certificates');
    const detail = page.locator('.security-details');
    await expect(detail).toContainText('Säkerhetsgranskningen är ofullständig');
    await expect(detail).toContainText('SQL-serverns identitet verifieras inte');
    await expect(detail).not.toContainText('unexpected private data');
    await expect(detail.locator('.security-advisory')).toHaveCount(2);
});

test('unavailable security status does not block administration or report a clean result', async ({page}) => {
    await page.route('**/api/settings/security-advisories', route => route.fulfill({status:503, json:{error:'synthetic detail'}}));
    await page.goto('/settings/certificates');
    await expect(page.locator('.security-details')).toContainText('Säkerhetsvarningarna kunde inte läsas');
    await expect(page.locator('.security-details')).not.toContainText('synthetic');
    await expect(page.getByRole('heading',{name:'Planera certifikatrotation'})).toBeVisible();
    await page.getByRole('link',{name:'Katalog',exact:true}).click();
    await expect(button(page,'Testa anslutning')).toBeEnabled();
});
