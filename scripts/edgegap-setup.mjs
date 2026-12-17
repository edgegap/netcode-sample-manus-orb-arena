#!/usr/bin/env node
// Sets up Orb Arena on your Edgegap account with API v3, no dashboard steps:
//   registry -> short-lived push credentials -> docker build + push -> app + app version -> matchmaker (create, start) -> URL + token.
//
//   export EDGEGAP_API_TOKEN="token <your API token>"   # Edgegap dashboard > Account > API tokens
//   node scripts/edgegap-setup.mjs
//
// Options (env fallback): --app (EDGEGAP_APP, default manus-orb-arena), --name matchmaker instance name
// (EDGEGAP_NAME, default manus-orb-arena), --version tag (default: UTC YYYYMMDD-HHMM), --origin extra CORS origin
// for the page (repeatable), --skip-image (reuse --version, no docker), --image-only (stop after the app version), --delete (stop + remove the matchmaker).
// Idempotent: reuses the registry, app and an instance with the same name. The matchmaker URL and token are
// printed only, never written to tracked files. Needs Node.js 22 and Docker (unless --skip-image).
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    app: { type: 'string', default: process.env.EDGEGAP_APP ?? 'manus-orb-arena' },
    name: { type: 'string', default: process.env.EDGEGAP_NAME ?? 'manus-orb-arena' },
    version: { type: 'string' },
    origin: { type: 'string', multiple: true, default: [] },
    'skip-image': { type: 'boolean', default: false },
    delete: { type: 'boolean', default: false },
    'image-only': { type: 'boolean', default: false },
  },
})
if (!process.env.EDGEGAP_API_TOKEN) throw new Error('Set EDGEGAP_API_TOKEN (the value starts with "token ").')
let auth = process.env.EDGEGAP_API_TOKEN
if (!/^(token|Bearer) /.test(auth)) auth = `token ${auth}`

const API = 'https://api.edgegap.com'
const MM = `${API}/v3/managed-services/matchmaking`
const MM_SERVICE_VERSION = '3.3.3'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function api(method, url, body, okCodes = []) {
  let res
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url.startsWith('http') ? url : API + url, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (res.status !== 429 || attempt >= 6) break
    await sleep((Number(res.headers.get('retry-after')) || 5) * 1000)
  }
  const text = await res.text()
  if (!res.ok && !okCodes.includes(res.status)) throw new Error(`${method} ${url} -> ${res.status} ${text}`)
  return { status: res.status, data: text ? JSON.parse(text) : {} }
}

async function findInstance() {
  const list = (await api('GET', `${MM}/instances?limit=100`)).data.data ?? []
  return list.find((i) => i.name === values.name)
}

if (values.delete) {
  const inst = await findInstance()
  if (!inst) process.exit(console.log(`matchmaker '${values.name}' not found`) ?? 0)
  if (inst.status !== 'stopped') {
    await api('POST', `${MM}/instances/${inst.id}/stop`)
    for (let i = 0; i < 60 && (await api('GET', `${MM}/instances/${inst.id}`)).data.status !== 'stopped'; i++) await sleep(5000)
  }
  await api('DELETE', `${MM}/instances/${inst.id}`)
  console.log(`matchmaker '${values.name}' deleted`)
  process.exit(0)
}

const tag = values.version ?? new Date().toISOString().replace(/[-:]/g, '').replace(/^(\d{8})T(\d{4}).*/, '$1-$2')

// 1. Registry (POST is idempotent and takes no body)
const reg = (await api('POST', '/v3/container-registry')).data
const host = reg.registry_host
const project = reg.project
console.log(`registry: ${host}/${project}`)

// 2. App (409 = it exists)
await api('POST', '/v1/app', { name: values.app, is_active: true, image: ICON }, [409])
console.log(`app: ${values.app}`)

// 3. Build, push with short-lived credentials
if (!values['skip-image']) {
  const run = (cmd, args, input) => {
    const r = spawnSync(cmd, args, { input, stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'] })
    if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed`)
  }
  const image = `${host}/${project}/${values.app}:${tag}`
  run('docker', ['build', '--platform', 'linux/amd64', '-t', image, 'server'])
  const cred = (await api('POST', '/v3/container-registry/short-lived-credentials', { label: 'manus-orb-arena-setup' })).data
  try {
    run('docker', ['login', host, '--username', cred.username, '--password-stdin'], cred.secret)
    run('docker', ['push', image])
  } finally {
    await api('DELETE', `/v3/container-registry/short-lived-credentials/${cred.id}`, undefined, [404]).catch(() => {})
    spawnSync('docker', ['logout', host], { stdio: 'ignore' })
  }
}

// 4. App version for that image (409 = it exists)
await api('POST', `/v1/app/${values.app}/version`, {
  name: tag, is_active: true, docker_repository: host, registry_profile: 'Edgegap',
  docker_image: `${project}/${values.app}`, docker_tag: tag,
  req_cpu: 256, req_memory: 512, req_video: 0, max_duration: 30, restart_policy: 'never',
  ports: [{ name: 'gameport', port: 8787, protocol: 'WS', to_check: true, tls_upgrade: true }],
}, [409])
console.log(`app version: ${tag}`)

if (values['image-only']) process.exit(console.log(`image and app version ready: ${values.app}:${tag}`) ?? 0)

// 5. Matchmaker from matchmaker/arena.json (free tier), pointing at the app and version above
let inst = await findInstance()
if (!inst) {
  const config = JSON.parse(await readFile(new URL('../matchmaker/arena.json', import.meta.url), 'utf8'))
  config.profiles.arena.application = { name: values.app, version: tag }
  config.allowed_cors_origins = [...new Set([...config.allowed_cors_origins, ...values.origin])]
  inst = (await api('POST', `${MM}/instances`, {
    name: values.name, description: 'Orb Arena', config, tier: 'free', location: null, service_version: MM_SERVICE_VERSION,
  })).data
  console.log(`matchmaker '${values.name}' created`)
} else console.log(`matchmaker '${values.name}' reused (its config is unchanged; --delete first to apply a new version)`)
if (inst.status !== 'running') await api('POST', `${MM}/instances/${inst.id}/start`, undefined, [409])
let access = {}
for (let i = 0; i < 72 && !access.url; i++) {
  access = (await api('GET', `${MM}/instances/${inst.id}/access`)).data
  if (!access.url) await sleep(5000)
}
if (!access.url) throw new Error('the matchmaker did not start in time (free instances need a free slot: 3 per organization)')
console.log(`\nMatchmaker URL:   ${access.url}`)
console.log(`Matchmaker token: ${access.token}`)
console.log('\nPut both in client/config.local.js (git-ignored), or run:')
console.log(`  MM_URL=${access.url} MM_TOKEN=<token> node tests/e2e.mjs 2`)
