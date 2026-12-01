// Catálogo desde una planilla de Google Sheets: el local carga productos, precios y stock ahí,
// y la tienda los copia a la base cada pocos minutos. Al vender, se descuenta el stock en la planilla.
// Las fotos y videos se siguen cargando desde /admin (o con links en una columna "Foto").
//
// Configuración (ver README): GOOGLE_SHEET_ID (el id o el link de la planilla) y GOOGLE_SERVICE_ACCOUNT
// (el JSON de la cuenta de servicio de Google, con la planilla compartida como editor a su mail).
// Opcional: GOOGLE_SHEET_TAB, el nombre de la pestaña. Si no está, se usa la primera.
import { createSign } from 'node:crypto'
import { db } from './db.js'
import { parseProduct, rawProducts, save, type AdminProduct } from './products.js'
import type { PaidOrder } from './mail.js'

export const sheetConfigured = () => Boolean(process.env.GOOGLE_SHEET_ID && process.env.GOOGLE_SERVICE_ACCOUNT)

/** Cada cuánto se vuelve a leer la planilla cuando alguien entra a la tienda. */
const SYNC_MINUTES = 2

const sheetId = () => {
  const v = (process.env.GOOGLE_SHEET_ID ?? '').trim()
  return v.match(/\/d\/([\w-]+)/)?.[1] ?? v
}
export const sheetUrl = () => `https://docs.google.com/spreadsheets/d/${sheetId()}/edit`

// ---------- Acceso a Google (cuenta de servicio, sin librerías) ----------

let token: { value: string; expires: number } | null = null

async function accessToken() {
  if (token && token.expires > Date.now() + 60_000) return token.value
  let account: { client_email?: string; private_key?: string }
  try {
    account = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT!)
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT no es un JSON válido: pegá el contenido completo del archivo que descargaste de Google Cloud.')
  }
  if (!account.client_email || !account.private_key) throw new Error('A GOOGLE_SERVICE_ACCOUNT le falta client_email o private_key.')
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`
  const signature = createSign('RSA-SHA256').update(unsigned).sign(account.private_key.replace(/\\n/g, '\n'), 'base64url')
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  })
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number }
  if (!res.ok || !data.access_token) throw new Error(`Google no aceptó la cuenta de servicio (${res.status}).`)
  token = { value: data.access_token, expires: Date.now() + (data.expires_in ?? 3600) * 1000 }
  return token.value
}

async function sheetsApi(path: string, init: RequestInit = {}) {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId()}${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
  })
  if (res.status === 403 || res.status === 404)
    throw new Error('No se puede abrir la planilla: revisá GOOGLE_SHEET_ID y que esté compartida (como editor) con el mail de la cuenta de servicio.')
  if (!res.ok) throw new Error(`Google Sheets respondió ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

// Sin pestaña, Google usa la primera hoja.
const tabPrefix = () => (process.env.GOOGLE_SHEET_TAB ? `'${process.env.GOOGLE_SHEET_TAB.replace(/'/g, "''")}'!` : '')

async function readSheet(): Promise<unknown[][]> {
  const range = encodeURIComponent(`${tabPrefix()}A1:ZZ`)
  const data = (await sheetsApi(`/values/${range}?valueRenderOption=UNFORMATTED_VALUE`)) as { values?: unknown[][] }
  return data.values ?? []
}

// ---------- Columnas ----------

const norm = (v: unknown) =>
  String(v ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/** Títulos de columna que se reconocen (sin tildes ni mayúsculas). El primero que aparece gana. */
const COLUMNS = {
  code: ['codigo', 'cod', 'id', 'sku', 'codigo de articulo', 'cod articulo', 'referencia', 'ref'],
  name: ['nombre', 'producto', 'articulo', 'nombre del producto', 'descripcion'],
  detail: ['detalle', 'descripcion', 'presentacion', 'material'],
  category: ['categoria', 'rubro', 'familia', 'tipo'],
  brand: ['marca', 'fabricante'],
  price: ['precio', 'precio venta', 'precio de venta', 'pvp', 'precio final', 'precio publico', 'precio al publico'],
  stock: ['stock', 'cantidad', 'existencia', 'existencias', 'unidades', 'disponible'],
  sizes: ['talles', 'talle', 'medidas', 'tamanos', 'tamano'],
  indication: ['indicacion', 'indicaciones', 'para que sirve', 'uso'],
  active: ['visible', 'activo', 'publicar', 'mostrar', 'en tienda', 'publicado', 'web'],
  supplierName: ['proveedor', 'nombre proveedor', 'nombre del proveedor'],
  supplierEmail: ['mail proveedor', 'email proveedor', 'correo proveedor', 'mail del proveedor', 'email del proveedor', 'correo del proveedor'],
  madeToMeasure: ['a medida'],
  bulky: ['voluminoso', 'envio en auto'],
  photos: ['foto', 'fotos', 'imagen', 'imagenes'],
} as const
type Field = keyof typeof COLUMNS

/** Busca las columnas en la fila de títulos (la primera fila con "precio" y "nombre"/"producto"). */
function layout(rows: unknown[][]) {
  for (let h = 0; h < Math.min(rows.length, 10); h++) {
    const titles = rows[h].map(norm)
    const used = new Set<number>()
    const cols: Partial<Record<Field, number>> = {}
    for (const field of ['code', 'supplierEmail', 'name', ...Object.keys(COLUMNS)] as Field[]) {
      if (cols[field] !== undefined) continue
      for (const alias of COLUMNS[field]) {
        const i = titles.findIndex((t, i) => t === alias && !used.has(i))
        if (i >= 0) {
          cols[field] = i
          used.add(i)
          break
        }
      }
    }
    if (cols.name !== undefined && cols.price !== undefined) return { header: h, cols }
  }
  return null
}

const slug = (v: unknown) => norm(v).replace(/ /g, '-').slice(0, 80).replace(/-+$/, '')

/** Números como los escribe un Excel argentino: 12500, "$ 12.500", "12.500,50". */
function number(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  let s = String(v ?? '').replace(/[^\d.,-]/g, '')
  if (!s) return null
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.')
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '')
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

function yesNo(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v
  const s = norm(v)
  if (!s) return undefined
  if (['si', 's', 'x', 'true', 'verdadero', '1', 'yes'].includes(s)) return true
  if (['no', 'n', 'false', 'falso', '0'].includes(s)) return false
  return undefined
}

const text = (v: unknown) => String(v ?? '').trim()

export type SheetReport = { at: string; ok: boolean; products: number; hidden: number; problems: string[]; error?: string }

/**
 * Convierte las filas de la planilla en productos. Lo que la planilla no tiene (por ejemplo, fotos
 * cargadas desde /admin) se toma del producto que ya estaba en la base.
 */
export function parseRows(rows: unknown[][], existing: Map<string, AdminProduct>) {
  const found = layout(rows)
  if (!found) throw new Error('No encontré la fila de títulos: la planilla necesita al menos las columnas "Nombre" (o "Producto") y "Precio".')
  const { header, cols } = found
  const cell = (row: unknown[], f: Field) => (cols[f] === undefined ? undefined : row[cols[f]])
  const has = (f: Field) => cols[f] !== undefined

  const products: AdminProduct[] = []
  const problems: string[] = []
  const seen = new Set<string>()

  rows.slice(header + 1).forEach((row, i) => {
    const line = header + i + 2 // número de fila como se ve en la planilla
    const name = text(cell(row, 'name'))
    if (!name && !text(cell(row, 'price'))) return // fila vacía o de separación
    const id = rowId(row, cols)
    if (!id) return problems.push(`Fila ${line}: falta el ${has('code') ? 'código' : 'nombre'}.`)
    if (seen.has(id)) return problems.push(`Fila ${line}: "${text(cell(row, has('code') ? 'code' : 'name'))}" está repetido, se usa solo la primera.`)
    seen.add(id)

    const before = existing.get(id)
    const price = number(cell(row, 'price'))
    const stock = has('stock') ? Math.max(0, Math.trunc(number(cell(row, 'stock')) ?? 0)) : (before?.stock ?? 0)
    const photos = text(cell(row, 'photos'))
      .split(/[\s,;]+/)
      .filter((u) => u.startsWith('https://'))
    const flag = (f: Field, fallback?: boolean) => (has(f) ? (yesNo(cell(row, f)) ?? fallback) : fallback)

    const candidate = {
      ...before,
      id,
      name,
      price: price === null ? null : Math.round(price),
      stock,
      active: flag('active', true),
      ...(has('detail') && { detail: text(cell(row, 'detail')) }),
      ...(has('category') && { category: text(cell(row, 'category')) }),
      ...(has('brand') && { brand: text(cell(row, 'brand')) }),
      ...(has('indication') && { indication: text(cell(row, 'indication')) }),
      ...(has('sizes') && { sizes: text(cell(row, 'sizes')).split(/\s*[,;/]\s*/) }),
      ...(has('supplierName') && { supplierName: text(cell(row, 'supplierName')) }),
      ...(has('supplierEmail') && { supplierEmail: text(cell(row, 'supplierEmail')) }),
      ...(has('madeToMeasure') && { madeToMeasure: flag('madeToMeasure', false) }),
      ...(has('bulky') && { bulky: flag('bulky', false) }),
      ...(photos.length && { media: photos.map((src) => ({ type: 'image', src, alt: name })) }),
    }
    const product = parseProduct(candidate)
    if (typeof product === 'string') return problems.push(`Fila ${line} (${name || id}): ${product}`)
    products.push(product)
  })
  return { products, problems, cols }
}

/** Identificador del producto en la tienda: el código si hay columna de código, si no el nombre. */
function rowId(row: unknown[], cols: Partial<Record<Field, number>>) {
  return slug(row[(cols.code ?? cols.name)!])
}

// ---------- Sincronización ----------

/** Lee la planilla y actualiza la base. Los productos que ya no están en la planilla se ocultan. */
export async function syncFromSheet(): Promise<SheetReport> {
  try {
    const rows = await readSheet()
    const current = await rawProducts()
    const existing = new Map(current.map((p) => [p.id, p]))
    const { products, problems } = parseRows(rows, existing)
    if (!products.length) throw new Error('La planilla no tiene ningún producto válido. No se cambió nada en la tienda.')

    // Solo se guardan los que cambiaron, para que la lectura periódica sea rápida.
    const changed = products.flatMap((p, position) => {
      const before = current.find((c) => c.id === p.id)
      return before && before.position === position && same(before, p) ? [] : [{ p, position }]
    })
    for (let i = 0; i < changed.length; i += 10) await Promise.all(changed.slice(i, i + 10).map(({ p, position }) => save(p, position)))

    const hidden = await db(
      `UPDATE products SET active = false, position = $2 + position, updated_at = now() WHERE active AND NOT (id = ANY($1)) RETURNING id`,
      [products.map((p) => p.id), products.length],
    )
    return report({ ok: true, products: products.length, hidden: hidden.length, problems })
  } catch (err) {
    console.error('sheet sync failed', err)
    return report({ ok: false, products: 0, hidden: 0, problems: [], error: err instanceof Error ? err.message : String(err) })
  }
}

function same(a: AdminProduct, b: AdminProduct) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => k !== 'position')) as Set<keyof AdminProduct>
  return [...keys].every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null))
}

async function report(r: Omit<SheetReport, 'at'>) {
  const full = { at: new Date().toISOString(), ...r }
  await db(`INSERT INTO meta (key, value) VALUES ('sheet_report', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify(full)])
  return full
}

export async function lastReport(): Promise<SheetReport | null> {
  const [row] = await db(`SELECT value FROM meta WHERE key = 'sheet_report'`)
  return row?.value ? (JSON.parse(String(row.value)) as SheetReport) : null
}

/**
 * Se llama al listar productos: si pasaron unos minutos desde la última lectura, vuelve a leer la planilla.
 * La marca en la base hace que lo haga un solo pedido a la vez, aunque entren muchos juntos.
 */
export async function syncIfStale() {
  if (!sheetConfigured()) return
  const claimed = await db(
    `INSERT INTO meta (key, value) VALUES ('sheet_sync', now()::text)
     ON CONFLICT (key) DO UPDATE SET value = now()::text
     WHERE meta.value = '' OR meta.value::timestamptz < now() - make_interval(mins => $1)
     RETURNING key`,
    [SYNC_MINUTES],
  )
  if (claimed.length) await syncFromSheet()
}

/** Descuenta en la planilla lo vendido en un pedido pagado (los productos a medida no usan stock). */
export async function subtractSoldFromSheet(order: PaidOrder) {
  if (!sheetConfigured()) return
  const sold = new Map<string, number>()
  for (const i of order.items) {
    const id = i.key.split('::')[0]
    sold.set(id, (sold.get(id) ?? 0) + i.quantity)
  }
  const custom = await db(`SELECT id FROM products WHERE id = ANY($1) AND made_to_measure`, [[...sold.keys()]])
  for (const r of custom) sold.delete(String(r.id))
  if (!sold.size) return

  const rows = await readSheet()
  const found = layout(rows)
  if (!found || found.cols.stock === undefined) return
  const column = columnLetter(found.cols.stock)
  const data = rows.slice(found.header + 1).flatMap((row, i) => {
    const qty = sold.get(rowId(row, found.cols))
    if (!qty) return []
    sold.delete(rowId(row, found.cols)) // si el código está repetido, se descuenta solo en la primera fila
    const left = Math.max(0, Math.trunc(number(row[found.cols.stock!]) ?? 0) - qty)
    return [{ range: `${tabPrefix()}${column}${found.header + i + 2}`, values: [[left]] }]
  })
  if (data.length) await sheetsApi('/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }) })
}

function columnLetter(i: number) {
  let s = ''
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}
