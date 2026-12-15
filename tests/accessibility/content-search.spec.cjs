const {test, expect} = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

test('overview shortcut focuses the active search and Escape dismisses populated results once', async ({page}) => {
    const requests = [];
    page.on('request', request => {
        if (request.url().endsWith('/content/search')) requests.push(request.postDataJSON());
    });
    await page.goto('/resources');
    const vault = page.getByRole('searchbox', {name:'Sök i valvet'});
    await expect(vault).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(vault).toBeFocused();
    await vault.fill('   ');
    await vault.press('Enter');
    await expect(vault).toHaveAttribute('aria-invalid', 'true');
    await expect(vault).toHaveAccessibleDescription('Ange ett sökord på 1–200 tecken.');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(requests).toEqual([]);
    await vault.fill('Admin');
    await expect(vault).not.toHaveAttribute('aria-invalid');
    await vault.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('table')).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(dialog.getByRole('searchbox')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(vault).toBeFocused();
    expect(requests).toEqual([{query:'Admin'}]);
    await page.getByRole('button', {name:'Mina konton'}).click();
    await page.keyboard.press('Meta+k');
    const accounts = page.getByRole('searchbox', {name:'Sök efter kontotitel'});
    await expect(accounts).toBeFocused();
    await expect(accounts).toHaveValue('');
    await accounts.press('Enter');
    await expect(page.getByRole('status')).toHaveText('Visar konto 1–3.');
});

test('Back restores only the submitted vault query without repeating the search or opening a dialog', async ({page}) => {
    const requests = [];
    page.on('request', request => {
        if (request.url().endsWith('/content/search')) requests.push(request.postDataJSON());
    });
    await page.goto('/resources');
    const vault = page.getByRole('searchbox', {name:'Sök i valvet'});
    await vault.fill('Admin');
    await vault.press('Enter');
    const dialog = page.getByRole('dialog');
    const search = dialog.getByRole('searchbox');
    await search.fill('ministratör');
    await search.press('Enter');
    await dialog.getByRole('button', {name:/^Administratörskonto · .*Windows-servrar$/}).click();
    await expect(page.getByRole('heading', {name:'Windows-servrar', level:1})).toBeVisible();
    await page.goBack();
    await expect(vault).toHaveValue('ministratör');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL('/resources');
    expect(await page.evaluate(() => Object.keys(history.state))).toEqual(['valvraEntry']);
    expect(requests).toEqual([{query:'Admin'}, {query:'ministratör'}]);
    await vault.fill('');
    await page.getByRole('button', {name:'Uppdatera', exact:true}).click();
    await expect(page.locator('#notice')).toBeVisible();
    await expect(vault).toHaveValue('');
    await vault.fill('Admin');
    await vault.press('Enter');
    await expect(dialog.getByRole('table')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(vault).toHaveValue('Admin');
    await page.reload();
    await expect(vault).toHaveValue('');
    expect(requests).toHaveLength(3);
});

test('refining search results keeps the input and submit button in reach on a phone', async ({page}) => {
    await page.setViewportSize({width:320, height:640});
    await page.goto('/resources');
    const vault = page.getByRole('searchbox', {name:'Sök i valvet'});
    await vault.fill('Admin');
    await vault.press('Enter');
    const dialog = page.getByRole('dialog');
    const search = dialog.getByRole('searchbox');
    const submit = dialog.getByRole('button', {name:'Sök', exact:true});
    await expect(dialog.getByRole('table')).toBeVisible();
    await expect(submit).toBeInViewport({ratio:1});
    const top = (await search.boundingBox()).y;
    await search.fill('zzz-missing-account');
    await submit.click();
    await expect(dialog.getByRole('status')).toHaveText('Inga träffar');
    await expect(search).toBeFocused();
    expect((await search.boundingBox()).y).toBeCloseTo(top, 0);
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(vault).toHaveValue('zzz-missing-account');
});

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

test('a vault hit selects one record by type and id, even with identical titles and after history traversal', async ({page}) => {
    const resource = (await (await page.request.get('/api/resources')).json())[0];
    const common = {resourceId:resource.id, title:'Support'};
    const hits = [{...common, kind:'account', id:'second'}, {...common, kind:'license', id:'second'}];
    let accounts = [
        {id:'first', title:'Support', currentVersion:4},
        {id:'second', title:'Support', currentVersion:7},
        {id:'other', title:'Support team', currentVersion:8}
    ];
    await page.route('**/api/content/search', route => route.fulfill({json:{items:hits, hasMore:false}}));
    await page.route('**/api/resources/*/secrets', route => route.fulfill({json:accounts}));
    await page.route('**/api/resources/*/licenses', route => route.fulfill({json:[
        {id:'second', resourceId:resource.id, product:'Support', vendor:'Example', seats:4, assignedSeats:0}
    ]}));
    const reveals = [];
    page.on('request', request => { if (request.url().endsWith('/reveal')) reveals.push(request.url()); });
    await page.goto('/resources');
    async function openHit(type) {
        const search = page.getByRole('searchbox', {name:'Sök i valvet'});
        await search.fill('Support');
        await search.press('Enter');
        await page.getByRole('dialog').getByRole('row').filter({hasText:type})
            .getByRole('button', {name:/^Support ·/}).click();
    }
    await openHit('Konto');
    const rows = page.locator('#content tbody tr');
    await expect(rows).toHaveCount(1);
    await expect(rows.getByRole('cell').nth(1)).toHaveText('7');
    await page.goBack();
    await page.goForward();
    await expect(rows).toHaveCount(1);
    await expect(rows.getByRole('cell').nth(1)).toHaveText('7');
    expect(await page.evaluate(() => Object.keys(history.state))).toEqual(['valvraEntry']);
    accounts = accounts.filter(item => item.id !== 'second');
    await page.getByRole('button', {name:'Uppdatera', exact:true}).click();
    await expect(page.getByText('Den valda posten är inte längre tillgänglig.')).toBeVisible();
    await expect(rows).toHaveCount(0);
    await page.getByRole('button', {name:'Visa alla poster'}).click();
    await expect(rows).toHaveCount(3);
    await page.goBack();
    await openHit('Licens');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('Example');
    await page.getByRole('searchbox', {name:'Sök i resursen'}).fill('Supp');
    await expect(rows).toHaveCount(3);
    expect(reveals).toEqual([]);
});

test('my accounts opens an account in its resource without revealing a password', async ({page}) => {
    const reads = [];
    page.on('request', request => { if (request.url().endsWith('/reveal')) reads.push(request.url()); });
    await page.goto('/resources');
    const views = page.getByRole('group', {name:'Översikt'});
    const accounts = views.getByRole('button', {name:'Mina konton'});
    await expect(views.getByRole('button', {name:'Resurser'})).toHaveAttribute('aria-pressed','true');
    await accounts.press('Enter');
    await expect(accounts).toBeFocused();
    await expect(accounts).toHaveAttribute('aria-pressed','true');
    const list = page.getByRole('region', {name:/Mina konton/});
    const account = 'Administratörskonto · IT och infrastruktur / Windows-servrar';
    await expect(list.getByRole('button', {name:'Kopiera lösenord · ' + account, exact:true})).toBeVisible();
    await list.getByRole('button', {name:account, exact:true}).click();
    await expect(page.getByRole('heading', {name:'Windows-servrar', level:1})).toBeVisible();
    await expect(page.getByRole('searchbox', {name:'Sök i resursen'})).toHaveValue('Administratörskonto');
    await page.getByRole('link', {name:'← Mina konton'}).click();
    await expect(accounts).toHaveAttribute('aria-pressed','true');
    await expect(list.getByRole('button', {name:account, exact:true})).toBeVisible();
    await views.getByRole('button', {name:'Resurser'}).click();
    await expect(page.getByRole('searchbox', {name:'Sök i valvet'})).toBeVisible();
    await expect(accounts).toHaveAttribute('aria-pressed','false');
    expect(reads).toEqual([]);
});

test('account title search can be refined and cleared on a narrow screen', async ({page}) => {
    await page.setViewportSize({width: 320, height: 800});
    await page.goto('/resources');
    await page.getByRole('button', {name:'Mina konton'}).click();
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
        kind:'account', id:'team-' + i, title:'Team ' + (i + 1), resourceId:resources[0].id, resourceName:resources[0].name
    }));
    await page.route('**/api/content/search', route => {
        const {query, accountsOnly, offset} = route.request().postDataJSON();
        expect(accountsOnly).toBe(true);
        const hits = accounts.filter(account => account.title.includes(query));
        return route.fulfill({json:{items:hits.slice(offset, offset + 50), hasMore:hits.length > offset + 50}});
    });
    await page.getByRole('button', {name:'Mina konton'}).click();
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
    await page.getByRole('button', {name:/^Team 51/}).click();
    await page.getByRole('link', {name:'← Mina konton'}).click();
    await expect(search).toHaveValue('Team');
    await expect(page.getByRole('status')).toHaveText('Träff 51 för ”Team”.');
    await page.getByRole('button', {name:'Föregående'}).click();
    await expect(page.getByRole('status')).toHaveText('Träff 1–50 för ”Team”.');
});
