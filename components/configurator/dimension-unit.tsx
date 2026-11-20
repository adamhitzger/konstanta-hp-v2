"use client"

import { createContext, useContext, useState, type ReactNode } from "react"
import { useController, useFormContext, type Path } from "react-hook-form"
import type { ConfiguratorType } from "@/lib/schemas"
import { cn } from "@/lib/utils"
import { Input } from "@/components/ui/input"

export type DimensionUnit = "mm" | "cm"

const UNITS: DimensionUnit[] = ["mm", "cm"]
const MM_PER_UNIT: Record<DimensionUnit, number> = { mm: 1, cm: 10 }

/**
 * Jednotka, ve které zákazník zadává rozměry. Platí pro celý konfigurátor najednou
 * (jeden přepínač nad kroky s rozměry), aby se v jedné poptávce nemíchaly mm a cm.
 *
 * Do formuláře se rozměry ukládají **vždy v mm** — jednotka je jen způsob zobrazení
 * a zadávání. Backend, e-mail, kalkulace i `confSchema` (sdílené s khp-app-pdf-sale)
 * tak zůstávají beze změny. Bez provideru (zábradlí) se přepínač nevykreslí a pole
 * fungují v mm jako dřív.
 */
const DimensionUnitContext = createContext<{ unit: DimensionUnit; setUnit: (u: DimensionUnit) => void } | null>(null)

export function DimensionUnitProvider({ children }: { children: ReactNode }) {
  const [unit, setUnit] = useState<DimensionUnit>("mm")
  return <DimensionUnitContext.Provider value={{ unit, setUnit }}>{children}</DimensionUnitContext.Provider>
}

export function useDimensionUnit() {
  return useContext(DimensionUnitContext)
}

/** Popisky v překladech končí „(mm)“ — při zadávání v cm se jednotka v závorce přepíše. */
export function withUnit(label: string, unit: DimensionUnit) {
  return label.replace("(mm)", `(${unit})`)
}

/** Přepínač mm / cm nad kroky s rozměry v konfigurátoru oplocení. */
export function DimensionUnitToggle({ label }: { label: string }) {
  const ctx = useDimensionUnit()
  if (!ctx) return null
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs font-semibold text-foreground/80">{label}</span>
      <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg border border-brand/30 bg-white p-0.5">
        {UNITS.map((u) => {
          const active = ctx.unit === u
          return (
            <button
              key={u}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => ctx.setUnit(u)}
              className={cn(
                "min-w-11 rounded-md px-3 py-1 text-xs font-semibold transition-colors",
                active ? "bg-brand text-brand-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {u}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Pole rozměru, které ukazuje hodnotu ve zvolené jednotce, ale do formuláře
 * zapisuje milimetry. Po přepnutí jednotky se už vyplněné číslo jen přepočítá
 * (1200 mm ↔ 120 cm), zadaný rozměr se nemění.
 */
export function DimensionInput({ name, className }: { name: string; className?: string }) {
  const { control } = useFormContext<ConfiguratorType>()
  const { field } = useController({ control, name: name as Path<ConfiguratorType> })
  const unit = useDimensionUnit()?.unit ?? "mm"
  const factor = MM_PER_UNIT[unit]
  const mm = typeof field.value === "number" && !Number.isNaN(field.value) ? field.value : undefined

  return (
    <Input
      type="number"
      min={0}
      step="any"
      inputMode="decimal"
      className={className}
      name={field.name}
      ref={field.ref}
      onBlur={field.onBlur}
      value={mm === undefined ? "" : mm / factor}
      onChange={(e) => {
        const raw = e.target.value
        field.onChange(raw === "" ? undefined : Math.round(Number(raw) * factor))
      }}
    />
  )
}
