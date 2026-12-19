const {test, expect} = require('@playwright/test');
test.use({locale: 'en-GB'});

async function grant(page) {
    await page.goto('/');
    await page.getByRole('link', {name:'Open resource · Databasplattform', exact:true}).click();
    await page.getByRole('button', {name:'Permissions', exact:true}).click();
    await page.getByRole('button', {name:'+ Grant access', exact:true}).click();
}

test('permission rows show the complete schedule, source and actions on phones and tablets', async ({page}) => {
    const before = '2026-03-09T10:00:00Z', now = '2026-03-10T10:00:00Z', after = '2026-03-11T10:00:00Z';
    await page.clock.setFixedTime(new Date(now));
    const group = {id:'parent', name:'Department' + 'x'.repeat(60), canManage:true};
    await page.route('**/api/groups', route => route.fulfill({json:[group]}));
    await page.route('**/api/access/1/*', route => {
        const targetId = new URL(route.request().url()).pathname.split('/').pop();
        const direct = {targetKind:1, targetId, provider:'ad', subjectKind:0, permissions:3};
        return route.fulfill({json:{
            subjects:['Future','Current','Past','Owner'].map(id => ({provider:'ad', kind:0, id, name:id})),
            grants:[
                {...direct, subjectId:'Future', startsAt:after, targetKind:0, targetId:group.id},
                {...direct, subjectId:'Current', startsAt:now, expiresAt:after},
                {...direct, subjectId:'Past', startsAt:before, expiresAt:now}
            ],
            owners:[{...direct, subjectId:'Owner'}]
        }});
    });
    await page.goto('/resources');
    await page.getByRole('button', {name:'Permissions · Databasplattform', exact:true}).click();
    const modal = page.getByRole('dialog');
    const grants = modal.getByRole('table', {name:'Granted access', exact:true});
    const owners = modal.getByRole('table', {name:'Resource owners', exact:true});
    const [start, current, end] = await page.evaluate(dates => dates.map(value => new Date(value).toLocaleString('en-GB')), [before, now, after]);
    const row = name => grants.getByRole('row').filter({hasText:name});
    await expect(row('Future')).toContainText('Scheduled · starts ' + end + ', no end date');
    await expect(row('Current')).toContainText('Active · ' + current + ' to ' + end);
    await expect(row('Past')).toContainText('Expired · ' + start + ' to ' + current);
    await page.setViewportSize({width:320, height:800});
    await expect(row('Future').getByRole('link', {name:'Inherited from ' + group.name})).toBeVisible();
    await expect(row('Future').getByRole('button', {name:/^Manage in Department/})).toBeVisible();
    await expect(row('Current').getByRole('button', {name:'Edit access · Current'})).toBeVisible();
    await expect(row('Current').getByRole('button', {name:'Revoke · Current'})).toBeVisible();
    await expect(owners.getByRole('button', {name:'Remove owner · Owner'})).toBeVisible();
    for (const width of [320, 720]) {
        await page.setViewportSize({width, height:800});
        for (const element of [modal, grants.locator('..'), owners.locator('..')])
            expect(await element.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
});

test('directory Enter searches, requires explicit selection, and invalidates a stale recipient', async ({page}) => {
    let writes = 0;
    await page.route('**/api/grants', route => { writes++; return route.fulfill({json:{id:'synthetic'}}); });
    await page.route('**/api/directory?**', route => route.fulfill({json:[
        {id:'person-a', provider:'ad', kind:0, name:'Alex Example'},
        {id:'person-b', provider:'ad', kind:0, name:'Alex Example'}
    ]}));
    await grant(page);
    const search = page.getByLabel('Search Active Directory', {exact:true});
    const results = page.getByLabel('Select result', {exact:true});
    await search.fill('Alex'); await search.press('Enter');
    await expect(results.locator('option')).toHaveCount(3);
    await expect(results).toHaveValue(''); expect(writes).toBe(0);
    await page.getByRole('button', {name:'Grant', exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('Search for and select'); expect(writes).toBe(0);
    await results.selectOption('person-b');
    await search.fill('Another');
    await expect(results).toHaveValue(''); await expect(results.locator('option')).toHaveCount(1);
    await page.getByRole('button', {name:'Grant', exact:true}).click(); expect(writes).toBe(0);
    await search.press('Enter'); await expect(results.locator('option')).toHaveCount(3);
    await results.selectOption('person-b'); await page.getByLabel('Permission level',{exact:true}).selectOption('custom');await page.getByLabel('Read secrets', {exact:true}).check();
    const posted = page.waitForRequest(r => r.url().endsWith('/api/grants') && r.method() === 'POST');
    await page.getByRole('button', {name:'Grant', exact:true}).click();
    expect((await posted).postDataJSON()).toMatchObject({subjectId:'person-b', provider:'ad', subjectKind:0, permissions:3});
});

test('grant task presets show exact scope and preserve custom modify-only permissions',async({page})=>{
 let posted;await page.route('**/api/grants',route=>{posted=route.request().postDataJSON();return route.fulfill({status:204});});
 await page.route('**/api/directory?**',route=>route.fulfill({json:[{id:'stable-alex',provider:'ad',kind:0,name:'Alex Example',samAccountName:'alex.one'}]}));
 await grant(page);const task=page.getByLabel('Permission level',{exact:true});await expect(task).toHaveValue('1');
 await page.getByLabel('Search Active Directory',{exact:true}).fill('Alex');await page.getByRole('button',{name:'Search',exact:true}).click();await page.getByLabel('Select result',{exact:true}).selectOption('stable-alex');
 await task.selectOption('7');const summary=page.getByRole('region',{name:'Review this grant',exact:true});
 await expect(summary).toContainText('Alex Example · alex.one');await expect(summary).toContainText('IT och infrastruktur / Databasplattform');
 await expect(page.getByLabel('Manage permissions',{exact:true})).toBeHidden();
 await task.selectOption('1');await task.selectOption('custom');await page.getByLabel('Modify content',{exact:true}).check();
 await page.getByRole('button',{name:'Grant',exact:true}).click();expect(posted).toMatchObject({subjectId:'stable-alex',permissions:5});
});

test('late directory response cannot restore recipients from an old query', async ({page}) => {
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    await page.route('**/api/directory?**', async route => {
        const query = new URL(route.request().url()).searchParams.get('query');
        if (query === 'Old') await delayed;
        await route.fulfill({json:[{id:query, provider:'ad', kind:0, name:query}]}).catch(() => {});
    });
    await grant(page);
    const search = page.getByLabel('Search Active Directory', {exact:true});
    const oldRequest = page.waitForRequest('**/api/directory?query=Old&kind=0');
    await search.fill('Old'); await search.press('Enter'); await oldRequest;
    await search.fill('New'); await page.getByRole('button', {name:'Search', exact:true}).click();
    const results = page.getByLabel('Select result', {exact:true});
    await expect(results).toContainText('New');
    const oldResponse = page.waitForResponse('**/api/directory?query=Old&kind=0'); release(); await oldResponse;
    await expect(results).not.toContainText('Old'); await expect(results).toHaveValue('');
});

test('temporary access switches to individual users and clears group selection', async ({page}) => {
    await grant(page);
    await page.getByLabel('Type', {exact:true}).selectOption('1');
    await page.getByLabel('Validity', {exact:true}).selectOption('temporary');
    await expect(page.getByLabel('Type', {exact:true})).toHaveValue('0');
    await expect(page.getByLabel('Type', {exact:true})).toBeDisabled();
    await page.getByLabel('Validity', {exact:true}).selectOption('permanent');
    await expect(page.getByLabel('Type', {exact:true})).toBeEnabled();
});

test('global role search Enter searches and changing text clears the chosen person', async ({page}) => {
    let writes = 0;
    await page.route('**/api/settings/roles', route => route.request().method() === 'POST'
        ? (writes++, route.fulfill({json:{}})) : route.continue());
    await page.goto('/settings');
    await page.getByRole('button', {name:'+ Assign user account', exact:true}).click();
    const search = page.getByLabel('Search for user account', {exact:true});
    await search.fill('outsider'); await search.press('Enter');
    await page.getByRole('button', {name:'outsider', exact:true}).click();
    await search.fill('different'); await page.getByRole('button', {name:'Save', exact:true}).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Select'); expect(writes).toBe(0);
});

test('global role search distinguishes duplicate display names by account name and submits stable identity',async({page})=>{
    const display='Alex <img src=x onerror=alert(1)> Example';
    await page.route('**/api/settings/people?*',route=>route.fulfill({json:[
        {provider:'ad',id:'person-one',name:display,kind:0,samAccountName:'alex.one'},
        {provider:'ad',id:'person-two',name:display,kind:0,samAccountName:'alex.two'},
        {provider:'ad',id:'person-legacy',name:'Legacy Person',kind:0}
    ]}));
    let posted;
    await page.route('**/api/settings/roles',route=>route.request().method()==='POST'
        ?(posted=route.request().postDataJSON(),route.fulfill({json:{id:'synthetic'}})):route.continue());
    await page.goto('/settings');await page.getByRole('button',{name:'+ Assign user account',exact:true}).click();
    await page.getByLabel('Search for user account',{exact:true}).fill('Alex');await page.getByRole('button',{name:'Search',exact:true}).click();
    await expect(page.getByRole('button',{name:display+' · alex.one',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Legacy Person',exact:true})).toBeVisible();
    await expect(page.getByRole('dialog').locator('img')).toHaveCount(0);
    await page.getByRole('button',{name:display+' · alex.two',exact:true}).click();
    await expect(page.getByRole('dialog').getByRole('status')).toHaveText(display+' · alex.two');
    await page.getByRole('checkbox',{name:'Auditor',exact:true}).check();
    await page.getByRole('button',{name:'Save',exact:true}).click();
    await expect.poll(()=>posted).toMatchObject({provider:'ad',subjectId:'person-two',kind:0,roles:128});
    expect(posted).not.toHaveProperty('samAccountName');expect(posted).not.toHaveProperty('name');
});

test('cancel and save return to permissions, revoke requires confirmation, names render as text', async ({page}) => {
    let revokes = 0;
    await page.route('**/api/access/1/*', async route => {
        const response = await route.fetch(); const access = await response.json();
        access.subjects = [{provider:'ad', id:'user', kind:0, name:'<img src=x onerror=alert(1)> Example Person'}];
        await route.fulfill({response,json:access});
    });
    await page.route('**/api/grants/*/revoke', route => { revokes++; return route.fulfill({status:204}); });
    await grant(page); await page.getByRole('button',{name:'← Back',exact:true}).click();
    const permissions = page.getByRole('dialog',{name:'Permissions · Databasplattform',exact:true});
    await expect(permissions).toBeVisible(); await expect(permissions).toContainText('Example Person');
    await expect(permissions.locator('img')).toHaveCount(0);
    await permissions.getByRole('row').filter({hasText:'Example Person'}).getByRole('button',{name:/^Revoke/}).click();
    await expect(page.getByRole('dialog',{name:'Revoke access · Databasplattform',exact:true})).toBeVisible();
    expect(revokes).toBe(0);
    await page.getByRole('button',{name:'← Back',exact:true}).click(); expect(revokes).toBe(0);
    await permissions.getByRole('row').filter({hasText:'Example Person'}).getByRole('button',{name:/^Revoke/}).click();
    await page.getByRole('button',{name:'Revoke',exact:true}).click();
    await expect(permissions).toBeVisible(); expect(revokes).toBe(1);
    await expect(permissions.getByRole('status')).toContainText('Completed and audited');
});

for (const [level,permissions,label] of [
    ['1',1,'Browse the list only'], ['3',3,'Reveal and copy'], ['7',7,'Reveal and edit'], ['custom',5,'Metadata, Modify']
]) test('temporary access preserves the indefinite grant and submitted permissions for ' + level, async ({page}) => {
    const writes = [];
    await page.route('**/api/grants', route => {
        writes.push(route.request().postDataJSON());
        return route.fulfill({status:204});
    });
    await page.route('**/api/directory/active', route => route.fulfill({json:[
        {id:'test-person',provider:'ad',kind:0,name:'Alex Example'}
    ]}));
    await grant(page);
    await page.getByLabel('Select result',{exact:true}).selectOption('test-person');
    const preset = page.getByLabel('Permission level',{exact:true});
    const validity = page.getByLabel('Validity',{exact:true});
    const review = page.getByRole('region',{name:'Review this grant'});
    if (level !== '1') await preset.selectOption(level);
    if (level === 'custom') await page.getByLabel('Modify content',{exact:true}).check();
    await validity.selectOption('temporary');
    await expect(preset).toBeDisabled();
    await expect(preset).toHaveValue('3');
    await expect(review).toContainText('Reveal and copy');
    await validity.selectOption('permanent');
    await expect(preset).toBeEnabled();
    await expect(preset).toHaveValue(level);
    await expect(review).toContainText(label + ' · Indefinite');
    await expect(review).toContainText('Alex Example');
    expect(writes).toHaveLength(0);
    await page.getByRole('button',{name:'Grant',exact:true}).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({subjectId:'test-person',permissions,startsAt:null,expiresAt:null});
});

test('changing an existing temporary grant to indefinite access requires an explicit level', async ({page}) => {
    let written;
    await page.route('**/api/access/1/*', async route => {
        const response = await route.fetch(), data = await response.json();
        // Other journeys grant access to more users on this same preview resource.
        const targetId = new URL(route.request().url()).pathname.split('/').pop();
        data.grants = data.grants.filter(grant => grant.targetId === targetId && grant.subjectId === 'user');
        expect(data.grants).toHaveLength(1);
        Object.assign(data.grants[0],{permissions:3,startsAt:'2026-01-01T10:00:00Z',expiresAt:'2030-01-01T10:00:00Z'});
        await route.fulfill({response,json:data});
    });
    await page.route('**/api/grants/*/update', route => {
        written = route.request().postDataJSON();
        return route.fulfill({status:204});
    });
    await page.goto('/resources');
    await page.getByRole('link',{name:'Open resource · Databasplattform'}).click();
    await page.getByRole('button',{name:'Permissions',exact:true}).click();
    await page.getByRole('button',{name:/^Edit access ·/}).click();
    await page.getByLabel('Validity',{exact:true}).selectOption('permanent');
    const level = page.getByLabel('Permission level',{exact:true});
    await expect(level).toHaveValue('');
    await expect(level).toHaveAttribute('required','');
    const save = page.getByRole('button',{name:'Save',exact:true});
    await save.click();
    await expect(level).toBeFocused();
    expect(written).toBeUndefined();
    await level.selectOption('1');
    await save.click();
    await expect.poll(() => written).toMatchObject({permissions:1,startsAt:null,expiresAt:null});
});
