const {test,expect}=require('@playwright/test');
const AxeBuilder=require('@axe-core/playwright').default;
const {clickAction}=require('./ui.cjs');
test.use({locale:'en-GB'});

test('compact navigation keeps the first result in reach and all routes accessible on short screens', async ({page}) => {
    await page.setViewportSize({width:360, height:820});
    await page.goto('/resources');
    const navigation = page.getByRole('navigation', {name:'Main navigation'});
    await expect(navigation.getByRole('link')).toHaveCount(5);
    await expect(page.getByRole('searchbox', {name:'Search the vault'}))
        .toHaveAccessibleDescription('Account title, product name or resource name');
    await expect(page.getByRole('link', {name:'Open resource · Databasplattform'})).toBeInViewport();
    await expect(page.locator('#identity')).toBeInViewport();
    await page.setViewportSize({width:900, height:300});
    const admin = navigation.getByRole('link', {name:'Administration'});
    await admin.focus();
    await expect(admin).toBeInViewport({ratio:1});
    await admin.press('Enter');
    await expect(admin).toHaveAttribute('aria-current','page');
    await expect(page.getByRole('heading', {name:'Global roles', level:1})).toBeFocused();
});

test('compact browsing sorts and clears filters without reading secret contents',async({page})=>{
    let reads=0;
    page.on('request',request=>{if(/\/api\/resources\/[^/]+\/(secrets|licenses)$/.test(request.url()))reads++;});
    await page.route('**/api/resources',async route=>{
        const response=await route.fetch(), original=await response.json();
        await route.fulfill({response,json:Array.from({length:150},(_,i)=>({...original[0],id:'resource-'+i,name:'Resource '+String(i).padStart(3,'0'),permissions:1,canManage:false}))});
    });
    await page.goto('/');
    await page.getByText('Filters and view',{exact:true}).click();
    await page.getByLabel('View',{exact:true}).selectOption('list');
    await page.getByLabel('Sort',{exact:true}).selectOption('reverse');
    await expect(page.getByRole('row').nth(1)).toContainText('Resource 149');
    await expect(page.getByRole('status')).toContainText('150 resources shown');
    await page.getByRole('textbox',{name:'Search resources',exact:true}).fill('149');
    await expect(page.getByRole('row')).toHaveCount(2);
    await page.getByRole('button',{name:'Clear filters',exact:true}).click();
    await expect(page.getByRole('row')).toHaveCount(151); expect(reads).toBe(0);
});

test('layout and sorting survive resource navigation and browser back',async({page})=>{
    await page.goto('/'); await page.getByText('Filters and view',{exact:true}).click();
    await page.getByLabel('View',{exact:true}).selectOption('list');
    await page.getByLabel('Sort',{exact:true}).selectOption('reverse');
    await page.getByRole('link',{name:'Open resource · Databasplattform',exact:true}).click();
    await page.goBack();
    await expect(page.getByLabel('View',{exact:true})).toHaveValue('list');
    await expect(page.getByLabel('Sort',{exact:true})).toHaveValue('reverse');
});

test('layout shortcuts and expanded view options stay in sync without reading entries', async ({page}) => {
    const reads = [];
    page.on('request', request => {
        if (/\/(secrets|licenses|reveal|content\/search)$/.test(request.url())) reads.push(request.url());
    });
    await page.goto('/resources');
    const layout = page.getByRole('group', {name:'Resource layout'});
    const list = layout.getByRole('button', {name:'Compact list'});
    const cards = layout.getByRole('button', {name:'Cards'});
    const filters = page.getByRole('button', {name:'Filters and view'});
    await expect(cards).toHaveAttribute('aria-pressed', 'true');
    await list.press('Enter');
    await expect(list).toBeFocused();
    await expect(list).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('table')).toBeVisible();
    await filters.click();
    await expect(filters).toHaveAttribute('aria-expanded', 'true');
    await expect(layout).toBeHidden();
    const view = page.getByLabel('View', {exact:true});
    await expect(view).toHaveValue('list');
    await view.selectOption('cards');
    await filters.click();
    await expect(cards).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('article')).toHaveCount(3);
    expect(reads).toEqual([]);
});

test('collapsed filters retain the visible scope and can be removed separately with the keyboard', async ({page}) => {
    await page.setViewportSize({width:320, height:800});
    await page.goto('/resources');
    const toggle = page.getByRole('button', {name:'Filters and view'});
    await toggle.click();
    const search = page.getByRole('textbox', {name:'Search resources'});
    await search.fill('Databas');
    await page.getByLabel('Resource group', {exact:true}).selectOption({label:'IT och infrastruktur'});
    await page.getByLabel('Include subgroups').uncheck();
    await toggle.click();
    const name = page.getByRole('button', {name:'Remove filter · Name · Databas'});
    const group = page.getByRole('button', {name:'Remove filter · IT och infrastruktur · This group only'});
    await expect(name).toBeVisible();
    await expect(group).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('1 resource shown.');
    await page.getByRole('link', {name:'Open resource · Databasplattform'}).click();
    await page.goBack();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(group).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await name.press('Enter');
    await expect(group).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('3 resources shown.');
    await group.press('Space');
    await expect(toggle).toBeFocused();
    await toggle.click();
    await expect(search).toHaveValue('');
    await expect(page.getByLabel('Resource group', {exact:true})).toHaveValue('');
    await expect(page.getByLabel('Include subgroups')).toBeDisabled();
    await expect(page.getByLabel('Include subgroups')).toBeChecked();
});

test('administration tables reflow with readable actions at 320 pixels', async ({page}) => {
    await page.setViewportSize({width:320, height:800});
    await page.route('**/api/settings/exclusions', route => route.fulfill({json:[{
        id:'excluded', name:'Alex Example', samAccountName:'alex', targetKind:1, targetName:'Databasplattform',
        createdByName:'Sample Admin', createdAt:'2026-11-02T10:00:00Z'
    }]}));
    await page.goto('/settings');
    await expect(page.getByRole('button', {name:/^Modify · /}).first()).toBeVisible();
    await expect(page.getByRole('button', {name:/^Restore access · Alex Example/})).toBeVisible();
    const wraps = page.locator('.settings-panel .table-wrap');
    await expect(wraps).toHaveCount(2);
    expect(await wraps.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('mobile resource records keep show copy and secondary actions reachable without table scrolling',async({page})=>{
    await page.setViewportSize({width:320,height:800}); await page.goto('/');
    await page.getByRole('link',{name:'Open resource · Databasplattform',exact:true}).click();
    await expect(page.getByRole('button',{name:'Show · Administratörskonto',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Copy · Administratörskonto',exact:true})).toBeVisible();
    const records = page.locator('.table-wrap:has(.mobile-records)');
    await expect(records).toHaveCount(2);
    for (const width of [768, 320]) {
        await page.setViewportSize({width, height:800});
        expect(await records.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    }
    await clickAction(page,'Modify · Administratörskonto');
    await expect(page.getByRole('dialog')).toBeVisible(); await page.keyboard.press('Escape');
    await expect(page.getByRole('button',{name:'More actions · Administratörskonto',exact:true})).toBeFocused();
    const result=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
    expect(result.violations.map(x=>({id:x.id,nodes:x.nodes.map(n=>n.target)}))).toEqual([]);
});
