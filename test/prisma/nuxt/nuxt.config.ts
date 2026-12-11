export default defineNuxtConfig({
  devtools: { enabled: false },
  telemetry: false,
  nitro: { preset: 'node-server' },
  runtimeConfig: {
    databaseUrl: '',
    databaseSchema: 'public',
    poolSize: 10,
  },
})
