// A confirmed browser can renew its HttpOnly cookie by signing a one-time
// challenge. The private CryptoKey stays non-exportable and origin-scoped.
;(() => {
  'use strict'
  if (location.protocol !== 'https:' || !window.isSecureContext || !window.crypto?.subtle) return
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
  const storeName = 'device'
  const name = 'window'
  const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '')
  function openStore() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('windowrelay-browser-v1', 1)
      let blocked = false
      req.onupgradeneeded = () => req.result.createObjectStore(storeName)
      req.onblocked = () => { blocked = true; reject(Error()) }
      req.onerror = () => reject(Error())
      req.onsuccess = () => blocked ? req.result.close() : resolve(req.result)
    })
  }
  // Run key generation outside the transaction. Recheck for concurrent tabs
  // in a single read-write transaction; the first stored identity wins.
  async function record(value) {
    const db = await openStore()
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, value === undefined ? 'readonly' : 'readwrite')
        const store = tx.objectStore(storeName)
        let result
        tx.oncomplete = () => resolve(result)
        tx.onabort = tx.onerror = () => reject(Error())
        if (value === null) return void store.delete(name)
        const read = store.get(name)
        read.onsuccess = () => {
          result = read.result
          if (!result && value) {
            result = value
            store.add(value, name)
          }
        }
      })
    } finally {
      db.close()
    }
  }
  async function identity(enroll) {
    const stored = await record()
    if (stored || !enroll) return stored
    const pair = await crypto.subtle.generateKey(algorithm, false, ['sign','verify'])
    const publicKey = encode(await crypto.subtle.exportKey('spki', pair.publicKey))
    return record({ privateKey: pair.privateKey, publicKey })
  }
  async function post(body) {
    const control = new AbortController()
    const timeout = setTimeout(() => control.abort(), 4500)
    try {
      const reply = await fetch('/api/device', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'X-Lan': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: control.signal,
      })
      if (!reply.ok) return null
      return await reply.json()
    } finally { clearTimeout(timeout) }
  }

  let epoch = 0, nextEnroll = 0, enrolling, recovering
  async function handshake(op, expected) {
    const user = await identity(op === 'enroll')
    if (!user || user.privateKey?.extractable !== false || expected !== epoch) return false
    const { publicKey, privateKey } = user
    const reply = await post({ op, publicKey })
    if (!reply || expected !== epoch) return false
    if (reply.ok === true) return true
    const { nonce } = reply
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return false
    const payload = JSON.stringify(['windowrelay/window/1', location.origin, op, publicKey, nonce])
    const signature = encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
      privateKey, new TextEncoder().encode(payload)))
    if (expected !== epoch) return false
    const proof = await post({ op: 'prove', nonce, signature })
    return expected === epoch && proof?.ok === true
  }
  function run(op) {
    const serial = epoch
    const task = () => serial === epoch ? handshake(op, serial) : false
    return Promise.resolve().then(() => navigator.locks?.request
      ? navigator.locks.request('windowrelay-browser-v1', task)
      : task()).catch(() => false)
  }

  // Trigger enrollment only after the server reports that this browser has
  // been granted access to the bound window by the Mac pairing policy.
  function enroll() {
    if (enrolling) return enrolling
    if (Date.now() < nextEnroll) return Promise.resolve(false)
    const serial = epoch
    enrolling = run('enroll').then(ok => {
      if (epoch === serial) nextEnroll = Date.now() + (ok ? 60000 : 15000)
      return ok
    }).finally(() => { enrolling = null })
    return enrolling
  }
  function ensure() {
    if (!recovering) recovering = run('renew').finally(() => { recovering = null })
    return recovering
  }

  async function sessionFetch(url, options) {
    const response = await fetch(url, options)
    if (options?.method !== 'POST') return response
    if (response.ok && url === '/api/pair') {
      epoch++
      nextEnroll = 0
      await record(null).catch(() => {})
    }
    // Only retry the read-only video status check.
    if (response.status !== 401 || options.signal?.aborted || url !== '/api/video') return response
    if (await ensure() && !options.signal?.aborted) return fetch(url, options)
    return response
  }
  window.DeviceSession = Object.freeze({ enroll, fetch: sessionFetch })
})()
