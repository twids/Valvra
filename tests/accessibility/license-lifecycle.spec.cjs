const {test,expect}=require('@playwright/test');
const {clickAction}=require('./ui.cjs');
test.use({locale:'en-GB'});
test('editing a license shows its path and prevents reducing seats below current assignments', async ({page}) => {
    const writes = [];
    await page.route('**/api/licenses/overview?*', async route => {
        const response = await route.fetch(), overview = await response.json();
        await route.fulfill({response, json:{...overview, items:overview.items.map(item => ({...item, seats:8, assignedSeats:4}))}});
    });
    await page.route('**/api/licenses/*/update', route => {
        writes.push(route.request().postDataJSON());
        return route.fulfill({status:204});
    });
    await page.goto('/licenses');
    const row = page.getByRole('row').filter({hasText:'Databasplattform'}).first();
    await clickAction(row, /^Modify/);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Resource · IT och infrastruktur / Databasplattform');
    const seats = dialog.getByLabel('Number of seats (required)', {exact:true});
    await expect(seats).toHaveAccessibleDescription('4 of 8 assigned. Enter at least 4.');
    await seats.fill('3');
    const save = dialog.getByRole('button', {name:'Save', exact:true});
    await save.click();
    await expect(seats).toBeFocused();
    await expect(seats).toHaveAttribute('aria-invalid','true');
    expect(writes).toHaveLength(0);
    await seats.fill('4');
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({seats:4, secretChange:0, payload:null});
});

test('license creation separates required secrets from optional commercial data',async({page})=>{
    await page.goto('/');await page.getByRole('link',{name:'Open resource · Databasplattform',exact:true}).click();
    await page.getByRole('button',{name:'+ Add license',exact:true}).click();
    const dialog=page.getByRole('dialog');
    await expect(dialog.getByRole('combobox')).toHaveCount(0);
    await expect(dialog.getByLabel('License key (required)',{exact:true})).toBeVisible();
    await expect(dialog.getByLabel('Vendor',{exact:true})).not.toBeVisible();
    await dialog.getByText('Vendor, purchase and validity (optional)',{exact:true}).click();
    await expect(dialog.getByLabel('Vendor',{exact:true})).toBeVisible();
    await expect(dialog.getByRole('button',{name:'Add license',exact:true})).toBeVisible();
});
test('license deletion identifies the resource and preserves the recovery message',async({page})=>{
    await page.goto('/licenses');
    const row=page.getByRole('row').filter({hasText:'Exempellicens'}).first();
    await expect(row.getByRole('link')).toBeVisible();const path=await row.getByRole('link').textContent();await clickAction(row,/^Delete/);
    const dialog=page.getByRole('dialog');await expect(dialog).toContainText(path);
    await expect(dialog).toContainText('Assigned seats:');await expect(dialog.getByRole('link',{name:'Open resource',exact:true})).toBeVisible();
    await page.route('**/api/licenses/*/deleted',route=>route.fulfill({json:{}}));
    await dialog.getByRole('button',{name:'Delete',exact:true}).click();
    await expect(page.getByText('The license is in the resource recycle bin.',{exact:true})).toBeVisible();
});
