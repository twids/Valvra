"use strict";
(() => {
    // Configuration drafts contain directory metadata only, never connection secrets.
    let draft, query = "ad", busy = false, dirty = false, draftEpoch = 0;
    const roleLabels = [[32, "Behörighetsadministratör"], [64, "Systemadministratör"], [128, "Auditläsare"], [256,"Global administratör"], [512,"Licensansvarig"]];
    async function showAdvisories(ui, region, detailed) {
        const {api, isCurrent, node, t, routeLink} = ui;
        const security = window.ValvraSecurityAdvisories;
        try {
            const items = await api("/settings/security-advisories");
            if (!isCurrent()) return;
            const groups = security.group(items);
            region.replaceChildren();
            if (detailed) {
                if (groups.size) security.render(region, groups, node);
                else region.append(node("p", t("Inga varningar för de kontrollerade databasanslutningarna och aktiva certifikaten.")));
            } else if (groups.size) {
                region.append(node("strong", t("Säkerhetsvarningar ({count})", {count: groups.size})),
                    routeLink(t("Visa varningar"), {view:"settings", section:"certificates"}));
            }
        } catch {
            if (!isCurrent()) return;
            region.replaceChildren(node("p", t("Säkerhetsvarningarna kunde inte läsas. Uppdatera sidan för att försöka igen."), "hint"));
        }
    }
    async function render(ui) {
        const {state, api, node, button, field, hint, heading, dialog, notice, t} = ui;
        const table = (parent, headers, rows, emptyMessage = t("Inga träffar")) => {
            if (!rows.length) return hint(parent, emptyMessage);
            ui.table(parent, headers, rows).classList.add("mobile-records");
        };
        const friendlyAccount=ui.friendlyAccount;
        const panel=(parent,title,actions)=>{const section=ui.panel(parent,title,actions);section.classList.add("settings-panel");const body=node("div",undefined,"panel-body");section.append(body);return body;};
        const content = document.getElementById("content");
        const section = state.settingsSection;
        const titles={people:"Globala roller",import:"Import",directory:"Inloggning och katalog",certificates:"Certifikat och säkerhet",about:"Om Valvra"};
        const descriptions={people:"Globala roller ger administrativa uppgifter. Åtkomst till lösenord och licenser tilldelas på resursen eller resursgruppen.",import:"Importera till en destination där du har rätt att ändra innehåll.",directory:"Hantera kataloganslutningen för inloggning och sökning.",certificates:"Granska säkerhetsvarningar och certifikat för den körande installationen.",about:"Versionsinformation för den körande applikationen."};
        heading(t(titles[section]),t(descriptions[section]));
        const sections = [["people","Globala roller",state.session.isAccessAdministrator], ["import","Import",state.session.isAccessAdministrator],
            ["directory","Katalog",state.session.isSystemAdministrator], ["certificates","Certifikat och säkerhet",true], ["about","Om Valvra",true]];
        const tabs = node("nav", undefined, "settings-navigation"); tabs.setAttribute("aria-label", t("Inställningssektioner"));
        sections.filter(([, , visible]) => visible).forEach(([key,label]) => { const link = ui.routeLink(t(label), {view:"settings",section:key}); if (key === section) link.setAttribute("aria-current","page"); tabs.append(link); }); content.append(tabs);
        const draftNotice = node("p", t("Kataloginställningar har osparade ändringar. Utkastet finns kvar i denna flik."), "hint");
        draftNotice.hidden = !dirty;
        content.append(draftNotice);
        const detailed = section === "certificates";
        const advisories = node("div", undefined, detailed ? "security-details" : "security-summary");
        advisories.setAttribute("aria-live", "polite");
        if (detailed) {
            const securityPanel = panel(content, t("Säkerhetsvarningar"));
            hint(securityPanel, t("Varningarna är rådgivande. Databasinställningar och certifikat ändras via serveroperatören. Efter omstart visas den nya konfigurationen här."));
            advisories.append(node("p", t("Läser in…"), "hint"));
            securityPanel.append(advisories);
            if (window.ValvraSecurityAdvisories) securityPanel.append(window.ValvraSecurityAdvisories.manualChecks(node));
        } else content.append(advisories);
        // Keep the rest of Administration usable even if this optional read is slow or fails.
        void showAdvisories(ui, advisories, detailed);
        if (section === "import") {
            const p = panel(content,t("Import"));
            hint(p,t("Import kräver behörighetsadministration och destinationens metadata- och ändringsrätt. Befintliga lösenord skrivs aldrig över."));
            p.append(button(t("Importera lösenord"),ui.openImport,"primary")); return;
        }
        if (section === "about") {
            const p = panel(content,t("Om Valvra"));
            hint(p,"Valvra " + (state.session.applicationVersion || "—"));
            p.append(node("p", state.session.build || "—", "audit-id"));
            hint(p,t("Versionsinformationen kommer från den körande applikationen."));
            const upgrade = node("a",t("Öppna uppgraderingsguiden"),"button");
            upgrade.href = "/setup/upgrade";
            p.append(upgrade);
            return;
        }
        if (section === "certificates") {
            const rows = await api("/settings/certificates"); if (!ui.isCurrent()) return;
            const p = panel(content,t("Certifikat och säkerhet"));
            const purposes = {Encryption:"Kryptering",Audit:"Auditsignering",Integrity:"Integritet"};
            const statuses = {Unconfigured:"Inte konfigurerat",NotAssessed:"Ej bedömt på denna plattform",Missing:"Saknas",Ambiguous:"Tvetydigt",Expired:"Utgånget",NotYetValid:"Ännu inte giltigt",Expiring:"Förfaller inom 30 dagar",Present:"Finns",Unavailable:"Status kunde inte läsas"};
            table(p,[t("Användning"),t("Status"),t("Giltig till"),t("Privat nyckel")],rows.map(x=>{
                const identity=node("div"); identity.append(node("strong",t(purposes[x.purpose] || "Certifikat")),node("p",t(x.active ? "Aktivt" : "Behållet för äldre data"),"hint"),node("p",x.thumbprint || "—","audit-id"));
                return [identity,t(statuses[x.status] || "Status kunde inte läsas"),x.expiresAt ? new Date(x.expiresAt).toLocaleString(window.ValvraI18n.locale) : "—",x.hasPrivateKey == null ? "—" : t(x.hasPrivateKey ? "Finns; åtkomst ej testad" : "Saknas")];
            }));
            hint(p,t("Status läser endast certifikatmetadata. Privatnyckelåtkomst och återställning är inte testade. Äldre verifieringscertifikat kan behövas även efter utgångsdatum."));
            const guide=panel(content,t("Planera certifikatrotation")), steps=node("ol"); guide.append(steps);
            ["Säkerhetskopiera databaser, App_Data, certifikat och återställningsmaterial. Kontrollera att återställning fungerar.",
                "Installera nya certifikat och kontrollera tjänstekontots privatnyckelåtkomst. Behåll äldre krypterings-, audit- och integritetscertifikat och deras konfiguration.",
                "Planera ett underhållsfönster. Stoppa och verifiera webbplatsens applikationspool. Konfigurera nya aktiva tumavtryck och behåll äldre tillåtna/verifierande tumavtryck.",
                "Kör Valvra.Web.exe --rewrap-keys från publiceringskatalogen som ett aktivt AD-personkonto med behörighetsadministration och nödvändig databas- och certifikatåtkomst. Avbruten ompackning kan köras igen.",
                "Starta applikationspoolen och verifiera nya och äldre hemlighetsversioner, audit och integritet. Behåll äldre nycklar under hela säkerhetskopiornas återställningsperiod."
            ].forEach(text=>steps.append(node("li",t(text))));
            hint(guide,t("TLS-certifikatet hanteras separat i webbservern. Ingen nyckel ändras eller tas bort från denna sida.")); return;
        }
        if (section === "directory" && state.session.isSystemAdministrator) {
            const providers = await api("/settings/providers");
            const loaded = draft || await api("/settings/directory");
            if (!ui.isCurrent() || state.view !== "settings") return;
            if (!draft) draft = loaded;
            const directory = panel(content, t("Inloggning och katalog"));
            const installed = node("p");
            installed.textContent = providers.logins.find(x => x.id === draft.loginProviderId)?.name + " · "
                + providers.directories.find(x => x.id === draft.directoryProviderId)?.name;
            directory.append(installed);
            hint(directory, t("Installerade moduler. Byte av identitetsprovider kräver planerad koppling av befintliga identiteter."));
            const form = node("form", undefined, "settings-form"); directory.append(form);
            const inputs = {};
            function bind(parent, key, label, type = "text", required = false, help) {
                const group=node("div",undefined,"settings-field");parent.append(group);parent=group;
                const input = field(parent, label, type, draft[key], required); inputs[key] = input;
                input.maxLength = key === "server" ? 253 : 2048;
                if (type === "number") { input.min = 1; input.max = key === "port" ? 65535 : 30; }
                input.addEventListener("input", () => { draftEpoch++; dirty = true; draftNotice.hidden = false; draft[key] = type === "number" ? Number(input.value) : input.value.trim(); });
                if (help) { const description = node("p", help, "hint"); description.id = input.id + "-help"; input.setAttribute("aria-describedby", description.id); parent.append(description); }
                return input;
            }
            bind(form, "server", t("Domänkontrollantens DNS-namn"), "text", true,
                t("För byte av server eller LDAPS-port behöver serveroperatören godkänna den nya anslutningen."));
            bind(form, "lookupBaseDn", t("Katalogens uppslagsbas"), "text", true,
                t("Används för inloggning och gruppmedlemskap. Exempel: DC=example,DC=se."));
            bind(form, "userSearchBaseDn", t("Sökbas för personkonton (valfritt)"), "text", false,
                t("Exempel: OU=Users,DC=example,DC=se. Tomt fält använder uppslagsbasen."));
            bind(form, "groupSearchBaseDn", t("Sökbas för behörighetsgrupper (valfritt)"), "text", false,
                t("Begränsar vilka säkerhetsgrupper som kan väljas vid tilldelning. Tomt fält använder uppslagsbasen."));
            const advanced = node("details"); advanced.append(node("summary", t("Avancerad anslutning"))); form.append(advanced);
            bind(advanced, "port", t("LDAPS-port"), "number", true);
            bind(advanced, "timeoutSeconds", t("Timeout i sekunder"), "number", true);
            const search = field(form, t("Söktext för anslutningstest"), "text", query, true);
            search.minLength = 2; search.maxLength = 128; search.addEventListener("input", () => { query = search.value; });
            hint(form, t("Testet visar upp till fem personkonton och fem grupper. Spara kontrollerar anslutningen igen."));
            const result = node("div"); result.setAttribute("role", "status"); form.append(result);
            const error = node("p", undefined, "error"); error.setAttribute("role", "alert"); form.append(error);
            const actions = node("div", undefined, "actions"); form.append(actions);
            const test = button(t("Testa anslutning"), () => perform(false));
            const save = node("button", t("Spara inställningar"), "button primary"); save.type = "submit";
            const reload = button(t("Läs in sparade inställningar"), async () => {
                if (dirty) {
                    const explanation = node("p",t("Dina ändringar ersätts med de senast sparade kataloginställningarna."),"hint");
                    const body = dialog(t("Ersätt osparade ändringar?"), t("Läs in sparade inställningar"), () => reloadSaved(explanation));
                    body.append(explanation);
                } else {
                    const message = await reloadSaved();
                    if (message) notice(message);
                }
            });
            async function reloadSaved(confirmation) {
                const epoch = draftEpoch;
                busy = true;
                [test, save, reload].forEach(control => control.disabled = true);
                let saved;
                try { saved = await api("/settings/directory"); }
                finally {
                    busy = false;
                    [test, save, reload].forEach(control => control.disabled = false);
                    if (!ui.isCurrent() && state.view === "settings" && state.settingsSection === "directory") await ui.render();
                }
                if (!ui.isCurrent() || epoch !== draftEpoch || (confirmation && !confirmation.isConnected)) return false;
                draftEpoch++;
                draft = saved;
                dirty = false;
                await ui.render();
                return t("Sparade inställningar har lästs in.");
            }
            search.addEventListener("keydown", event => {
                if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                perform(false);
            });
            actions.append(test, save, reload);
            [test, save, reload].forEach(x => x.disabled = busy);
            let inputRevision = 0;
            form.addEventListener("input", () => {
                inputRevision++;
                result.replaceChildren();
                error.textContent = "";
            });
            async function perform(saving) {
                if (busy || !form.reportValidity()) return;
                busy = true; [test, save, reload].forEach(x => x.disabled = true); error.textContent = "";
                const submittedEpoch = draftEpoch, testedRevision = inputRevision;
                result.replaceChildren(node("p", saving ? t("Sparar inställningar…") : t("Testar anslutningen…")));
                try {
                    const response = await api(saving ? "/settings/directory" : "/settings/directory/test", {settings: {...draft}, query: query.trim()});
                    result.replaceChildren();
                    if (saving) { if (submittedEpoch === draftEpoch) { draft = response; dirty = false; draftNotice.hidden = true; } else { draft = {...draft,revision:response.revision}; dirty = true; } notice(t("Kataloginställningarna har sparats och gäller för nya förfrågningar.")); }
                    else if (testedRevision === inputRevision) {
                        result.append(node("p", t("Anslutningen och ditt personkonto har verifierats.")));
                        table(result, [t("Typ"), t("Namn"), t("Kontonamn")], [...response.users.map(x => [t("Personkonto"), friendlyAccount(x.name), friendlyAccount(null,x.samAccountName)]), ...response.groups.map(x => [t("Behörighetsgrupp"), friendlyAccount(x.name), friendlyAccount(null,x.samAccountName)])]);
                    }
                } catch (failure) {
                    result.replaceChildren();
                    if (saving || testedRevision === inputRevision) error.textContent = failure.message;
                }
                finally { busy = false; [test, save, reload].forEach(x => x.disabled = false); if (!ui.isCurrent() && state.view === "settings" && state.settingsSection === "directory") await ui.render(); }
            }
            form.addEventListener("submit", event => { event.preventDefault(); perform(true); });
            form.addEventListener("invalid", event => { event.target.setAttribute("aria-invalid", "true"); error.textContent = t("Kontrollera fältet ”{field}”. {reason}", {field: event.target.labels[0].textContent, reason: window.ValvraI18n.validation(event.target)}); }, true);
        }
        if (section !== "people") return;
        const access=panel(content,t("Åtkomst till resurser"));
        hint(access,t("Global administratör har innehållsåtkomst utom vid uttryckliga undantag. Licensansvarig administrerar licenser utan automatisk läsrätt till nycklar. Övrig innehållsåtkomst tilldelas på resurser och resursgrupper."));
        access.append(ui.routeLink(t("Resurser"),{view:"vault"}),ui.routeLink(t("Resursgrupper"),{view:"groups"}));
        const roles = await api("/settings/roles");
        if (!ui.isCurrent() || state.view !== "settings") return;
        const administrators = panel(content, t("Globala rättigheter"), state.session.isAccessAdministrator ? [button(t("+ Tilldela personkonto"), () => editRole())] : []);
        hint(administrators, t("Tilldelas endast personkonton. Global administratör får full innehållsåtkomst och kan uttryckligen återställa sina egna undantag. Licensansvarig får ingen automatisk läsrätt till lösenord eller licensnycklar."));
        function personLabel(role) {
            const label = node("div");
            const name = role.subjectId === state.session.subjectId && role.provider === state.session.provider ? state.session.displayName : role.name;
            label.append(node("strong", friendlyAccount(name,role.samAccountName)));
            return label;
        }
        table(administrators, [t("Personkonto"), t("Rättigheter"), t("Åtgärder")], roles.map(role => [personLabel(role),
            roleLabels.filter(([bit]) => role.roles & bit).map(([,label]) => t(label)).join(", "),
            state.session.isAccessAdministrator ? button(t("Ändra"), () => editRole(role)) : "—"
        ]));
        hint(administrators, t("Behörighetsadministratören tilldelar åtkomst och globala rättigheter. Systemadministratören hanterar kataloginställningar. Auditläsaren granskar auditloggen."));
        if(state.session.isAccessAdministrator){
            const exclusions=await api("/settings/exclusions");if(!ui.isCurrent())return;
            const canExclude = state.groups.some(x => x.canManage) || state.resources.some(x => x.canManage);
            const box = panel(content, t("Uttryckliga åtkomstundantag"), canExclude ? [button(t("+ Undanta personkonto"), excludePerson)] : []);
            if (!canExclude) hint(box, t("Du behöver kunna hantera behörigheter på en resurs eller grupp för att skapa ett undantag."));
            hint(box,t("Undantaget går före alla roller, ägarskap och tilldelningar. En resursgrupp omfattar hela underträdet. Åtkomsten återkommer först efter uttrycklig återställning. En global administratör kan återställa sin egen åtkomst."));
            table(box,[t("Personkonto"),t("Destination"),t("Skapad"),t("Ändrad av"),t("Åtgärder")],exclusions.map(x=>[
                friendlyAccount(x.name,x.samAccountName),x.targetName+" · "+t(x.targetKind===0?"Gruppen och dess underträd":"Endast denna resurs"),new Date(x.createdAt).toLocaleString(window.ValvraI18n.locale),friendlyAccount(x.createdByName,x.createdBySamAccountName),button(t("Återställ åtkomst"),()=>{
                    const body=dialog(t("Återställ åtkomst"),t("Återställ åtkomst"),async()=>{await api(`/settings/exclusions/${x.id}/restore`,{revision:x.revision});await ui.refreshSession();await ui.render();});
                    hint(body,friendlyAccount(x.name,x.samAccountName)+" · "+x.targetName);hint(body,t("Undantaget tas bort. Personens aktuella roller och tilldelningar börjar gälla igen. Andra ärvda undantag måste återställas separat."));
                })]), t("Inga uttryckliga undantag."));
        }
        function excludePerson() {
            const groups = new Map(state.groups.map(group => [group.id, group]));
            const path = id => ui.groupPath(id, groups).map(group => group.name);
            const destinations = [
                ...state.groups.filter(group => group.canManage).map(group => ({
                    kind: 0, id: group.id, label: t("Resursgrupp") + " · " + path(group.id).join(" / ")
                })),
                ...state.resources.filter(resource => resource.canManage).map(resource => ({
                    kind: 1, id: resource.id, label: t("Resurs") + " · " + path(resource.groupId).concat(resource.name).join(" / ")
                }))
            ].sort((a,b) => a.kind - b.kind || a.label.localeCompare(b.label, window.ValvraI18n.locale));
            // Different destinations can have the same visible path when a parent is hidden.
            const counts = new Map();
            for (const {label} of destinations) counts.set(label, (counts.get(label) || 0) + 1);
            const options = destinations.map(({kind, id, label}) => [kind + ":" + id, counts.get(label) > 1 ? label + " · " + id : label]);
            const body = dialog(t("Undanta åtkomst"), t("Undanta åtkomst"), async () => {
                const subject = person();
                if (!target.value) throw new Error(t("Välj ett personkonto och en destination."));
                const [kind, id] = target.value.split(":");
                await api("/settings/exclusions", {targetKind:Number(kind), targetId:id, provider:subject.provider, subjectId:subject.id});
                await ui.render();
            });
            const person = ui.directoryPicker(body, {searchPath:"/settings/people", usersOnly:true, changed:review});
            const target = ui.select(body, t("Destination"), [["", t("Välj en destination")], ...options], "");
            target.required = true;
            const summary = node("fieldset"), details = node("p");
            details.setAttribute("role", "status");
            summary.append(node("legend", t("Kontrollera undantaget")), details);
            body.append(summary);
            function review() {
                const subject = person.selected();
                const recipient = subject ? friendlyAccount(subject.name, subject.samAccountName) : t("Välj ett personkonto från katalogsökningen.");
                const scope = target.value.startsWith("0:") ? t("Gruppen och dess underträd") : t("Endast denna resurs");
                details.textContent = recipient + " — " + (target.value ? target.selectedOptions[0].textContent + " — " + scope : t("Välj en destination"));
            }
            target.addEventListener("change", review);
            review();
            hint(body,t("Undantaget går före alla roller, ägarskap och tilldelningar. En resursgrupp omfattar hela underträdet. Åtkomsten återkommer först efter uttrycklig återställning. En global administratör kan återställa sin egen åtkomst."));
        }
        async function editRole(existing, fromPicker = false) {
            let subject = existing ? {provider: existing.provider, id: existing.subjectId} : null;
            const checks = [];
            const body = dialog(existing ? t("Ändra globala rättigheter") : t("Tilldela globala rättigheter"), t("Spara"), async () => {
                if (!subject) throw new Error(t("Välj ett personkonto från katalogsökningen."));
                const bits = checks.reduce((value, [bit, input]) => value | (input.checked ? bit : 0), 0);
                await api("/settings/roles", {provider: subject.provider, subjectId: subject.id, kind: 0, roles: bits, revision: existing?.revision || 0});
                await ui.refreshSession(); await ui.render();
            }, {back: fromPicker ? () => editRole() : undefined});
            if (existing) {
                body.append(personLabel(existing));
                if (fromPicker) hint(body, t("Personkontot har redan globala rättigheter. De nuvarande rättigheterna är markerade."));
            }
            else {
                const search = field(body, t("Sök personkonto"), "text"); search.minLength = 2; search.maxLength = 128;
                const results = node("div"), status = node("p"); status.setAttribute("role", "status");
                let searchEpoch = 0;
                const personChoiceLabel = person => friendlyAccount(person.name,person.samAccountName);
                const choices=people=>people.forEach(person => results.append(button(personChoiceLabel(person), () => {
                    const assigned = roles.find(role => role.provider === person.provider && role.subjectId === person.id);
                    if (assigned) return editRole(assigned, true);
                    subject=person;status.textContent=personChoiceLabel(person);results.replaceChildren();checks[0][1].focus();
                })));
                const runSearch = async () => {
                    const epoch = ++searchEpoch;
                    subject = null; results.replaceChildren(); status.textContent = "";
                    if (search.value.trim().length < 2) {
                        status.textContent=t("Ange 2–128 tecken för katalogsökning."); search.focus(); return;
                    }
                    status.textContent=t("Söker i katalogen…");
                    try {
                        const people = await api("/settings/people?query=" + encodeURIComponent(search.value.trim()));
                        if (epoch !== searchEpoch || !results.isConnected) return;
                        choices(people);
                        status.textContent=people.length ? people.length + t(" träffar. Välj en träff i listan.") : t("Inga träffar");
                        if (document.activeElement === searchButton || document.activeElement === search)
                            (results.querySelector("button") || search).focus();
                    } catch (error) {
                        if (epoch === searchEpoch && results.isConnected) status.textContent=error.message;
                    }
                };
                const searchButton = button(t("Sök"), runSearch, "", false);
                search.addEventListener("input", () => { searchEpoch++; subject = null; results.replaceChildren(); status.textContent = ""; });
                search.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); event.stopPropagation(); searchButton.click(); } });
                body.append(searchButton, results, status);
                api("/settings/people/active").then(people=>{
                    if(searchEpoch!==0||!results.isConnected||!people.length)return;choices(people);status.textContent=t("Tidigare aktiva användare. Sök i katalogen för att lägga till fler.");
                }).catch(()=>{if(searchEpoch===0&&results.isConnected)status.textContent=t("Aktiva användare kunde inte läsas. Sök i katalogen.");});
            }
            const rights = node("fieldset"); rights.append(node("legend", t("Rättigheter"))); body.append(rights);
            roleLabels.forEach(([bit, label]) => { const row = node("div", undefined, "check-row"), input = field(row, t(label), "checkbox"); input.checked = !!(existing?.roles & bit); checks.push([bit, input]); rights.append(row); });
            hint(body, t("Avmarkera alla rättigheter för att ta bort tilldelningen. Ge bara de rättigheter personen behöver."));
        }
    }
    window.ValvraSettings = Object.freeze({render});
})();
