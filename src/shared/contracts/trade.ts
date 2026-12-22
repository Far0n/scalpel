import type { SocketedRune } from '../socketed-rune'

/** The query object from an item search. The host supplies the league and sort. */
export type TradeQuery = {
  status: { option: string }
  name?: string | { option: string; discriminator: string }
  type?: string | { option: string; discriminator: string }
  term?: string
  stats?: Array<{
    type: string
    filters: Array<{ id: string; value?: Record<string, unknown>; disabled?: boolean }>
    value?: Record<string, unknown>
    disabled?: boolean
  }>
  filters?: Record<string, { filters: Record<string, unknown>; disabled?: boolean }>
}

export function isTradeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value)
}

export interface TradeListing {
  id: string
  price: { amount: number; currency: string } | null
  account: string
  characterName?: string
  online: boolean
  whisper?: string
  instantBuyout: boolean
  icon?: string
  indexed?: string
  itemData?: {
    name?: string
    baseType?: string
    explicitMods?: string[]
    implicitMods?: string[]
    enchantMods?: string[]
    runeMods?: string[]
    fracturedMods?: string[]
    foulbornMods?: string[]
    craftedMods?: string[]
    desecratedMods?: string[]
    /** Unrevealed veiled affixes, in listing order (#693). Shown as grey "Veiled Mod" lines. */
    veiledSlots?: Array<'prefix' | 'suffix'>
    ilvl?: number
    sockets?: Array<{ group: number; sColour: string; rune?: SocketedRune }>
    gemLevel?: number
    quality?: number
    corrupted?: boolean
    twiceCorrupted?: boolean
    mirrored?: boolean
    sanctified?: boolean
    identified?: boolean
    templeOpenRooms?: string[]
    templeObstructedRooms?: string[]
    storedExperience?: number
    memoryStrands?: number
    intangibility?: number
    modStatIds?: Record<string, Record<string, string>>
    modTiers?: Record<string, { tier: string; name: string; ranges: string }>
    rarity?: string
    mapProperties?: Array<{ name: string; value: string }>
    areaLevel?: number
    heistJob?: { skill: string; level: number }
    chartZone?: string
    /** Mercenary Warrant kit, in the order the item prints it. */
    mercenarySkills?: Array<{ name: string; icon?: string; supports: Array<{ name: string; tier?: number }> }>
    /** The item's in-game Ctrl+C text, for the listing's Copy to Clipboard (#697). */
    copyText?: string
  }
}

export interface TradeListingPage {
  listings: TradeListing[]
  remainingIds: string[]
}

export interface TradeQueryResult extends TradeListingPage {
  total: number
  queryId: string
}
