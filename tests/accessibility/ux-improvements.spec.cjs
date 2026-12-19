const {test, expect} = require('@playwright/test');
const {clickAction} = require('./ui.cjs');

test.use({locale:'en-GB'});
const testId = number => '10000000-0000-0000-0000-' + String(number).padStart(12,'0');
const failRead = route => route.fulfill({status:503,json:{error:'Please retry this read.'}});

async function openResource(page) {
    await page.goto('/resources');
    await page.getByRole('link',{name:'Open resource · Databasplattform'}).click();
}

test('vault search pages its two lists independently and retries the selected page',async ({page}) => {
    const resources = Array.from({length:51},(_,index) => ({
        id:testId(index), name:'Lab ' + String(index).padStart(2,'0'), permissions:1
    }));
    const hits = resources.map((item,index) => ({kind:'account',title:'Lab user '+index,resourceId:item.id,id:item.id}));
    const offsets = [];
    await page.route('**/api/resources',route => route.fulfill({json:resources}));
    await page.route('**/api/content/search',route => {
        const {offset=0,query} = route.request().postDataJSON();
        offsets.push(offset);
        if (offset === 50 && offsets.length === 2) return failRead(route);
        const records = hits.filter(hit => hit.title.includes(query));
        return route.fulfill({json:{items:records.slice(offset,offset+50),hasMore:records.length>offset+50}});
    });
    await page.goto('/resources');
    const vault = page.getByRole('searchbox',{name:'Search the vault'});
    await vault.fill('Lab');
    await vault.press('Enter');
    const modal = page.getByRole('dialog');
    const pager = label => modal.getByRole('group',{name:label,exact:true});
    await pager('Resources').getByRole('button',{name:'Next'}).click();
    await page.keyboard.press('Tab');
    await expect(modal.getByRole('link',{name:'Lab 50',exact:true})).toBeFocused();
    await pager('Accounts and licenses').getByRole('button',{name:'Next'}).click();
    await expect(modal.getByRole('status')).toHaveText('Please retry this read.');
    await modal.getByRole('button',{name:'Retry'}).click();
    await expect(modal.getByRole('button',{name:'Lab user 50 · Lab 50'})).toBeVisible();
    await expect(modal.getByRole('link',{name:'Lab 50'})).toBeVisible();
    const input = modal.getByRole('searchbox');
    await input.fill('Lab user 1'); await input.press('Enter');
    await expect(modal.getByRole('button',{name:'Lab user 1 · Lab 01',exact:true})).toBeVisible();
    expect(offsets).toEqual([0,50,50,0]);
});

test('license-only search resolves the exact license in its destination',async ({page}) => {
    await page.route('**/api/session',async route => {
        const response = await route.fetch();
        return route.fulfill({response,json:{...await response.json(),isLicenseAdministrator:true}});
    });
    const targets = [1,2].map(i => ({id:testId(i),name:'Target '+i,path:'IT / Target '+i,canOpenResource:false,permissions:5}));
    const licenses = targets.map((r,i) => ({id:testId(i+3),resourceId:r.id,product:'Shared product',seats:2,assignedSeats:0,vendor:'Vendor '+i}));
    await page.route('**/api/resources',route => route.fulfill({json:[]}));
    await page.route('**/api/licenses/destinations',route => route.fulfill({json:targets}));
    await page.route('**/api/content/search',route => route.fulfill({json:{items:licenses.map((l,i)=>({
        kind:'license',title:l.product,id:l.id,resourceId:l.resourceId,resourceName:targets[i].name
    })),hasMore:false}}));
    let available = true;
    await page.route('**/api/resources/*/licenses',route => {
        expect(route.request().url()).toContain(targets[1].id);
        return route.fulfill({json:available ? [licenses[1]] : []});
    });
    const reads = [];
    page.on('request',request => {if (/\/secrets|\/reveal/.test(request.url())) reads.push(request.url());});
    await page.goto('/resources');
    const vault = page.getByRole('searchbox',{name:'Search the vault'});
    await vault.fill('Shared'); await vault.press('Enter');
    await page.getByRole('button',{name:'Shared product · Target 2',exact:true}).click();
    await expect(page.getByRole('row').filter({hasText:'Shared product'})).toContainText('Vendor 1');
    await expect(page.getByRole('button',{name:'Show all licenses'})).toBeVisible();
    available = false;
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await expect(page.getByText('This license is no longer available.')).toBeVisible();
    expect(reads).toEqual([]);
});

test('created group can be opened after repeated read failures without repeating its creation',async ({page}) => {
    const group = {id:testId(1),name:'New department',canManage:true,parentId:null};
    let writes = 0, failures = 2;
    await page.route('**/api/groups',async route => {
        if (route.request().method()==='POST') {writes++; return route.fulfill({json:{id:group.id}});}
        if (!writes) return route.continue();
        if (failures-- > 0) return failRead(route);
        return route.fulfill({json:[group]});
    });
    await page.goto('/groups');
    await page.getByRole('button',{name:'+ New group'}).click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('textbox').fill(group.name);
    await modal.getByRole('button',{name:'Create group'}).click();
    const retry = page.getByRole('button',{name:'Retry',exact:true});
    await retry.click(); await retry.click();
    await expect(page.getByRole('heading',{name:group.name,level:1})).toBeFocused();
    await page.goBack(); await expect(page).toHaveURL(/\/groups$/);
    expect(writes).toBe(1);
});

test('the ready resource list stays interactive while the other loads and retries',async ({page}) => {
    let release, secrets=0, licenses=0;
    const pending = new Promise(resolve => release=resolve);
    await page.route('**/api/resources/*/secrets',async route => {
        secrets++;
        if (secrets===1) {await pending; return failRead(route);}
        return route.continue();
    });
    await page.route('**/api/resources/*/licenses',route => {licenses++; return route.continue();});
    await openResource(page);
    const table = page.getByRole('table',{name:'Licenses',exact:true});
    await expect(table).toBeVisible();
    await table.evaluate(node => {node.dataset.testStable='yes';});
    release();
    await page.getByRole('button',{name:'Retry'}).click();
    await expect(page.getByRole('table',{name:'Accounts and passwords',exact:true})).toBeVisible();
    await expect(table).toHaveAttribute('data-test-stable','yes');
    expect([secrets,licenses]).toEqual([2,1]);
});

test('restore two records in sequence and retry only reads after a successful restore', async ({page}) => {
    const deleted = {secrets:[{id:testId(1),title:'Retired account',revision:1}],licenses:[{id:testId(2),product:'Retired license',revision:1}]};
    const writes = [];
    let failRefresh = false;
    for (const kind of ['secrets','licenses']) {
        await page.route('**/api/resources/*/deleted-' + kind,route => {
            if (kind === 'secrets' && failRefresh) {failRefresh=false; return failRead(route);}
            return route.fulfill({json:deleted[kind]});
        });
        await page.route('**/api/' + kind + '/*/deleted',route => {
            writes.push([kind,route.request().postDataJSON()]);
            deleted[kind]=[];
            failRefresh = kind === 'secrets';
            return route.fulfill({status:204});
        });
    }
    await openResource(page);
    await clickAction(page,'Recycle bin');
    const modal = page.getByRole('dialog');
    await modal.getByRole('button',{name:'Restore · Retired account'}).click();
    await expect(modal.getByRole('status')).toHaveText('“Retired account” was restored.');
    await modal.getByRole('button',{name:'Retry'}).click();
    await modal.getByRole('button',{name:'Restore · Retired license'}).click();
    await expect(modal.getByText('The recycle bin is empty.')).toBeVisible();
    await expect(modal.getByRole('table')).toHaveCount(0);
    expect(writes).toEqual(['secrets','licenses'].map(kind => [kind,{deleted:false,revision:1}]));
});

test('license expiry descriptions and filters share the same 30-day boundary',async ({page}) => {
    const now = Date.parse('2026-01-01T12:00:00Z'), end = now + 30 * 86400000;
    await page.clock.setFixedTime(new Date(now));
    const dates = [now-1,now+1,end-1,end,end+1,null];
    const items = dates.map((date,i) => ({id:testId(i),product:'Product '+i,expiresAt:date ? new Date(date).toISOString() : null,seats:2,assignedSeats:0}));
    await page.route('**/api/licenses/overview?*',route => route.fulfill({json:{items,hasMore:false}}));
    await page.goto('/licenses');
    const row = i => page.getByRole('row').filter({hasText:'Product '+i});
    await expect(row(0)).toContainText('Expired');
    for (const i of [1,2]) await expect(row(i)).toContainText('Expires within 30 days');
    await expect(row(5)).toContainText('No expiry date');
    await page.getByRole('button',{name:/^3 · Expired or expiring within 30 days/}).click();
    await expect(page.getByRole('row')).toHaveCount(4);
    for (const i of [3,4,5]) await expect(row(i)).toHaveCount(0);
});

test('mobile history marks the newest fetched version rather than a stale resource version', async ({page}) => {
    await page.setViewportSize({width:320,height:800});
    const versions = [2,1].map(version => ({version,createdAt:'2026-01-01T12:00:00Z',createdByName:'Example user'}));
    await page.route('**/api/secrets/*/versions',route => route.fulfill({json:versions}));
    await page.route('**/api/licenses/*/versions',route => route.fulfill({json:[]}));
    await openResource(page);
    await clickAction(page,'History · Administratörskonto');
    const modal = page.getByRole('dialog');
    await expect(modal.getByRole('row').filter({hasText:'Current version'})).toContainText('2');
    await expect(modal.getByRole('button',{name:'Restore · 2'})).toHaveCount(0);
    await expect(modal.getByRole('button',{name:'Restore · 1'})).toBeVisible();
    expect(await modal.getByRole('table').evaluate(el => el.scrollWidth <= el.clientWidth+1)).toBe(true);
    await page.keyboard.press('Escape');
    await clickAction(page,'History · Exempellicens');
    await expect(modal.getByText('There are no saved versions.')).toBeVisible();
    await expect(modal.getByRole('table')).toHaveCount(0);
});

test('Enter in directory test validates and tests without saving a draft', async ({page}) => {
    const writes = [];
    page.on('request',request => {
        if(request.method()==='POST' && request.url().includes('/api/settings/directory')) writes.push(new URL(request.url()).pathname);
    });
    await page.goto('/settings/directory');
    const draft = page.getByLabel('User search base (optional)',{exact:true});
    await draft.fill('OU=Draft,DC=example,DC=test');
    const search = page.getByRole('textbox',{name:/Search text for connection test/});
    await search.fill('a'); await search.press('Enter');
    await expect(search).toBeFocused();
    await search.fill('example'); await search.press('Enter');
    await expect(page.getByText('Example person',{exact:true})).toBeVisible();
    await expect(draft).toHaveValue('OU=Draft,DC=example,DC=test');
    expect(writes).toEqual(['/api/settings/directory/test']);
});

test('password generation announces the change, identifies replacement and clears feedback on blur', async ({page}) => {
    await openResource(page);
    await page.getByRole('button',{name:'+ Add account'}).click();
    const modal = page.getByRole('dialog'), password = modal.getByLabel('Password (required)',{exact:true});
    await password.fill('test-only');
    await modal.getByRole('button',{name:'Replace with generated password'}).click();
    await expect(modal.getByRole('status')).toHaveText('A new password was generated.');
    await expect(password).toHaveValue(/^[a-f0-9]{48}$/);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(password).toHaveValue('');
    await expect(modal.getByRole('status')).toBeEmpty();
    await expect(modal.getByRole('button',{name:'Generate password'})).toBeVisible();
});

test('setup can retain a deliberately cleared draft field and rejects a late load after changing steps',async ({page}) => {
    await page.route('**/api/setup/status',route => route.fulfill({json:{canConfigure:true,csrfToken:'synthetic'}}));
    let delay;
    await page.route('**/api/setup/draft/load',async route => {
        if (delay) await delay;
        return route.fulfill({json:{draft:{step:1,fields:{vaultServer:'saved.example.test'}}}});
    });
    await page.goto('/setup');
    await page.locator('#setup-code').fill('a'.repeat(64));
    const restore = page.getByRole('button',{name:'Load saved draft',exact:true});
    await restore.click();
    const server = page.locator('#setup-vaultServer');
    await expect(server).toHaveValue('saved.example.test');
    await server.fill('');
    await restore.click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('button',{name:'Keep my entries'}).click();
    await expect(server).toHaveValue('');
    let release;
    delay = new Promise(resolve => release=resolve);
    const requested = page.waitForRequest('**/api/setup/draft/load');
    await restore.click(); await requested;
    await page.getByRole('button',{name:/^1 ·/}).click();
    release();
    await expect(restore).toBeEnabled();
    await expect(modal).toHaveCount(0);
    await expect(server).toHaveValue('');
    await restore.click();
    await modal.getByRole('button',{name:'Load saved draft'}).click();
    await expect(server).toHaveValue('saved.example.test');
    await expect(page.locator('#setup-code')).toHaveValue('a'.repeat(64));
});
