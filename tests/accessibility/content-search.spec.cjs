const {test, expect} = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

test('vault copy stays with its result and reports clipboard errors and retries inside the dialog', async ({page}) => {
    await page.addInitScript(() => {
        window.copyAttempts = 0;
        Object.defineProperty(navigator, 'clipboard', {value: {async writeText() {
            if (++window.copyAttempts === 1) throw new Error('denied');
        }}});
    });
    await page.goto('/resources');
    const vault = page.getByRole('searchbox', {name:'Sök i valvet'});
    await vault.fill('Administratörskonto');
    await vault.press('Enter');
    const dialog = page.getByRole('dialog');
    const copy = dialog.getByRole('button', {name:/^Kopiera lösenord · /}).first();
    const reply = {json:{password:'synthetic-only'}};
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/reveal', async route => { await gate; await route.fulfill(reply); });
    await copy.click();
    await expect(dialog.getByRole('button', {name:/^Kopierar…/})).toHaveAttribute('aria-busy','true');
    const search = dialog.getByRole('searchbox');
    await search.fill('ministratör');
    release();
    await search.press('Enter');
    await copy.click();
    await expect(dialog.getByRole('alert')).toContainText('Öppna kontot');
    await copy.click();
    await expect(dialog.locator('#copy-feedback')).toContainText('Töm urklipp');
    await expect(dialog.getByRole('alert')).toBeHidden();
    await expect(dialog).not.toContainText('synthetic-only');
    expect(await page.evaluate(() => window.copyAttempts)).toBe(2);
});

test('an account can be located from the resources page using only its title', async ({page}) => {
    await page.goto('/resources');
    const vault = page.getByRole('searchbox', {name:'Sök i valvet'});
    await vault.fill('zzz-missing-account');
    await vault.press('Enter');
    const dialog = page.getByRole('dialog');
    const search = dialog.getByRole('searchbox', {name: /Kontotitel, produktnamn eller resursnamn/});
    await expect(search).toBeFocused();
    await expect(dialog.getByRole('status')).toHaveText('Inga träffar');
    await search.fill('ministratör');
    await search.press('Enter');
    await dialog.getByRole('button', {name: /Administratörskonto/}).first().click();
    await expect(page).toHaveURL(/\/resources\/[a-f0-9-]+$/);
    await expect(page.getByRole('searchbox', {name: 'Sök i resursen'})).toHaveValue('Administratörskonto');
});

test('my accounts opens an account in its resource without revealing a password', async ({page}) => {
    const reads = [];
    page.on('request', request => { if (request.url().endsWith('/reveal')) reads.push(request.url()); });
    await page.goto('/resources');
    await page.getByLabel('Översikt', {exact:true}).selectOption('accounts');
    const list = page.getByRole('region', {name:/Mina konton/});
    const account = 'Administratörskonto · IT och infrastruktur / Windows-servrar';
    await expect(list.getByRole('button', {name:'Kopiera lösenord · ' + account, exact:true})).toBeVisible();
    await list.getByRole('button', {name:account, exact:true}).click();
    await expect(page.getByRole('heading', {name:'Windows-servrar', level:1})).toBeVisible();
    await expect(page.getByRole('searchbox', {name:'Sök i resursen'})).toHaveValue('Administratörskonto');
    expect(reads).toEqual([]);
});

test('account title search can be refined and cleared on a narrow screen', async ({page}) => {
    await page.setViewportSize({width: 320, height: 800});
    await page.goto('/resources');
    await page.getByLabel('Översikt', {exact:true}).selectOption('accounts');
    const search = page.getByRole('searchbox', {name:'Sök efter kontotitel'});
    await search.fill('Exempellicens');
    await search.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Inga kontotitlar matchar ”Exempellicens”.');
    await search.fill('ministratör');
    await search.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Träff 1–3 för ”ministratör”.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const audit = await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
    expect(audit.violations.map(violation => violation.id)).toEqual([]);
    await page.getByRole('button', {name:'Rensa sökning'}).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await expect(page.getByRole('status')).toHaveText('Visar konto 1–3.');
});

test('Back restores the account search and page using only an opaque history key', async ({page}) => {
    await page.goto('/resources');
    const resources = await (await page.request.get('/api/resources')).json();
    const accounts = Array.from({length:51}, (_, i) => ({
        kind:'account', title:'Team ' + (i + 1), resourceId:resources[0].id, resourceName:resources[0].name
    }));
    await page.route('**/api/content/search', route => {
        const {query, accountsOnly, offset} = route.request().postDataJSON();
        expect(accountsOnly).toBe(true);
        const hits = accounts.filter(account => account.title.includes(query));
        return route.fulfill({json:{items:hits.slice(offset, offset + 50), hasMore:hits.length > offset + 50}});
    });
    await page.getByLabel('Översikt', {exact:true}).selectOption('accounts');
    const search = page.getByRole('searchbox', {name:'Sök efter kontotitel'});
    await search.fill('Team');
    await search.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Träff 1–50 för ”Team”.');
    await page.getByRole('button', {name:'Nästa'}).click();
    await page.getByRole('button', {name:/^Team 51/}).click();
    await expect(page.getByRole('searchbox', {name:'Sök i resursen'})).toHaveValue('Team 51');
    await page.goBack();
    await expect(page).toHaveURL(/\/resources$/);
    await expect(search).toHaveValue('Team');
    await expect(page.getByRole('status')).toHaveText('Träff 51 för ”Team”.');
    expect(Object.keys(await page.evaluate(() => history.state))).toEqual(['valvraEntry']);
    await page.getByRole('button', {name:'Föregående'}).click();
    await expect(page.getByRole('status')).toHaveText('Träff 1–50 för ”Team”.');
});
