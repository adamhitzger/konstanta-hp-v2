#!/usr/bin/env python3
"""
Čitelný výpis publikovaného GTM kontejneru (bez přístupu do GTM).

Stáhne veřejný https://www.googletagmanager.com/gtm.js?id=GTM-…, rozbalí
konfiguraci a vypíše verzi, tagy (co dělají, kdy se spouští, souhlas),
proměnné a sekci „Meta pixel", kde je hned vidět, odkud tag Lead bere Event ID.

Použití:
    python3 scripts/gtm-dump.py                  # GTM-KWBJXN8L, výpis do terminálu
    python3 scripts/gtm-dump.py GTM-XXXX -o gtm.md

Ukazuje jen PUBLIKOVANOU verzi. Změny rozpracované v pracovním prostoru GTM
tu nejsou. Názvy tagů a proměnných gtm.js neobsahuje, typy se proto odvozují.
"""

import argparse
import json
import re
import sys
import time
import urllib.request

DEFAULT_ID = "GTM-KWBJXN8L"

# Vestavěné typy tagů / proměnných / triggerů v gtm.js.
KNOWN = {
    "__googtag": "Google tag (GA4 konfigurace)",
    "__gaawe": "GA4 událost",
    "__awct": "Google Ads konverze",
    "__awcc": "Google Ads konverze z hovorů",
    "__awud": "Google Ads – údaje od uživatele",
    "__awec": "Údaje poskytnuté uživatelem (proměnná)",
    "__sp": "Google Ads remarketing",
    "__gclidw": "Conversion Linker",
    "__html": "Vlastní HTML",
    "__img": "Vlastní obrázek",
    "__lcl": "Posluchač kliknutí na odkaz (interní)",
    "__cl": "Posluchač kliknutí (interní)",
    "__fsl": "Posluchač odeslání formuláře (interní)",
    "__hl": "Posluchač historie (interní)",
    "__sdl": "Posluchač scrollu (interní)",
    "__e": "Název události",
    "__v": "Proměnná vrstvy dat",
    "__u": "URL",
    "__c": "Konstanta",
    "__k": "Cookie",
    "__j": "JS proměnná",
    "__jsm": "Vlastní JavaScript",
    "__f": "Referrer",
    "__d": "DOM prvek",
    "__smm": "Vyhledávací tabulka",
    "__remm": "Tabulka regulárních výrazů",
    "__cid": "ID kontejneru",
    "__ctv": "Verze kontejneru",
    "__dbg": "Debug režim",
    "__r": "Náhodné číslo",
}

OPS = {
    "_eq": "=", "_re": "odpovídá regexu", "_cn": "obsahuje", "_sw": "začíná na",
    "_ew": "končí na", "_css": "odpovídá CSS selektoru", "_gt": ">", "_lt": "<",
    "_ge": ">=", "_le": "<=",
}


def fetch(container_id: str) -> str:
    url = f"https://www.googletagmanager.com/gtm.js?id={container_id}&cb={int(time.time())}"
    with urllib.request.urlopen(url, timeout=30) as res:
        return res.read().decode("utf-8")


def load_resource(js: str) -> dict:
    start = js.index("{", js.index("var data = {"))
    data, _ = json.JSONDecoder().raw_decode(js[start:])
    return data["resource"]


def template_label(fn: str, item: dict, js: str) -> str:
    """Vlastní šablony (__cvt_…) nemají v gtm.js název, poznáme je podle obsahu."""
    if fn in KNOWN:
        return KNOWN[fn]
    if not fn.startswith("__cvt"):
        return fn
    if "vtp_pixelId" in item:
        return "Meta pixel (šablona)"
    if "vtp_projectId" in item:
        return "Microsoft Clarity (šablona)"
    if "vtp_serial" in item and "vtp_consentModeEnabled" in item:
        return "Cookiebot CMP (šablona)"
    # Šablona generující ID: čte gtm.uniqueEventId a ukládá gtmBrowserId/gtmPageLoadId.
    m = re.search(r'"%s":\{(.*?)\}\n' % re.escape(fn), js)
    if m and "gtmPageLoadId" in m.group(1):
        return "Unique Event ID (šablona – ID generuje prohlížeč)"
    return f"Vlastní šablona {fn}"


class Container:
    def __init__(self, js: str):
        self.js = js
        r = load_resource(js)
        self.version = r.get("version")
        self.macros = r.get("macros", [])
        self.tags = r.get("tags", [])
        self.predicates = r.get("predicates", [])
        self.rules = r.get("rules", [])

    # --- proměnné -------------------------------------------------------
    def macro(self, ref) -> str:
        if isinstance(ref, list) and ref and ref[0] == "macro":
            m = self.macros[ref[1]]
            fn = m["function"]
            if fn == "__v":
                return "{{DLV - %s}}" % m.get("vtp_name")
            if fn == "__e":
                return "{{Event}}"
            if fn == "__u":
                comp = m.get("vtp_component", "URL")
                return "{{%s}}" % ("Page URL" if comp == "URL" else f"URL {comp}")
            if fn == "__c":
                return "{{Konstanta %r}}" % m.get("vtp_value")
            if fn == "__k":
                return "{{Cookie %s}}" % m.get("vtp_name")
            return "{{%s}}" % template_label(fn, m, self.js)
        return self.value(ref)

    def value(self, v):
        """Hodnoty v gtm.js jsou zakódované jako ["list", …], ["map", k, v, …], ["macro", i]."""
        if isinstance(v, list) and v:
            head = v[0]
            if head == "macro":
                return self.macro(v)
            if head == "list":
                return [self.value(x) for x in v[1:]]
            if head == "map":
                items = v[1:]
                return {items[i]: self.value(items[i + 1]) for i in range(0, len(items) - 1, 2)}
            if head == "template":
                return "".join(str(self.value(x)) for x in v[1:])
            if head == "escape":
                return self.value(v[1])
        return v

    def predicate(self, i: int) -> str:
        p = self.predicates[i]
        op = OPS.get(p["function"], p["function"])
        neg = "NE " if p.get("any_of") is False else ""
        return f"{self.macro(p.get('arg0'))} {neg}{op} {json.dumps(p.get('arg1'), ensure_ascii=False)}"

    # --- spouštění tagů -------------------------------------------------
    def firing(self):
        """tag index → seznam (podmínky, výjimky); blokace zvlášť."""
        fires, blocks = {}, {}
        for rule in self.rules:
            ifs = [self.predicate(p) for part in rule if part[0] == "if" for p in part[1:]]
            unless = [self.predicate(p) for part in rule if part[0] == "unless" for p in part[1:]]
            for part in rule:
                if part[0] == "add":
                    for t in part[1:]:
                        fires.setdefault(t, []).append((ifs, unless))
                if part[0] == "block":
                    for t in part[1:]:
                        blocks.setdefault(t, []).append((ifs, unless))
        return fires, blocks

    # --- výpis ----------------------------------------------------------
    def render(self, container_id: str) -> str:
        out = [f"# GTM {container_id} – publikovaná verze {self.version}", ""]
        out.append(f"Staženo {time.strftime('%Y-%m-%d %H:%M')}. Jen publikovaná verze, rozpracované změny tu nejsou.")
        out.append("")
        out += self.render_meta()
        out += self.render_tags()
        out += self.render_variables()
        return "\n".join(out)

    def render_meta(self):
        out = ["## Meta pixel – odkud bere Event ID", ""]
        pixels = [t for t in self.tags if "vtp_pixelId" in t]
        if not pixels:
            return out + ["V kontejneru není žádný Meta pixel.", ""]
        out += ["| Event | Pixel ID | Event ID | Spouštění | Souhlas |", "|---|---|---|---|---|"]
        for t in pixels:
            name = t.get("vtp_standardEventName") or t.get("vtp_customEventName") or t.get("vtp_eventName")
            eid = self.macro(t["vtp_eventId"]) if "vtp_eventId" in t else "— (nevyplněno)"
            once = "jednou na stránku" if t.get("once_per_load") else "jednou na událost"
            consent = ", ".join(self.value(t["consent"])) if "consent" in t else "—"
            out.append(f"| {name} | {t.get('vtp_pixelId')} | {eid} | {once} | {consent} |")
        out.append("")
        lead = next((t for t in pixels if t.get("vtp_standardEventName") == "Lead"), None)
        if lead:
            eid = self.macro(lead.get("vtp_eventId")) if "vtp_eventId" in lead else ""
            if eid == "{{DLV - event_id}}":
                out.append("✅ Lead bere Event ID z dataLayeru `event_id`. Spáruje se s CAPI ze serveru webu.")
            else:
                out.append(f"❌ Lead bere Event ID z `{eid or 'nic'}`, ne z `{{{{DLV - event_id}}}}`. S CAPI ze serveru webu se nespáruje.")
            if lead.get("once_per_load"):
                out.append("⚠️  Lead se spouští jen jednou na načtení stránky. Druhá poptávka bez reloadu do pixelu nepůjde.")
            out.append("")
        return out

    def render_tags(self):
        fires, blocks = self.firing()
        out = ["## Tagy", ""]
        for i, t in enumerate(self.tags):
            fn = t["function"]
            label = template_label(fn, t, self.js)
            if "(interní)" in label:
                continue
            out.append(f"### {i}. {label}  (`{fn}`, tag_id {t.get('tag_id')})")
            params = {k[4:]: self.value(v) for k, v in t.items() if k.startswith("vtp_")}
            for k, v in params.items():
                text = json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else v
                if len(text) > 300:
                    text = text[:300] + " …"
                out.append(f"- **{k}**: {text}")
            if "consent" in t:
                out.append(f"- **souhlas**: {', '.join(self.value(t['consent']))}")
            if t.get("once_per_load"):
                out.append("- **spouštění**: jednou na stránku")
            for ifs, unless in fires.get(i, []):
                cond = " A ".join(ifs) or "vždy"
                out.append(f"- **spustí se, když**: {cond}" + (f" (kromě: {' / '.join(unless)})" if unless else ""))
            for ifs, unless in blocks.get(i, []):
                out.append(f"- **blokováno, když**: {' A '.join(ifs)}")
            if i not in fires:
                out.append("- **spustí se, když**: žádný trigger (spouští ho jiný tag / sekvence)")
            out.append("")
        return out

    def render_variables(self):
        out = ["## Proměnné", "", "| # | Typ | Nastavení |", "|---|---|---|"]
        for i, m in enumerate(self.macros):
            fn = m["function"]
            params = {k[4:]: self.value(v) for k, v in m.items() if k.startswith("vtp_")}
            text = ", ".join(f"{k}={json.dumps(v, ensure_ascii=False)}" for k, v in params.items())
            out.append(f"| {i} | {template_label(fn, m, self.js)} | {text[:200]} |")
        out.append("")
        return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("container", nargs="?", default=DEFAULT_ID)
    ap.add_argument("-o", "--output", help="uložit výpis do souboru (Markdown)")
    args = ap.parse_args()

    text = Container(fetch(args.container)).render(args.container)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        print(f"Uloženo do {args.output}", file=sys.stderr)
    else:
        print(text)


if __name__ == "__main__":
    main()
