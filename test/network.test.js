import test from 'node:test';
import assert from 'node:assert/strict';
import { lanAddresses, lanUrls } from '../src/network.js';

test('lanUrls lists reachable IPv4 addresses ordered with home networks first', () => {
  const interfaces = {
    loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    ethernet: [
      { address: '10.0.0.8', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '169.254.10.2', family: 'IPv4', internal: false },
    ],
    wifi: [
      { address: '192.168.1.24', family: 4, internal: false },
      { address: '192.168.1.24', family: 'IPv4', internal: false },
    ],
    docker: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    public: [{ address: '203.0.113.5', family: 'IPv4', internal: false }],
  };

  assert.deepEqual(lanAddresses(interfaces), [
    '192.168.1.24',
    '10.0.0.8',
    '172.17.0.1',
    '203.0.113.5',
  ]);
  assert.deepEqual(lanUrls(7777, interfaces), [
    'http://192.168.1.24:7777/v1',
    'http://10.0.0.8:7777/v1',
    'http://172.17.0.1:7777/v1',
    'http://203.0.113.5:7777/v1',
  ]);
});

test('lanUrls returns nothing when only loopback exists', () => {
  assert.deepEqual(lanUrls(7777, { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] }), []);
  assert.deepEqual(lanUrls(7777, {}), []);
});
