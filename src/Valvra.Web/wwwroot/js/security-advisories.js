"use strict";
(() => {
    const t = window.ValvraI18n.message;
    const targets = {
        Vault: t("Valvdatabas"), Audit: t("Auditdatabas"), AuditWriter: t("Audit – skrivning"), AuditReader: t("Audit – läsning"),
        Encryption: t("Krypteringscertifikat"), AuditSigning: t("Auditcertifikat"), Integrity: t("Integritetscertifikat"), Certificates: t("Certifikat")
    };
    const critical = t("Kritiskt"), warning = t("Varning"), unknown = t("Ej verifierat");
    const advice = {
        TrustServerCertificate: [warning, t("SQL-serverns identitet verifieras inte"),
            t("Trafiken är krypterad, men en annan server kan utge sig för att vara den rätta. Använd ett betrott certifikat för serverns DNS-namn och avmarkera Trust server certificate.")],
        StoredDatabasePassword: [warning, t("Databaslösenord sparas i konfigurationen"),
            t("Lösenordet skyddas med Windows DPAPI men behöver hanteras och bytas separat. Använd integrerad autentisering om miljön stöder det. Annars bör du begränsa åtkomsten till konfigurationen och planera lösenordsbyten.")],
        StoredWindowsPassword: [warning, t("Auditläsarens Windows-lösenord sparas"),
            t("Valvra behöver kunna dekryptera lösenordet för att läsa auditloggen. Använd tjänstekontot om det har rätt läsbehörighet. Skydda annars konfigurationen och planera lösenordsbyten.")],
        CertificateExpiring: [warning, t("Aktivt certifikat förfaller inom 30 dagar"),
            t("Utgångna certifikat kan avbryta driften. Planera byte i tid och behåll äldre nycklar för historik och återställning.")],
        CertificateInvalid: [critical, t("Aktivt certifikat är utgånget eller ännu inte giltigt"),
            t("Kryptering eller signering kan misslyckas. Kontrollera serverns klocka och certifikatets giltighetstid. Planera vid behov ett säkert byte.")],
        CertificateMissing: [critical, t("Aktivt certifikat saknas eller kan inte identifieras entydigt"),
            t("Valvra kan sakna rätt nyckel. Kontrollera tumavtrycket och att exakt ett matchande certifikat finns i LocalMachine/My på IIS-servern.")],
        PrivateKeyMissing: [critical, t("Den privata nyckeln saknas"),
            t("Valvra kan inte dekryptera eller signera med certifikatet. Kontrollera att rätt certifikat med privat nyckel är installerat och åtkomligt för tjänstekontot.")],
        CertificateUnavailable: [unknown, t("Certifikatstatus kunde inte läsas"),
            t("Giltighet och nyckelstatus är okända. Kontrollera certifikatet och tjänstekontots åtkomst på IIS-servern.")],
        DatabaseUnavailable: [unknown, t("Databasens säkerhetsinställningar kunde inte bedömas"),
            t("Kontrollera certifikatval och autentisering för anslutningen tillsammans med serveroperatören.")],
        Incomplete: [unknown, t("Säkerhetsgranskningen är ofullständig"),
            t("Alla varningar kunde inte visas. Läs in sidan igen och kontrollera att klient och server har samma version.")]
    };

    // Count each risk once and keep all affected connections or certificates visible.
    // Only local labels are rendered, even if the server responds with unexpected data.
    function group(items) {
        const groups = new Map();
        for (const item of Array.isArray(items) ? items : [null]) {
            const {code, target} = item ?? {};
            if (typeof code !== "string" || typeof target !== "string" || !Object.hasOwn(advice, code) || !Object.hasOwn(targets, target)) {
                groups.set("Incomplete", new Set());
                continue;
            }
            if (!groups.has(code)) groups.set(code, new Set());
            groups.get(code).add(target);
        }
        return groups;
    }

    function render(parent, groups, node, {inline = false, edit} = {}) {
        parent.replaceChildren();
        const levels = [critical, warning, unknown];
        const rank = code => levels.indexOf(advice[code][0]);
        for (const [code, affected] of [...groups].sort(([a], [b]) => rank(a) - rank(b))) {
            const [level, title, action] = advice[code];
            const item = node("div", undefined, "security-advisory" + (level === critical ? " critical" : ""));
            const heading = node("strong");
            heading.append(node("span", level), " · ", node("span", title));
            item.append(heading);
            if (!inline && !edit && affected.size) {
                const list = node("div", undefined, "security-targets");
                for (const target of affected) {
                    if (list.childElementCount) list.append(" · ");
                    list.append(node("span", targets[target]));
                }
                item.append(list);
            }
            item.append(node("p", action));
            if (edit && affected.size) {
                const actions = node("div", undefined, "actions");
                for (const target of affected) actions.append(edit(code, target, String(targets[target])));
                item.append(actions);
            }
            parent.append(item);
        }
    }

    function manualChecks(node) {
        const details = node("details", undefined, "security-manual");
        const list = node("ul");
        list.append(node("li", t("Vid direkt HTTPS till IIS ska Extended Protection stå på Required. Kontrollera att Windows-inloggning utan giltig kanalbindning nekas. Vid proxy behöver hela anslutningen verifieras.")),
            node("li", t("Provåterställ databaserna, konfigurationen, certifikaten och valvets kontrollpunkt från en samordnad säkerhetskopia.")));
        details.append(node("summary", t("Kontrollera manuellt före drift")), list);
        return details;
    }

    window.ValvraSecurityAdvisories = {group, render, manualChecks};
})();
