const {test,expect}=require('@playwright/test');
const {clickAction}=require('./ui.cjs');
test.use({locale:'en-GB'});
test('active suggestions and searches open the exact existing role assignment before saving', async ({page}) => {
    const account = {id:'alex-1', provider:'ad', kind:0, name:'Alex Example', samAccountName:'alex.one'};
    const namesake = {...account, id:'alex-2', samAccountName:'alex.two'};
    const roles = [
        {...account, provider:'other', subjectId:account.id, roles:256, revision:31},
        {...namesake, subjectId:namesake.id, roles:32, revision:9},
        {...account, subjectId:account.id, roles:192, revision:7}
    ];
    const writes = [];
    await page.route('**/api/settings/roles', route => {
        if (route.request().method() === 'GET') return route.fulfill({json:roles});
        writes.push(route.request().postDataJSON());
        return route.fulfill({status:204});
    });
    await page.route('**/api/settings/people/active', route => route.fulfill({json:[account]}));
    await page.route('**/api/settings/people?*', route => route.fulfill({json:[namesake, account]}));
    await page.goto('/settings');
    await page.getByRole('button', {name:'+ Assign user account'}).click();
    const dialog = page.getByRole('dialog');
    const choose = dialog.getByRole('button', {name:'Alex Example · alex.one', exact:true});
    await choose.click();
    await expect(dialog).toHaveAccessibleName('Edit global permissions');
    await expect(dialog).toContainText('This user account already has global permissions.');
    await expect(dialog.getByRole('checkbox', {name:'System administrator'})).toBeChecked();
    await dialog.getByRole('button', {name:'← Back'}).click();
    const search = dialog.getByLabel('Search for user account');
    await search.fill('Alex');
    await search.press('Enter');
    await expect(dialog.getByRole('button', {name:'Alex Example · alex.two'})).toBeVisible();
    await choose.click();
    await expect(dialog.getByRole('checkbox', {name:'Auditor'})).toBeChecked();
    await expect(dialog.getByRole('checkbox', {name:'Global administrator'})).not.toBeChecked();
    await dialog.getByRole('checkbox', {name:'License administrator'}).check();
    expect(writes).toEqual([]);
    await dialog.getByRole('button', {name:'Save', exact:true}).click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toEqual([{provider:'ad', subjectId:account.id, kind:0, roles:704, revision:7}]);
});

test('exclusion selection distinguishes matching names and reviews the recipient and exact scope', async ({page}) => {
    const groups = [
        {id:'a', name:'North', canManage:false},
        {id:'b', name:'South', canManage:true},
        {id:'x', name:'Team', parentId:'a', canManage:true},
        {id:'y', name:'Team', parentId:'b', canManage:true}
    ];
    const resources = [
        {id:'db-x', name:'Database', groupId:'x', canManage:true},
        {id:'db-y', name:'Database', groupId:'y', canManage:true},
        {id:'view-only', name:'Read only', groupId:'x', canManage:false}
    ];
    const account = {id:'alex', provider:'ad', kind:0, name:'Alex Example', samAccountName:'alex.one'};
    const writes = [];
    await page.route('**/api/groups', route => route.fulfill({json:groups}));
    await page.route('**/api/resources', route => route.fulfill({json:resources}));
    await page.route('**/api/settings/people/active', route => route.fulfill({json:[account]}));
    await page.route('**/api/settings/exclusions', route => {
        if (route.request().method() === 'GET') return route.fulfill({json:[]});
        writes.push(route.request().postDataJSON());
        return route.fulfill({status:204});
    });
    await page.goto('/settings');
    await page.getByRole('button', {name:'+ Exclude person'}).click();
    const dialog = page.getByRole('dialog');
    const choices = dialog.getByLabel('Select result');
    const target = dialog.getByLabel('Destination', {exact:true});
    const review = dialog.getByRole('group', {name:'Review this exclusion'});
    await expect(target.locator('option')).toHaveText([
        'Select a destination', 'Resource group · North / Team', 'Resource group · South',
        'Resource group · South / Team', 'Resource · North / Team / Database', 'Resource · South / Team / Database'
    ]);
    await choices.selectOption(account.id);
    await target.selectOption({label:'Resource group · North / Team'});
    await expect(review).toContainText('Alex Example · alex.one');
    await expect(review).toContainText('North / Team — Group and its subtree');
    await choices.selectOption('');
    await expect(review).not.toContainText('Alex Example');
    await choices.selectOption(account.id);
    await target.selectOption({label:'Resource · South / Team / Database'});
    await expect(review).toContainText('South / Team / Database — This resource only');
    await expect(review).not.toContainText('Group and its subtree');
    expect(writes).toEqual([]);
    await dialog.getByRole('button', {name:'Exclude access'}).click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toEqual([{targetKind:1, targetId:'db-y', provider:'ad', subjectId:account.id}]);
});

test('license administrator can use overview and assignments with no resource content grants',async({page})=>{
    await page.route('**/api/session',async route=>{const response=await route.fetch();const session=await response.json();await route.fulfill({response,json:{...session,isAccessAdministrator:false,isSystemAdministrator:false,isAuditor:false,isLicenseAdministrator:true}});});
    await page.route('**/api/resources',route=>route.fulfill({json:[]}));await page.route('**/api/groups',route=>route.fulfill({json:[]}));
    const destination={id:'11111111-1111-1111-1111-111111111111',name:'Licenses only',path:'Department / Licenses only',permissions:5,canOpenResource:false};
    const license={id:'22222222-2222-2222-2222-222222222222',resourceId:destination.id,product:'Global license',vendor:'Vendor',purchaseReference:'',seats:5,assignedSeats:0,revision:1,currentVersion:1};
    await page.route('**/api/licenses/destinations',route=>route.fulfill({json:[destination]}));
    await page.route('**/api/licenses/overview?*',route=>route.fulfill({json:{items:[license],hasMore:false}}));
    await page.route('**/api/resources/*/licenses',route=>route.fulfill({json:[license]}));
    await page.route('**/api/licenses/*/assignments',route=>route.fulfill({json:[]}));
    let secrets=0;page.on('request',r=>{if(/\/secrets|\/reveal/.test(r.url()))secrets++;});
    await page.goto('/licenses');const row=page.getByRole('row').filter({hasText:'Global license'});
    await expect(row.getByRole('button',{name:/Show key/})).toHaveCount(0);await expect(row.getByRole('link')).toHaveCount(0);
    await clickAction(row,/^Assignments/);await expect(page.getByRole('button',{name:'+ Assign seats',exact:true})).toBeVisible();
    await page.keyboard.press('Escape');await page.getByRole('button',{name:'+ Add license',exact:true}).click();
    await expect(page.getByLabel('Resource',{exact:true})).toContainText('Department / Licenses only');expect(secrets).toBe(0);
});
test('explicit exclusions require separate restoration confirmation',async({page})=>{
    const row={id:'11111111-1111-1111-1111-111111111111',targetKind:0,targetId:'22222222-2222-2222-2222-222222222222',targetName:'Excluded department',provider:'ad',subjectId:'user',createdAt:'2026-10-14T12:00:00Z',createdBy:'other',revision:1};
    await page.route('**/api/settings/exclusions',route=>route.fulfill({json:[row]}));let restores=0;
    await page.route('**/api/settings/exclusions/*/restore',async route=>{restores++;expect(route.request().postDataJSON()).toEqual({revision:1});await route.fulfill({status:204});});
    await page.goto('/settings');await expect(page.getByRole('heading',{name:'Explicit access exclusions',exact:true})).toBeVisible();
    expect(restores).toBe(0);await page.getByRole('button',{name:/^Restore access ·/}).click();
    await expect(page.getByRole('dialog')).toContainText('Other inherited exclusions must be restored separately.');expect(restores).toBe(0);
    await page.getByRole('dialog').getByRole('button',{name:'Restore access',exact:true}).click();await expect.poll(()=>restores).toBe(1);
});
