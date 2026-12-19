const {test, expect} = require('@playwright/test');
const {clickAction} = require('./ui.cjs');

const button = (root, name) => root.getByRole('button', {name, exact:true});
const link = (root, name) => root.getByRole('link', {name, exact:true});
const label = (root, name) => root.getByLabel(name, {exact:true});

test('saving from a search result selects the new account by ID and only retries metadata', async ({page}) => {
    const resource = (await (await page.request.get('/api/resources')).json()).find(x => x.name === 'Databasplattform');
    const rows = [
        {id:'old',title:'Admin',currentVersion:4},
        {id:'duplicate',title:'Reservkonto',currentVersion:7}
    ];
    let writes = 0, reveals = 0, failRead = true;
    page.on('request', request => { if (request.url().endsWith('/reveal')) reveals++; });
    await page.route('**/api/content/search', route => route.fulfill({json:{hasMore:false,items:[
        {kind:'account',id:'old',title:'Admin',resourceId:resource.id,resourceName:resource.name}
    ]}}));
    await page.route('**/api/resources/*/secrets', route => {
        if (route.request().method() === 'POST') {
            writes++;
            rows.push({id:'new',title:route.request().postDataJSON().title,currentVersion:1});
            return route.fulfill({json:{id:'new'}});
        }
        if (writes && failRead) {
            failRead = false;
            return route.fulfill({status:503,json:{error:'Tillfälligt läsfel'}});
        }
        return route.fulfill({json:rows});
    });
    await page.goto('/resources');
    const search = label(page,'Sök i valvet');
    await search.fill('admin');
    await search.press('Enter');
    await page.getByRole('dialog').getByRole('button',{name:/^Admin ·/}).click();
    await button(page,'+ Lägg till konto').click();
    const modal = page.getByRole('dialog');
    await expect(modal).toContainText('IT och infrastruktur / Databasplattform');
    await label(modal,'Kontotitel (obligatoriskt)').fill('Reservkonto');
    await label(modal,'Lösenord (obligatoriskt)').fill('synthetic-only');
    await button(modal,'Spara').click();
    await expect(page.locator('#notice')).toContainText('”Reservkonto” har sparats i IT och infrastruktur / Databasplattform.');
    await expect(page.getByText('Tillfälligt läsfel')).toBeVisible();
    await button(page,'Försök igen').click();
    const visible = page.locator('#content tbody tr:visible');
    await expect(visible).toHaveCount(1);
    await expect(visible.getByRole('cell').first()).toHaveText('Reservkonto');
    await expect(visible.getByRole('cell').nth(1)).toHaveText('1');
    await expect(page.locator('#content')).not.toContainText('synthetic-only');
    await button(page,'Visa alla poster').click();
    await expect(page.locator('.password-records tbody tr')).toHaveCount(3);
    expect(writes).toBe(1);
    expect(reveals).toBe(0);
});

test('license overview searches displayed groups and returns to the originating filters after My accounts', async ({page}) => {
    await page.goto('/resources');
    // Use the three seeded licenses, independent of other journeys that create licenses.
    await page.route('**/api/licenses/overview?*',async route => {
        const response = await route.fetch(), data = await response.json();
        data.items = data.items.filter(item => item.product === 'Exempellicens');
        await route.fulfill({response,json:data});
    });
    await button(page,'Mina konton').click();
    await expect(page.getByRole('heading',{level:1,name:'Mina konton'})).toBeVisible();
    await link(page,'Licensöversikt').click();
    const search = label(page,'Sök licenser');
    await search.fill('IT OCH INFRASTRUKTUR');
    await expect(page.locator('.license-product')).toHaveCount(3);
    await label(page,'Sortera').selectOption('expiry');
    const filter = page.getByRole('button',{name:/Utgångna eller förfaller inom 30 dagar/});
    await filter.click();
    await link(page,'IT och infrastruktur / Windows-servrar').click();
    const resourceURL = page.url();
    await expect(link(page,'← Mina konton')).toHaveCount(0);
    await link(page,'← Licensöversikt').click();
    await expect(search).toHaveValue('IT OCH INFRASTRUKTUR');
    await expect(filter).toHaveAttribute('aria-pressed','true');
    await expect(label(page,'Sortera')).toHaveValue('expiry');
    await page.goBack();
    await expect(link(page,'← Licensöversikt')).toBeVisible();
    await page.goBack();
    await expect(search).toHaveValue('IT OCH INFRASTRUKTUR');
    await page.goForward();
    await expect(link(page,'← Licensöversikt')).toBeVisible();
    expect(Object.keys(await page.evaluate(() => history.state))).toEqual(['valvraEntry']);
    await page.goto(resourceURL);
    await expect(link(page,'← Alla resurser')).toBeVisible();
});

test('license-only search uses the supplied visible path without adding hidden ancestors', async ({page}) => {
    await page.route('**/api/session', async route => {
        const response = await route.fetch();
        await route.fulfill({response,json:{...await response.json(),isLicenseAdministrator:true}});
    });
    await page.route('**/api/groups', route => route.fulfill({json:[{id:'g',name:'Private branch'}]}));
    await page.route('**/api/licenses/destinations', route => route.fulfill({json:[
        {id:'r',groupId:'g',name:'Example',path:'Visible branch / Example',canOpenResource:false,permissions:1}
    ]}));
    await page.route('**/api/licenses/overview?*', route => route.fulfill({json:{hasMore:false,items:[
        {id:'l',resourceId:'r',product:'Product',vendor:'Company',purchaseReference:'Ref-001',seats:1,assignedSeats:0}
    ]}}));
    await page.goto('/licenses');
    const search = label(page,'Sök licenser');
    for (const term of ['Visible branch','Example','Product','Company','Ref-001']) {
        await search.fill(term);
        await expect(page.locator('.license-product')).toContainText('Visible branch / Example');
    }
    await expect(page.locator('.license-product a')).toHaveCount(0);
    await search.fill('Private branch');
    await expect(page.getByText('Inga matchande licenser')).toBeVisible();
});

test('adding a license from a filtered overview shows the saved ID and preserves the previous list', async ({page}) => {
    const resource = (await (await page.request.get('/api/resources')).json()).find(x => x.name === 'Windows-servrar');
    const saved = {id:'new',product:'Office',resourceId:resource.id,seats:1,assignedSeats:0};
    let writes = 0;
    await page.route('**/api/licenses', route => {
        writes++;
        expect(route.request().postDataJSON()).toMatchObject({product:saved.product,resourceId:resource.id});
        return route.fulfill({json:{id:saved.id}});
    });
    await page.route('**/api/resources/*/licenses', route => route.fulfill({json:[
        {...saved,id:'previous',vendor:'Old supplier'}, saved
    ]}));
    await page.goto('/licenses');
    const search = label(page,'Sök licenser');
    await search.fill('Exempel');
    const filter = page.getByRole('button',{name:/Inga lediga platser/});
    await filter.click();
    await button(page,'+ Lägg till licens').click();
    const modal = page.getByRole('dialog');
    await label(modal,'Resurs').selectOption(resource.id);
    await label(modal,'Produkt (obligatoriskt)').fill(saved.product);
    await label(modal,'Licensnyckel (obligatoriskt)').fill('synthetic-only');
    await button(modal,'Lägg till licens').click();
    await expect(page.locator('.license-product')).toHaveCount(1);
    const product = page.locator('.license-product');
    await expect(product).not.toContainText('Old supplier');
    await expect(product.locator('strong')).toHaveText('Office');
    const title = await product.locator('strong').boundingBox();
    const path = await product.getByRole('link').boundingBox();
    expect(path.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
    await expect(page.locator('#notice')).toContainText('”Office” har sparats i IT och infrastruktur / Windows-servrar.');
    await button(page,'Tillbaka till filtrerade licenser').click();
    await expect(search).toHaveValue('Exempel');
    await expect(filter).toHaveAttribute('aria-pressed','true');
    expect(writes).toBe(1);
});

test('deleting an empty resource returns to its group, and populated resources have no delete confirmation', async ({page}) => {
    const group = (await (await page.request.get('/api/groups')).json()).find(x => x.name === 'IT och infrastruktur');
    const resources = await (await page.request.get('/api/resources')).json();
    const empty = {id:'empty',name:'Empty test',groupId:group.id,permissions:0,canManage:true,revision:2};
    const deletes = [];
    await page.route('**/api/resources', route => route.fulfill({json:deletes.length ? resources : [...resources,empty]}));
    await page.route('**/api/targets/*/*/delete', route => {
        deletes.push([new URL(route.request().url()).pathname,route.request().postDataJSON()]);
        return route.fulfill({status:204});
    });
    await page.goto('/groups/' + group.id);
    await link(page,'Öppna resurs · Empty test').click();
    await clickAction(page,'Ta bort resurs');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('IT och infrastruktur / Empty test');
    await expect(dialog).toContainText('tas bort permanent');
    await button(dialog,'Ta bort').click();
    await expect(page.getByRole('heading',{name:group.name,level:1})).toBeVisible();
    await expect(link(page,'Öppna resurs · Empty test')).toHaveCount(0);
    await link(page,'Öppna resurs · Windows-servrar').click();
    await expect(page.locator('.password-records')).toBeVisible();
    await clickAction(page,'Ta bort resurs');
    await expect(dialog).toContainText('Resursen kan inte tas bort');
    await expect(button(dialog,'Ta bort')).toHaveCount(0);
    expect(deletes).toEqual([['/api/targets/1/empty/delete',{deleted:true,revision:2}]]);
});

for (const administrator of [true,false]) test('mobile copy and reveal controls fit and capabilities expand for ' + (administrator?'administrators':'readers'), async ({page}) => {
    const resources = await (await page.request.get('/api/resources')).json();
    const resource = resources.find(x => x.name === 'Windows-servrar');
    if (!administrator) {
        await page.route('**/api/resources',route => route.fulfill({json:[{...resource,permissions:3,canManage:false}]}));
        await page.route('**/api/session',async route => {
            const response = await route.fetch();
            await route.fulfill({response,json:{...await response.json(),isAccessAdministrator:false,isSystemAdministrator:false,isAuditor:false}});
        });
    }
    await page.setViewportSize({width:390,height:844});
    await page.goto('/resources/' + resource.id);
    const controls = ['Kopiera','Visa'].map(action => button(page,action + ' · Administratörskonto'));
    await expect(page.locator('.license-product').filter({hasText:'Exempellicens'})).toBeVisible();
    for (const control of controls) {
        await expect(control).toBeInViewport({ratio:1});
        expect((await control.boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    const toggle = button(page,'Din åtkomst');
    await toggle.press('Enter');
    await expect(page.locator('#access-details')).toBeVisible();
    await expect(page.locator('#access-details')).toContainText('Du kan visa och kopiera hemligheter.');
    await toggle.press('Space');
    await expect(page.locator('#access-details')).toBeHidden();
    await page.setViewportSize({width:320,height:844});
    await page.route('**/api/resources/*/secrets',route => route.fulfill({json:[
        {id:'one',title:'Konto' + 'x'.repeat(160),currentVersion:128}
    ]}));
    await page.route('**/css/site.css',async route=>{
        const response=await route.fetch();
        await route.fulfill({response,body:await response.text()+'\nhtml{font-size:200%}'});
    });
    await page.reload();
    await expect(page.locator('.password-records')).toContainText('Konto' + 'x'.repeat(160));
    await expect(page.locator('body')).toHaveCSS('font-size','32px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    for (const element of await page.locator('.password-records td .button:visible').all()) {
        const rect = await element.boundingBox();
        expect(rect.x + rect.width).toBeLessThanOrEqual(321);
        expect(rect.height).toBeGreaterThanOrEqual(44);
    }
});
