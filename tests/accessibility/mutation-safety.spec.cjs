const {test,expect}=require('@playwright/test');const {clickAction}=require('./ui.cjs');test.use({locale:'en-GB'});
async function edit(page){await page.goto('/');await page.getByRole('link',{name:'Open resource · Databasplattform',exact:true}).click();await clickAction(page,'Modify · Administratörskonto');}
test('saved values can only be loaded into an empty replacement form', async ({page}) => {
    let reads = 0;
    await page.route('**/api/secrets/*/reveal', route => {
        reads++;
        return route.fulfill({json:{username:'saved-user', password:'saved-password', notes:'saved-note'}});
    });
    await edit(page);
    await page.getByLabel('Password and secret fields',{exact:true}).selectOption('1');
    const read = page.getByRole('button',{name:'Read saved values for replacement'});
    const username = page.getByLabel('Username',{exact:true});
    const password = page.getByLabel('Password (required)',{exact:true});
    const notes = page.getByLabel('Secret notes',{exact:true});
    await expect(read).toHaveAccessibleDescription(/all three fields below are empty/);
    for (const input of [username, password, notes]) {
        await input.fill('draft');
        await expect(read).toBeDisabled();
        await input.fill('');
        await expect(read).toBeEnabled();
    }
    await page.getByRole('button',{name:'Generate password',exact:true}).click();
    await expect(read).toBeDisabled();
    await expect(password).toHaveValue(/^[a-f0-9]{48}$/);
    expect(reads).toBe(0);
    await password.fill('');
    await read.click();
    await expect(username).toHaveValue('saved-user');
    await expect(password).toHaveValue('saved-password');
    await expect(notes).toHaveValue('saved-note');
    await expect(read).toBeDisabled();
    expect(reads).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    for (const input of [username, notes]) await expect(input).toHaveValue('');
    await expect(page.getByLabel('Password',{exact:true})).toHaveValue('');
});

test('a late read cannot overwrite a generated password or another replacement field', async ({page}) => {
    let release;
    const pending = new Promise(resolve => release = resolve);
    await page.route('**/api/secrets/*/reveal', async route => {
        await pending;
        await route.fulfill({json:{username:'old-user', password:'old-password', notes:'old-note'}});
    });
    await edit(page);
    await page.getByLabel('Password and secret fields',{exact:true}).selectOption('1');
    const read = page.getByRole('button',{name:'Read saved values for replacement'});
    const requested = page.waitForRequest('**/api/secrets/*/reveal');
    await read.click();
    await requested;
    await page.getByRole('button',{name:'Generate password',exact:true}).click();
    const password = page.getByLabel('Password (required)',{exact:true});
    const generated = await password.inputValue();
    await page.getByLabel('Username',{exact:true}).fill('draft-user');
    release();
    await expect(read).not.toHaveAttribute('aria-disabled','true');
    await expect(read).toBeDisabled();
    await expect(password).toHaveValue(generated);
    await expect(page.getByLabel('Username',{exact:true})).toHaveValue('draft-user');
    await expect(page.getByLabel('Secret notes',{exact:true})).toHaveValue('');
    await expect(page.getByRole('dialog')).not.toContainText('old-password');
});

test('password metadata edit never reveals and blur cannot silently replace secret fields',async({page})=>{
 let reveals=0,posted;page.on('request',r=>{if(r.url().includes('/reveal'))reveals++;});
 await page.route('**/api/secrets/*/update',route=>{posted=route.request().postDataJSON();return route.fulfill({status:204});});await edit(page);
 await expect(page.getByLabel('Username',{exact:true})).toBeHidden();await expect(page.getByRole('button',{name:'Read saved values for replacement',exact:true})).toBeHidden();
 await page.getByLabel('Password and secret fields',{exact:true}).selectOption('1');await page.getByLabel('Username',{exact:true}).fill('draft-user');await page.getByLabel('Password (required)',{exact:true}).fill('draft-password');await page.getByLabel('Secret notes',{exact:true}).fill('draft-notes');
 await page.evaluate(()=>window.dispatchEvent(new Event('blur')));await expect(page.getByLabel('Password and secret fields',{exact:true})).toHaveValue('0');
 await expect(page.getByLabel('Password',{exact:true})).toHaveValue('');await expect(page.getByLabel('Username',{exact:true})).toHaveValue('');
 await page.getByRole('button',{name:'Save',exact:true}).click();await expect.poll(()=>posted).toMatchObject({secretChange:0,payload:null});expect(reveals).toBe(0);
});
test('successful save after blur retires form and shows acknowledgement exactly once',async({page})=>{
 let release,writes=0;const pending=new Promise(resolve=>release=resolve);await page.route('**/api/secrets/*/update',async route=>{writes++;await pending;await route.fulfill({status:204});});await edit(page);
 await page.getByRole('button',{name:'Save',exact:true}).click();await expect.poll(()=>writes).toBe(1);await page.evaluate(()=>window.dispatchEvent(new Event('blur')));release();
 await expect(page.getByRole('dialog')).not.toBeVisible();await expect(page.locator('#notice')).toContainText('Completed and audited');expect(writes).toBe(1);
});
test('completion of dismissed form does not close a newer dialog',async({page})=>{
 let release,writes=0;const pending=new Promise(resolve=>release=resolve);await page.route('**/api/secrets/*/update',async route=>{writes++;await pending;await route.fulfill({status:204});});await edit(page);
 await page.getByRole('button',{name:'Save',exact:true}).click();await expect.poll(()=>writes).toBe(1);await page.keyboard.press('Escape');await page.getByRole('button',{name:'Permissions',exact:true}).click();await expect(page.getByRole('dialog')).toContainText('Permissions');release();
 await expect(page.locator('#notice')).toContainText('Completed and audited');await expect(page.getByRole('dialog')).toContainText('Permissions');
});
