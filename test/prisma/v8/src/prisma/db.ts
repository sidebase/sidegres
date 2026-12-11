import type { Contract } from './contract.d.js'
import process from 'node:process'
import postgres from '@prisma/orm-postgres/runtime'
import { contractFromJson } from '@prisma/orm-postgres/static'
import contractJson from './contract.json' with { type: 'json' }
import 'dotenv/config'

export const contract = contractFromJson<Contract>(contractJson)

export const db = postgres({
  contract,
  url: process.env.DATABASE_URL!,
})
