"use strict";
(() => {
    const $ = id => document.getElementById(id);
    const i18n = window.ValvraI18n;
    const navigation = window.ValvraNavigation;
    const t = (key, values) => i18n.message(key, values);
    const friendlyAccount=(name,sam)=>[name,sam].filter(value=>typeof value==="string"&&value.trim()&&!/S-\d-(?:\d+-)*\d+/i.test(value)).filter((value,index,all)=>all.indexOf(value)===index).join(" · ")||t("Okänt eller borttaget konto");
    const state = { session: null, groups: [], resources: [], profiles: [], view: "vault", resource: null, group: null,
        vaultQuery: "", accountOverview: false, accountQuery: "", accountOffset: 0, resourceOrigin: null, selectedHit: null, resourceFiltersOpen: null,
        resourceSearch: "", resourceGroup: "", resourceIncludeSubgroups: true, groupDirectorySearch: "", groupSearch: "", groupIncludeSubgroups: true, resourceLayout:"cards", resourceSort:"name", collapsedGroups:new Set(), contentFilters:{}, licenseFilters:{}, auditFilters: {} };
    let renderEpoch = 0;
    let starting = false;
    let routeReady = false, routeUnavailable = false, historyKey, activePath, pendingPath;
    const viewSnapshots = new Map();
    let secretTimer;
    let countdownTimer;
    let pendingMetadataRead;
    let dialogEpoch = 0;
    let dialogInstance=0,activeSubmission=null,resetReplacement;
    let revealedDialog = false;
    let dialogOpener;
    let dialogBack;
    let noticeTimer;
    let closeActionMenu;
    let actionMenuElement;
    const focusHeading = () => $("page-title").focus();
    const canDisplay = epoch => epoch === dialogEpoch && !document.hidden && document.hasFocus();
    let lastActivity = Date.now();
    const node = (tag, text, className) => { const n = document.createElement(tag); if (text !== undefined) i18n.setText(n, text); if (className) n.className = className; return n; };
    const button = (text, action, style = "", guard = true) => { const n = node("button", text, "button " + style); n.type = "button"; let running = false; n.addEventListener("click", () => safely(async () => { if (!guard) return action(); if (running) return; running = true; n.setAttribute("aria-disabled", "true"); try { await action(); } finally { running = false; n.removeAttribute("aria-disabled"); } })); return n; };
    function icon(name) {
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        const use = document.createElementNS(ns, "use");
        svg.setAttribute("class", "icon");
        svg.setAttribute("aria-hidden", "true");
        use.setAttribute("href", "/icons.svg#" + name);
        svg.append(use);
        return svg;
    }
    function actionButton(symbol, label, action, style) {
        const control = button(undefined, action, style);
        control.append(icon(symbol), node("span", label));
        return control;
    }
    function routeLink(text, route, style = "", options) {
        const link = node("a", text, "button " + style); link.href = navigation.url(route); bindRouteLink(link, options); return link;
    }
    function bindRouteLink(link, options) {
        link.addEventListener("click", event => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            if (!routeReady) {
                pendingPath = link.getAttribute("href");
                safely(start);
                return;
            }
            safely(() => navigate(link.getAttribute("href"), options));
        });
    }
    // Filter snapshots stay in this page's memory. Browser history stores an opaque key only.
    function rememberView() {
        if (!historyKey) return;
        viewSnapshots.set(historyKey, { vaultQuery: state.vaultQuery, accountOverview: state.accountOverview, accountQuery: state.accountQuery, accountOffset: state.accountOffset, resourceOrigin: state.resourceOrigin, selectedHit: state.selectedHit,
            resourceSearch: state.resourceSearch, resourceGroup: state.resourceGroup, resourceFiltersOpen: state.resourceFiltersOpen,
            resourceIncludeSubgroups: state.resourceIncludeSubgroups, resourceLayout:state.resourceLayout, resourceSort:state.resourceSort, groupSearch: state.groupSearch, groupDirectorySearch: state.groupDirectorySearch,
            groupIncludeSubgroups: state.groupIncludeSubgroups, licenseFilters:{...state.licenseFilters}, auditFilters: { ...state.auditFilters } });
    }
    function resolveRoute(route) {
        const previousGroup = state.group?.id;
        state.view = route?.view || "vault";
        state.settingsSection = route?.section || (state.session.isAccessAdministrator ? "people" : "directory");
        state.group = route?.groupId ? state.groups.find(group => group.id === route.groupId) || null : null;
        state.resource = route?.resourceId ? state.resources.find(resource => resource.id === route.resourceId) || null : null;
        routeUnavailable = !route || !!route.groupId && !state.group || !!route.resourceId && !state.resource
            || route.view === "audit" && !state.session.isAuditor
            || route.view === "settings" && !state.session.isSystemAdministrator && !state.session.isAccessAdministrator
            || route.view === "settings" && state.settingsSection === "directory" && !state.session.isSystemAdministrator
            || route.view === "settings" && state.settingsSection === "import" && !state.session.isAccessAdministrator
            || route.view === "settings" && state.settingsSection === "people" && !state.session.isAccessAdministrator
            || !!state.group && !!state.resource && !groupIds(state.group.id, true).has(state.resource.groupId);
        if (previousGroup !== state.group?.id) { state.groupSearch = ""; state.groupIncludeSubgroups = true; }
    }
    async function navigate(path, { traversal = false, initial = false, selectedHit = null, accountOverview = false } = {}) {
        closeActionMenu?.();
        clearNotice();
        const route = navigation.parse(path);
        rememberView();
        const origin = state.view === "licenses" ? "licenses" : state.view === "vault" && !state.resource && state.accountOverview ? "accounts" : null;
        closeDialog();
        resolveRoute(route);
        state.resourceOrigin = state.resource && !traversal && !initial ? origin : null;
        state.accountOverview = accountOverview;
        state.selectedHit = selectedHit;
        const canonical = route ? navigation.url(route) : path;
        if (traversal) {
            historyKey = window.history.state?.valvraEntry;
            const snapshot = viewSnapshots.get(historyKey);
            if (snapshot) Object.assign(state, snapshot, { licenseFilters:{...snapshot.licenseFilters}, auditFilters: { ...snapshot.auditFilters } });
        } else if (initial || canonical !== activePath) {
            historyKey = crypto.randomUUID();
            window.history[initial ? "replaceState" : "pushState"]({ valvraEntry: historyKey }, "", canonical);
        }
        activePath = canonical; routeReady = true;
        // Keep the entry for Back, but skip a read of the page the user already left.
        if (initial && pendingPath) return;
        const opener = document.activeElement;
        const rendering = render();
        const epoch = renderEpoch;
        await rendering;
        if (!initial && epoch === renderEpoch && (document.activeElement === opener || document.activeElement === document.body)) focusHeading();
    }
    const has = bit => !!(state.resource && (state.resource.permissions & bit));
    const date = value => value ? new Date(value).toLocaleString(i18n.locale) : "—";
    const calendarDate=value=>{const valueDate=new Date(value);return valueDate.getFullYear()+"-"+String(valueDate.getMonth()+1).padStart(2,"0")+"-"+String(valueDate.getDate()).padStart(2,"0");};
    const rights = value => [[1, "Metadata"], [2, t("Läsa")], [4, t("Ändra")], [8, t("Behörigheter")], [16, "LDAP-test"]].filter(([bit]) => value & bit).map(([, name]) => name).join(", ");
    function clearNotice() {
        clearTimeout(noticeTimer);
        for (const id of ["notice", "page-error"]) {
            $(id).hidden = true;
            $(id).replaceChildren();
        }
    }
    function notice(message, error = false) {
        clearNotice();
        const target = $(error ? "page-error" : "notice");
        const text = node("span", message);
        const dismiss = button(t("Stäng meddelande"), () => { target.hidden = true; focusHeading(); }, "quiet");
        target.replaceChildren(text, dismiss); target.hidden = false;
        if (!error) {
            const expire = () => { if (target.contains(document.activeElement) || target.matches(":hover")) noticeTimer = setTimeout(expire, 1000); else target.hidden = true; };
            noticeTimer = setTimeout(expire, 10000);
        }
    }
    async function safely(action) { try { await action(); } catch (error) { const message = error.message || t("Operationen misslyckades."); if ($("dialog").open) $("dialog-error").textContent = message; else notice(message, true); } }
    async function api(path, body) {
        const options = { mode: "same-origin", redirect: "error", credentials: "same-origin", cache: "no-store", headers: { "Accept": "application/json", "X-Valvra-Language": i18n.language } };
        if (body !== undefined) { options.method = "POST"; options.headers["Content-Type"] = "application/json"; options.headers["X-CSRF-TOKEN"] = state.session.csrfToken; options.body = JSON.stringify(body); }
        const response = await fetch("/api" + path, options);
        if (!response.ok) { const error = await response.json().catch(() => ({})); const failure = new Error(error.error || (response.status === 401 ? t("Windows-inloggningen kunde inte verifieras.") : t("Operationen kunde inte slutföras."))); failure.status = response.status; failure.retryAfter = Math.min(120, Math.max(1, Number(response.headers.get("Retry-After")) || 60)); throw failure; }
        if(response.status===204)return null;
        const value=await response.json();
        if(path.startsWith("/audit?")&&Array.isArray(value)){value.snapshotId=response.headers?.get?.("X-Valvra-Audit-Snapshot");value.capturedAt=response.headers?.get?.("X-Valvra-Audit-Captured");value.expiresAt=response.headers?.get?.("X-Valvra-Audit-Expires");}
        return value;
    }
    function clearSecrets() {
        clearTimeout(secretTimer);
        clearInterval(countdownTimer);
        let cleared = false;
        $("dialog-content").querySelectorAll("input,textarea").forEach(field => { if (field.type === "password" || field.dataset.sensitive) { cleared ||= !!field.value; field.value = ""; } });
        return cleared;
    }
    function updateSecretSubmitState() {
        const missing = activeSubmission===dialogInstance || $("dialog-content").dataset.importCleared === "true" || Array.from($("dialog-content").querySelectorAll("input,textarea")).some(x => x.required && (x.type === "password" || x.dataset.sensitive) && !x.value.trim());
        $("dialog-actions").querySelectorAll("button").forEach(x => { if (x.type === "submit") x.disabled = missing; });
    }
    function protectFocusLoss() {
        window.ValvraImport?.clear("blur");
        pendingMetadataRead?.();pendingMetadataRead=null;
        dialogEpoch++; const cleared = clearSecrets();
        resetReplacement?.();
        if (revealedDialog) { closeDialog(); return; }
        if ($("dialog").open) {
            updateSecretSubmitState();
            if (cleared) $("dialog-error").textContent = t("Hemliga fält har tömts. Övriga uppgifter finns kvar. Ange hemliga värden igen om du vill ersätta dem.");
        }
    }
    function closeDialog() {
        dialogBack = null;
        resetReplacement=null;dialogInstance++;
        pendingMetadataRead=null;
        window.ValvraImport?.clear();
        $("dialog-form").onsubmit = null;
        const wasOpen = $("dialog").open;
        dialogEpoch++; revealedDialog = false; clearSecrets(); $("dialog").close(); $("dialog-content").replaceChildren(); $("dialog-content").removeAttribute("aria-busy"); $("dialog-actions").replaceChildren();
        if (wasOpen && !document.hidden && document.hasFocus()) (dialogOpener?.isConnected ? dialogOpener : $("page-title")).focus();
    }
    function dismissDialog() { const back = dialogBack; closeDialog(); if (back && !document.hidden && document.hasFocus()) safely(back); }
    function dialog(title, submitLabel, submit, options = {}) {
        const opener = $("dialog").open ? dialogOpener : document.activeElement;
        closeDialog(); dialogOpener = opener; $("dialog-title").textContent = title; $("dialog-error").textContent = "";
        dialogBack = options.back;
        const content = $("dialog-content");
        content.className = "";
        delete content.dataset.importCleared;
        const actions = $("dialog-actions");
        const cancel = button(t(options.back ? "← Tillbaka" : submit ? "Avbryt" : "Stäng"), dismissDialog);
        const controls = [cancel];
        actions.append(cancel);
        if (submit) {
            const save = node("button", submitLabel, "button primary");
            save.type = "submit";
            controls.push(save);
            (options.submitParent || actions).append(save);
        }
        $("dialog-form").onsubmit = async event => {
            event.preventDefault(); if (!submit || !$("dialog").open || document.hidden || !document.hasFocus() || activeSubmission===dialogInstance) return;
            controls.forEach(x => x.disabled = true);
            const submittedInstance=dialogInstance;activeSubmission=submittedInstance;let completed=false;
            try { const message = await submit(); if (message === false) return;completed=true;
                const sameDialog=submittedInstance===dialogInstance;if(sameDialog)closeDialog();
                const confirmation = message === undefined ? t("Klart och auditerat: {action}.", {action: String(title)}) : message;
                if (sameDialog && options.afterSave && !document.hidden && document.hasFocus()) await options.afterSave(confirmation); else notice(confirmation);
            }
            catch (error) { if (submittedInstance === dialogInstance) $("dialog-error").textContent = error.message; else notice(error.message, true); }
            finally { if(activeSubmission===submittedInstance)activeSubmission=null;if(!completed&&submittedInstance===dialogInstance){controls.forEach(x => x.disabled = false);updateSecretSubmitState();} }
        };
        $("dialog").showModal(); $("dialog-title").focus(); return content;
    }
    async function metadataDialog(title,read,retry,back){
        const body=dialog(title,undefined,undefined,{back}),progress=node("p",t("Läser in…"));progress.setAttribute("role","status");body.append(progress);body.setAttribute("aria-busy","true");
        const epoch=dialogEpoch;
        const failed=message=>{progress.remove();body.removeAttribute("aria-busy");body.append(node("p",message),button(t("Försök igen"),retry));};
        const interrupted=()=>failed(t("Läsningen avbröts när sidan tappade fokus. Försök igen för att läsa aktuell metadata."));pendingMetadataRead=interrupted;
        try{const value=await read();if(!canDisplay(epoch))return null;progress.remove();body.removeAttribute("aria-busy");return{body,value};}
        catch(error){if(canDisplay(epoch))failed(error.message);return null;}
        finally{if(pendingMetadataRead===interrupted)pendingMetadataRead=null;}
    }
    function revealCountdown(body){
        const remaining=node("p",undefined,"hint");remaining.setAttribute("role","timer");remaining.setAttribute("aria-live","off");body.append(remaining);
        const started=Date.now();
        const update=()=>{const seconds=Math.max(0,Math.min(30,Math.ceil((30000-(Date.now()-started))/1000)));remaining.textContent=t("Fälten töms om {seconds} sekunder.",{seconds});if(seconds===0)closeDialog();};
        update();countdownTimer=setInterval(update,1000);secretTimer=setTimeout(closeDialog,30000);
    }
    function markSensitive(input) {
        input.dataset.sensitive = "true";
        input.spellcheck = false;
        input.setAttribute("autocorrect", "off");
        input.setAttribute("autocapitalize", "off");
    }
    function field(parent, label, type = "text", value = "", required = false) {
        const id = "field-" + crypto.randomUUID(); const l = node("label"); l.append(node("span", label)); if (required) l.append(node("span", t(" (obligatoriskt)"))); l.htmlFor = id;
        const input = type === "textarea" ? node("textarea") : node("input"); input.id = id;
        if (type !== "textarea") input.type = type; input.value = value ?? ""; input.required = required; input.autocomplete = "off";
        if (type === "password" || type === "textarea") markSensitive(input);
        input.addEventListener("input", () => { updateSecretSubmitState(); input.removeAttribute("aria-invalid"); });
        parent.append(l, input); return input;
    }
    function select(parent, label, items, selected) {
        const id = "field-" + crypto.randomUUID(); const l = node("label", label); l.htmlFor = id; const s = node("select"); s.id = id;
        items.forEach(([value, text]) => { const o = node("option", text); o.value = value; s.append(o); });
        if (selected !== undefined && selected !== null) s.value = selected; parent.append(l, s); return s;
    }
    function hint(parent, text) { parent.append(node("p", text, "hint")); }
    function controlGroup(parent){const group=node("div",undefined,"filter-control");parent.append(group);return group;}
    function empty(parent, title, text) { const box = node("div", undefined, "empty"); box.append(node("h2", title), node("p", text)); parent.append(box); }
    function heading(title, description, actions = []) { i18n.setText($("page-title"), title); document.title = title + " · Valvra"; i18n.setText($("page-description"), description); $("page-actions").replaceChildren(...actions); }
    function table(parent, headers, rows) {
        const wrap = node("div", undefined, "table-wrap"); const grid = node("table"); const head = node("thead"); const tr = node("tr");
        const title = parent.querySelector("h2,h3")?.textContent || parent.closest("section")?.querySelector("h2,h3")?.textContent
            || (parent.closest("dialog") ? $("dialog-title").textContent : $("page-title").textContent);
        wrap.tabIndex = 0; wrap.setAttribute("role", "region"); wrap.setAttribute("aria-label", title + t(" – tabell, kan rullas i sidled"));
        grid.append(node("caption", title, "visually-hidden"));
        headers.forEach(x => { const th = node("th", x || t("Åtgärder")); th.scope = "col"; tr.append(th); }); head.append(tr); grid.append(head); const body = node("tbody");
        rows.forEach(row => { const r = node("tr"); row.forEach((value,index) => { const cell = node("td"); cell.dataset.label=String(headers[index] || t("Åtgärder")); cell.append(value instanceof Node ? value : document.createTextNode(value ?? "")); r.append(cell); }); body.append(r); });
        body.querySelectorAll("tr").forEach(row => {
            const context = row.children[0].querySelector("strong")?.textContent || row.children[0].textContent;
            row.querySelectorAll("button").forEach(action => { if(!action.hasAttribute("aria-label"))action.setAttribute("aria-label", action.textContent + " · " + context); });
        });
        grid.append(body); wrap.append(grid); parent.append(wrap); return grid;
    }
    function panel(parent, title, actions = [], symbol) {
        const section = node("section", undefined, "panel");
        const top = node("div", undefined, "panel-heading");
        const heading = node("h2", title);
        const controls = node("div", undefined, "actions");
        if (symbol) {
            const label = node("div", undefined, "panel-label");
            label.append(icon(symbol), heading);
            top.append(label);
        } else top.append(heading);
        controls.append(...actions);
        top.append(controls);
        section.append(top);
        parent.append(section);
        return section;
    }
    async function load(isCurrent = () => true) {
        const lists = await Promise.all([api("/groups"), api("/resources"), api("/ldap-profiles")]);
        if (!isCurrent()) return false;
        [state.groups, state.resources, state.profiles] = lists;
        if (state.resourceGroup && !state.groups.some(x => x.id === state.resourceGroup)) {
            state.resourceGroup = "";
            state.resourceIncludeSubgroups = true;
        }
        if (routeReady) {
            resolveRoute(navigation.parse(window.location.pathname));
            return render();
        }
        await navigate(window.location.pathname, { initial: true });
        const queued = pendingPath;
        pendingPath = null;
        if (queued) await navigate(queued);
    }
    async function refreshView() {
        if (!routeReady) return start();
        const refresh = $("refresh");
        if (refresh.hasAttribute("aria-busy")) return;
        const epoch = renderEpoch, instance = dialogInstance;
        const current = () => epoch === renderEpoch && instance === dialogInstance;
        clearNotice();
        refresh.setAttribute("aria-busy", "true");
        refresh.setAttribute("aria-disabled", "true");
        try {
            if (await load(current) && instance === dialogInstance) notice(t("Vyn har uppdaterats."));
        } catch (error) {
            if (current()) throw error;
        } finally {
            refresh.removeAttribute("aria-busy");
            refresh.removeAttribute("aria-disabled");
        }
    }
    async function render() {
        closeActionMenu?.();
        const epoch = ++renderEpoch;
        $("page-actions").replaceChildren();
        $("refresh").hidden = state.view === "audit" && !routeUnavailable;
        $("content").removeAttribute("aria-busy");
        $("content").replaceChildren(); i18n.setText($("breadcrumb"), { vault: t("Resurser"), groups: t("Resursgrupper"), licenses: t("Licensöversikt"), audit: t("Auditlogg"), settings: t("Administration") }[state.view]);
        document.querySelectorAll("[data-view]").forEach(x => { const current = x.dataset.view === state.view; x.classList.toggle("active", current); if (current) x.setAttribute("aria-current", "page"); else x.removeAttribute("aria-current"); });
        if (routeUnavailable) {
            heading(t("Vyn är inte tillgänglig"), t("Länken är ogiltig, innehållet är borttaget eller du saknar behörighet."), [routeLink(t("← Alla resurser"), {view: "vault"})]);
            if(state.session.isGlobalAdministrator){hint($("content"),t("Kontrollera uttryckliga åtkomstundantag i Administration. Att öppna sidan återställer inte åtkomsten."));$("content").append(routeLink(t("Uttryckliga åtkomstundantag"),{view:"settings",section:"people"}));}return;
        }
        const progress = node("p", t("Läser in…"), "hint");
        progress.setAttribute("role", "status");
        $("content").append(progress);
        $("content").setAttribute("aria-busy", "true");
        try {
            if (state.resource) await resourcePage();
            else if (state.view === "vault") resourcesPage();
            else if (state.view === "groups") {
                if (state.group) groupPage();
                else groupsPage();
            } else if (state.view === "licenses") await licenseOverview();
            else if (state.view === "settings") await window.ValvraSettings.render({
                state, api, node, button, field, select, directoryPicker, friendlyAccount, groupPath, panel, table,
                hint, heading, dialog, notice, t, render, refreshSession, routeLink,
                openImport,
                isCurrent: () => epoch === renderEpoch
            });
            else await auditPage();
            return epoch === renderEpoch;
        } catch (error) {
            if (epoch !== renderEpoch) return false;
            const failure = node("section", undefined, "panel");
            failure.append(node("h2", t("Vyn kunde inte läsas")), node("p", error.message), button(t("Försök igen"), render, "primary"));
            $("content").append(failure);
            return false;
        } finally {
            progress.remove();
            if (epoch === renderEpoch) $("content").removeAttribute("aria-busy");
        }
    }
    async function openImport() {
        let context = state;
        if (state.resource || state.group) {
            // Validate the active destination again before opening a file picker.
            const epoch = renderEpoch, instance = dialogInstance;
            const [groups, resources] = await Promise.all([api("/groups"), api("/resources")]);
            if (epoch !== renderEpoch || instance !== dialogInstance || document.hidden || !document.hasFocus()) return;
            const resource = resources.find(item => item.id === state.resource?.id);
            const group = groups.find(item => item.id === state.group?.id);
            context = {...state, groups, resources, resource, group};
            if ((state.resource ? !resource : !group) || !window.ValvraImport.canImport(context)) {
                notice(t("Destinationen är inte längre tillgänglig för import. Uppdatera vyn och kontrollera behörigheterna."), true);
                return;
            }
        }
        window.ValvraImport.open({state:context, api, node, button, field, select, hint, table, dialog, notice, load, t});
    }
    function appendImportAction() {
        if (window.ValvraImport?.canImport(state))
            $("page-actions").append(actionButton("upload", t("Importera lösenord"), openImport));
    }
    function overviewSwitch() {
        const group = node("div", undefined, "overview-switch");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", t("Översikt"));
        for (const [accounts, label] of [[false, t("Resurser")], [true, t("Mina konton")]]) {
            const control = actionButton(accounts ? "user" : "resources", label, async () => {
                if (state.accountOverview === accounts) return;
                state.accountOverview = accounts;
                await render();
                $(control.id)?.focus();
            });
            control.id = accounts ? "overview-accounts" : "overview-resources";
            control.setAttribute("aria-pressed", String(state.accountOverview === accounts));
            group.append(control);
        }
        return group;
    }
    function searchForm(parent, {label, value = "", description, onSearch, requireQuery = false}) {
        const form = node("form", undefined, "vault-search");
        const entry = node("div", undefined, "search-entry");
        entry.append(icon("search"));
        const input = field(entry, label, "search", value);
        input.maxLength = 200;
        if (requireQuery) input.setAttribute("aria-required", "true");
        input.setAttribute("aria-keyshortcuts", "Control+k Meta+k");
        const shortcut = node("kbd", /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K");
        shortcut.setAttribute("aria-hidden", "true");
        entry.append(shortcut);
        const caption = node("div", undefined, "vault-search-heading");
        caption.append(entry.querySelector("label"));
        const help = node("p", description, "hint");
        help.id = "vault-search-help";
        input.setAttribute("aria-describedby", help.id);
        caption.append(help);
        const submit = node("button", t("Sök"), "button primary");
        submit.type = "submit";
        form.append(caption, entry, submit);
        const problem = node("p", t("Ange ett sökord på 1–200 tecken."), "error");
        problem.id = "vault-search-error";
        problem.setAttribute("role", "alert");
        problem.hidden = true;
        form.append(problem);
        input.addEventListener("input", () => {
            problem.hidden = true;
            input.removeAttribute("aria-invalid");
            input.setAttribute("aria-describedby", help.id);
        });
        form.addEventListener("submit", event => {
            event.preventDefault();
            const query = input.value.trim();
            if (requireQuery && !query) {
                problem.hidden = false;
                input.setAttribute("aria-invalid", "true");
                input.setAttribute("aria-describedby", problem.id);
                input.focus();
                return;
            }
            safely(() => onSearch(query));
        });
        parent.append(form);
        return input;
    }
    function resourcesPage() {
        const content = $("content");
        const canBrowseAccounts = state.resources.some(resource => resource.permissions & 1);
        const canSearchContent = canBrowseAccounts || state.session.isLicenseAdministrator;
        if (canBrowseAccounts && state.accountOverview) {
            heading(t("Mina konton"), t("Här ser du sparade konton som du har åtkomst till. Öppna en resurs för att lägga till ett konto."));
            accountsOverview(content);
            return;
        }
        const actions = [];
        if (state.groups.some(group => group.canManage)) actions.push(button(t("+ Ny resurs"), createResource, "primary"));
        else if (state.session.isAccessAdministrator && !state.groups.length) actions.push(button(t("+ Ny grupp"), createGroup, "primary"));
        heading(t("Dina resurser"), t("Lösenord och licenser samlade kring resurserna de tillhör."), actions);
        appendImportAction();
        if (canSearchContent) {
            const vault = searchForm(content, {
                label: t("Sök i valvet"), description: t("Kontotitel, produktnamn eller resursnamn"),
                value: state.vaultQuery, requireQuery: true,
                onSearch: query => contentSearchDialog(query, vault)
            });
            // Only a submitted search can be restored. Clearing or editing drops the previous term.
            vault.addEventListener("input", () => { state.vaultQuery = ""; });
        }
        if (!state.resources.length) {
            empty(content, t("Inga resurser ännu"), state.session.isAccessAdministrator ? t("Skapa en resursgrupp, lägg till resurser och tilldela åtkomst för att öppna valvet.") : t("Be en resursägare eller behörighetsadministratör tilldela dig åtkomst."));
            if (state.session.isAccessAdministrator) content.lastElementChild.append(routeLink(t("Resursgrupper"), {view:"groups"}));
            return;
        }
        const bar = node("div", undefined, "overview-bar");
        if (canBrowseAccounts) bar.append(overviewSwitch());
        const count = node("p", undefined, "resource-count");
        count.setAttribute("role", "status");
        const filters = node("div", undefined, "toolbar browse-options");
        filters.id = "resource-filters";
        const toggle = actionButton("filters", t("Filter och visning"), () => {
            state.resourceFiltersOpen = filters.hidden;
            showFilters(state.resourceFiltersOpen);
        }, "filter-toggle");
        toggle.setAttribute("aria-controls", filters.id);
        const search = field(controlGroup(filters), t("Sök resurser"), "text", state.resourceSearch);
        const groups = new Map(state.groups.map(group => [group.id, group]));
        const paths = sortedGroups(state.groups).map(group => [group.id, groupPath(group.id, groups).map(g => g.name).join(" / ")]);
        const filter = select(controlGroup(filters), t("Resursgrupp"), [["", t("Alla grupper")], ...paths], state.resourceGroup);
        const tree = node("div", undefined, "check-row");
        const descendants = field(tree, t("Inkludera undergrupper"), "checkbox");
        descendants.checked = state.resourceIncludeSubgroups;
        filters.append(tree);
        const layout = browseControls(filters, paint);
        const shortcuts = layoutButtons(layout);
        const clear = button(t("Rensa filter"), () => {
            search.value = filter.value = "";
            descendants.checked = true;
            paint();
            search.focus();
        });
        bar.append(count, toggle, shortcuts, clear);
        const applied = node("div", undefined, "applied-filters");
        const cards = node("div");
        content.append(bar, filters, applied, cards);

        function showFilters(open) {
            filters.hidden = !open;
            toggle.setAttribute("aria-expanded", String(open));
            shortcuts.hidden = open;
            clear.hidden = !open;
            applied.hidden = open;
        }
        function removableFilter(label, remove) {
            const chip = button(undefined, () => {
                remove();
                paint();
                (applied.querySelector("button") || toggle).focus();
            }, "filter-chip");
            chip.append(node("span", label), icon("close"));
            chip.setAttribute("aria-label", t("Ta bort filter · {filter}", {filter: label}));
            applied.append(chip);
        }
        function paint() {
            state.resourceSearch = search.value;
            state.resourceGroup = filter.value;
            state.resourceIncludeSubgroups = descendants.checked;
            descendants.disabled = !filter.value;
            clear.disabled = !search.value && !filter.value;
            applied.replaceChildren();
            if (search.value) removableFilter(t("Namn") + " · " + search.value, () => { search.value = ""; });
            if (filter.value) {
                const scope = descendants.checked ? t("Med undergrupper") : t("Endast denna grupp");
                removableFilter(filter.selectedOptions[0].textContent + " · " + scope, () => {
                    filter.value = "";
                    descendants.checked = true;
                });
            }
            const resources = scopedResources(filter.value, descendants.checked, search.value);
            count.textContent = resources.length === 1 ? t("1 resurs visas.") : resources.length + t(" resurser visas.");
            cards.replaceChildren();
            resourceCollection(cards, resources);
            if (!resources.length) empty(cards, t("Inga träffar"), t("Prova ett annat sökord eller en annan grupp."));
        }
        search.addEventListener("input", paint);
        filter.addEventListener("change", () => {
            if (!filter.value) descendants.checked = true;
            paint();
        });
        descendants.addEventListener("change", paint);
        showFilters(state.resourceFiltersOpen ?? !canSearchContent);
        paint();
    }
    function contentHitRow(hit, resource, groupsById, includeType = false) {
        const path = resource
            ? groupPath(resource.groupId, groupsById).map(group => group.name).concat(resource.name).join(" / ")
            : hit.resourceName;
        const context = hit.title + " · " + path;
        const open = button(hit.title, () => openContentHit(hit), "content-hit");
        open.setAttribute("aria-label", context);
        const copy = hit.kind === "account" && hit.id && (resource?.permissions & 2)
            ? copyButton(hit, t("Kopiera lösenord"), context) : "";
        const row = [open];
        if (includeType) row.push(node("span", hit.kind === "license" ? t("Licens") : t("Konto"), "hit-type"));
        return [...row, path, copy];
    }
    function accountsOverview(content) {
        const input = searchForm(content, {
            label: t("Sök efter kontotitel"), value: state.accountQuery,
            description: t("Sök bland konton i alla dina resurser. Lösenord visas inte."),
            onSearch: query => showPage(query, 0)
        });
        content.append(overviewSwitch());
        const clear = button(t("Rensa sökning"), () => {
            input.value = "";
            input.focus();
            return showPage("", 0);
        });
        const status = node("p"), list = node("div"), actions = node("div", undefined, "actions");
        status.setAttribute("role", "status");
        const section = panel(content, t("Mina konton"), [status, clear]);
        section.classList.add("account-overview");
        section.append(list, actions);
        const groupsById = new Map(state.groups.map(group => [group.id, group]));
        const resources = new Map(state.resources.map(resource => [resource.id, resource]));
        let requestId = 0;
        async function showPage(query, offset, focusStatus = false) {
            const request = ++requestId;
            state.accountQuery = query;
            state.accountOffset = offset;
            clear.hidden = !query;
            actions.replaceChildren(); list.replaceChildren();
            status.textContent = t("Läser in…");
            if (focusStatus) { status.tabIndex = -1; status.focus(); }
            try {
                const page = await api("/content/search", {query, accountsOnly:true, offset});
                if (!section.isConnected || request !== requestId) return;
                if (offset && !page.items.length) return showPage(query, 0, focusStatus);
                const range = {first: offset + 1, last: offset + page.items.length, query};
                if (!page.items.length) status.textContent = query
                    ? t("Inga kontotitlar matchar ”{query}”.", {query}) : t("Inga konton att visa.");
                else if (page.items.length === 1) status.textContent = query
                    ? t("Träff {first} för ”{query}”.", range) : t("Visar konto {first}.", range);
                else status.textContent = query
                    ? t("Träff {first}–{last} för ”{query}”.", range) : t("Visar konto {first}–{last}.", range);
                if (page.items.length) table(list, [t("Konto"), t("Resurs"), t("Åtgärder")],
                    page.items.map(hit => contentHitRow(hit, resources.get(hit.resourceId), groupsById))).classList.add("mobile-records");
                if (offset) actions.append(button(t("Föregående"), () => showPage(query, Math.max(0, offset - 50), true)));
                if (page.hasMore) actions.append(button(t("Nästa"), () => showPage(query, offset + page.items.length, true)));
            } catch (error) {
                if (!section.isConnected || request !== requestId) return;
                status.textContent = error.message;
                actions.append(button(t("Försök igen"), () => showPage(query, offset, true)));
            }
        }
        showPage(state.accountQuery, state.accountOffset);
    }
    function contentSearchDialog(initialQuery = "", source) {
        const bar = node("div", undefined, "vault-query");
        const input = field(bar, t("Kontotitel, produktnamn eller resursnamn"), "search", "", true);
        const body = dialog(t("Sök i valvet"), t("Sök"), search, {submitParent: bar});
        body.classList.add("vault-results");
        input.maxLength = 200;
        // A populated search input otherwise consumes Escape before the dialog sees it.
        input.addEventListener("keydown", event => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.preventDefault();
            dismissDialog();
        });
        const status = node("p", undefined, "hint"), results = node("div");
        status.setAttribute("role", "status");
        body.append(bar, status, results);
        let generation = 0;
        input.addEventListener("input", () => {
            generation++;
            results.replaceChildren();
            status.textContent = "";
            $("dialog-error").textContent = "";
        });
        input.value = initialQuery;
        input.focus();
        if (initialQuery) $("dialog-form").requestSubmit();

        async function search() {
            const query = input.value.trim();
            results.replaceChildren();
            $("dialog-error").textContent = "";
            input.focus();
            if (!query) {
                status.textContent = t("Ange ett sökord på 1–200 tecken.");
                return false;
            }
            state.vaultQuery = query;
            if (source) source.value = query;
            const searchId = ++generation;
            const resources = scopedResources("", true, query);
            const groupsById = new Map(state.groups.map(group => [group.id,group]));
            const resourcesById = new Map(state.resources.map(resource => [resource.id,resource]));
            const size = 50;
            function pageControls(parent, offset, length, more, turn, focus, label) {
                const range = node("p", t("Träffar {first}–{last}.", {first:offset + 1, last:offset + length}), "hint");
                parent.prepend(range);
                range.tabIndex = -1;
                if (focus) range.focus();
                const actions = node("div", undefined, "actions");
                actions.setAttribute("role","group");
                actions.setAttribute("aria-label",label);
                if (offset) actions.append(button(t("Föregående"), () => turn(Math.max(0, offset - size), true)));
                if (more) actions.append(button(t("Nästa"), () => turn(offset + length, true)));
                parent.append(actions);
            }
            if (resources.length) {
                const section = panel(results, t("Resurser"));
                const list = node("div"); section.append(list);
                function showResources(offset, focus = false) {
                    list.replaceChildren();
                    const links = node("ul", undefined, "vault-matches");
                    const page = resources.slice(offset, offset + size);
                    for (const resource of page) {
                        const row = node("li");
                        row.append(routeLink(resourcePath(resource, groupsById), {view:"vault",resourceId:resource.id}, "group-open"));
                        links.append(row);
                    }
                    list.append(links);
                    if (resources.length > size) pageControls(list, offset, page.length, offset + page.length < resources.length, showResources, focus, t("Resurser"));
                }
                showResources(0);
            }
            const matches = panel(results, t("Konton och licenser"));
            const list = node("div"); matches.append(list);
            async function showContent(offset, focus = false) {
                const epoch = dialogEpoch;
                const current = () => searchId === generation && canDisplay(epoch);
                list.replaceChildren();
                matches.hidden = false;
                status.textContent = t("Söker…");
                if (focus) { status.tabIndex = -1; status.focus(); }
                const failed = message => {
                    status.textContent = message;
                    list.replaceChildren(button(t("Försök igen"), () => showContent(offset, true)));
                };
                const interrupted = () => {
                    if (generation === searchId) failed(t("Läsningen avbröts när sidan tappade fokus. Försök igen för att läsa aktuell metadata."));
                };
                pendingMetadataRead = interrupted;
                try {
                    const page = await api("/content/search", offset ? {query,offset} : {query});
                    if (!current()) return;
                    matches.hidden = !page.items.length && !offset;
                    if (!offset && !page.hasMore) status.textContent = resources.length || page.items.length
                        ? t("{count} träffar.", {count:resources.length + page.items.length}) : t("Inga träffar");
                    else status.textContent = t("Konton och licenser");
                    const feedback = node("div", undefined, "hint");
                    feedback.id = "copy-feedback";
                    feedback.setAttribute("aria-live", "polite");
                    list.append(feedback);
                    if (page.items.length) table(list, [t("Kontotitel eller produktnamn"), t("Typ"), t("Resurs"), t("Åtgärder")],
                        page.items.map(hit => contentHitRow(hit, resourcesById.get(hit.resourceId), groupsById, true))).classList.add("mobile-records");
                    if (offset && !page.items.length) {
                        list.append(node("p", t("Inga träffar")), button(t("Föregående"), () => showContent(Math.max(0,offset-size), true)));
                    } else if (offset || page.hasMore) pageControls(list, offset, page.items.length, page.hasMore, showContent, focus && document.activeElement === status, t("Konton och licenser"));
                } catch (error) {
                    if (current()) failed(error.message);
                } finally {
                    if (pendingMetadataRead === interrupted) pendingMetadataRead = null;
                }
            }
            showContent(0);
            return false;
        }
    }
    function openContentHit(hit) {
        if (state.resources.some(resource => resource.id === hit.resourceId && (resource.permissions & 1))) {
            const {id, kind, title, resourceId} = hit;
            return navigate(navigation.url({view: "vault", resourceId}), {selectedHit:{id, kind, title}});
        }
        state.licenseFilters = {selectedLicenseId: hit.id, selectedResourceId: hit.resourceId};
        return navigate(navigation.url({view: "licenses"}));
    }
    function browseControls(toolbar, paint) {
        const layout = select(controlGroup(toolbar), t("Visning"), [["cards", t("Kort")], ["list", t("Kompakt lista")]], state.resourceLayout);
        const sort = select(controlGroup(toolbar), t("Sortering"), [["name", t("Namn A–Ö")], ["reverse", t("Namn Ö–A")], ["group", t("Resursgrupp")]], state.resourceSort);
        layout.addEventListener("change", () => { state.resourceLayout = layout.value; paint(); });
        sort.addEventListener("change", () => { state.resourceSort = sort.value; paint(); });
        return layout;
    }
    function layoutButtons(layout) {
        const group = node("div", undefined, "layout-switch");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", t("Resursvisning"));
        for (const option of layout.querySelectorAll("option")) {
            const control = button(undefined, () => {
                if (layout.value === option.value) return;
                layout.value = option.value;
                layout.dispatchEvent(new Event("change"));
            });
            control.append(icon(option.value));
            control.title = option.textContent;
            control.setAttribute("aria-label", option.textContent);
            const update = () => control.setAttribute("aria-pressed", String(layout.value === option.value));
            layout.addEventListener("change", update);
            update();
            group.append(control);
        }
        return group;
    }
    function resourceCollection(parent, resources, level="h2") {
        const paths = resourcePaths(resources);
        const path = id => paths.get(id);
        const ordered=[...resources].sort((a,b)=>(state.resourceSort==="group" ? path(a.groupId).localeCompare(path(b.groupId),i18n.locale) : 0)
            || (state.resourceSort==="reverse" ? -1 : 1)*a.name.localeCompare(b.name,i18n.locale)||a.id.localeCompare(b.id));
        parent.className=state.resourceLayout==="list" ? "resource-list" : "cards";
        if(state.resourceLayout!=="list"){resourceCards(parent,ordered,level,paths);return;}
        if(!ordered.length)return;
        table(parent,[t("Namn"),t("Resursgrupp"),t("Din åtkomst"),t("Åtgärder")],ordered.map(resource=>{
            const open = resourceLink(resource, t("Öppna resurs →"));
            const actions=node("div",undefined,"actions"); actions.append(open);
            if(resource.canManage) actions.append(resourceAccessButton(resource));
            return [node("strong",resource.name),path(resource.groupId),rights(resource.permissions)||t("Behörighetsadministration"),actions];
        })).classList.add("mobile-records");
    }
    function resourcePaths(resources) {
        const groups = new Map(state.groups.map(group => [group.id, group]));
        const paths = new Map();
        for (const {groupId} of resources) {
            if (!paths.has(groupId)) paths.set(groupId, groupPath(groupId, groups).map(group => group.name).join(" / "));
        }
        return paths;
    }
    function sortedGroups(groups) { return [...groups].sort((a, b) => a.name.localeCompare(b.name, i18n.locale) || a.id.localeCompare(b.id)); }
    function groupPath(id, byId = new Map(state.groups.map(group => [group.id, group]))) {
        const path = [], visited = new Set();
        let group = byId.get(id);
        while (group && !visited.has(group.id) && path.length < 128) { visited.add(group.id); path.unshift(group); group = byId.get(group.parentId); }
        return path;
    }
    function resourcePath(resource, groupsById) {
        return resource.path || groupPath(resource.groupId, groupsById).map(group => group.name).concat(resource.name).join(" / ");
    }
    function groupIds(id, includeSubgroups) {
        if (!state.groups.some(group => group.id === id)) return new Set();
        const ids = new Set([id]); if (!includeSubgroups) return ids;
        const children = new Map();
        state.groups.forEach(group => { if (!children.has(group.parentId)) children.set(group.parentId, []); children.get(group.parentId).push(group.id); });
        const pending = [id];
        for (let index = 0; index < pending.length; index++) for (const child of children.get(pending[index]) || [])
            if (!ids.has(child)) { ids.add(child); pending.push(child); }
        return ids;
    }
    function scopedResources(id, includeSubgroups, query = "") {
        const ids = id ? groupIds(id, includeSubgroups) : null;
        const term = query.trim().toLocaleLowerCase(i18n.locale);
        return state.resources.filter(resource => (!ids || ids.has(resource.groupId)) && resource.name.toLocaleLowerCase(i18n.locale).includes(term));
    }
    function resourceLink(resource, label) {
        const open = routeLink(label, state.view === "groups" && state.group
            ? {view: "groups", groupId: state.group.id, resourceId: resource.id} : {view: "vault", resourceId: resource.id});
        open.setAttribute("aria-label", t("Öppna resurs · ") + resource.name);
        return open;
    }
    function resourceCards(parent, resources, headingLevel = "h2", paths = resourcePaths(resources)) {
        resources.forEach(resource => {
            const card = node("article", undefined, "card");
            const top = node("div", undefined, "card-top");
            const tile = node("div", undefined, "resource-icon");
            tile.dataset.tint = String(resource.name.codePointAt(0) % 4);
            tile.append(icon("cube"));
            const badge = node("span", undefined, "badge");
            badge.append(icon(resource.canManage ? "shield" : "user"), node("span", resource.canManage ? t("Administrerar") : t("Tilldelad åtkomst")));
            top.append(tile, badge);
            const open = resourceLink(resource);
            open.className = "resource-title";
            open.append(node(headingLevel, resource.name), icon("arrow"));
            const path = node("p", undefined, "resource-path");
            path.append(icon("folder"), node("span", paths.get(resource.groupId) || t("Resursgrupp")));
            card.append(top, open, path);
            if (resource.canManage) card.append(resourceAccessButton(resource));
            parent.append(card);
        });
    }
    function resourceAccessButton(resource) {
        const manage = actionButton("users", t("Behörigheter"), () => accessDialog(1, resource), "resource-access");
        manage.setAttribute("aria-label",t("Behörigheter")+" · "+resource.name);
        return manage;
    }
    function groupActions(group) {
        if (!group.canManage) return [];
        return [button(t("Behörigheter"), () => accessDialog(0, group)), button(t("Byt namn"), () => renameDialog(0, group)), button(t("Flytta till annan grupp…"), () => moveDialog(0, group)), button(t("Ta bort"), () => deleteTarget(0, group), "danger")];
    }
    function actionMenu(label, actions, context) {
        const wrapper = node("div",undefined,"action-menu"), trigger = node("button",label,"button"); trigger.type = "button";
        if (context) trigger.setAttribute("aria-label", label + " · " + context);
        const menu = node("div",undefined,"action-menu-popup"); menu.id = "menu-" + crypto.randomUUID();
        menu.setAttribute("popover","auto"); menu.setAttribute("role","menu"); menu.setAttribute("aria-label",label + (context ? " · " + context : ""));
        trigger.setAttribute("aria-haspopup","menu"); trigger.setAttribute("aria-controls",menu.id); trigger.setAttribute("aria-expanded","false");
        let open = false;
        const close = () => { if (menu.hidePopover) { if(open)menu.hidePopover(); } else menu.hidden=true; open=false; trigger.setAttribute("aria-expanded","false"); if(actionMenuElement===wrapper)actionMenuElement=null; };
        if (!menu.showPopover) menu.hidden=true;
        actions.forEach(action => {
            action.setAttribute("role","menuitem"); action.tabIndex=-1;
            if (context) action.setAttribute("aria-label",action.textContent + " · " + context);
            action.addEventListener("click",() => { close(); trigger.focus(); },true); menu.append(action);
        });
        const show = () => {
            closeActionMenu?.(); closeActionMenu=close; actionMenuElement=wrapper;
            menu.hidden=false;
            if (menu.showPopover) menu.showPopover(); else menu.hidden=false;
            open=true; trigger.setAttribute("aria-expanded","true");
            const rect=trigger.getBoundingClientRect(), size=menu.getBoundingClientRect();
            menu.style.left=Math.max(8,Math.min(rect.right-size.width,window.innerWidth-size.width-8))+"px";
            menu.style.top=Math.max(8,rect.bottom+size.height+8<=window.innerHeight ? rect.bottom+4 : rect.top-size.height-4)+"px";
            actions[0]?.focus({preventScroll:true});
        };
        trigger.addEventListener("click",()=>{if(open)close();else show();});
        trigger.addEventListener("keydown",event=>{if(event.key==="ArrowDown"){event.preventDefault();show();}});
        menu.addEventListener("toggle",event=>{if(event.newState==="closed"){open=false;trigger.setAttribute("aria-expanded","false");}});
        menu.addEventListener("keydown",event=>{
            const index=actions.indexOf(document.activeElement);
            if (["ArrowDown","ArrowUp","Home","End"].includes(event.key)) { event.preventDefault(); actions[event.key==="Home" ? 0 : event.key==="End" ? actions.length-1 : (index+(event.key==="ArrowDown" ? 1 : -1)+actions.length)%actions.length]?.focus(); }
            else if(event.key==="Escape"){event.preventDefault();close();trigger.focus();}
            else if(event.key==="Tab"){close();trigger.focus({preventScroll:true});}
        });
        wrapper.append(trigger,menu); return wrapper;
    }
    function groupManagement(group) { const menu=actionMenu(t("Hantera grupp"),groupActions(group),group.name);menu.classList.add("group-management");return menu; }
    function groupTree(parent, groups, nested = true) {
        const list = node("ul", undefined, "group-tree"); list.setAttribute("role", "list"); parent.append(list);
        const available = new Set(groups.map(group => group.id)), visited = new Set();
        const append = (group, container, depth) => {
            if (visited.has(group.id)) return; visited.add(group.id);
            const item = node("li"), row = node("div", undefined, "group-item"), text = node("div", undefined, "group-summary");
            const open = routeLink(group.name, {view: "groups", groupId: group.id}, "group-open"); open.setAttribute("aria-label", t("Öppna grupp · ") + group.name);
            text.append(icon("folder"), open, node("p", t("Synliga resurser: {count}", {count: scopedResources(group.id, true).length})));
            row.append(text); if (group.canManage) row.append(groupManagement(group)); item.append(row); container.append(item);
            const children = sortedGroups(groups.filter(child => child.parentId === group.id && !visited.has(child.id)));
            if (nested && children.length && depth < 128) {
                const branch = node("ul", undefined, "group-tree group-tree-branch"); branch.id="branch-"+crypto.randomUUID();branch.dataset.groupId=group.id;branch.hidden=state.collapsedGroups.has(group.id);branch.setAttribute("role", "list"); item.append(branch);
                const toggle=button(t("Undergrupper")+" · "+group.name,()=>{if(state.collapsedGroups.has(group.id))state.collapsedGroups.delete(group.id);else state.collapsedGroups.add(group.id);branch.hidden=state.collapsedGroups.has(group.id);toggle.setAttribute("aria-expanded",String(!branch.hidden));},"quiet");
                toggle.setAttribute("aria-controls",branch.id);toggle.setAttribute("aria-expanded",String(!branch.hidden));row.insertBefore(toggle,row.firstChild);
                children.forEach(child => append(child, branch, depth + 1));
            }
        };
        sortedGroups(groups.filter(group => !nested || !available.has(group.parentId))).forEach(group => append(group, list, 0));
        // Missing parents and malformed cycles never trigger extra metadata requests.
        sortedGroups(groups).forEach(group => { if (!visited.has(group.id)) append(group, list, 0); });
    }
    function groupBreadcrumb(id, resourceName) {
        const navigation = node("nav", undefined, "group-breadcrumb"); navigation.setAttribute("aria-label", t("Gruppsökväg"));
        const root = routeLink(t("Resursgrupper"), {view: "groups"}); navigation.append(root);
        const path = groupPath(id);
        path.forEach((group, index) => {
            const separator = node("span", "/"); separator.setAttribute("aria-hidden", "true"); navigation.append(separator);
            const current = !resourceName && index === path.length - 1;
            const entry = current ? node("span", group.name) : routeLink(group.name, {view: "groups", groupId: group.id});
            if (current) entry.setAttribute("aria-current", "page"); navigation.append(entry);
        });
        if (resourceName) { const separator = node("span", "/"); separator.setAttribute("aria-hidden", "true"); const current = node("span", resourceName); current.setAttribute("aria-current", "page"); navigation.append(separator, current); }
        $("content").append(navigation);
    }
    function groupsPage() {
        const canCreate = state.session.isAccessAdministrator || state.groups.some(x => x.canManage);
        heading(t("Resursgrupper"), t("Organisera resurser i ett träd. Tilldelningar ärvs till undergrupper och resurser."), canCreate ? [button(t("+ Ny grupp"), createGroup, "primary")] : []);
        appendImportAction();
        if (!state.groups.length) { empty($("content"), t("Inga synliga grupper"), t("Grupper visas när du har metadataåtkomst eller rätt att administrera dem.")); return; }
        const setBranches=collapsed=>{state.groups.forEach(x=>{if(collapsed)state.collapsedGroups.add(x.id);else state.collapsedGroups.delete(x.id);});
            document.querySelectorAll(".group-tree-branch").forEach(branch=>{branch.hidden=collapsed;document.querySelector(`[aria-controls="${branch.id}"]`)?.setAttribute("aria-expanded",String(!collapsed));});};
        const toolbar = node("div", undefined, "toolbar group-search");
        const search = field(controlGroup(toolbar), t("Sök resursgrupper"), "search", state.groupDirectorySearch);
        const clear = button(t("Rensa sökning"), () => { search.value = ""; paint(); search.focus(); });
        toolbar.append(clear);
        const status = node("p", undefined, "hint");
        status.setAttribute("role", "status");
        $("content").append(toolbar, status);
        const expand = button(t("Visa alla undergrupper"), () => setBranches(false));
        const collapse = button(t("Dölj alla undergrupper"), () => setBranches(true));
        const p = panel($("content"), t("Gruppstruktur"), [expand, collapse]);
        const tree = node("div"), results = node("div");
        p.append(tree, results);
        groupTree(tree, state.groups);
        const hasBranches = Boolean(tree.querySelector(".group-tree-branch"));
        const groups = sortedGroups(state.groups);
        const byId = new Map(groups.map(group => [group.id, group]));
        function paint() {
            state.groupDirectorySearch = search.value;
            const term = search.value.trim().toLocaleLowerCase(i18n.locale);
            tree.hidden = Boolean(term);
            results.hidden = !term;
            clear.hidden = !search.value;
            expand.hidden = collapse.hidden = Boolean(term) || !hasBranches;
            results.replaceChildren();
            if (!term) { i18n.setText(status, ""); return; }
            const matches = groups.filter(group => group.name.toLocaleLowerCase(i18n.locale).includes(term));
            i18n.setText(status, t("Matchande grupper: {count}", {count: matches.length}));
            if (!matches.length) { empty(results, t("Inga träffar"), t("Prova ett annat gruppnamn.")); return; }
            const list = node("ul", undefined, "group-tree");
            list.setAttribute("role", "list");
            for (const group of matches) {
                const row = node("li", undefined, "group-item");
                const path = groupPath(group.id, byId).map(item => item.name).join(" / ");
                row.append(routeLink(path, {view: "groups", groupId: group.id}, "group-open"));
                if (group.canManage) row.append(groupManagement(group));
                list.append(row);
            }
            results.append(list);
        }
        search.addEventListener("input", paint);
        paint();
    }
    function groupPage() {
        const group = state.group;
        const actions = [routeLink(t("← Alla resursgrupper"), {view: "groups"})];
        if (group.canManage) actions.push(button(t("+ Ny resurs"), createResource, "primary"), button(t("+ Ny undergrupp"), createGroup));
        if (group.canManage) actions.push(groupManagement(group));
        heading(group.name, t("Resurser och undergrupper som du har åtkomst till."), actions); groupBreadcrumb(group.id);
        appendImportAction();
        if (state.session.isAccessAdministrator && group.canManage && (group.permissions & 5) !== 5)
            hint($("content"), t("Import till den här gruppen kräver både Metadata och Ändra. Kontrollera Hantera grupp → Behörigheter."));
        const children = state.groups.filter(child => child.parentId === group.id);
        if (children.length) groupTree(panel($("content"), t("Undergrupper")), children, false);
        const resources = panel($("content"), t("Resurser")); const body = node("div", undefined, "panel-body"); resources.append(body);
        const toolbar = node("div", undefined, "toolbar resource-toolbar");
        const search = field(controlGroup(toolbar), t("Sök resurser"), "text", state.groupSearch);
        const tree = node("div", undefined, "check-row"); const descendants = field(tree, t("Inkludera undergrupper"), "checkbox"); descendants.checked = state.groupIncludeSubgroups; toolbar.append(tree); body.append(toolbar);
        const count = node("p", undefined, "hint"); count.setAttribute("role", "status"); const cards = node("div", undefined, "cards"); body.append(count, cards);
        const paint = () => {
            cards.replaceChildren(); const visible = scopedResources(group.id, descendants.checked, search.value);
            i18n.setText(count, t("Synliga resurser: {count}", {count: visible.length})); resourceCollection(cards, visible, "h3");
            if (!visible.length) empty(cards, t("Inga synliga resurser i gruppen"), t(group.canManage && !search.value && descendants.checked
                ? "Välj + Ny resurs för att lägga till en resurs i gruppen. Bara resurser du har åtkomst till visas."
                : "Kontrollera sökningen och valet av undergrupper. Bara resurser du har åtkomst till visas."));
        };
        search.addEventListener("input", () => { state.groupSearch = search.value; paint(); });
        descendants.addEventListener("change", () => { state.groupIncludeSubgroups = descendants.checked; paint(); });
        browseControls(toolbar,paint);toolbar.append(button(t("Rensa filter"),()=>{search.value="";descendants.checked=true;state.groupSearch="";state.groupIncludeSubgroups=true;paint();search.focus();}));paint();
    }
    function resourceBackLink() {
        if (state.group) return routeLink(t("← Till resursgruppen"), {view:"groups", groupId:state.group.id});
        if (state.resourceOrigin === "licenses") return routeLink(t("← Licensöversikt"), {view:"licenses"});
        if (state.resourceOrigin === "accounts") return routeLink(t("← Mina konton"), {view:"vault"}, "", {accountOverview:true});
        return routeLink(t("← Alla resurser"), {view:"vault"});
    }
    async function resourcePage() {
        state.licenseResources=null;
        const resource = state.resource;
        const epoch = renderEpoch;

        const lists = [];
        const actions = [resourceBackLink()];
        const secondary=[];
        if (resource.canManage) { actions.push(button(t("Behörigheter"), () => accessDialog(1, resource))); secondary.push(button(t("Byt namn"), () => renameDialog(1, resource)), button(t("Flytta till annan grupp…"), () => moveDialog(1, resource))); }
        if (window.ValvraImport?.canImport(state)) secondary.push(button(t("Importera lösenord"), openImport));
        if (has(1) && has(4)) secondary.push(button(t("Papperskorg"), recycleBin));
        if (resource.canManage) secondary.push(button(t("Ta bort resurs"), () => deleteTarget(1, resource, lists.some(list => list.items?.length)), "danger"));
        if(secondary.length)actions.push(actionMenu(t("Resursåtgärder"),secondary));
        const capabilities=[];
        if(has(1))capabilities.push(t("Du kan se listan."));
        if(has(2))capabilities.push(t("Du kan visa och kopiera hemligheter."));
        if(has(4))capabilities.push(t("Du kan lägga till och ändra innehåll."));
        if(resource.canManage)capabilities.push(t("Du kan hantera åtkomst."));
        heading(resource.name,capabilities.join(" "), actions);
        if (has(1) && capabilities.length > 1) {
            const description = $("page-description");
            const details = node("span", capabilities.join(" "));
            details.id = "access-details";
            const toggle = button(t("Din åtkomst"), () => {
                toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
            }, "access-toggle");
            toggle.setAttribute("aria-controls", details.id);
            toggle.setAttribute("aria-expanded", "false");
            description.replaceChildren(toggle, details);
        }
        groupBreadcrumb(resource.groupId, resource.name);
        const canAdd=has(1)&&has(4);
        const importHelp = !canAdd && state.session.isAccessAdministrator && resource.canManage
            ? t("Import till den här resursen kräver både Metadata och Ändra. Kontrollera Behörigheter.") : null;
        const addLicense = () => canAdd || state.session.isLicenseAdministrator
            ? [button(t("+ Lägg till licens"),()=>licenseDialog(),"primary")] : [];
        if (!has(1)) {
            empty($("content"), t("Du administrerar åtkomsten"), t("Öppna Behörigheter för att tilldela innehållsåtkomst på resursen eller dess överordnade grupp."));
            if (importHelp) hint($("content").lastElementChild, importHelp);
            if (state.session.isLicenseAdministrator) {
                const destinations = await api("/licenses/destinations");
                if (epoch !== renderEpoch) return;
                state.licenseResources = destinations;
                panel($("content"),t("Licenser"),addLicense());
            }
            return;
        }
        if (importHelp) hint($("content"), importHelp);
        let selected = state.selectedHit;
        const controls=node("div",undefined,"content-search"),search=field(controls,t("Sök i resursen"),"search",selected?.title ?? state.contentFilters[resource.id] ?? "");
        search.maxLength=200;
        const help=node("p",t("Sök i kontotitlar och produktnamn. Hemliga värden söks aldrig."),"hint");
        help.id="content-search-help";search.setAttribute("aria-describedby",help.id);controls.append(help);
        const count=node("p",undefined,"hint");count.setAttribute("role","status");controls.append(count);
        const records=node("div");$("content").append(controls,records);
        const clear=button(selected ? t("Visa alla poster") : t("Rensa filter"),()=>{search.value="";filterLists();search.focus();});
        controls.append(clear);
        const passwords = panel(records, t("Konton och lösenord"), canAdd ? [button(t("+ Lägg till konto"),()=>secretDialog(),"primary")] : [], "key");
        const licenses = panel(records, t("Licenser"), addLicense(), "licenses");
        function addList(parent, path, title, kind, draw) {
            const body = node("div"); parent.append(body);
            parent.hidden = !!selected && selected.kind !== kind;
            const list = {parent, body, path, title, kind, draw, items:null, error:null};
            lists.push(list);
        }
        const filtered = list => (list.items || []).filter(item => selected
            ? list.kind === selected.kind && item.id === selected.id
            : item[list.title].toLocaleLowerCase(i18n.locale).includes(search.value.trim().toLocaleLowerCase(i18n.locale)));
        function updateCount() {
            if (selected) {
                const list = lists.find(entry => entry.kind === selected.kind);
                if (!list?.items) count.textContent = "";
                else i18n.setText(count, filtered(list).length
                    ? selected.created ? t("Den nya posten visas. Välj ”Visa alla poster” för att se hela resursen.")
                        : t("Endast den valda sökträffen visas. Ändra sökningen för att söka i hela resursen.")
                    : t("Den valda posten är inte längre tillgänglig."));
                return;
            }
            const ready = lists.filter(list => list.items !== null);
            const shown = ready.reduce((sum,list) => sum + filtered(list).length, 0);
            const total = ready.reduce((sum,list) => sum + list.items.length, 0);
            clear.hidden = !search.value;
            controls.hidden = !search.value && !controls.contains?.(document.activeElement) && ready.length === lists.length && total < 2;
            if (ready.length === lists.length) i18n.setText(count,t("{shown} av {total} poster visas.",{shown,total}));
            else if (lists.every(list => list.error)) i18n.setText(count,t("Inga listor kunde hämtas."));
            else if (ready.length) i18n.setText(count,t("Ofullständigt resultat. Antal träffar i den hämtade listan: {shown}.",{shown}));
            else count.textContent = "";
        }
        function paint(list) {
            list.body.replaceChildren();
            if (list.error) {
                hint(list.body, list.error.message);
                list.body.append(button(t("Försök igen"), () => read(list, true)));
            } else if (list.items === null) hint(list.body,t("Läser in…"));
            else {
                const visible = filtered(list);
                if (!selected || visible.length) list.draw(list.body, visible, list.items);
            }
        }
        function filterLists() {
            if (selected) {
                selected = state.selectedHit = null;
                i18n.setText(clear, t("Rensa filter"));
                lists.forEach(list => list.parent.hidden = false);
            }
            state.contentFilters[resource.id] = search.value;
            lists.filter(list => list.items !== null).forEach(paint);
            updateCount();
        }
        async function read(list, retry = false) {
            list.error = null;
            list.body.setAttribute("aria-busy","true");
            paint(list);
            if (retry) {list.body.tabIndex=-1; list.body.focus();}
            try {
                const needsDestinations = list.path === "licenses" && state.session.isLicenseAdministrator && !state.licenseResources;
                const [items,destinations] = await Promise.all([
                    api(`/resources/${resource.id}/${list.path}`),
                    needsDestinations ? api("/licenses/destinations") : null
                ]);
                if (epoch !== renderEpoch) return;
                if (destinations) state.licenseResources = destinations;
                list.items = items;
            } catch (error) {
                if (epoch !== renderEpoch) return;
                list.error = error;
            }
            list.body.removeAttribute("aria-busy");
            paint(list);
            updateCount();
        }
        addList(passwords,"secrets","title","account",(body,visibleSecrets,secrets) => {
            if (!secrets.length) empty(body, t("Inga lösenord sparade"), t(has(4)?"Lägg till ett konto som hör till den här resursen.":"Det finns inga konton här ännu. En person med ändringsrätt kan lägga till dem."));
            else if(!visibleSecrets.length)hint(body,t("Inga kontotitlar matchar sökningen."));
            else table(body, [t("Konto"), "Version", t("Åtgärder")], visibleSecrets.map(secret => {
                const actions = node("div", undefined, "actions");
                if (has(2)) {
                    actions.append(copyButton(secret), revealButton(t("Visa"), revealSecret, secret));
                }
                const secondary=[];
                if (has(4)) secondary.push(button(t("Ändra"), () => secretDialog(secret)));
                secondary.push(button(t("Historik"), () => historyDialog(secret)));
                if (has(2) && has(16) && secret.ldapProfileId) secondary.push(button("LDAP-test", () => ldapTest(secret)));
                if (has(4)) secondary.push(button(t("Ta bort"), () => deleteSecret(secret), "danger"));
                if (secondary.length === 1) actions.append(secondary[0]);
                else actions.append(actionMenu(t("Fler åtgärder"),secondary,secret.title));
                return [secret.title, String(secret.currentVersion), actions];
            })).classList.add("mobile-records", "password-records");
        });
        addList(licenses,"licenses","product","license",(body,visible,all) => {
            if (all.length && !visible.length) hint(body,t("Inga produktnamn matchar sökningen."));
            else licenseTable(body,visible,true);
        });
        search.addEventListener("input", filterLists);
        updateCount();
        await Promise.all(lists.map(list => read(list)));
    }
    // The creation dialog is already closed. Retrying here can only read metadata.
    function openCreated(route, message) {
        const epoch = renderEpoch;
        const collection = route.resourceId ? "resources" : "groups";
        const id = route.resourceId || route.groupId;
        let recovery;
        async function open() {
            const instance = dialogInstance;
            const items = await api("/" + collection).catch(() => null);
            if (epoch !== renderEpoch || instance !== dialogInstance) return;
            if (!items?.some(item => item.id === id)) {
                if (!recovery) {
                    recovery = node("div", undefined, "notice error");
                    const reason = node("p", route.resourceId ? t("Resursen har skapats men kunde inte öppnas.") : t("Gruppen har skapats men kunde inte öppnas."));
                    reason.setAttribute("role", "alert");
                    const retry = button(t("Försök igen"), open);
                    recovery.append(reason, retry);
                    $("content").prepend(recovery);
                    retry.focus();
                }
                return;
            }
            state[collection] = items;
            const opening = navigate(navigation.url(route));
            notice(message);
            await opening;
        }
        return open();
    }
    function createGroup() {
        let name, parent, created;
        const body = dialog(t("Ny resursgrupp"), t("Skapa grupp"), async () => {
            created = await api("/groups", {name:name.value, parentId:parent.value || null});
            return t("Gruppen har skapats.");
        }, {afterSave: message => openCreated({view:"groups", groupId:created.id}, message)});
        name = field(body, t("Namn"), "text", "", true); name.maxLength = 200;
        parent = select(body, t("Överordnad grupp"), [...(state.session.isAccessAdministrator ? [["", t("Ingen – skapa rotgrupp")]] : []), ...sortedGroups(state.groups.filter(x => x.canManage)).map(x => [x.id, groupPath(x.id).map(g=>g.name).join(" / ") + " · " + x.id])], state.group?.id);
        hint(body, t("Behörigheter och ägare från den överordnade gruppen ärvs."));
    }
    function createResource() {
        let name, group, route;
        const body = dialog(t("Ny resurs"), t("Skapa resurs"), async () => {
            const groupId = group.value;
            const {id} = await api("/resources", {name:name.value, groupId});
            route = state.group ? {view:"groups", groupId, resourceId:id} : {view:"vault", resourceId:id};
            return t("Resursen har skapats.");
        }, {afterSave: message => openCreated(route, message)});
        name = field(body, t("Resursnamn"), "text", "", true); name.maxLength = 200;
        const groups = sortedGroups(state.groups.filter(x => x.canManage));
        const current = state.group?.id || state.resourceGroup;
        const selected = groups.some(x => x.id === current) ? current : groups.length === 1 ? groups[0].id : "";
        group = select(body, t("Resursgrupp"), [["",t("Välj grupp")], ...groups.map(x => [x.id, groupPath(x.id).map(g=>g.name).join(" / ") + " · " + x.id])], selected);
        group.required = true;
    }
    function renameDialog(kind, target) {
        let name; const body = dialog(t("Byt namn"), t("Spara"), async () => { await api(`/${kind === 0 ? "groups" : "resources"}/${target.id}/rename`, { name: name.value, revision: target.revision }); await load(); });
        name = field(body, t("Namn"), "text", target.name, true); name.maxLength = 200;
    }
    function deleteTarget(kind, target, hasContent = false) {
        const path = kind === 0 ? groupPath(target.id).map(group => group.name).join(" / ") : resourcePath(target);
        const hasChildren = kind === 0 && (state.groups.some(group => group.parentId === target.id)
            || state.resources.some(resource => resource.groupId === target.id));
        if (hasContent || hasChildren) {
            const body = dialog(t(kind === 0 ? "Gruppen kan inte tas bort" : "Resursen kan inte tas bort"));
            hint(body, path);
            body.append(node("p", t(kind === 0
                ? "Flytta först gruppens resurser och undergrupper. Endast en tom grupp kan tas bort."
                : "Resursen har sparat innehåll. Även poster i papperskorgen och bevarad historik kräver att resursen finns kvar.")));
            return;
        }
        const parentId = kind === 1 ? state.group?.id : state.group?.id === target.id ? target.parentId : state.group?.id;
        const destination = parentId && state.groups.some(group => group.id === parentId)
            ? {view:"groups", groupId:parentId} : {view:kind === 0 ? "groups" : "vault"};
        const body = dialog(t("Ta bort · ") + target.name, t("Ta bort"), async () => {
            await api(`/targets/${kind}/${target.id}/delete`, {deleted:true, revision:target.revision});
            return t("”{name}” har tagits bort.", {name:target.name});
        }, {afterSave:async message => {
            // A successful deletion must never be resubmitted if the next read fails.
            const collection = kind === 0 ? "groups" : "resources";
            state[collection] = state[collection].filter(item => item.id !== target.id);
            if (kind === 0 && state.resourceGroup === target.id) {
                state.resourceGroup = "";
                state.resourceIncludeSubgroups = true;
            }
            await navigate(navigation.url(destination));
            notice(message);
        }});
        hint(body, path);
        body.append(node("p", t(kind === 0
            ? "Endast en tom grupp kan tas bort. Gruppen, dess direkta behörigheter och ägarkopplingar tas bort permanent."
            : "Endast en tom resurs utan bevarad historik kan tas bort. Resursen, dess direkta behörigheter och ägarkopplingar tas bort permanent.")));
    }
    async function recycleBin() {
        const resource = state.resource;
        const route = renderEpoch;
        const body = dialog(t("Papperskorg · ") + resource.name);
        const instance = dialogInstance;
        const status = node("p"); status.setAttribute("role","status"); status.tabIndex = -1;
        const list = node("div"); body.append(status,list);
        let restoring = false;
        async function loadDeleted(feedback) {
            const epoch = dialogEpoch;
            list.replaceChildren();
            status.textContent = feedback || t("Läser in…");
            if (feedback) status.focus();
            const retry = reason => {
                list.replaceChildren(node("p",reason),button(t("Försök igen"), () => loadDeleted(feedback)));
                if (!feedback) status.textContent = "";
            };
            const interrupted = () => retry(t("Läsningen avbröts när sidan tappade fokus. Försök igen för att läsa aktuell metadata."));
            pendingMetadataRead = interrupted;
            try {
                const [secrets,licenses] = await Promise.all([api(`/resources/${resource.id}/deleted-secrets`),api(`/resources/${resource.id}/deleted-licenses`)]);
                if (!canDisplay(epoch)) return;
                status.textContent = feedback || "";
                if (!secrets.length && !licenses.length) {hint(list,t("Papperskorgen är tom.")); return;}
                const row = (item,path,label,title) => [title,label,button(t("Återställ"), async () => {
                    if (restoring) return;
                    restoring = true;
                    try {
                        await api(`/${path}/${item.id}/deleted`,{deleted:false,revision:item.revision});
                    } catch (error) {
                        if (instance === dialogInstance) $("dialog-error").textContent = error.message;
                        return;
                    } finally { restoring = false; }
                    const message = t("”{title}” har återställts.",{title});
                    if (instance === dialogInstance) {
                        $("dialog-error").textContent = "";
                        list.replaceChildren();
                        if (document.hidden || !document.hasFocus()) {
                            status.textContent = message;
                            list.append(button(t("Uppdatera"), () => loadDeleted(message)));
                        } else await loadDeleted(message);
                    } else notice(message);
                    if (state.resource?.id === resource.id && (renderEpoch === route || instance === dialogInstance)) await render();
                })];
                table(list,[t("Post"),t("Typ"),t("Åtgärder")],[
                    ...secrets.map(x => row(x,"secrets",t("Konto"),x.title)),
                    ...licenses.map(x => row(x,"licenses",t("Licens"),x.product))
                ]).classList.add("mobile-records");
            } catch(error) { if (canDisplay(epoch)) retry(error.message); }
            finally { if (pendingMetadataRead === interrupted) pendingMetadataRead = null; }
        }
        await loadDeleted();
    }
    async function saveRecord(path, data, createdKind) {
        const epoch = renderEpoch, instance = dialogInstance;
        const resourceId = data.resourceId || state.resource.id;
        const result = await api(path, data);
        if (epoch !== renderEpoch || instance !== dialogInstance) return;
        let message;
        if (createdKind && result?.id) {
            const title = (createdKind === "account" ? data.title : data.product).trim();
            const destination = state.resource || state.licenseResources?.find(item => item.id === resourceId);
            if (destination) message = t("”{title}” har sparats i {resource}.", {title, resource:resourcePath(destination)});
            // Select the saved ID when a previous filter could hide it, even for duplicate names.
            // Only metadata is kept in memory. Never reveal or re-read the payload here.
            if (state.resource && (state.selectedHit || state.contentFilters[resourceId]?.trim())) {
                state.selectedHit = {kind:createdKind, id:result.id, title, created:true};
            } else if (state.view === "licenses") {
                const filters = state.licenseFilters;
                if (filters.selectedLicenseId || filters.search?.trim() || (filters.filter && filters.filter !== "all")) {
                    state.licenseFilters = {selectedLicenseId:result.id, selectedResourceId:resourceId,
                        previous:filters.selectedLicenseId ? filters.previous : filters};
                }
            }
        }
        await render();
        return message;
    }
    function secretDialog(secret) {
            let title, username, password, notes, profile,change,replacementEpoch=0;
            const replacing = () => !secret || change.value === "1";
            const body = dialog(secret ? t("Ändra konto") : t("Lägg till konto"), t("Spara"), async () => {
                const replace=replacing();
                if(replace&&!password.value.trim())throw new Error(t("Ange ett lösenord för ersättningen."));
                const data = { title: title.value, secretChange:replace?1:0,payload: replace?{ username: username.value, password: password.value, notes: notes.value }:null, ldapProfileId: profile?.value || null, revision: secret?.revision || 0 };
                return saveRecord(secret ? `/secrets/${secret.id}/update` : `/resources/${state.resource.id}/secrets`, data, secret ? null : "account");
            });
            hint(body, t("Resurs") + " · " + resourcePath(state.resource));
            if (secret && !has(2)) hint(body, t("Du saknar läsrätt. Metadata kan ändras med bevarade hemligheter. Om du väljer ersättning måste du ange alla hemliga värden som ska sparas."));
            hint(body, t("Du sparar inloggningsuppgifter i Valvra. Kontot i ursprungssystemet påverkas inte."));
            title = field(body, t("Kontotitel"), "text", secret?.title || "", true); title.maxLength = 200;
            if(secret) change=select(body,t("Lösenord och hemliga fält"),[["0",t("Behåll befintliga värden")],["1",t("Ersätt alla hemliga fält")]],"0");
            const replacement=node("div");body.append(replacement);
            let readSaved;
            const canReadSaved = () => replacing() && !username.value && !password.value && !notes.value;
            function replacementChanged() {
                replacementEpoch++;
                if (readSaved) readSaved.disabled = !canReadSaved();
            }
            if (secret && has(2)) {
                const help = node("p", t("Du kan läsa in sparade värden när alla tre fälten nedan är tomma. Läsningen loggas."), "hint");
                help.id = "read-saved-help";
                readSaved = button(t("Läs sparade värden för ersättning"), async () => {
                    if (!canReadSaved()) return;
                    const epoch = ++dialogEpoch, request = replacementEpoch;
                    const current = () => canDisplay(epoch) && request === replacementEpoch && canReadSaved();
                    const payload = await readDisclosure(`/secrets/${secret.id}/reveal`, {}, current);
                    if (!payload || !current()) return;
                    username.value = payload.username;
                    password.value = payload.password;
                    notes.value = payload.notes;
                    if (document.activeElement === readSaved) username.focus();
                    replacementChanged();
                    updateGenerator();
                    updateSecretSubmitState();
                });
                readSaved.setAttribute("aria-describedby", help.id);
                replacement.append(readSaved, help);
            }
            username = field(replacement, t("Användarnamn"), "text"); markSensitive(username); username.maxLength = 512;
            password = field(replacement, t("Lösenord"), "password","",true); password.maxLength = 65536;
            const generationStatus = node("p",undefined,"hint");
            generationStatus.setAttribute("role","status");
            const generate = button(t("Generera lösenord"), () => {
                const bytes = crypto.getRandomValues(new Uint8Array(24));
                password.value = Array.from(bytes, x => x.toString(16).padStart(2,"0")).join("");
                replacementChanged();
                updateGenerator(true);
                updateSecretSubmitState();
            });
            function updateGenerator(generated = false) {
                i18n.setText(generate,password.value ? t("Ersätt med genererat lösenord") : t("Generera lösenord"));
                i18n.setText(generationStatus, generated ? t("Ett nytt lösenord har genererats.") : "");
            }
            password.addEventListener("input",() => updateGenerator());
            replacement.append(generate,generationStatus);
            notes = field(replacement, t("Hemliga anteckningar"), "textarea"); notes.maxLength = 65536;
            const update = () => {
                const inactive = !replacing();
                replacement.hidden = inactive;
                username.value = password.value = notes.value = "";
                username.disabled = password.disabled = notes.disabled = generate.disabled = inactive;
                password.required = !inactive;
                replacementChanged();
                updateGenerator();
                const marker = password.labels?.[0]?.querySelectorAll("span")[1];
                if (marker) i18n.setText(marker, password.required ? t(" (obligatoriskt)") : "");
                updateSecretSubmitState();
            };
            change?.addEventListener("change",update);update();resetReplacement=()=>{if(secret){change.value="0";update();}updateGenerator();};
            [username,password,notes].forEach(input => input.addEventListener("input", replacementChanged));
            if(secret) hint(body,t("Metadata kan sparas utan att läsa lösenordet. Ersättning ändrar användarnamn, lösenord och anteckningar tillsammans; tomma frivilliga fält töms. Efter fokusförlust väljs bevarande igen."));
            if(state.profiles.length || secret?.ldapProfileId) {
                const profiles=state.profiles.map(x=>[x.id,x.name]);
                if(secret?.ldapProfileId && !state.profiles.some(x=>x.id===secret.ldapProfileId)) profiles.push([secret.ldapProfileId,t("Befintlig testprofil")]);
                profile=select(body,t("LDAP-testprofil"),[["",t("Ingen")],...profiles],secret?.ldapProfileId || "");
            }
    }
    function revealButton(label, reveal, item, version) {
        const source = actionButton("eye", label, () => reveal(item, version, source), "reveal-action");
        return source;
    }
    function disclosureGuard(source) {
        const epoch = ++dialogEpoch;
        return () => canDisplay(epoch) && (!source || source.isConnected);
    }
    async function readDisclosure(path, body, current) {
        try {
            const payload = await api(path, body);
            if (current()) return payload;
        } catch (error) {
            if (current()) throw error;
        }
    }
    async function revealSecret(secret, version, source) {
        const current = disclosureGuard(source);
        const payload = await readDisclosure(`/secrets/${secret.id}/reveal`, { version: version ?? null }, current);
        if (!payload || !current()) return;
        const body = dialog(secret.title + (version ? ` · version ${version}` : ""),undefined,undefined,version?{back:()=>historyDialog(secret)}:{});
        revealedDialog = true;
        [ [t("Användarnamn"), payload.username], [t("Lösenord"), payload.password], [t("Anteckningar"), payload.notes] ].forEach(([label, value]) => { const input = field(body, label, "textarea", value); input.readOnly = true; input.classList.add("secret-value"); });
        hint(body, t("Visningen är auditerad. Fälten töms automatiskt efter 30 sekunder eller när sidan tappar fokus."));
        revealCountdown(body);
    }
    function copyButton(secret, label = t("Kopiera"), context = secret.title) {
        let reset;
        const caption = node("span", label);
        function setLabel(text) {
            i18n.setText(caption, text);
            copy.setAttribute("aria-label", text + " · " + context);
        }
        const copy = button(undefined, async () => {
            clearTimeout(reset);
            setLabel(t("Kopierar…"));
            copy.setAttribute("aria-busy", "true");
            let copied = false;
            try {
                copied = await copySecret(secret, copy);
            } finally {
                copy.removeAttribute("aria-busy");
                setLabel(copied ? t("Kopierat") : label);
                if (copied) reset = setTimeout(() => setLabel(label), 2500);
            }
        },"copy-action");
        copy.append(icon("copy"), caption);
        copy.setAttribute("aria-label", label + " · " + context);
        return copy;
    }
    async function copySecret(secret, source) {
        const current = disclosureGuard(source);
        const feedback = $("copy-feedback");
        if (feedback) {
            feedback.textContent = "";
            $("dialog-error").textContent = "";
        }
        const payload = await readDisclosure(`/secrets/${secret.id}/reveal`, { copy: true }, current);
        if (!payload || !current()) return;
        try { await navigator.clipboard.writeText(payload.password); }
        catch {
            if (!current()) return;
            throw new Error(source && secret.kind === "account"
                ? t("Kunde inte kopiera till urklipp. Öppna kontot och välj Visa för att läsa lösenordet.")
                : t("Kunde inte kopiera till urklipp. Välj Visa för att läsa lösenordet."));
        }
        if (!current()) return;
        const message = t("Lösenordet har kopierats. Töm urklipp när du är klar.");
        if (feedback) feedback.textContent = message;
        else notice(message);
        return true;
    }
    function deleteSecret(secret) {
        const body = dialog(t("Ta bort konto"), t("Ta bort"), async () => {
            await api(`/secrets/${secret.id}/deleted`, {deleted:true, revision:secret.revision});
            await refreshAfterRemoval(secret.id);
            return t("Kontot finns under Resursåtgärder → Papperskorg.");
        });
        hint(body, t("Resurs") + " · " + resourcePath(state.resource));
        body.append(node("p", t("Flytta kontot ”{title}” till resursens papperskorg? Du kan återställa det där. Historiska versioner bevaras krypterade.", {title:secret.title})));
    }
    async function refreshAfterRemoval(id) {
        if (state.selectedHit?.id === id) {
            state.selectedHit = null;
            delete state.contentFilters[state.resource.id];
        }
        if (state.licenseFilters.selectedLicenseId === id) state.licenseFilters = state.licenseFilters.previous || {};
        await render();
    }
    function historyTable(body, versions, actionsFor) {
        if (!versions.length) {hint(body,t("Det finns inga sparade versioner.")); return;}
        const latest = versions.reduce((highest,item) => Math.max(highest,item.version),0);
        table(body,["Version",t("Datum"),t("Ändrad av"),t("Åtgärder")],versions.map(version => {
            const current = version.version === latest;
            const cell = node("div", undefined, "history-version");
            cell.append(node("strong",String(version.version)));
            if (current) cell.append(node("p",t("Aktuell version"),"badge"));
            return [cell,date(version.createdAt),versionCreator(version),actionsFor(version,current)];
        })).classList.add("mobile-records");
    }
    async function historyDialog(secret) {
        const loaded=await metadataDialog(t("Versionshistorik · ")+secret.title,()=>api(`/secrets/${secret.id}/versions`),()=>historyDialog(secret));if(!loaded)return;
        const {body,value:versions}=loaded;
        historyTable(body,versions,(version,current) => {
            const actions = node("div", undefined, "actions");
            if (has(2)) actions.append(revealButton(t("Visa"), revealSecret, secret, version.version));
            if (has(2) && has(4) && !current) actions.append(button(t("Återställ"), () => {
                const confirmation = dialog(t("Återställ tidigare version"), t("Återställ"), async () => { await api(`/secrets/${secret.id}/restore`, { version: version.version, revision: secret.revision }); await render(); },{back:()=>historyDialog(secret)});
                confirmation.append(node("p", t("Version {version} blir en ny aktuell version. Återställningen auditeras.", {version: version.version})));
            }));
            return actions;
        });
    }
    function ldapTest(secret) {
        const body = dialog(t("Testa sparat lösenord mot LDAP"), t("Genomför ett test"), async () => {
            const result = await api(`/secrets/${secret.id}/ldap-test`, {});
            const messages = [t("Autentiseringen lyckades."), t("Autentiseringen nekades. Lösenord, kontostatus eller policy kan vara orsaken."), t("Anslutningen kunde inte verifieras.")];
            return messages[result.result] || result.result;
        });
        body.append(node("p", t("Testet använder det aktuella sparade kontot och lösenordet. Ett misslyckat försök kan bidra till kontolåsning i AD.")));
        hint(body, t("Ett bind-försök utförs utan automatiska återförsök. Kontot kan testas högst en gång per fem minuter i denna tjänsteinstans."));
    }
    function directoryPicker(parent,options={}) {
        const picker = node("fieldset"); picker.append(node("legend", t("Mottagare"))); parent.append(picker); parent = picker;
        const controls = node("div", undefined, "directory-search");
        parent.append(controls);
        const type = controlGroup(controls);
        const kind = select(type, t("Typ"), [["0", t("Användare")], ["1", t("AD-grupp")]]);
        const query = field(controlGroup(controls), t("Sök i Active Directory"), "text");
        query.minLength = 2; query.maxLength = 128;
        const search = button(t("Sök"), runSearch, "", false);
        controls.append(search);
        const results = select(parent, t("Välj träff"), [["", t("Sök och välj en träff")]]); let subjects = [];
        const status = node("p", undefined, "hint"); status.setAttribute("role", "status"); parent.append(status);
        let searchEpoch = 0;
        const reset = () => {
            searchEpoch++; subjects = []; results.replaceChildren(node("option", t("Sök och välj en träff"))); results.options[0].value = "";
            i18n.setText(status,""); search.removeAttribute("aria-disabled"); results.removeAttribute("aria-busy");options.changed?.();
        };
        async function runSearch() {
            if (results.hasAttribute("aria-busy")) return;
            reset();
            const text = query.value.trim();
            if (text.length < 2 || text.length > 128) { status.textContent = t("Ange 2–128 tecken för katalogsökning."); query.focus(); return; }
            const epoch = searchEpoch;
            search.setAttribute("aria-disabled","true"); results.setAttribute("aria-busy", "true");
            status.textContent=t("Söker i katalogen…");
            try {
                const found = await api((options.searchPath||"/directory")+`?query=${encodeURIComponent(text)}&kind=${kind.value}`);
                if (epoch !== searchEpoch || !results.isConnected || !$("dialog").open) return;
                subjects = found;
                subjects.forEach(subject => { const o = node("option", friendlyAccount(subject.name,subject.samAccountName)); o.value = subject.id; results.append(o); });
                status.textContent = subjects.length ? subjects.length + t(" träffar. Välj en träff i listan.") : t("Inga träffar");
                if (document.activeElement === query || document.activeElement === search) (subjects.length ? results : query).focus();
            } catch (error) { if (epoch === searchEpoch && results.isConnected) status.textContent = error.message; }
            finally { if (epoch === searchEpoch) { search.removeAttribute("aria-disabled"); results.removeAttribute("aria-busy"); } }
        }
        query.addEventListener("input", reset); kind.addEventListener("change", reset);
        query.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); event.stopPropagation(); if (!search.disabled) safely(runSearch); } });
        results.addEventListener("change", () => { const subject = subjects.find(x => x.id === results.value); status.textContent = subject ? friendlyAccount(subject.name,subject.samAccountName) : "";options.changed?.(); });
        const pick = () => { const selected = subjects.find(x => x.id === results.value); if (!selected) throw new Error(t("Sök och välj en användare eller grupp först.")); return selected; };
        pick.onlyUsers = enabled => { if (enabled && kind.value !== "0") { kind.value = "0"; reset(); } kind.disabled = enabled; };
        if (options.usersOnly) { pick.onlyUsers(true); type.hidden = true; }
        const initialEpoch=searchEpoch;
        api((options.searchPath||"/directory")+"/active").then(people=>{
            if(initialEpoch!==searchEpoch||!results.isConnected||!$("dialog").open||kind.value!=="0")return;
            subjects=people;subjects.forEach(subject=>{const option=node("option",friendlyAccount(subject.name,subject.samAccountName));option.value=subject.id;results.append(option);});
            if (people.length) status.textContent=t("Tidigare aktiva användare. Sök i katalogen för att lägga till fler.");
        }).catch(()=>{if(initialEpoch===searchEpoch&&results.isConnected)status.textContent=t("Aktiva användare kunde inte läsas. Sök i katalogen.");});
        pick.clear=reset;
        pick.selected=()=>subjects.find(x=>x.id===results.value);
        return pick;
    }
    function identityLabel(access, row) {
        const subject = access.subjects?.find(x => x.provider === row.provider && x.id === row.subjectId && x.kind === row.subjectKind);
        const label = node("div");
        label.append(node("strong", friendlyAccount(subject?.name,subject?.samAccountName)), node("p", (row.subjectKind === 0 ? t("Användare") : t("AD-grupp")) + " · " + row.provider, "hint"));return label;
    }
    function accessSource(row, kind, target) {
        if (row.targetKind === kind && row.targetId === target.id) return node("span", t("Direkt"), "badge");
        const group = state.groups.find(x => x.id === row.targetId);
        const label = t("Ärvd från") + " " + (group ? groupPath(group.id).map(x => x.name).join(" / ") : row.targetId);
        return group ? routeLink(label, {view:"groups", groupId:group.id}) : node("span", label, "badge");
    }
    function grantValidity(grant, now = Date.now()) {
        if (grant.expiresAt && new Date(grant.expiresAt).getTime() <= now)
            return grant.startsAt
                ? t("Utgången · {start} till {end}", {start:date(grant.startsAt), end:date(grant.expiresAt)})
                : t("Utgången · upphörde {end}", {end:date(grant.expiresAt)});
        if (grant.startsAt && new Date(grant.startsAt).getTime() > now)
            return grant.expiresAt
                ? t("Schemalagd · {start} till {end}", {start:date(grant.startsAt), end:date(grant.expiresAt)})
                : t("Schemalagd · börjar {start}, utan slutdatum", {start:date(grant.startsAt)});
        if (grant.startsAt)
            return grant.expiresAt
                ? t("Aktiv · {start} till {end}", {start:date(grant.startsAt), end:date(grant.expiresAt)})
                : t("Aktiv · sedan {start}, utan slutdatum", {start:date(grant.startsAt)});
        return grant.expiresAt ? t("Aktiv · till {end}", {end:date(grant.expiresAt)}) : t("Aktiv · tills vidare");
    }
    async function accessDialog(kind, target, feedback, back) {
        const reopen = message => accessDialog(kind, target, message, back);
        const inheritedAction = row => {
            const source = state.groups.find(group => group.id === row.targetId);
            if (!source?.canManage) return node("span", t("Ändras i källgruppen"), "hint");
            const path = groupPath(source.id).map(group => group.name).join(" / ");
            return button(t("Hantera i {group}", {group:path}), () => accessDialog(0, source, undefined, () => reopen()));
        };
        const loaded = await metadataDialog(t("Behörigheter · ") + target.name,
            () => api(`/access/${kind}/${target.id}`), () => reopen(feedback), back);
        if (!loaded) return;
        const {body,value:access}=loaded;
        body.classList.add("permissions-overview");
        if (feedback) { const result = node("p", feedback, "notice"); result.setAttribute("role", "status"); body.append(result); }
        hint(body, t("Tilldelningar summeras. Ärvd åtkomst ändras på den överordnade gruppen. Ägare och behörighetsadministratörer kan tilldela sig själva läsrätt."));
        hint(body, t("Din effektiva innehållsåtkomst just nu: {rights}.", {rights:rights(access.effectivePermissions || 0) || t("Ingen") }));
        hint(body,t("Inloggad som {name}.",{name:friendlyAccount(state.session.displayName,state.session.samAccountName)}));
        const actions = node("div", undefined, "actions"); actions.append(button(t("+ Tilldela åtkomst"), () => grantDialog(kind, target, undefined, undefined, reopen),"primary"), button(t("+ Lägg till ägare"), () => ownerDialog(kind, target, reopen))); body.append(actions);
        const now = Date.now();
        const grants = node("section"), owners = node("section");
        body.append(grants, owners);
        grants.append(node("h3", t("Tilldelad åtkomst")));
        if (!access.grants.length) hint(grants, t("Inga direkta eller ärvda tilldelningar. Ägare och globala administratörer kan fortfarande hantera åtkomst."));
        else table(grants, [t("Identitet"), t("Rättigheter"), t("Giltighet"), t("Källa"), ""], access.grants.map(grant => {
            const direct = grant.targetKind === kind && grant.targetId === target.id;
            const controls=node("div",undefined,"actions");if(direct)controls.append(button(t("Ändra åtkomst"),()=>grantDialog(kind,target,grant,access,reopen)),button(t("Återkalla"),()=>confirmAccessRemoval("grants",grant,access,kind,target,reopen)));
            else controls.append(inheritedAction(grant));
            return [identityLabel(access, grant), rights(grant.permissions), grantValidity(grant, now), accessSource(grant, kind, target), controls];
        })).classList.add("mobile-records");
        owners.append(node("h3", t("Resursägare")));
        if (!access.owners.length) hint(owners, t("Inga resursägare är tilldelade."));
        else table(owners, [t("Identitet"), t("Källa"), ""], access.owners.map(owner => [identityLabel(access, owner), accessSource(owner, kind, target),
            owner.targetKind === kind && owner.targetId === target.id ? button(t("Ta bort ägare"), () => confirmAccessRemoval("owners", owner, access, kind, target, reopen)) : inheritedAction(owner)])).classList.add("mobile-records");
    }
    function confirmAccessRemoval(type, row, access, kind, target, reopen) {
        const back = () => reopen();
        const body = dialog(t(type === "grants" ? "Återkalla åtkomst" : "Ta bort ägare") + " · " + target.name, t(type === "grants" ? "Återkalla" : "Ta bort ägare"), async () => {
            await api(`/${type}/${row.id}/${type === "grants" ? "revoke" : "remove"}`, {}); await load();
        }, {back, afterSave:reopen});
        body.append(identityLabel(access, row));
        hint(body, t("Endast denna direkta tilldelning tas bort. Andra tilldelningar och gruppmedlemskap kan fortfarande ge åtkomst."));
        if (kind === 0) hint(body, t("Ändringen gäller även resurser och undergrupper som ärver denna tilldelning."));
    }
    function grantDialog(kind, target, existing, access, reopen) {
        let pick, metadata;
        const checks = [];
        const body = dialog(t(existing ? "Ändra åtkomst · " : "Tilldela åtkomst · ") + target.name, t(existing ? "Spara" : "Tilldela"), async () => {
            const subject = pick();
            const temp = temporary.value === "temporary";
            const permissions = selectedRights();
            if (!temp && !preset.value) throw new Error(t("Välj behörighet för tilldelningen utan slutdatum."));
            const startsAt = temporary.value !== "permanent"
                ? (existing?.startsAt && start.value === initialStart ? existing.startsAt : new Date(start.value).toISOString()) : null;
            const expiresAt = temp ? (existing?.expiresAt && expiry.value === initialExpiry ? existing.expiresAt : new Date(expiry.value).toISOString()) : null;
            if (temp && (!start.value || !expiry.value || new Date(expiresAt) <= new Date(startsAt))) throw new Error(t("Till måste vara efter Från."));
            await api(existing ? `/grants/${existing.id}/update` : "/grants", existing
                ? {permissions, startsAt, expiresAt, revision:existing.revision}
                : {targetKind:kind, targetId:target.id, subjectKind:subject.kind, provider:subject.provider, subjectId:subject.id, permissions, startsAt, expiresAt});
            await load();
        }, {back:() => reopen(), afterSave:reopen});
        if (existing) {
            body.append(identityLabel(access, existing));
            const resolved = access.subjects?.find(x => x.id === existing.subjectId && x.provider === existing.provider && x.kind === existing.subjectKind);
            const subject = {id:existing.subjectId, provider:existing.provider, kind:existing.subjectKind, name:resolved?.name || existing.subjectId, samAccountName:resolved?.samAccountName};
            pick = () => subject;
            pick.selected = pick;
            pick.onlyUsers = () => {};
        } else pick = directoryPicker(body, {changed:() => summary()});

        const choices = node("div", undefined, "grant-fields");
        body.append(choices);
        const temporary = select(controlGroup(choices), t("Giltighet"), [
            ["permanent", t("Tills vidare")],
            ...(existing?.startsAt && !existing.expiresAt ? [["scheduled", t("Från ett startdatum, utan slutdatum")]] : []),
            ...(!existing || existing.subjectKind === 0 ? [["temporary", t("Tillfällig läsrätt – endast användare")]] : [])
        ], existing?.expiresAt ? "temporary" : existing?.startsAt ? "scheduled" : "permanent");

        // Temporary read is a fixed override. Never overwrite the indefinite draft,
        // especially custom grants whose Metadata or Read bits may be absent.
        let indefinitePreset = existing?.expiresAt ? "" : existing ? "custom" : "1";
        const preset = select(controlGroup(choices), t("Behörighet"), [
            ...(existing?.expiresAt ? [["", t("Välj behörighet")]] : []),
            ["1", t("Endast se listan")], ["3", t("Läsa och kopiera")],
            ["7", t("Läsa och ändra")], ["custom", t("Anpassade rättigheter")]
        ], indefinitePreset);
        preset.required = true;
        const permissions = node("fieldset");
        permissions.append(node("legend", t("Rättigheter")));
        body.append(permissions);
        if (existing) {
            metadata = field(permissions, t("Visa innehållslistor (Metadata)"), "checkbox");
            metadata.checked = !!(existing.permissions & 1);
            metadata.addEventListener("change", summary);
        } else hint(permissions, t("Metadataåtkomst ingår alltid. Välj inga ytterligare rättigheter för endast metadata."));
        for (const [bit, label] of [[2,t("Läsa hemligheter")], [4,t("Ändra innehåll")], [8,t("Hantera behörigheter")], [16,t("Testa mot LDAP")]]) {
            const row = node("div", undefined, "check-row");
            const input = field(row, label, "checkbox");
            input.checked = !existing?.expiresAt && !!(existing?.permissions & bit);
            input.addEventListener("change", summary);
            checks.push({bit, input});
            permissions.append(row);
        }
        const times = node("div", undefined, "field-row");
        const localDate = value => new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
        const initialStart = localDate(existing?.startsAt ? new Date(existing.startsAt) : new Date());
        const initialExpiry = localDate(existing?.expiresAt ? new Date(existing.expiresAt) : new Date(Date.now() + 3600000));
        const start = field(controlGroup(times), t("Från"), "datetime-local", initialStart);
        const expiry = field(controlGroup(times), t("Till"), "datetime-local", initialExpiry);
        start.step = expiry.step = "1";
        start.addEventListener("input", summary);
        expiry.addEventListener("input", summary);
        body.append(times);

        const review = node("section", undefined, "grant-review");
        review.setAttribute("aria-label", t("Kontrollera tilldelningen"));
        const live = node("div");
        live.setAttribute("role", "status");
        live.setAttribute("aria-atomic", "true");
        review.append(node("h3", t("Kontrollera tilldelningen")), live);
        body.append(review);
        const path = groupPath(kind === 0 ? target.id : target.groupId).map(x => x.name).concat(kind === 1 ? [target.name] : []).join(" / ");
        if (kind === 0) hint(review, t("Tilldelningen gäller gruppen och dess ärvande undergrupper och resurser."));
        function selectedRights() {
            if (temporary.value === "temporary") return 3;
            if (!preset.value) return 0;
            return checks.reduce((bits, item) => item.input.checked ? bits | item.bit : bits, !metadata || metadata.checked ? 1 : 0);
        }
        function summary() {
            const subject = pick.selected();
            const bits = selectedRights();
            const duration = temporary.value === "permanent" ? t("Tills vidare")
                : date(start.value) + " – " + (temporary.value === "scheduled" ? t("Tills vidare") : date(expiry.value));
            const level = preset.value === "custom" ? rights(bits) || t("Ingen") : preset.selectedOptions[0].textContent;
            live.replaceChildren(
                node("p", subject ? friendlyAccount(subject.name, subject.samAccountName) + " · " + path : path),
                node("strong", level + " · " + duration)
            );
            if (!subject) hint(live, t("Sök och välj en användare eller grupp först."));
            if (!preset.value) hint(live, t("Välj behörighet för tilldelningen utan slutdatum."));
            else if (bits === 1) hint(live, t("Ger åtkomst till listan utan att ge läsrätt till lösenord eller licensnycklar."));
            else if (bits === 3) hint(live, t("Ger rätt att visa lösenord och licensnycklar samt kopiera lösenord."));
            else if (bits === 7) hint(live, t("Ger rätt att läsa och ändra innehåll samt kopiera lösenord."));
        }
        function updateValidity() {
            const temp = temporary.value === "temporary";
            pick.onlyUsers(temp);
            times.hidden = temporary.value === "permanent";
            start.required = !times.hidden;
            start.disabled = times.hidden;
            expiry.required = temp;
            expiry.disabled = expiry.hidden = expiry.labels[0].hidden = !temp;
            preset.disabled = temp;
            preset.value = temp ? "3" : indefinitePreset;
            permissions.hidden = preset.value !== "custom";
            summary();
        }
        preset.addEventListener("change", () => {
            indefinitePreset = preset.value;
            if (preset.value !== "custom") {
                if (metadata) metadata.checked = true;
                checks.forEach(({input, bit}) => { input.checked = !!(Number(preset.value) & bit); });
            }
            permissions.hidden = preset.value !== "custom";
            summary();
        });
        temporary.addEventListener("change", updateValidity);
        updateValidity();
        hint(body, t(existing ? "Befintliga rättigheter bevaras tills du ändrar dem. Tillfällig rätt stoppar framtida utlämning men kan inte återkalla ett redan kopierat lösenord." : "Metadataåtkomst ingår. Vid tillfällig rätt är Från och Till obligatoriska. Tillfällig rätt stoppar framtida utlämning men kan inte återkalla ett redan kopierat lösenord."));
    }
    function ownerDialog(kind, target, reopen) {
        let pick; const body = dialog(t("Lägg till ägare · ") + target.name, t("Lägg till ägare"), async () => { const subject = pick(); await api("/owners", { targetKind: kind, targetId: target.id, subjectKind: subject.kind, provider: subject.provider, subjectId: subject.id }); await load(); }, {back:() => reopen(), afterSave:reopen});
        pick = directoryPicker(body); hint(body, t("Ägaren får hantera åtkomst inom resursen eller gruppens underträd."));
    }
    function moveDialog(kind, target, selectedDestination) {
        let destination; const body = dialog(t("Flytta · ") + target.name);
        const excluded=kind===0 ? groupIds(target.id,true) : new Set();
        const destinations=sortedGroups(state.groups.filter(x=>x.canManage&&!excluded.has(x.id)&&x.id!==(kind===0 ? target.parentId : target.groupId)));
        destination = select(body, t("Ny resursgrupp"), [["",t("Välj grupp")],...destinations.map(x=>[x.id,groupPath(x.id).map(g=>g.name).join(" / ")+" · "+x.id])],selectedDestination || ""); destination.required=true;
        const source=kind===0 ? groupPath(target.id).map(x=>x.name).join(" / ") : groupPath(target.groupId).map(x=>x.name).join(" / ")+" / "+target.name;
        hint(body,t("Från: {path}",{path:source}));
        hint(body,t("Flytten ändrar vilka grupptilldelningar som ärvs. Förhandsgranska skillnaden innan du bekräftar."));
        if(!destinations.length){hint(body,t("Ingen annan tillåten destinationsgrupp finns."));return;}
        body.append(button(t("Förhandsgranska åtkomst"), async () => {
            if(!destination.reportValidity())return;
            const epoch = ++dialogEpoch;
            const selected = destination.value; const [before,preview] = await Promise.all([api(`/access/${kind}/${target.id}`),api(`/move/${kind}/${target.id}/preview`, { destinationGroupId: selected, revision: target.revision })]);
            if (!canDisplay(epoch)) return;
            const summary = dialog(t("Bekräfta flytt · ") + target.name, t("Flytta"), async () => { await api(`/move/${kind}/${target.id}`, { destinationGroupId: selected, revision: target.revision }); await load(); },{
                back:()=>moveDialog(kind,target,selected),
                afterSave:async message=>{if(kind===1&&state.view==="groups")await navigate(navigation.url({view:"groups",groupId:selected,resourceId:target.id}));notice(message);}
            });
            hint(summary,t("Från: {path}",{path:source})); hint(summary,t("Till: {path}",{path:groupPath(selected).map(x=>x.name).join(" / ")}));
            hint(summary, t("Följande tilldelningar blir tillämpliga efter flytten. För en grupp påverkas även dess underträd; direkta tilldelningar längre ned bevaras."));
            const subjects={subjects:[...(before.subjects||[]),...(preview.subjects||[])]};
            for(const [label,grants,owners] of [
                ["Tillkommer",preview.grants.filter(x=>!before.grants.some(y=>y.id===x.id)),preview.owners.filter(x=>!before.owners.some(y=>y.id===x.id))],
                ["Försvinner",before.grants.filter(x=>!preview.grants.some(y=>y.id===x.id)),before.owners.filter(x=>!preview.owners.some(y=>y.id===x.id))],
                ["Behålls",preview.grants.filter(x=>before.grants.some(y=>y.id===x.id)),preview.owners.filter(x=>before.owners.some(y=>y.id===x.id))]
            ]) {
                const section=node("section"); section.append(node("h3",t(label)));summary.append(section);
                if(!grants.length&&!owners.length)hint(section,t("Ingen"));
                else table(section,[t("Identitet"),t("Rättigheter"),t("Gäller till")],[...grants.map(x=>[identityLabel(subjects,x),rights(x.permissions),date(x.expiresAt)]),...owners.map(x=>[identityLabel(subjects,x),t("Ägare"),"—"])]);
            }
            hint(summary,t("Förhandsgranskningen visar tilldelningar. Gruppmedlemskap kan ge ytterligare åtkomst. Servern kontrollerar aktuella rättigheter vid flytten."));
        }, "primary"));
    }
    function expiryStatus(value, now) {
        if (!value) return "none";
        const end = Date.parse(value);
        if (end <= now) return "expired";
        return end < now + 30 * 86400000 ? "soon" : "later";
    }
    function licenseTable(parent, licenses, scoped, now = Date.now()) {
        if (!licenses.length) { empty(parent, t("Inga licenser ännu"), t((scoped?has(4):(state.licenseResources||state.resources).some(x=>(x.permissions&5)===5))?"Registrera programlicenser, platser och giltighetstid.":"Det finns inga licenser här ännu. En person med ändringsrätt kan lägga till dem.")); return; }
        table(parent, [t("Produkt"), t("Platser"), t("Giltig till"), t("Åtgärder")], licenses.map(license => {
            const resource = (state.licenseResources||state.resources).find(x => x.id === license.resourceId); const actions = node("div", undefined, "actions");
            if (resource?.permissions & 2) actions.append(revealButton(t("Visa nyckel"), revealLicense, license));
            const secondary=[];
            if (resource?.permissions & 4) secondary.push(button(t("Ändra"), () => licenseDialog(license)));
            secondary.push(button(t("Tilldelningar"), () => assignmentDialog(license, resource)),button(t("Historik"), () => licenseHistory(license, resource)));
            if (resource?.permissions & 4) secondary.push(button(t("Ta bort"), () => {
                const body = dialog(t("Ta bort licens · ") + license.product, t("Ta bort"), async () => { await api(`/licenses/${license.id}/deleted`, { deleted: true, revision: license.revision }); await refreshAfterRemoval(license.id);return t("Licensen finns i resursens papperskorg."); });
                hint(body,t("Resurs")+": "+(resource?resourcePath(resource):license.resourceId));
                hint(body,t("Tilldelade platser: {count}",{count:license.assignedSeats}));
                body.append(node("p", t("Licensen flyttas till resursens papperskorg. Tilldelningar bevaras för återställning.")));
                if(resource?.canOpenResource!==false)body.append(routeLink(t("Öppna resursen"),{view:"vault",resourceId:license.resourceId}));
            }, "danger"));
            actions.append(actionMenu(t("Fler åtgärder"),secondary,scoped ? license.product : license.product+" · "+(resource?.name||"")));
            const product = node("div", undefined, "license-product");
            product.append(node("strong", license.product));
            if (license.vendor) product.append(node("p", license.vendor, "hint"));
            if(!scoped&&resource?.canOpenResource===false)product.append(node("p",resource.path,"hint"));
            if(!scoped&&resource&&resource.canOpenResource!==false)product.append(routeLink(resourcePath(resource),{view:"vault",resourceId:resource.id}));
            const status = expiryStatus(license.expiresAt, now);
            const expiry = node("div", undefined, "license-expiry");
            expiry.append(node("span", status === "none" ? t("Utan slutdatum") : date(license.expiresAt)));
            if (status === "expired" || status === "soon")
                expiry.append(node("span", status === "expired" ? t("Utgången") : t("Förfaller inom 30 dagar"), status === "expired" ? "badge error" : "badge warn"));
            const seats = node("div", `${license.assignedSeats} / ${license.seats}`, "license-seats");
            if (license.seats > 0) {
                const usage = node("meter");
                usage.max = license.seats;
                usage.value = license.assignedSeats;
                usage.setAttribute("aria-hidden", "true");
                seats.append(usage);
            }
            return [product, seats, expiry, actions];
        })).classList.add("mobile-records");
    }
    async function licenseOverview() {
        const epoch = renderEpoch;
        const destinations = state.session.isLicenseAdministrator ? await api("/licenses/destinations") : state.resources;
        if (epoch !== renderEpoch) return;
        state.licenseResources = destinations;
        const writableResources = (state.licenseResources||state.resources).filter(x => (x.permissions & 5) === 5);
        heading(t("Licensöversikt"), t("Tilldelade platser och kommande utgångsdatum för dina synliga resurser."),
            writableResources.length ? [button(t("+ Lägg till licens"), () => licenseDialog(null,writableResources),"primary"),
                button(t("Papperskorg för licenser"),()=>licenseRecycleDialog(writableResources))] : []);
        if (state.licenseFilters.selectedLicenseId) {
            const {selectedLicenseId, selectedResourceId, previous} = state.licenseFilters;
            const selected = panel($("content"), t("Vald licens"), [button(t(previous ? "Tillbaka till filtrerade licenser" : "Visa alla licenser"), async () => {
                state.licenseFilters = previous || {};
                await render();
                if (state.view === "licenses") focusHeading();
            })]);
            const destination = state.licenseResources.find(resource => resource.id === selectedResourceId);
            if (destination) {
                const items = await api(`/resources/${selectedResourceId}/licenses`);
                if (epoch !== renderEpoch) return;
                const match = items.find(item => item.id === selectedLicenseId && item.resourceId === selectedResourceId);
                if (match) { licenseTable(selected, [match], false); return; }
            }
            hint(selected, t("Licensen är inte längre tillgänglig."));
            return;
        }
        const resume=state.licenseResume;state.licenseResume=null;
        const licenses=resume?.licenses.slice()||[];let offset=resume?.offset||0,hasMore=true,loadError;
        const seen = new Set(licenses.map(license => license.id));
        try{
            for(let page=0;page<100&&hasMore&&offset<20000;page++){
                const result=await api(`/licenses/overview?offset=${offset}`);if(epoch!==renderEpoch)return;
                for (const item of result.items) {
                    if (seen.has(item.id)) continue;
                    seen.add(item.id); licenses.push(item);
                }
                offset+=result.items.length;hasMore=result.hasMore;
                if(hasMore&&!result.items.length)throw new Error(t("Licensöversikten kunde inte läsas färdigt."));
            }
        }catch(error){if(epoch!==renderEpoch)return;if(!licenses.length)throw error;loadError=error.message;}
        if (epoch !== renderEpoch) return;
        if(hasMore){const partial=node("section",undefined,"notice error");partial.append(node("p",t("Ofullständig översikt: sammanfattningar, sökning och sortering gäller bara inlästa licenser.")));if(loadError){partial.append(node("p",loadError),button(t("Försök igen"),()=>{if(epoch!==renderEpoch)return;state.licenseResume={licenses,offset};return render();}));}else partial.append(routeLink(t("← Alla resurser"),{view:"vault"}));$("content").append(partial);}
        const snapshotTime = Date.now();
        const stats = node("div", undefined, "summary-grid"), toolbar = node("div", undefined, "toolbar license-toolbar");
        stats.setAttribute("role", "group");
        stats.setAttribute("aria-label", t("Licensfilter"));
        $("content").append(toolbar, stats);
        const search=field(controlGroup(toolbar),t("Sök licenser"),"search",state.licenseFilters.search||"");
        const sort=select(controlGroup(toolbar),t("Sortera"),[["product",t("Produkt")],["expiry",t("Giltig till")],["available",t("Lediga platser")],["resource",t("Resurs")]],state.licenseFilters.sort||"product");
        const count = node("p", undefined, "license-count"), results = node("div");
        count.setAttribute("role", "status");
        const section = panel($("content"), t("Programlicenser"), [count]);
        section.append(results);
        const groupsById = new Map(state.groups.map(group => [group.id, group]));
        const resourceNames = new Map(destinations.map(resource => [resource.id, resourcePath(resource, groupsById)]));
        const resourceName = license => resourceNames.get(license.resourceId) || "";
        let filter = state.licenseFilters.filter || "all";
        const summaries = [
            ["all", t("Alla licenser"), () => true],
            ["assigned", t("Med tilldelade platser"), license => license.assignedSeats > 0],
            ["full", t("Inga lediga platser"), license => license.assignedSeats >= license.seats],
            ["expiring", t("Utgångna eller förfaller inom 30 dagar"), license => ["expired","soon"].includes(expiryStatus(license.expiresAt, snapshotTime))]
        ].map(([value, label, matches]) => {
            const control = button(undefined, () => { filter = value; paint(); }, "summary-card");
            const number = node("strong");
            control.append(number, node("span", label));
            stats.append(control);
            return {value, label, matches, control, number};
        });
        function paint() {
            state.licenseFilters = {search:search.value, filter, sort:sort.value};
            const term = search.value.trim().toLocaleLowerCase(i18n.locale);
            const found = licenses.filter(x => [x.product, x.vendor, x.purchaseReference, resourceName(x)]
                .join(" ").toLocaleLowerCase(i18n.locale).includes(term));
            let visible = found;
            for (const {value, label, matches, control, number} of summaries) {
                const subset = found.filter(matches);
                if (filter === value) visible = subset;
                number.textContent = subset.length;
                control.setAttribute("aria-label", subset.length + " · " + label);
                control.setAttribute("aria-pressed", String(filter === value));
            }
            visible.sort((a,b)=>(sort.value==="expiry"?(a.expiresAt?Date.parse(a.expiresAt):Infinity)-(b.expiresAt?Date.parse(b.expiresAt):Infinity):sort.value==="available"?(a.seats-a.assignedSeats)-(b.seats-b.assignedSeats):sort.value==="resource"?resourceName(a).localeCompare(resourceName(b),i18n.locale):0)||a.product.localeCompare(b.product,i18n.locale)||a.id.localeCompare(b.id));
            const seats = visible.reduce((sum, license) => sum + license.assignedSeats, 0);
            count.textContent = t("{shown} av {total} licenser visas", {shown:visible.length, total:licenses.length})
                + " · " + t("Tilldelade platser: {count}", {count:seats});
            results.replaceChildren();
            if(!visible.length&&licenses.length)empty(results,t("Inga matchande licenser"),t("Ändra eller rensa filtren."));else licenseTable(results,visible,false,snapshotTime);
        }
        search.addEventListener("input", paint);
        sort.addEventListener("change", paint);
        toolbar.append(button(t("Rensa filter"), () => { search.value = ""; filter = "all"; paint(); search.focus(); }));
        paint();
    }
    function licenseRecycleDialog(destinations,selected=""){
        const body=dialog(t("Papperskorg för licenser"));
        if (!destinations.length) { hint(body,t("Du behöver Metadata och Ändra på en resurs för att se dess papperskorg.")); return; }
        const picker=select(body,t("Resurs"),[["",t("Välj en destinationsresurs")],...destinations.map(x=>[x.id,x.path||groupPath(x.groupId).map(g=>g.name).concat(x.name).join(" / ")])],selected || (destinations.length === 1 ? destinations[0].id : ""));
        const status=node("p",undefined,"hint"), results=node("div");
        status.setAttribute("role","status");body.append(status,results);
        let revision=0;
        async function loadDeleted() {
            const id=picker.value, request=++revision, epoch=dialogEpoch;
            results.replaceChildren();i18n.setText(status,"");
            if (!id) { pendingMetadataRead=null; return; }
            i18n.setText(status,t("Läser in…"));
            const retry = message => {
                i18n.setText(status,message);
                results.replaceChildren(button(t("Försök igen"),loadDeleted));
            };
            const interrupted = () => retry(t("Läsningen avbröts när sidan tappade fokus. Försök igen för att läsa aktuell metadata."));
            pendingMetadataRead=interrupted;
            let rows;
            try { rows=await api(`/resources/${id}/deleted-licenses`); }
            catch(error){if (request===revision && canDisplay(epoch)) retry(error.message);return;}
            finally{if(pendingMetadataRead===interrupted)pendingMetadataRead=null;}
            if(request!==revision || !canDisplay(epoch))return;
            i18n.setText(status,rows.length?t("Borttagna licenser: {count}",{count:rows.length}):t("Papperskorgen är tom."));
            if(!rows.length)return;
            table(results,[t("Produkt"),t("Platser"),t("Åtgärder")],rows.map(x=>[x.product,String(x.assignedSeats)+" / "+x.seats,button(t("Återställ"),()=>{
                const confirmation=dialog(t("Återställ borttagen licens"),t("Återställ"),async()=>{await api(`/licenses/${x.id}/deleted`,{deleted:false,revision:x.revision});await render();},{back:()=>licenseRecycleDialog(destinations,id)});
                hint(confirmation,x.product+" · "+(destinations.find(r=>r.id===id)?.path||destinations.find(r=>r.id===id)?.name||id));
            })])).classList.add("mobile-records");
        }
        picker.addEventListener("change",loadDeleted);
        loadDeleted();
    }
    function licenseDialog(license, writableResources) {
            const resourceId = license?.resourceId || state.resource?.id;
            const originalExpiry=license?.expiresAt||null,originalDate=originalExpiry?calendarDate(originalExpiry):"";
            let resourcePicker;
            let product, vendor, reference, seats, expiry, key, notes, change;
            const body = dialog(license ? t("Ändra licens") : t("Lägg till licens"), t(license?"Spara":"Lägg till licens"), async () => {
                const mode = license ? Number(change.value) : 1;
                if (mode === 1 && !key.value.trim()) throw new Error(t("Ange en ny licensnyckel eller välj att behålla eller tömma nyckeln."));
                return saveRecord(license ? `/licenses/${license.id}/update` : "/licenses", { resourceId: resourcePicker ? resourcePicker.value : resourceId, product: product.value, vendor: vendor.value, purchaseReference: reference.value,
                    seats: Number(seats.value), expiresAt: expiry.value===originalDate?originalExpiry:expiry.value ? new Date(expiry.value + "T23:59:59").toISOString() : null,
                    secretChange: mode, payload: mode === 1 ? { licenseKey: key.value, notes: notes.value } : null, revision: license?.revision || 0 }, license ? null : "license");
            });
            if (writableResources) { resourcePicker = select(body, t("Resurs"), [["",t("Välj en destinationsresurs")],...writableResources.map(x => [x.id,resourcePath(x)+" · "+x.id])],""); resourcePicker.required=true; }
            if (!writableResources) {
                const resource = (state.licenseResources || state.resources).find(item => item.id === resourceId);
                if (resource) {
                    const path = resourcePath(resource);
                    hint(body, t("Resurs") + " · " + path);
                }
            }
            product = field(body, t("Produkt"), "text", license?.product || "", true);
            const assigned = license?.assignedSeats ?? 0;
            seats = field(body, t("Antal platser"), "number", String(license?.seats || 1), true);
            seats.min = String(Math.max(1, assigned));
            seats.max = "1000000";
            if (license) {
                const help = node("p", t("{assigned} av {seats} tilldelade. Ange minst {minimum}.", {
                    assigned, seats:license.seats, minimum:seats.min
                }), "hint");
                help.id = "license-seat-help";
                seats.setAttribute("aria-describedby", help.id);
                body.append(help);
            }
            if(license)change = select(body, t("Licensnyckel och hemliga anteckningar"), [["0", t("Behåll befintliga värden")], ["1", t("Ersätt med nya värden")], ["2", t("Töm värdena uttryckligen")]], "0");
            key = field(body, t(license?"Ny licensnyckel":"Licensnyckel"), "password","",!license);
            notes = field(body, t(license?"Nya hemliga anteckningar":"Hemliga anteckningar"), "textarea"); key.maxLength = notes.maxLength = 65536;
            const commercial=node("details");commercial.append(node("summary",t("Leverantör, inköp och giltighet (valfritt)")));commercial.open=!!license;body.append(commercial);
            vendor = field(commercial, t("Leverantör"), "text", license?.vendor || "");
            reference = field(commercial, t("Inköpsreferens"), "text", license?.purchaseReference || "");
            expiry = field(commercial, t("Giltig till"), "date", originalDate);
            hint(commercial,t("Datum visas i din lokala tidszon. Oförändrat datum behåller den exakta giltighetstiden; ett nytt datum gäller till dagens slut i din tidszon."));
            if(license){
                const update = () => { key.value = notes.value = ""; key.disabled = notes.disabled = change.value !== "1"; key.required = change.value === "1";key.labels[0].textContent=t(change.value==="1"?"Ny licensnyckel (obligatoriskt)":"Ny licensnyckel"); updateSecretSubmitState(); };
                change.addEventListener("change", update); update();
                hint(body, t("Metadata kan ändras utan att läsa nyckeln. Ersättning och tömning skapar en ny krypterad version; tidigare värden bevaras i historiken."));
            }else hint(body,t("Licensnyckeln sparas krypterad. Läsrätt krävs för att visa den efteråt."));
    }
    async function revealLicense(license, version, source) {
        const current = disclosureGuard(source);
        const payload = await readDisclosure(`/licenses/${license.id}/reveal`, { version: version ?? null }, current);
        if (!payload || !current()) return;
        const body = dialog(t("Licensnyckel · ") + license.product + (version ? ` · version ${version}` : ""),undefined,undefined,version?{back:()=>licenseHistory(license,(state.licenseResources||state.resources).find(x=>x.id===license.resourceId))}:{});
        revealedDialog = true;
        const key = field(body, t("Licensnyckel"), "textarea", payload.licenseKey); key.readOnly = true;
        const notes = field(body, t("Anteckningar"), "textarea", payload.notes); notes.readOnly = true;
        hint(body, t("Visningen är auditerad. Fälten töms efter 30 sekunder eller när sidan tappar fokus."));revealCountdown(body);
    }
    function versionCreator(version){return node('strong',friendlyAccount(version.createdByName,version.samAccountName));}
    async function licenseHistory(license, resource) {
        const loaded=await metadataDialog(t("Versionshistorik · ")+license.product,()=>api(`/licenses/${license.id}/versions`),()=>licenseHistory(license,resource));if(!loaded)return;
        const {body,value:versions}=loaded;
        historyTable(body,versions,(version,current) => {
            const actions = node("div", undefined, "actions");
            if (resource?.permissions & 2) actions.append(revealButton(t("Visa"), revealLicense, license, version.version));
            if ((resource?.permissions & 6) === 6 && !current) actions.append(button(t("Återställ"), () => {
                const confirmation = dialog(t("Återställ licensversion"), t("Återställ"), async () => { await api(`/licenses/${license.id}/restore`, { version: version.version, revision: license.revision }); await render(); },{back:()=>licenseHistory(license,resource)});
                hint(confirmation, t("Version {version} sparas som en ny version. Nuvarande metadata behålls.", {version: version.version}));
            }));
            return actions;
        });
    }
    async function assignmentDialog(license, resource,feedback) {
        resource=(state.licenseResources||state.resources).find(x=>x.id===license.resourceId);
        const loaded=await metadataDialog(t("Tilldelningar · ")+license.product,async()=>{
            const [rows,licenses]=await Promise.all([api(`/licenses/${license.id}/assignments`),api(`/resources/${license.resourceId}/licenses`)]);
            const current=licenses.find(x=>x.id===license.id);if(!current)throw new Error(t("Licensen är inte tillgänglig."));return{rows,current};
        },()=>assignmentDialog(license,resource));if(!loaded)return;
        const {body,value:{rows:assignments,current}}=loaded;license=current;
        const assigned=assignments.reduce((sum,x)=>sum+x.seats,0),available=Math.max(0,license.seats-assigned);
        if(feedback){const result=node("p",feedback,"notice");result.setAttribute("role","status");body.append(result);}
        hint(body, t("{assigned} av {seats} platser tilldelade.", {assigned,seats:license.seats}));
        const returnToOverview=()=>assignmentDialog(license,resource);
        if (resource?.permissions & 4) {const add=button(t("+ Tilldela platser"), () => {
            let mode, pick, target, seats; const form = dialog(t("Tilldela licensplatser"), t("Tilldela platser"), async () => {
                if(mode.value==="resource"&&!target.value)throw new Error(t("Välj en destinationsresurs"));
                const subject = mode.value === "user" ? pick() : null;
                await api("/assignments", { licenseId: license.id, resourceId: mode.value === "resource" ? target.value : null,
                    userProvider: subject?.provider || null, userId: subject?.id || null, seats: Number(seats.value) }); await load();
            },{back:returnToOverview,afterSave:message=>assignmentDialog(license,resource,message)});
            hint(form,license.product+" · "+(resource?(resource.path||groupPath(resource.groupId).map(g=>g.name).concat(resource.name).join(" / ")):""));
            hint(form,t("{available} platser tillgängliga.",{available}));
            mode = select(form, t("Tilldela till"), [["user", t("Användare")], ["resource", t("Resurs")]]);
            const users = node("div"); pick = directoryPicker(users,{searchPath:`/licenses/${license.id}/people`,usersOnly:true});form.append(users);
            const resources = node("div"); target = select(resources, t("Resurs"), [["",t("Välj en destinationsresurs")],...(state.licenseResources||state.resources).filter(x=>x.permissions&1).map(x=>[x.id,resourcePath(x)+" · "+x.id])],"");form.append(resources);resources.hidden=true;target.disabled=true;
            mode.addEventListener("change",()=>{pick.clear();target.value="";users.hidden=mode.value!=="user";users.querySelector("fieldset").disabled=users.hidden;resources.hidden=mode.value!=="resource";target.disabled=mode.value!=="resource";target.required=!target.disabled;});
            seats = field(form, t("Antal platser"), "number", "1", true); seats.min = "1"; seats.max = String(available);
        });add.disabled=!available;body.append(add);if(!available)hint(body,t("Alla platser är tilldelade. Återta en tilldelning innan du lägger till en ny."));}
        table(body, [t("Tilldelad till"), t("Platser"), t("Datum"), ""], assignments.map(x => {
            const target=(state.licenseResources||state.resources).find(r=>r.id===x.resourceId),label=x.destinationExcluded?t("Undantagen destination"):x.userId?friendlyAccount(x.userName,x.samAccountName):(target?(target.path||groupPath(target.groupId).map(g=>g.name).concat(target.name).join(" / ")):t("Okänd resurs"));
            const identity=node("div");identity.append(node("strong",label));
            return[identity,String(x.seats),date(x.createdAt),!x.destinationExcluded&&(resource?.permissions&4)?button(t("Återta platser"),()=>{
                const confirmation=dialog(t("Bekräfta återtagning"),t("Återta platser"),async()=>{await api(`/assignments/${x.id}/remove`,{});await load();},{back:returnToOverview,afterSave:message=>assignmentDialog(license,resource,message)});
                hint(confirmation,t("Återta {seats} platser från {recipient}?",{seats:x.seats,recipient:label}));
            },"danger"):""];
        })).classList.add("mobile-records");if(!assignments.length)hint(body,t("Inga tilldelningar ännu."));
    }
    function auditScopeLabel(view) {
        if (!view.signatureValid) return t("Auditkontext kan inte verifieras.");
        const scope = view.event?.scope;
        if (!scope) return t("Tjänsteövergripande / äldre händelse");
        if (!Array.isArray(scope.groupPath) || !scope.groupPath.length) return t("Auditkontext kan inte verifieras.");
        return [scope.resourceName, scope.groupPath[0]?.name].filter(x => typeof x === "string" && x.length).join(" · ");
    }
    async function auditPage() {
        const epoch = renderEpoch;
        heading(t("Auditlogg"), t("Signerade händelser i separat databas. Tider visas i din lokala tidszon."));
        let targets = { resources: [], groups: [] }, targetsUnavailable = false;
        try { targets = await api("/audit/targets"); }
        catch { targetsUnavailable = true; }
        if (epoch !== renderEpoch) return;
        const form = node("form"), toolbar = node("div", undefined, "audit-filters");
        const advanced=node("details");advanced.append(node("summary",t("Avancerade filter")));const technicalFilters=node("div",undefined,"audit-filters");advanced.append(technicalFilters);
        const filter = (label, type, parent=toolbar) => { const group = node("div"); parent.append(group); return field(group, label, type); };
        const from = filter(t("Från"), "datetime-local"), to = filter(t("Till (exklusive)"), "datetime-local");
        const actor = filter(t("Aktörens ID"), "text",technicalFilters), action = filter(t("Operation"), "text",technicalFilters);
        form.append(toolbar,advanced); $("content").append(form);
        actor.hidden=true;actor.labels[0].hidden=true;
        const actorChoices=targets.actors||[],actionChoices=targets.actions||[];
        const actorChoice=select(controlGroup(toolbar),t("Person eller tjänst"),[["",t("Välj registrerad aktör")],...actorChoices.map((x,index)=>[String(index+1),friendlyAccount(x.name,x.samAccountName)])]);
        const operationChoice=select(controlGroup(toolbar),t("Åtgärd"),[["",t("Välj registrerad operation")],...actionChoices.map(code=>[code,auditActionLabel(code)])]);
        actorChoice.disabled=operationChoice.disabled=targetsUnavailable;
        hint(advanced,t("Aktörslistan visar högst 100 registrerade aktörer med deras aktuella katalognamn. Du kan ange en operationskod här."));
        const targetFilter = (label, options) => {
            const names = new Map(); options.forEach(x => names.set(x.name, (names.get(x.name) || 0) + 1));
            const group = node("div"); toolbar.append(group);
            return select(group, label, [["", t("Alla")], ...options.map(x => [x.id, names.get(x.name) > 1 ? x.name + " · " + x.id : x.name])]);
        };
        const resource = targetFilter(t("Resurs"), targets.resources), group = targetFilter(t("Resursgrupp"), targets.groups);
        resource.disabled = group.disabled = targetsUnavailable;
        if (targetsUnavailable) hint(toolbar, t("Filterval kunde inte läsas. Auditlistan kan fortfarande visas."));
        if (targets.invalidEventCount > 0) hint(toolbar, t("Korrupta auditrader har upptäckts. Filtervalen använder endast verifierade händelser."));
        const tree = node("div", undefined, "check-row"); toolbar.append(tree);
        const descendants = field(tree, t("Inkludera undergrupper"), "checkbox"); descendants.checked = true;
        hint(toolbar, t("Filtren använder tillhörigheten när händelsen registrerades. Även borttagna resurser och grupper kan väljas."));
        const saved = state.auditFilters;
        for (const [name, input] of Object.entries({from, to, actor, action, resource, group})) input.value = saved[name] || "";
        descendants.checked = saved.descendants !== false;
        let actorProvider=saved.actorProvider||"";
        const read=()=>({from:from.value,to:to.value,actor:actor.value,actorProvider,action:action.value,resource:resource.value,group:group.value,descendants:descendants.checked});
        let applied=saved.applied?{...saved.applied}:{...read(),offset:saved.offset||0},paintEpoch=0,hasResults=false,rowCount=0;
        const selectedActor=actorChoices.findIndex(x=>x.id===actor.value&&x.provider===actorProvider);
        actorChoice.value=selectedActor<0?"":String(selectedActor+1);operationChoice.value=action.value;
        advanced.open=!!(actor.value&&selectedActor<0||action.value&&!actionChoices.includes(action.value));
        const eventActions=node("div",undefined,"actions");
        const panelNode = panel($("content"), t("Händelser"),[eventActions]); const results = node("div"),failure=node("div"),dirty=node("p",undefined,"hint");panelNode.append(dirty,results,failure);
        const remember=()=>{state.auditFilters={...read(),offset:applied.offset,applied:{...applied}};dirty.textContent=t("Ändrade filter är inte tillämpade. Listan och exporten använder senast tillämpade filter.");
            dirty.hidden=Object.entries(read()).every(([key,value])=>applied[key]===value);};
        actor.addEventListener("input",()=>{actorProvider="";actorChoice.value="";remember();});
        action.addEventListener("input",()=>{operationChoice.value=action.value;remember();});
        actorChoice.addEventListener("change",()=>{const selected=actorChoices[Number(actorChoice.value)-1];actor.value=selected?.id||"";actorProvider=selected?.provider||"";remember();});
        operationChoice.addEventListener("change",()=>{action.value=operationChoice.value;remember();});
        [from,to,resource,group,descendants].forEach(input=>{input.addEventListener("input",remember);input.addEventListener("change",remember);});
        const count = node("p", undefined, "hint"); count.setAttribute("role", "status"); count.tabIndex=-1; panelNode.insertBefore(count,results);
        const snapshotInfo=node("p",undefined,"hint");panelNode.insertBefore(snapshotInfo,results);
        hint(panelNode,t("En ändring kan ha flera auditrader: begäran och genomförande är steg i samma operation, inte två genomförda ändringar. En begäran bevisar inte att ändringen slutfördes. Jämför operations-ID i detaljer; andra steg kan ligga utanför sidan eller filtret."));
        function query(value) { const params = new URLSearchParams({offset:value.offset});if(value.snapshotId)params.set("snapshotId",value.snapshotId);if(value.from)params.set("from",new Date(value.from).toISOString());if(value.to)params.set("to",new Date(value.to).toISOString());if(value.actor)params.set("actorId",value.actor);if(value.actorProvider)params.set("actorProvider",value.actorProvider);if(value.action)params.set("action",value.action);if(value.resource)params.set("resourceId",value.resource);if(value.group){params.set("groupId",value.group);params.set("includeSubgroups",String(value.descendants));}return params.toString(); }
        const availability=busy=>{previous.disabled=busy||!hasResults||applied.offset===0;next.disabled=busy||!hasResults||rowCount<200||applied.offset>=1000000;exportPage.disabled=busy||!hasResults||!applied.snapshotId;clearFilters.disabled=apply.disabled=refreshAudit.disabled=busy;};
        function retireView(text, expiredFilters) {
            paintEpoch++;
            const message = node("p", text);
            message.setAttribute("role", "alert");
            if (expiredFilters) {
                state.auditFilters = {...read(), offset:0, applied:{...expiredFilters, snapshotId:undefined, offset:0}};
                const unavailable = node("button", t("Exportera denna sida"), "button");
                unavailable.disabled = true;
                $("content").replaceChildren(message, button(t("Hämta senaste händelser"), render), unavailable);
            } else {
                state.auditFilters = {};
                $("content").replaceChildren(message, button(t("Försök igen"), start));
            }
            message.tabIndex = -1;
            message.focus();
        }
        const accessChanged = () => retireView(t("Åtkomsten till auditvyn kunde inte verifieras. Kontrollera din session igen."));
        const paint = async requested => {
            const requestEpoch = ++paintEpoch;availability(true);failure.replaceChildren();results.setAttribute("aria-busy","true");count.textContent=t("Läser in…");
            try {
            const events = await api("/audit?" + query(requested)); if (epoch !== renderEpoch || requestEpoch !== paintEpoch) return;
            applied={...requested,snapshotId:events.snapshotId||requested.snapshotId};hasResults=true;rowCount=events.length;remember();results.replaceChildren();
            snapshotInfo.textContent=events.capturedAt?t("Auditvy från {captured}, giltig till {expires}. Signaturer verifierades när vyn lästes. Välj ”Hämta senaste händelser” för att uppdatera.",{captured:date(events.capturedAt),expires:date(events.expiresAt)}):t("Auditvyn saknar en stabil ögonblicksbild. Uppdatera innan export.");
            count.textContent = events.length + t(" händelser visas på sida ") + (applied.offset / 200 + 1) + ".";
            if (!events.length) { empty(results, t("Inga händelser"), t("Ändra filtret eller gå till föregående sida.")); return; }
            table(results, [t("Tid"), t("Aktör"), t("Operation"), t("Resurs / resursgrupp"), t("Resultat"), t("Verifiering"),t("Tekniska detaljer")], events.map(x => {
                const actor=x.signatureValid?actorChoices.find(a=>a.id===x.event.actorId&&a.provider===x.event.actorProvider):null;
                const outcome=node("div"),phases={0:"Händelse",1:"Begäran",2:"Genomförd",3:"Misslyckad",Event:"Händelse",Intent:"Begäran",Committed:"Genomförd",Failed:"Misslyckad"};
                const outcomes={Requested:"Begärd",Committed:"Bekräftad ändring",CommitUncertain:"Kan ha sparats. Kontrollera destinationen före ett nytt försök.",Success:"Lyckades",Denied:"Nekad",Failed:"Misslyckad",InvalidSignature:"Ogiltig signatur"};
                outcome.append(node("strong",x.signatureValid?t(Object.hasOwn(phases,x.event.phase)?phases[x.event.phase]:"Händelse"):t("Ej verifierat")));if(x.signatureValid)outcome.append(node("p",t(Object.hasOwn(outcomes,x.event.outcome)?outcomes[x.event.outcome]:x.event.outcome),"hint"));
                const details=node("details");details.append(node("summary",t("Tekniska detaljer")));
                const facts=[["ID",x.event.id],[t("Operations-ID"),x.event.operationId],[t("Korrelations-ID"),x.event.correlationId],[t("Aktör"),friendlyAccount(actor?.name,actor?.samAccountName)],[t("Operation"),x.event.action],[t("Steg"),x.event.phase],[t("Resultat"),x.event.outcome]];
                facts.forEach(([label,value])=>details.append(node("p",label+": "+String(value??"—"),"audit-id")));
                return [date(x.event.timestamp),node("span",friendlyAccount(actor?.name,actor?.samAccountName)),auditActionLabel(x.event.action),auditScopeLabel(x),outcome,node("span",x.signatureValid?t("Giltig signatur"):t("Ogiltig signatur"),"badge"+(x.signatureValid?"":" error")),details];
            })).classList.add("mobile-records", "audit-events");
            } catch (error) {
                if (epoch !== renderEpoch || requestEpoch !== paintEpoch) return;
                if (error.status === 401 || error.status === 403) { accessChanged(); return; }
                if (error.status === 409) { retireView(error.message, requested); return; }
                count.textContent = hasResults ? t("Tidigare resultat visas. Uppdateringen misslyckades.") : t("Inga resultat har lästs ännu.");
                failure.append(node("p", error.message), button(t("Försök igen"), () => paint(requested)));
            }
            finally{if(epoch===renderEpoch&&requestEpoch===paintEpoch){results.removeAttribute("aria-busy");availability(false);}}
        };
        const filterActions = node("div", undefined, "actions audit-filter-actions"); form.append(filterActions);
        const apply = node("button",t("Filtrera"),"button primary"); apply.type="submit";
        form.addEventListener("submit",event=>{
            event.preventDefault();
            if (apply.disabled) return;
            if(from.value && to.value && new Date(from.value)>=new Date(to.value)){
                to.setCustomValidity(String(t("Sluttiden måste vara efter starttiden.")));
                to.focus();to.reportValidity();to.setCustomValidity("");return;
            }
            safely(()=>paint({...read(),offset:0}));
        });
        const exportPage=button(t("Exportera denna sida"), async () => {
            const requestEpoch = paintEpoch;
            const current = () => epoch === renderEpoch && requestEpoch === paintEpoch;
            try {
                const response = await fetch("/api/audit/export?" + query(applied), {
                    mode: "same-origin", redirect: "error", credentials: "same-origin", cache: "no-store",
                    headers: {"Accept": "application/json", "X-Valvra-Language": i18n.language, "X-CSRF-TOKEN": state.session.csrfToken}
                });
                if (!current()) return;
                if (response.status === 401 || response.status === 403) { accessChanged(); return; }
                if (response.status === 409) {
                    retireView(t("Auditvyn har löpt ut. Läs aktuella händelser innan du fortsätter."), applied);
                    return;
                }
                const mediaType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
                if (!response.ok || mediaType !== "application/json") throw new Error(t("Auditexporten misslyckades."));
                const data = await response.blob();
                if (!current()) return;
                const url = URL.createObjectURL(data);
                try {
                    const link = node("a"); link.href = url; link.download = "valvra-audit.json"; link.click();
                } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
            } catch (error) {
                if (current()) throw error instanceof TypeError ? new Error(t("Auditexporten misslyckades.")) : error;
            }
        });const refreshAudit=button(t("Hämta senaste händelser"),()=>paint({...applied,snapshotId:undefined,offset:0}));
        const clearFilters=button(t("Rensa filter"),()=>{
            for(const input of [from,to,actor,actorChoice,action,operationChoice,resource,group]) input.value="";
            actorProvider=""; descendants.checked=true; remember();
            return paint({...read(),offset:0});
        });
        filterActions.append(apply,clearFilters);
        eventActions.append(refreshAudit,exportPage);
        async function changePage(offset,opener){
            await paint({...applied,offset});
            if(epoch===renderEpoch && applied.offset===offset && (document.activeElement===document.body || document.activeElement===opener)) count.focus();
        }
        const previous=button(t("← Föregående"),()=>changePage(Math.max(0,applied.offset-200),previous)),next=button(t("Nästa →"),()=>changePage(applied.offset+200,next));
        const paging = node("div", undefined, "actions");paging.append(previous,next);$("content").append(paging);await paint(applied);
    }
    function auditActionLabel(code){const labels={"Access.Update":"Ändra åtkomst","Access.Exclude":"Undanta åtkomst","Access.Restore":"Återställ åtkomst","Group.Delete":"Ta bort resursgrupp","Resource.Delete":"Ta bort resurs","Owner.Add":"Lägg till ägare","Owner.Remove":"Ta bort ägare","GlobalRoles.Update":"Ändra globala roller","Secret.Undelete":"Återställ borttaget lösenord","License.Delete":"Ta bort licens","License.Undelete":"Återställ borttagen licens","Group.Create":"Skapa resursgrupp","Group.Rename":"Byt namn på resursgrupp","Group.Move":"Flytta resursgrupp","Resource.Create":"Skapa resurs","Resource.Rename":"Byt namn på resurs","Resource.Move":"Flytta resurs","Session.Identified":"Verifiera inloggning","Secret.Create":"Skapa lösenord","Secret.Update":"Ändra lösenord","Secret.Reveal":"Visa lösenord","Secret.Copy":"Kopiera lösenord","Secret.Delete":"Ta bort lösenord","Secret.RestoreRead":"Läs version för återställning","License.Create":"Lägg till licens","License.Update":"Ändra licens","License.Reveal":"Visa licensnyckel","License.Assign":"Tilldela licensplatser","License.Unassign":"Ta bort platstilldelning","Access.Grant":"Tilldela behörighet","Access.Revoke":"Återkalla behörighet","Access.Denied":"Åtkomst nekad","Audit.Export":"Exportera auditlogg"};return Object.hasOwn(labels,code)?t(labels[code]):code;}
    document.querySelectorAll("[data-view],.brand").forEach(link => bindRouteLink(link));
    window.addEventListener("resize",()=>closeActionMenu?.());
    // Scrolling a menu trigger into view can dispatch a delayed scroll after it
    // opens. Re-anchor the popup instead of closing it during that interaction.
    window.addEventListener("scroll",event=>{
        if(!actionMenuElement||event.target.closest?.(".action-menu-popup"))return;
        const trigger=actionMenuElement.querySelector("button"),menu=actionMenuElement.querySelector(".action-menu-popup");
        const rect=trigger.getBoundingClientRect(),size=menu.getBoundingClientRect();
        if(rect.bottom<0||rect.top>window.innerHeight){closeActionMenu?.();return;}
        menu.style.left=Math.max(8,Math.min(rect.right-size.width,window.innerWidth-size.width-8))+"px";
        menu.style.top=Math.max(8,rect.bottom+size.height+8<=window.innerHeight?rect.bottom+4:rect.top-size.height-4)+"px";
    },true);
    document.addEventListener("pointerdown",event=>{if(actionMenuElement&&!actionMenuElement.contains(event.target))closeActionMenu?.();});
    window.addEventListener("popstate", () => {
        if (routeReady && window.location.pathname !== activePath) safely(() => navigate(window.location.pathname, { traversal: true }));
    });
    document.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) ||
            event.key.toLowerCase() !== "k" || $("dialog").open || actionMenuElement) return;
        const search = document.querySelector(".vault-search input");
        if (!search || event.target !== search && event.target.closest?.("input,textarea,select,[contenteditable]")) return;
        event.preventDefault();
        search.focus();
        search.select();
    });
    $("close-dialog").addEventListener("click", dismissDialog); $("dialog").addEventListener("cancel", event => { event.preventDefault(); dismissDialog(); });
    $("dialog").addEventListener("keydown", event => {
        if (event.key !== "Tab") return;
        const controls = Array.from($("dialog").querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex="0"]'))
            .filter(x => !x.matches(":disabled,[tabindex='-1']") && x.getClientRects().length);
        const first = controls[0], last = controls[controls.length - 1];
        if (!first) return;
        if (event.shiftKey && (document.activeElement === first || document.activeElement === $("dialog-title"))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    $("dialog-form").addEventListener("invalid", event => { event.target.setAttribute("aria-invalid", "true"); i18n.setText($("dialog-error"), t("Kontrollera fältet ”{field}”. {reason}", {field: event.target.labels[0].textContent, reason: i18n.validation(event.target)})); }, true);
    document.addEventListener("valvra:languagechange", () => safely(async () => {
        if (!routeReady || $("dialog").open) return;
        await render();
    }));
    $("refresh").disabled = true;
    $("refresh").addEventListener("click", () => safely(refreshView));
    window.addEventListener("blur", protectFocusLoss);
    document.addEventListener("visibilitychange", () => { if (document.hidden) protectFocusLoss(); });
    window.addEventListener("pagehide", event => {
        renderEpoch++;
        closeDialog();
        if (event.persisted) document.documentElement.hidden = true;
    });
    window.addEventListener("pageshow", event => { if (event.persisted) window.location.reload(); });
    ["pointerdown", "keydown"].forEach(type => document.addEventListener(type, () => lastActivity = Date.now()));
    setInterval(() => { if (Date.now() - lastActivity > 300000) protectFocusLoss(); }, 10000);
    async function refreshSession() {
        state.session = await api("/session"); i18n.setText($("identity"), friendlyAccount(state.session.displayName,state.session.samAccountName));
        $("audit-nav").hidden = !state.session.isAuditor;
        if ($("settings-nav")) $("settings-nav").hidden = !state.session.isAccessAdministrator && !state.session.isSystemAdministrator;
        if (routeReady) resolveRoute(navigation.parse(window.location.pathname));
    }
    async function start() {
        // The audit view also uses this path to reverify a session after access changes.
        if (starting) return;
        starting = true;
        $("refresh").disabled = true;
        clearNotice();
        try {
            await i18n.ready;
            const progress = node("p", t("Läser in…"));
            progress.setAttribute("role", "status");
            $("content").replaceChildren(progress);
            $("content").setAttribute("aria-busy", "true");
            await refreshSession();
            await load();
        } catch (error) {
            heading(t("Vyn kunde inte läsas"), t("Försök igen för att kontrollera din session och läsa aktuell metadata."));
            $("content").replaceChildren(node("p", error.message), button(t("Försök igen"), start, "primary"));
            $("content").removeAttribute("aria-busy");
        } finally {
            starting = false;
            $("refresh").disabled = false;
        }
    }
    safely(async () => { await i18n.ready; await start(); });
})();
