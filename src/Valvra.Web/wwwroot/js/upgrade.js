"use strict";
(() => {
    const path = document.getElementById("upgrade-path");
    const method = document.getElementById("upgrade-method");
    function showPath() {
        document.querySelectorAll("[data-method]").forEach(item => {
            item.hidden = item.dataset.method !== method.value;
        });
        const migration = path.value === "sqlserver" || path.value === "postgres";
        document.querySelectorAll("[data-path]").forEach(item => {
            item.hidden = item.dataset.path === "migration" ? !migration : item.dataset.path !== path.value;
        });
    }
    path.addEventListener("change", showPath);
    method.addEventListener("change", showPath);
    const form = document.getElementById("package-check");
    const file = document.getElementById("package-file");
    const hash = document.getElementById("package-hash");
    const result = document.getElementById("package-result");
    const i18n = window.ValvraI18n;
    const t = (key, values) => i18n.message(key, values);
    let revision = 0;
    function clearCheck() {
        revision++;
        form.querySelector("button").disabled = false;
        hash.removeAttribute("aria-invalid");
        i18n.setText(result, "");
    }
    file.addEventListener("change", clearCheck);
    hash.addEventListener("input", clearCheck);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        const selected = file.files[0];
        if (!selected) return;
        const input = hash.value.trim();
        let expected = input;
        if (!/^[0-9a-f]{64}$/i.test(input)) {
            const entries = input.split(/\r?\n/).map(line => /^([0-9a-f]{64})[ \t]+\*?(?:\.\/)?(.+)$/i.exec(line.trim()));
            const matches = entries.filter(entry => entry && entry[2] === selected.name);
            expected = matches.length === 1 ? matches[0][1] : "";
        }
        if (!expected) {
            i18n.setText(result,t("Ange en SHA-256 med 64 hexadecimala tecken eller ange exakt en rad för {file} från SHA256SUMS.txt.", {file:selected.name}));
            hash.setAttribute("aria-invalid","true");
            hash.focus();
            return;
        }
        const check = ++revision;
        const submit = form.querySelector("button");
        submit.disabled = true;
        i18n.setText(result,t("Beräknar kontrollsumman…"));
        try {
            const digest = await crypto.subtle.digest("SHA-256", await selected.arrayBuffer());
            if (check !== revision) return;
            const actual = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2,"0")).join("");
            i18n.setText(result, actual === expected.toLowerCase()
                ? t("Kontrollsumman stämmer för {file}.", {file:selected.name})
                : t("Kontrollsumman avviker för {file}. Hämta rätt paket och kontrollsumma innan du fortsätter.", {file:selected.name}));
        } catch {
            if (check === revision) i18n.setText(result,t("Filen kunde inte kontrolleras. Välj filen igen eller jämför med Get-FileHash på servern."));
        } finally {
            if (check === revision) submit.disabled = false;
        }
    });
    window.addEventListener("pageshow", showPath);
    document.getElementById("print-upgrade").addEventListener("click", () => window.print());
    showPath();
})();
