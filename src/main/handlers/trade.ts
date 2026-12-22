import { app, BrowserWindow, ipcMain, net, session, shell } from 'electron'
import type Store from 'electron-store'
import { z } from 'zod'
import { getTradeUrls, POE_WEBSITE } from '@shared/endpoints'
import { IPC_CHANNELS } from '@shared/contracts/ipc'
import { isTradeId } from '@shared/contracts/trade'
import type { AppSettings, AuthResult, TradeActionResult, TradeQuery } from '@shared/types'
import { recordMainBreadcrumb } from '../diagnostics'
import { getPoeVersion } from '../game-state'
import { normalizePriceOption } from '@shared/trade-price-options'
import { getProfileBackedSetting } from '../profiles/profile-settings'
import type { BulkExchangeResult, StatFilter, TradeResult } from '../trade/trade'
import {
  searchNeedsLogin,
  fetchMoreListings,
  fetchTradeListingPage,
  getBulkExchangeId,
  isBulkExchangeItem,
  searchBulkExchange,
  searchMapsByRegex,
  searchTabletsByRegex,
  searchTrade,
  searchTradeQuery,
  searchWaystonesByRegex,
  sendListingAction,
  setTradeAuthCookie,
} from '../trade/trade'

async function clickTradeButton(
  queryId: string,
  listingId: string,
  league: string,
  buttonType: 'direct' | 'whisper',
): Promise<string> {
  const tradeUrl = getTradeUrls(getPoeVersion()).webSearch(league, queryId)

  // Use a separate session partition but copy the POESESSID cookie from the default session
  const tradeSession = session.fromPartition('trade-headless', { cache: false })

  // Copy all pathofexile.com cookies from default session (POESESSID, cf_clearance, etc.)
  try {
    const cookies = await session.defaultSession.cookies.get({ domain: '.pathofexile.com' })
    const cookies2 = await session.defaultSession.cookies.get({ domain: 'pathofexile.com' })
    const cookies3 = await session.defaultSession.cookies.get({ domain: 'www.pathofexile.com' })
    for (const cookie of [...cookies, ...cookies2, ...cookies3]) {
      await tradeSession.cookies
        .set({
          url: POE_WEBSITE,
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain ?? '.pathofexile.com',
          path: cookie.path ?? '/',
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
        })
        .catch(() => {})
    }
  } catch {
    /* no cookies */
  }

  const hiddenWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      session: tradeSession,
    },
  })

  // Block images, fonts, stylesheets, media to speed up page load
  tradeSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    const url = details.url
    if (
      url.endsWith('.png') ||
      url.endsWith('.jpg') ||
      url.endsWith('.gif') ||
      url.endsWith('.webp') ||
      url.endsWith('.woff') ||
      url.endsWith('.woff2') ||
      url.endsWith('.ttf') ||
      url.includes('google-analytics') ||
      url.includes('googletagmanager') ||
      url.includes('sentry') ||
      url.includes('analytics')
    ) {
      callback({ cancel: true })
    } else {
      callback({})
    }
  })

  let clicked = 'timeout'
  try {
    await hiddenWindow.loadURL(tradeUrl)

    // Poll for results to appear instead of fixed delay
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise((r) => setTimeout(r, 250))
      // Direct Whisper button handles both: sends whisper for in-person, travels to hideout for instant buyout
      const btnSelector = '.direct-btn'
      // Sanitize listingId to prevent JS injection via executeJavaScript
      const safeId = JSON.stringify(listingId)
      const safeBtnSel = JSON.stringify(btnSelector)
      const safeType = JSON.stringify(buttonType)
      const result = await hiddenWindow.webContents.executeJavaScript(`
        (function() {
          const targetId = ${safeId};
          const rows = document.querySelectorAll('[data-id]');
          for (const row of rows) {
            if (row.getAttribute('data-id') === targetId) {
              const btn = row.querySelector(${safeBtnSel});
              if (btn) { btn.click(); return 'clicked-' + ${safeType}; }
              return 'no-button-found';
            }
          }
          return rows.length > 0 ? 'listing-not-found' : 'loading';
        })()
      `)
      if (result !== 'loading') {
        clicked = result
        break
      }
    }

    // Brief pause for the action to process
    await new Promise((r) => setTimeout(r, 500))
  } catch (e) {
    console.error(`[trade] ${buttonType} failed:`, e)
  } finally {
    hiddenWindow.close()
  }
  return clicked
}

const CLICK_FAILURES: Record<string, string> = {
  'listing-not-found': "The listing isn't on the trade page any more (sold, or further down the results)",
  'no-button-found': 'The trade page shows no button for this listing',
  timeout: "The trade page didn't load in time",
}

/** Travel to Hideout / Whisper from the overlay: the trade site's own request when the
 *  listing came with a token, else the older route of clicking the button on a hidden
 *  trade page. Outcomes go to scalpel.log (never the token) so failures can be traced. */
export async function runTradeAction(
  queryId: string,
  listingId: string,
  league: string,
  buttonType: 'direct' | 'whisper',
): Promise<TradeActionResult> {
  const direct = await sendListingAction(listingId)
  if (direct) {
    recordMainBreadcrumb(
      `trade action ${buttonType}: ${direct.status}${direct.status === 'failed' ? ` (${direct.message})` : ''}`,
    )
    return direct
  }
  const clicked = await clickTradeButton(queryId, listingId, league, buttonType)
  recordMainBreadcrumb(`trade action ${buttonType} via trade page: ${clicked}`)
  return clicked.startsWith('clicked-')
    ? { status: 'success' }
    : { status: 'failed', message: CLICK_FAILURES[clicked] ?? "Couldn't reach the trade page" }
}

/** GGG answers a logged-out session with a 401 JSON error and a logged-in one with a
 *  200 profile carrying `name`; only those two decide the login state.
 *  `no-answer`: timeout or network error, worth one quick retry.
 *  `unknown`: an answer that decides nothing (Cloudflare, rate limit, 5xx, a body that
 *  isn't JSON); retrying straight away would only hit the same wall. */
type ProfileCheck = AuthResult | 'no-answer' | 'unknown'

const PROFILE_TIMEOUT_MS = 5000
const PROFILE_RETRY_TIMEOUT_MS = 3000

function fetchPoeProfile(timeoutMs = PROFILE_TIMEOUT_MS): Promise<ProfileCheck> {
  return new Promise<ProfileCheck>((resolve) => {
    const request = net.request({
      url: `${POE_WEBSITE}/api/profile`,
      method: 'GET',
      useSessionCookies: true,
    })
    request.setHeader('Accept', 'application/json')
    request.setHeader('User-Agent', app.userAgentFallback)

    let settled = false
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      request.abort()
      console.error('[auth] profile check timed out')
      resolve('no-answer')
    }, timeoutMs)

    let data = ''
    request.on('response', (response) => {
      if (response.statusCode !== 200) {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve(response.statusCode === 401 ? { loggedIn: false } : 'unknown')
        return
      }
      response.on('data', (chunk: Buffer) => {
        data += chunk.toString()
      })
      response.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        try {
          const profile = JSON.parse(data) as { name?: string }
          if (profile?.name) {
            resolve({ loggedIn: true, accountName: profile.name })
          } else {
            console.warn('[auth] profile response has no name field, raw:', data)
            resolve({ loggedIn: false })
          }
        } catch (e) {
          console.error('[auth] profile JSON parse failed:', e, 'raw:', data)
          resolve('unknown')
        }
      })
    })
    request.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve('no-answer')
    })
    request.end()
  })
}

// Searches share the renderer's last profile check, including one still in flight.
let authCache: { loggedIn: boolean; at: number } | null = null
let pendingAuth: Promise<AuthResult> | null = null
const AUTH_CACHE_TTL_MS = 5 * 60 * 1000

// Keep the original timestamp when a transient error forces us to reuse a login.
type ConfirmedLogin = { cookie: string; result: AuthResult; at: number }
let lastConfirmedLogin: ConfirmedLogin | null = null
const KEPT_LOGIN_MAX_AGE_MS = 30 * 60 * 1000

async function readLogin(): Promise<ConfirmedLogin | null | 'unknown'> {
  try {
    const cookies = await session.defaultSession.cookies.get({ domain: 'pathofexile.com', name: 'POESESSID' })
    if (!cookies.length) return null
    const cookie = cookies[0].value
    let result = await fetchPoeProfile()
    if (result === 'no-answer') result = await fetchPoeProfile(PROFILE_RETRY_TIMEOUT_MS)
    if (result === 'no-answer' || result === 'unknown') {
      const kept = lastConfirmedLogin?.cookie === cookie && Date.now() - lastConfirmedLogin.at < KEPT_LOGIN_MAX_AGE_MS
      recordMainBreadcrumb(
        `auth profile check got no answer; ${kept ? 'keeping last login' : 'treating as logged out'}`,
      )
      return kept ? lastConfirmedLogin : 'unknown'
    }
    return result.loggedIn ? { cookie, result, at: Date.now() } : null
  } catch {
    return 'unknown'
  }
}

function checkAuthFresh(): Promise<AuthResult> {
  loginChecked = true
  if (pendingAuth) return pendingAuth
  const check = readLogin().then((result): AuthResult => {
    // Login or logout may have invalidated this check while the request was in flight.
    if (pendingAuth !== check) return { loggedIn: false }
    pendingAuth = null
    if (result !== 'unknown') lastConfirmedLogin = result
    const login = result === 'unknown' ? null : result
    // Only a confirmed login may attach POESESSID to trade requests (#429).
    setTradeAuthCookie(login?.cookie ?? null)
    authCache = { loggedIn: !!login, at: Date.now() }
    return login?.result ?? { loggedIn: false }
  })
  pendingAuth = check
  return check
}

async function isLoggedInCached(): Promise<boolean> {
  if (authCache && Date.now() - authCache.at < AUTH_CACHE_TTL_MS) return authCache.loggedIn
  return (await checkAuthFresh()).loggedIn
}

/** A login check has started in this run, from here or from a window. */
let loginChecked = false

/** Finds out the login in the background when nothing has yet. At most one check a run comes from here. */
export function checkLoginOnce(): void {
  if (loginChecked) return
  loginChecked = true
  void isLoggedInCached()
}

// Check the plugin contract here. The trade site decides which filters and values are valid.
const tradeKey = z.string().regex(/\S/)
const tradeName = z.union([z.string(), z.looseObject({ option: tradeKey, discriminator: tradeKey })])
const tradeValues = z.record(z.string(), z.unknown())
const statOptions = { value: tradeValues.optional(), disabled: z.boolean().optional() }
const tradeQuerySchema: z.ZodType<TradeQuery> = z.looseObject({
  status: z.looseObject({ option: tradeKey }),
  name: tradeName.optional(),
  type: tradeName.optional(),
  term: z.string().optional(),
  stats: z
    .array(
      z.looseObject({
        type: tradeKey,
        filters: z.array(z.looseObject({ id: tradeKey, ...statOptions })),
        ...statOptions,
      }),
    )
    .optional(),
  filters: z.record(z.string(), z.looseObject({ filters: tradeValues, disabled: z.boolean().optional() })).optional(),
})

export function register(store: Store<AppSettings>): void {
  ipcMain.handle(
    'trade-search',
    async (
      _event,
      item: {
        name: string
        baseType: string
        itemClass: string
        rarity: string
        armour?: number
        evasion?: number
        energyShield?: number
        ward?: number
        block?: number
        vaalGem?: boolean
      },
      statFilters: StatFilter[],
      searchOptions?: { listedTime?: string; priceOption?: string; statusOption?: string },
    ): Promise<TradeResult> => {
      const league = getProfileBackedSetting(store, 'league')
      // Per-search overrides from the price-check Settings chip take priority over the
      // persisted global settings.
      const status = searchOptions?.statusOption ?? store.get('tradeStatus') ?? 'securable'
      const price = normalizePriceOption(
        searchOptions?.priceOption ?? getProfileBackedSetting(store, 'tradePriceOption'),
        getPoeVersion(),
      )
      const collapse = store.get('tradeCollapseListings') ?? true
      // Only spend a login check when the search would carry a stat group the
      // trade API rejects for anonymous users (Weighted Sum, scoped mercenary
      // groups). Most searches skip it.
      const loggedIn = searchNeedsLogin(statFilters) ? await isLoggedInCached() : true
      return searchTrade(league, item, statFilters, {
        tradeStatus: status,
        tradePriceOption: price,
        listedTime: searchOptions?.listedTime,
        collapseListings: collapse,
        loggedIn,
      })
    },
  )

  ipcMain.handle(IPC_CHANNELS.PLUGINS.TRADE_SEARCH, async (_event, input: unknown) => {
    const query = tradeQuerySchema.safeParse(input)
    if (!query.success) throw new Error('Invalid trade query')
    const version = getPoeVersion()
    const league = getProfileBackedSetting(store, 'league')
    // Warm the same session as Price Check, but never drop groups from a plugin's query.
    await isLoggedInCached()
    return searchTradeQuery(league, { query: query.data, sort: { price: 'asc' } }, version)
  })

  ipcMain.handle(IPC_CHANNELS.PLUGINS.TRADE_FETCH, async (_event, queryId: unknown, ids: unknown) => {
    if (!isTradeId(queryId) || !Array.isArray(ids) || !ids.every(isTradeId))
      throw new Error('Invalid trade listing ids')
    return fetchTradeListingPage(queryId, ids)
  })

  ipcMain.handle(
    'bulk-exchange',
    async (
      _event,
      itemName: string,
      baseType: string,
      haveId?: string,
      zanaMemory?: boolean,
    ): Promise<BulkExchangeResult> => {
      const league = getProfileBackedSetting(store, 'league')
      const wantId = getBulkExchangeId(itemName, baseType, undefined, zanaMemory)
      if (!wantId) return { total: 0, listings: [], queryId: '' }
      return searchBulkExchange(league, wantId, haveId ?? 'chaos')
    },
  )

  ipcMain.handle(
    'check-bulk-item',
    (_event, itemName: string, baseType: string, itemClass: string, rarity?: string, zanaMemory?: boolean): boolean => {
      return isBulkExchangeItem(itemClass, itemName, baseType, rarity, zanaMemory)
    },
  )

  ipcMain.handle('visit-hideout', async (_event, queryId: string, listingId: string, league: string) => {
    return runTradeAction(queryId, listingId, league, 'direct')
  })

  ipcMain.handle('whisper-seller', async (_event, queryId: string, listingId: string, league: string) => {
    return runTradeAction(queryId, listingId, league, 'whisper')
  })

  ipcMain.handle('poe-login', () => {
    return new Promise<void>((resolve) => {
      const LOGIN_TITLE = 'Login'
      const loginWindow = new BrowserWindow({
        width: 800,
        height: 700,
        title: LOGIN_TITLE,
        autoHideMenuBar: true,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
        },
      })
      // The PoE login page sets document.title to "Path of Exile", which our overlay
      // matches by-title and would incorrectly attach to this login popup. Suppress the
      // OS title update and re-assert our own title in case preventDefault alone isn't
      // enough on some Windows setups.
      loginWindow.webContents.on('page-title-updated', (event) => {
        event.preventDefault()
        loginWindow.setTitle(LOGIN_TITLE)
      })
      loginWindow.loadURL(`${POE_WEBSITE}/login`)

      // Close window when user navigates to the account page (login complete)
      loginWindow.webContents.on('did-navigate', (_event, url) => {
        if (url.includes('pathofexile.com/my-account') || url === `${POE_WEBSITE}/`) {
          loginWindow.close()
        }
      })

      // Resolve after the window closes (user logged in or closed without logging
      // in). Drop the cached login state so the next weighted search re-checks.
      loginWindow.on('closed', () => {
        pendingAuth = null
        authCache = null
        resolve()
      })
    })
  })

  ipcMain.handle('poe-check-auth', checkAuthFresh)

  ipcMain.handle('poe-logout', async () => {
    await session.defaultSession.cookies.remove(POE_WEBSITE, 'POESESSID')
    pendingAuth = null
    lastConfirmedLogin = null
    setTradeAuthCookie(null)
    authCache = { loggedIn: false, at: Date.now() }
  })

  ipcMain.handle('open-external', (_event, url: string) => {
    shell.openExternal(url)
  })

  ipcMain.handle(
    'map-regex-trade',
    async (
      _event,
      params: {
        tier: number
        avoidTexts: string[]
        wantTexts: string[]
        wantMode: 'any' | 'all'
        qualifiers: Record<string, number>
        nightmare: boolean
        originator: boolean
        corrupted8mod: boolean
      },
    ) => {
      const league = getProfileBackedSetting(store, 'league')
      const tradeStatus = store.get('tradeStatus') ?? 'securable'
      const tradePriceOption = normalizePriceOption(getProfileBackedSetting(store, 'tradePriceOption'), getPoeVersion())
      const collapse = store.get('tradeCollapseListings') ?? true
      const result = await searchMapsByRegex(
        league,
        params.tier,
        params.avoidTexts,
        params.wantTexts,
        params.wantMode,
        params.qualifiers,
        params.nightmare,
        params.originator,
        params.corrupted8mod,
        tradeStatus,
        tradePriceOption,
        collapse,
      )
      return { ...result, league }
    },
  )

  ipcMain.handle(
    'waystone-regex-trade',
    async (
      _event,
      params: {
        tier: number
        avoidTexts: string[]
        wantTexts: string[]
        wantMode: 'any' | 'all'
        wantValues: Record<number, number>
        avoidValues: Record<number, number>
        qualifiers: {
          corrupted: boolean
          uncorrupted: boolean
          delirious: boolean
          anyPack: boolean
        }
        quantities: {
          packSize: number | null
          monsterEffectiveness: number | null
          monsterRarity: number | null
          itemRarity: number | null
          dropChance: number | null
        }
      },
    ) => {
      const league = getProfileBackedSetting(store, 'league')
      const tradeStatus = store.get('tradeStatus') ?? 'securable'
      const tradePriceOption = normalizePriceOption(getProfileBackedSetting(store, 'tradePriceOption'), getPoeVersion())
      const collapse = store.get('tradeCollapseListings') ?? true
      const result = await searchWaystonesByRegex(
        league,
        params.tier,
        params.avoidTexts,
        params.wantTexts,
        params.wantMode,
        params.wantValues,
        params.avoidValues,
        params.qualifiers,
        params.quantities,
        tradeStatus,
        tradePriceOption,
        collapse,
      )
      return { ...result, league }
    },
  )

  ipcMain.handle(
    'tablet-regex-trade',
    async (
      _event,
      params: {
        wantTexts: string[]
        wantMode: 'any' | 'all'
        wantValues: Record<number, number>
        rarity: { normal: boolean; magic: boolean; rare: boolean }
        typeFlags: Record<string, boolean>
        uses: { enabled: boolean; value: number }
      },
    ) => {
      const league = getProfileBackedSetting(store, 'league')
      const tradeStatus = store.get('tradeStatus') ?? 'securable'
      const tradePriceOption = normalizePriceOption(getProfileBackedSetting(store, 'tradePriceOption'), getPoeVersion())
      const collapse = store.get('tradeCollapseListings') ?? true
      const result = await searchTabletsByRegex(
        league,
        params.wantTexts,
        params.wantMode,
        params.wantValues,
        params.rarity,
        params.typeFlags,
        params.uses,
        tradeStatus,
        tradePriceOption,
        collapse,
      )
      return { ...result, league }
    },
  )

  ipcMain.handle('fetch-more-listings', async (_event, queryId: string, ids: string[]) => {
    return fetchMoreListings(queryId, ids)
  })
}
