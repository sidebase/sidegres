import { Buffer } from 'node:buffer'
import { cstr, int32 } from '../../../src/protocol/index.ts'

export const PROTOCOL_VERSION_3 = 196608

export function startupPacket(params: Record<string, string>) {
  const pairs = Object.entries(params).flatMap(([key, value]) => [
    cstr(key),
    cstr(value),
  ])
  const body = Buffer.concat([
    int32(PROTOCOL_VERSION_3),
    ...pairs,
    Buffer.from([0]),
  ])
  return Buffer.concat([
    int32(body.length + 4),
    body,
  ])
}

export function requestPacket(code: number, ...extra: number[]) {
  const body = Buffer.concat([
    int32(code),
    ...extra.map(int32),
  ])
  return Buffer.concat([
    int32(body.length + 4),
    body,
  ])
}
