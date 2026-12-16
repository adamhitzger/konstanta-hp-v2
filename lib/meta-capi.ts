import { createHash } from "crypto"
import { cookies, headers } from "next/headers"
import { after } from "next/server"
import type { LeadFormType, LeadProduct } from "@/lib/gtm"

/**
 * Meta Conversions API (CAPI) — serverová kopie událostí, které prohlížeč posílá
 * přes GTM do Meta pixelu.
 *
 * Pixel se na webu nenačítá z kódu, ale z GTM (tag „Lead" na `generate_lead`).
 * Serverově se posílá jen Lead, PageView zůstává jen z pixelu.
 * Server proto posílá jen to, co posílá GTM, se stejným názvem a stejnými
 * parametry, a hlavně se stejným `event_id`. Podle něj Meta obě kopie spojí
 * (deduplikace) a lead se nezapočítá dvakrát.
 *
 *   GTM (prohlížeč)                       | CAPI (server)
 *   --------------------------------------|----------------------------------
 *   generate_lead → fbq Lead, eventID     | Lead, event_id (stejné UUID)
 *   form_type, inquired_product           | custom_data.form_type / inquired_product
 *   user_data (em, ph, fn, ln, ct, zp)    | user_data hashované SHA-256
 *
 * `event_id` vzniká v prohlížeči (`newMetaEventId` v lib/gtm.ts), jde se
 * zbytkem formuláře do server action a po úspěchu ho `sendGenerateLead` pošle
 * do dataLayeru. V GTM ho tag Lead čte z proměnné `event_id` (pole Event ID).
 *
 * Souhlas: pixel v GTM běží jen se souhlasem `ad_storage` (Cookiebot,
 * kategorie „marketing"). Server se řídí stejným souhlasem z cookie
 * `CookieConsent`. Bez souhlasu se nic neposílá.
 *
 * Env: META_PIXEL_ID a META_CAPI_TOKEN (bez kteréhokoli se nic neposílá),
 * META_TEST_EVENT_CODE jen pro testování v Events Manageru, na produkci nenastavovat.
 */

const GRAPH_API_VERSION = "v27.0"

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

/** Normalizace podle Meta: malá písmena, bez okrajových mezer. */
const norm = (value?: string | null) => (value ?? "").trim().toLowerCase()

/**
 * Telefon jen číslicemi s předvolbou. Formuláře berou jen česká čísla
 * (`phoneRegex`: 9 číslic, volitelně +420), takže 9 číslic doplníme o 420.
 */
function normPhone(phone?: string | null) {
  const digits = (phone ?? "").replace(/\D/g, "").replace(/^0+/, "")
  if (!digits) return ""
  return digits.length === 9 ? `420${digits}` : digits
}

/** Stejné dělení jména jako `splitFullName` v lib/gtm.ts, ať fn/ln sedí s pixelem. */
function splitFullName(fullName?: string | null) {
  const parts = (fullName ?? "").trim().replace(/\s+/g, " ").split(" ")
  return { firstName: parts[0] || "", lastName: parts.slice(1).join(" ") || "" }
}

/** Jméno / příjmení: malá písmena, bez mezer („Novák Starší" → „novákstarší"). */
const normName = (value?: string | null) => norm(value).replace(/\s+/g, "")

/**
 * `_fbc` nastavuje pixel z `?fbclid=`. Když cookie chybí (pixel ještě neběžel,
 * souhlas přišel až později), sestavíme ji z fbclid v URL stránky s formulářem
 * ve tvaru `fb.1.{timestamp_ms}.{fbclid}`. fbclid se nemění (ani velikost písmen).
 */
function fbcFrom(cookie: string | undefined, pageUrl: string | null) {
  if (cookie) return cookie
  if (!pageUrl) return undefined
  try {
    const fbclid = new URL(pageUrl).searchParams.get("fbclid")
    return fbclid ? `fb.1.${Date.now()}.${fbclid}` : undefined
  } catch {
    return undefined
  }
}

/** Jednoprvkové pole s hashem, nebo nic, když hodnota chybí. */
const hashed = (value: string) => (value ? [sha256(value)] : undefined)

/**
 * Cookiebot ukládá souhlas do cookie `CookieConsent`, např.
 * `{stamp:'…',necessary:true,preferences:false,statistics:true,marketing:true,…}`.
 * Hodnota `-1` znamená, že návštěvník je mimo oblast, kde se souhlas vyžaduje.
 */
function hasMarketingConsent(raw?: string) {
  if (!raw) return false
  if (raw === "-1") return true
  let value = raw
  try {
    value = decodeURIComponent(raw)
  } catch {}
  return /marketing:\s*true/.test(value)
}

/** UUID z prohlížeče. Cokoli jiného (chybí, cizí formát) bereme jako bez ID. */
const isValidEventId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id)

export type MetaLeadInput = {
  /** `event_id` z prohlížeče, stejný jde do dataLayeru s `generate_lead`. */
  eventId: unknown
  email: string
  phone: string
  fullName: string
  city?: string
  zip?: string
  formType: LeadFormType
  product?: LeadProduct
}

/**
 * Pošle `Lead` do Meta CAPI. Volá se jen z úspěšné větve server action, tedy
 * po odeslání e-mailu. Chyba Mety ani měření nikdy neshodí poptávku.
 */
export async function trackMetaLead(input: MetaLeadInput) {
  try {
    const headerStore = await headers()
    const { firstName, lastName } = splitFullName(input.fullName)
    await queueMetaEvent({
      eventName: "Lead",
      eventId: input.eventId,
      // Server action se posílá ze stránky s formulářem, Referer je její URL.
      pageUrl: headerStore.get("referer"),
      userData: {
        em: hashed(norm(input.email)),
        ph: hashed(normPhone(input.phone)),
        fn: hashed(normName(firstName)),
        ln: hashed(normName(lastName)),
        ct: hashed(norm(input.city).replace(/[\s\p{P}]/gu, "")),
        zp: hashed(norm(input.zip).replace(/\s/g, "")),
        // Formuláře přijímají jen česká čísla, zákazník je tedy z ČR.
        country: hashed("cz"),
      },
      // Stejné parametry jako `generate_lead` v dataLayeru.
      customData: {
        form_type: input.formType,
        ...(input.product ? { inquired_product: input.product } : {}),
      },
    })
  } catch (error) {
    console.error("[meta-capi] Lead se nepodařilo připravit", error)
  }
}

type QueueInput = {
  eventName: "Lead"
  eventId: unknown
  pageUrl: string | null
  userData?: Record<string, string[] | undefined>
  customData?: Record<string, string>
}

/**
 * Společné odeslání: kontrola env, event_id a souhlasu, údaje o návštěvníkovi
 * z požadavku a samotný POST až po odeslání odpovědi (`after`), takže web na
 * Metu nečeká.
 */
async function queueMetaEvent({ eventName, eventId, pageUrl, userData, customData }: QueueInput) {
  const pixelId = process.env.META_PIXEL_ID
  const token = process.env.META_CAPI_TOKEN
  if (!pixelId || !token) return

  /* Bez event_id by se event nespároval s pixelem a Meta by ho počítala dvakrát. */
  if (!isValidEventId(eventId)) {
    console.warn(`[meta-capi] ${eventName} bez platného event_id, neposílám.`)
    return
  }

  // Request API čteme hned, ne až v `after`.
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()])
  if (!hasMarketingConsent(cookieStore.get("CookieConsent")?.value)) return

  const ip =
    headerStore.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    headerStore.get("x-real-ip") ||
    undefined

  const event = {
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: "website",
    event_source_url: pageUrl ?? undefined,
    user_data: {
      ...userData,
      client_ip_address: ip,
      client_user_agent: headerStore.get("user-agent") ?? undefined,
      fbp: cookieStore.get("_fbp")?.value,
      fbc: fbcFrom(cookieStore.get("_fbc")?.value, pageUrl),
    },
    ...(customData ? { custom_data: customData } : {}),
  }

  after(async () => {
    // Při testování ukázka payloadu do logu (bez tokenu), pro agenturu.
    if (process.env.META_TEST_EVENT_CODE) {
      console.log(`[meta-capi] ${eventName} payload`, JSON.stringify(event))
    }
    try {
      const res = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            data: [event],
            test_event_code: process.env.META_TEST_EVENT_CODE || undefined,
          }),
        },
      )
      if (!res.ok) {
        console.error(`[meta-capi] ${eventName}: Meta vrátila`, res.status, await res.text())
      } else if (process.env.META_TEST_EVENT_CODE) {
        console.log(`[meta-capi] ${eventName} odpověď`, await res.text())
      }
    } catch (error) {
      console.error(`[meta-capi] ${eventName}: odeslání selhalo`, error)
    }
  })
}
