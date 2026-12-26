import { describe, expect, spyOn, test } from 'bun:test'
import * as os from 'node:os'
import { getLanIPs } from '../cert.js'

describe('getLanIPs', () => {
  test('returns only external IPv4 addresses across interfaces', () => {
    const interfaces = spyOn(os, 'networkInterfaces')
    const defaults = {
      netmask: '255.255.255.0',
      mac: '00:00:00:00:00:00',
      cidr: null,
      internal: false,
    }
    try {
      interfaces.mockReturnValue({
        lo: [{ ...defaults, family: 'IPv4', address: '127.0.0.1', internal: true }],
        eth0: [
          { ...defaults, family: 'IPv4', address: '192.0.2.11' },
          { ...defaults, family: 'IPv6', address: '2001:db8::1', scopeid: 0 },
        ],
        eth1: [{ ...defaults, family: 'IPv4', address: '198.51.100.1' }],
      })
      expect(getLanIPs().sort()).toEqual(['192.0.2.11', '198.51.100.1'])
    } finally {
      interfaces.mockRestore()
    }
  })

  test('returns an empty list when there are no interfaces', () => {
    const interfaces = spyOn(os, 'networkInterfaces')
    try {
      interfaces.mockReturnValue({})
      expect(getLanIPs()).toEqual([])
    } finally {
      interfaces.mockRestore()
    }
  })
})
