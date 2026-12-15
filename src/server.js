// Backwards-compatible module path for tests and existing imports.
// Keep this as a re-export only: Vercel's Express detector must select src/app.js.
export { createApp, start } from './app-server.js'
