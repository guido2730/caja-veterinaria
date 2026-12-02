// Reglas de la libreta de pagadores por transferencia. Correr con: node --test test/pagadores.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLAVE_PAGADOR, CONDICIONES_IVA, clavePagador, cuitValido, nombrePagador } from '../supabase/functions/_shared/pagadores.js'

const conBanco = (payer) => ({ point_of_interaction: { transaction_data: { bank_info: { payer } } } })

test('clavePagador prefiere el id externo de la cuenta de origen', () => {
  assert.equal(clavePagador(conBanco({ external_account_id: 'a1b2-c3', account_id: 999 })), 'ext:a1b2-c3')
})

test('clavePagador usa account_id si no hay id externo', () => {
  assert.equal(clavePagador(conBanco({ account_id: 1234567890 })), 'cta:1234567890')
})

test('clavePagador devuelve null sin ningun identificador', () => {
  assert.equal(clavePagador({}), null)
  assert.equal(clavePagador(conBanco({ long_name: 'Alguien' })), null)
  assert.equal(clavePagador(null), null)
})

test('clavePagador devuelve null si el id tiene caracteres no permitidos', () => {
  assert.equal(clavePagador(conBanco({ external_account_id: 'a b;c' })), null)
  assert.equal(clavePagador(conBanco({ external_account_id: 'x'.repeat(65) })), null)
})

test('toda clave generada cumple CLAVE_PAGADOR', () => {
  assert.match(clavePagador(conBanco({ external_account_id: 'abc-123_X' })), CLAVE_PAGADOR)
  assert.match(clavePagador(conBanco({ account_id: 42 })), CLAVE_PAGADOR)
})

test('nombrePagador recorta espacios y largo', () => {
  assert.equal(nombrePagador(conBanco({ long_name: '  Ana Pérez  ' })), 'Ana Pérez')
  assert.equal(nombrePagador(conBanco({ long_name: 'n'.repeat(120) })).length, 80)
  assert.equal(nombrePagador(conBanco({})), null)
})

test('cuitValido: dígito verificador, largo y texto', () => {
  assert.equal(cuitValido('20111111112'), true)
  assert.equal(cuitValido('27-12345678-0'), true)
  assert.equal(cuitValido('20111111111'), false)
  assert.equal(cuitValido('2011111111'), false)
  assert.equal(cuitValido('no es un cuit'), false)
  assert.equal(cuitValido(undefined), false)
})

test('CONDICIONES_IVA son las once que acepta ARCA', () => {
  assert.deepEqual(CONDICIONES_IVA.map((c) => c.id), [1, 4, 5, 6, 7, 8, 9, 10, 13, 15, 16])
  assert.ok(CONDICIONES_IVA.every((c) => typeof c.nombre === 'string' && c.nombre.length > 0))
})
