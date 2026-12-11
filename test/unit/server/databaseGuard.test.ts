import { describe, expect, it } from 'vitest'
import { createsDatabase } from '../../../src/server/databaseGuard.ts'

describe('createsDatabase', () => {
  it('finds CREATE DATABASE in any statement', () => {
    expect(createsDatabase('CREATE DATABASE app')).toBe(true)
    expect(createsDatabase('select 1; /* x */ create database "x"')).toBe(true)
  })

  it('leaves other statements alone', () => {
    expect(createsDatabase('create table database (id int)')).toBe(false)
    expect(createsDatabase(`select 'create database x'`)).toBe(false)
    expect(createsDatabase('create schema app')).toBe(false)
    expect(createsDatabase('drop database app')).toBe(false)
  })
})
